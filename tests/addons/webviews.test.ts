/**
 * webviews.ts — attach-lifecycle identity tests.
 * Run with:
 *
 *   npx esbuild tests/addons/webviews.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/webviews.test.cjs && node dist/webviews.test.cjs
 *
 * Plain assertions, no test framework — same shape as the other tests here.
 *
 * What this verifies, in event order (not isolated calls):
 *  1. will-attach → did-attach registers the webContents under the addon id.
 *  2. A plain webview interleaving between an addon's will-attach and
 *     did-attach must not consume the pending identity — the addon still
 *     registers.
 *  3. An aborted addon attach (will-attach, never did-attach) must not leak
 *     its identity to a later addon.
 *  4. A guest URL whose host disagrees with the pending head never registers
 *     under the wrong identity.
 *  5. A stale head is discarded without breaking a subsequent valid attach.
 *  6. A malformed renderer-controlled src is refused via preventDefault,
 *     no throw.
 *  7. The addon protocol is registered on the webview's own session.
 *  8. `destroyed` unregisters.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
// Shared stubs: esbuild's --alias:electron inlines this module into every
// bundled `require("electron")`, so the modules under test and this file must
// use THE SAME objects. Local stub instances here would silently diverge
// (protocol.handle calls would never be observed). Only `protocol` is needed
// here: for the fake guest session token and the handle-call tracking.
import { protocol } from "../stubs/electron";

type Handler = (...args: any[]) => any;

// The modules under test (webviews.ts → loader.ts/protocol.ts → state.ts) are
// bundled unmodified. Rather than stubbing isAddonActivated, the tests drive
// the real dev-install path (installDevAddon + activateAddon via recordInstall)
// to make an addon "activated" — production code stays untouched.

// ── Fake BrowserWindow / WebContents harness ────────────────────────────────

class FakeWebContents extends EventEmitter {
  id: number;
  url: string;
  sessionToken: object;
  destroyed = false;
  static nextId = 1;

  constructor(url: string) {
    super();
    this.id = FakeWebContents.nextId++;
    this.url = url;
    // Same shared `protocol` instance the bundled modules under test received
    // via the --alias:electron inlining — required so the
    // isProtocolHandled guard in protocol.ts and this test's call tracking
    // observe the same object.
    this.sessionToken = { sessionMarker: `s${this.id}`, protocol };
  }
  getURL(): string {
    return this.url;
  }
  get session(): object {
    return this.sessionToken;
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  send(_channel: string, _payload: unknown): void {}
  setWindowOpenHandler(_fn: Handler): void {}
  destroy(): void {
    this.destroyed = true;
    this.emit("destroyed");
  }
}

class FakeWindow extends EventEmitter {
  webContents: FakeWebContents;
  constructor() {
    super();
    this.webContents = new FakeWebContents("https://app.local/");
  }
}

interface AttachParams {
  src?: string;
}

/** Drive the real will-attach handler the way Electron would. */
function willAttach(
  win: FakeWindow,
  params: AttachParams,
): { prevented: boolean; webPreferences: Record<string, unknown> } {
  const webPreferences: Record<string, unknown> = {
    preload: "renderer-chosen.js",
    contextIsolation: false,
    nodeIntegration: true,
    sandbox: false,
  };
  let prevented = false;
  const event = { preventDefault: () => (prevented = true) };
  win.webContents.emit("will-attach-webview", event, webPreferences, params);
  return { prevented, webPreferences };
}

// ── Load the modules under test (bundled for real) ──────────────────────────

// eslint-disable-next-line @typescript-eslint/no-var-requires
const webviews = require("../../electron/addons/webviews");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const loader = require("../../electron/addons/loader");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const state = require("../../electron/addons/state");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const manifestMod = require("../../electron/addons/manifest");

