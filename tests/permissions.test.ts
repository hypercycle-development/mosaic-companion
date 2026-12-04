/**
 * Web permission policy — who gets the camera. Run with:
 *
 *   npx esbuild tests/permissions.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/permissions.test.cjs && node dist/permissions.test.cjs
 *
 * The case that matters is the third one. Electron grants every permission
 * when no handler is installed, so the bug this file guards is not "the rule
 * is wrong" but "no rule ran at all" — and the near-miss fix, trusting
 * `getType() === "window"`, passes the first two cases and fails the third:
 * a popup opened from the browser tab is a real BrowserWindow and reports
 * type "window", so a visited site would get the camera through window.open.
 */

import assert from "assert";
import {
  session,
  makeSession,
  makeWebContents,
  emitAppEvent,
  type SessionStub,
  type WebContentsStub,
} from "./stubs/electron";
import { installPermissionPolicy, registerAppWindow } from "../electron/permissions";
import { registerAddonWebContents } from "../electron/addons/webviews";

const tests: [string, () => void | Promise<void>][] = [];
function test(name: string, fn: () => void | Promise<void>): void {
  tests.push([name, fn]);
}

/** Install the policy, then hand back a fresh session that has the handlers. */
function policyOnNewSession(): SessionStub {
  installPermissionPolicy();
  const s = makeSession();
  emitAppEvent("session-created", s);
  assert.ok(s.requestHandler, "session-created must install a request handler");
  assert.ok(s.checkHandler, "session-created must install a check handler");
  return s;
}

function requests(s: SessionStub, wc: WebContentsStub | null, permission: string): boolean {
  let granted: boolean | undefined;
  s.requestHandler!(wc, permission, (g) => {
    granted = g;
  });
  assert.notStrictEqual(granted, undefined, "the callback must be called synchronously");
  return granted!;
}

// =============================================================================

test("an app window keeps every permission", () => {
  const s = policyOnNewSession();
  const wc = makeWebContents("window");
  registerAppWindow(wc as any);
  for (const permission of ["media", "notifications", "geolocation", "display-capture", "openExternal"]) {
    assert.strictEqual(requests(s, wc, permission), true, permission);
    assert.strictEqual(s.checkHandler!(wc, permission), true, permission);
  }
});

test("a webview gets nothing but the harmless set", () => {
  const s = policyOnNewSession();
  const wc = makeWebContents("webview");
  for (const permission of ["media", "notifications", "geolocation", "midi", "openExternal"]) {
    assert.strictEqual(requests(s, wc, permission), false, permission);
    assert.strictEqual(s.checkHandler!(wc, permission), false, permission);
  }
  for (const permission of ["fullscreen", "clipboard-sanitized-write"]) {
    assert.strictEqual(requests(s, wc, permission), true, permission);
    assert.strictEqual(s.checkHandler!(wc, permission), true, permission);
  }
});

test("a window we did not create gets nothing — the window.open bypass", () => {
  const s = policyOnNewSession();
  // What `window.open` from the browser tab produces: type "window", never
  // registered. Trusting the type here is the whole bug.
  const popup = makeWebContents("window");
  assert.strictEqual(requests(s, popup, "media"), false);
  assert.strictEqual(s.checkHandler!(popup, "media"), false);
});

test("a null webContents is denied", () => {
  const s = policyOnNewSession();
  assert.strictEqual(requests(s, null, "media"), false);
  assert.strictEqual(s.checkHandler!(null, "media"), false);
});

test("a destroyed window stops being trusted, and its id is not inherited", () => {
  const s = policyOnNewSession();
  const wc = makeWebContents("window");
  registerAppWindow(wc as any);
  assert.strictEqual(requests(s, wc, "media"), true);
  wc.destroy();
  assert.strictEqual(requests(s, wc, "media"), false);
  // A later webContents reusing that id must not inherit the trust.
  const impostor = { ...makeWebContents("window"), id: wc.id };
  assert.strictEqual(requests(s, impostor as WebContentsStub, "media"), false);
});

test("the default session is covered even if session-created never fires", async () => {
  installPermissionPolicy();
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(session.defaultSession.requestHandler, "defaultSession must get a request handler");
  assert.strictEqual(
    session.defaultSession.checkHandler!(makeWebContents("webview"), "media"),
    false,
  );
});

// ── a granted add-on's own page, and what it embeds ────────────────────────

/** An add-on registered the way `did-attach-webview` registers one. */
function addonWebContents(): WebContentsStub {
  const wc = makeWebContents("webview");
  registerAddonWebContents(wc as never, "video-chat");
  return wc;
}

test("a frame the add-on embedded is refused, whatever the add-on was granted", () => {
  // Found by review 2026-12-02. The handlers are told which webContents asked,
  // and an iframe shares its host's — so without a frame check a granted
  // add-on could embed a remote page, let it call getUserMedia, and the user
  // would be asked UNDER THE ADD-ON'S NAME to hand the camera to a third
  // party. A granted add-on can capture and relay by itself, so what this
  // protects is the name the consent is collected on, and an injection flaw in
  // an add-on's page turning into capture by whatever origin was injected.
  const s = policyOnNewSession();
  const wc = addonWebContents();
  assert.strictEqual(
    s.checkHandler!(wc, "media", "https://third.party", {
      mediaType: "video",
      isMainFrame: false,
      requestingUrl: "https://third.party/call",
    }),
    false,
    "a third-party frame was allowed to ask",
  );
});

test("a host that merely starts with the add-on's id is not the add-on", () => {
  // Parsed rather than prefix-matched: `mosaic-addon://video-chat.evil.test`
  // begins with the right characters and is a different host.
  const s = policyOnNewSession();
  const wc = addonWebContents();
  for (const url of [
    "mosaic-addon://video-chat.evil.test/x",
    "mosaic-addon://evil/video-chat",
    "not a url at all",
  ]) {
    assert.strictEqual(
      s.checkHandler!(wc, "media", url, {
        mediaType: "video",
        isMainFrame: false,
        requestingUrl: url,
      }),
      false,
      url,
    );
  }
});

// =============================================================================

async function main(): Promise<void> {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ok   ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`  FAIL ${name}`);
      console.error(`       ${(error as Error).message}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  if (failed > 0) process.exit(1);
}

main();