function makeManifest(id: string): object {
  return {
    manifestVersion: 1,
    id,
    version: "1.0.0",
    name: id,
    description: "test",
    author: "test",
    permissions: [],
    ipcNamespace: id,
    mountPoint: "tab",
    renderer: { entry: "renderer/index.html" },
    tab: { label: id, icon: "box", order: 100 },
    updates: { checkMode: "manual" },
  };
}

async function installActivatedAddon(id: string): Promise<void> {
  const fs = require("fs");
  const path = require("path");
  const os = require("os");
  // validateManifest requires manifest.id === basename(root), so the addon
  // gets a directory named exactly `id` inside a unique temp parent.
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "mosaic-webviews-addons-"));
  const root = path.join(parent, id);
  fs.mkdirSync(path.join(root, "renderer"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "manifest.json"),
    JSON.stringify(makeManifest(id)),
    "utf8",
  );
  const install = await loader.installDevAddon(root);
  assert.equal(install.success, true, `dev install of ${id}: ${install.error ?? ""}`);
  const activation = await loader.activateAddon(id);
  assert.equal(activation.success, true, `activate ${id}: ${activation.error ?? ""}`);
}

function addonUrl(id: string): string {
  return `mosaic-addon://${id}/index.html`;
}

// ── Test runner ─────────────────────────────────────────────────────────────

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ok - ${name}`);
  } catch (err) {
    failures.push(`${name}: ${(err as Error).message}`);
    console.error(`  FAIL - ${name}\n    ${(err as Error).message}`);
  }
}

async function main(): Promise<void> {
  // Track every protocol.handle call through the SHARED stub protocol object
  // (the same instance the bundled protocol.ts module received via the
  // --alias:electron inlining). Overriding a local copy would never see the
  // modules' calls.
  const protocolHandleCalls: string[] = [];
  const realHandle = protocol.handle;
  protocol.handle = (scheme: string, fn: Handler) => {
    protocolHandleCalls.push(scheme);
    return realHandle(scheme, fn);
  };

  console.log("webviews attach lifecycle");

  await check("normal attachment registers the webContents", async () => {
    await installActivatedAddon("alpha");
    const win = new FakeWindow();
    webviews.installWebviewAttachGuards(win as unknown as never);

    const r = willAttach(win, { src: addonUrl("alpha") });
    assert.equal(r.prevented, false);
    assert.equal(r.webPreferences.preload, webviews.ADDON_PRELOAD_PATH);
    assert.equal(r.webPreferences.contextIsolation, true);
    assert.equal(r.webPreferences.nodeIntegration, false);
    assert.equal(r.webPreferences.sandbox, true);

    const wc = new FakeWebContents(addonUrl("alpha"));
    win.webContents.emit("did-attach-webview", {}, wc);
    assert.equal(webviews.getAddonIdForSender(wc.id), "alpha");
  });

  await check("plain webview interleaving does not consume the pending identity", async () => {
    await installActivatedAddon("bravo");
    const win = new FakeWindow();
    webviews.installWebviewAttachGuards(win as unknown as never);

    // Add-on bravo: will-attach only.
    const r = willAttach(win, { src: addonUrl("bravo") });
    assert.equal(r.prevented, false);

    // A plain webview interleaves: will-attach + did-attach.
    const plain = willAttach(win, { src: "https://example.com/" });
    assert.equal(plain.prevented, false);
    assert.equal(plain.webPreferences.preload, undefined, "plain webview preload stripped");
    const plainWc = new FakeWebContents("https://example.com/");
    win.webContents.emit("did-attach-webview", {}, plainWc);
    assert.equal(webviews.getAddonIdForSender(plainWc.id), undefined);

    // Now bravo's did-attach arrives.
    const wc = new FakeWebContents(addonUrl("bravo"));
    win.webContents.emit("did-attach-webview", {}, wc);
    assert.equal(webviews.getAddonIdForSender(wc.id), "bravo",
      "interleaved plain webview must not break addon registration");
  });

  await check("aborted addon attach does not leak identity to a later addon", async () => {
    await installActivatedAddon("charlie");
    await installActivatedAddon("delta");
    const win = new FakeWindow();
    webviews.installWebviewAttachGuards(win as unknown as never);

    // charlie will-attach, never did-attach (aborted).
    const r = willAttach(win, { src: addonUrl("charlie") });
    assert.equal(r.prevented, false);

    // delta attaches fully.
    const r2 = willAttach(win, { src: addonUrl("delta") });
    assert.equal(r2.prevented, false);
    const wcDelta = new FakeWebContents(addonUrl("delta"));
    win.webContents.emit("did-attach-webview", {}, wcDelta);
    assert.equal(webviews.getAddonIdForSender(wcDelta.id), "delta",
      "later addon must not inherit the aborted addon's identity");
  });

  await check("guest URL disagreeing with pending head is never misregistered", async () => {
    await installActivatedAddon("echo");
    await installActivatedAddon("foxtrot");
    const win = new FakeWindow();
    webviews.installWebviewAttachGuards(win as unknown as never);

    // Pending head says echo, but the guest URL says foxtrot.
    willAttach(win, { src: addonUrl("echo") });
    const wc = new FakeWebContents(addonUrl("foxtrot"));
    win.webContents.emit("did-attach-webview", {}, wc);
    assert.equal(webviews.getAddonIdForSender(wc.id), undefined,
      "mismatched identity must fail closed, not register under echo");
  });

  await check("stale head discarded without breaking the next valid attach", async () => {
    await installActivatedAddon("golf");
    await installActivatedAddon("hotel");
    const win = new FakeWindow();
    webviews.installWebviewAttachGuards(win as unknown as never);

    // golf will-attach, aborted (stale head).
    willAttach(win, { src: addonUrl("golf") });
    // hotel attaches cleanly afterwards.
    willAttach(win, { src: addonUrl("hotel") });
    const wc = new FakeWebContents(addonUrl("hotel"));
    win.webContents.emit("did-attach-webview", {}, wc);
    assert.equal(webviews.getAddonIdForSender(wc.id), "hotel",
      "stale head must be skipped, not block the valid attach");
  });

  await check("malformed src is refused via preventDefault without throwing", () => {
    const win = new FakeWindow();
    webviews.installWebviewAttachGuards(win as unknown as never);
    assert.doesNotThrow(() => {
      const r = willAttach(win, { src: "mosaic-addon://%" });
      assert.equal(r.prevented, true, "malformed src must be prevented");
    });
  });

  await check("inactive addon id is refused", () => {
    const win = new FakeWindow();
    webviews.installWebviewAttachGuards(win as unknown as never);
    const r = willAttach(win, { src: addonUrl("never-installed") });
    assert.equal(r.prevented, true);
  });

  await check("protocol registered on the webview's own session", async () => {
    await installActivatedAddon("india");
    protocolHandleCalls.length = 0;
    const win = new FakeWindow();
    webviews.installWebviewAttachGuards(win as unknown as never);
    willAttach(win, { src: addonUrl("india") });
    const wc = new FakeWebContents(addonUrl("india"));
    win.webContents.emit("did-attach-webview", {}, wc);
    assert.ok(protocolHandleCalls.includes("mosaic-addon"),
      "mosaic-addon protocol must be registered for the guest session");
  });

  await check("destroyed unregisters the webContents", async () => {
    await installActivatedAddon("juliet");
    const win = new FakeWindow();
    webviews.installWebviewAttachGuards(win as unknown as never);
    willAttach(win, { src: addonUrl("juliet") });
    const wc = new FakeWebContents(addonUrl("juliet"));
    win.webContents.emit("did-attach-webview", {}, wc);
    assert.equal(webviews.getAddonIdForSender(wc.id), "juliet");
    wc.destroy();
    assert.equal(webviews.getAddonIdForSender(wc.id), undefined,
      "destroyed webview must be unregistered");
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  - ${f}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
