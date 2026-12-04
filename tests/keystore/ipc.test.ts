/**
 * The key store's channels. Run with:
 *
 *   npx esbuild tests/keystore/ipc.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/keystore-ipc.test.cjs && node dist/keystore-ipc.test.cjs
 *
 * Two properties. **No channel answers anything but the main window's main
 * frame** — a subframe of the right window and an add-on webview both get
 * nothing. And **a reveal asks again, here**: a confirmation the renderer
 * collected earlier is one this process cannot verify happened, so the dialog
 * is raised at the moment of revealing and a cancel returns nothing.
 */

import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import {
  app,
  resetUserData,
  resetSafeStorage,
  enableStubRoundTrip,
  resetIpcMain,
  resetDialog,
  invokeIpcWithEvent,
  makeWindowStub,
  safeStorage,
  setSaveDialogResult,
  setMessageBoxResponse,
  type BrowserWindowStub,
} from "../stubs/electron";
import { readAgentsStored, writeAgents } from "../../electron/agents";
import {
  createStore,
  initCredentialStore,
  lock,
  put,
  resetCredentialStoreForTest,
} from "../../electron/keystore/store";
import { registerKeystoreIpc } from "../../electron/keystore/ipc";

let passed = 0;
const pending: { name: string; fn: () => Promise<void> | void }[] = [];
const check = (name: string, fn: () => Promise<void> | void) => pending.push({ name, fn });

let window_: BrowserWindowStub;
let scratch = "";

const fromMainFrame = () => ({
  sender: window_.webContents,
  senderFrame: window_.webContents.mainFrame,
});
const fromElsewhere = () => ({ sender: { id: 99, mainFrame: {} }, senderFrame: {} });
const fromSubframe = () => ({ sender: window_.webContents, senderFrame: { name: "iframe" } });

function reset(): void {
  resetUserData();
  resetSafeStorage();
  enableStubRoundTrip();
  resetCredentialStoreForTest();
  resetIpcMain();
  resetDialog();
  initCredentialStore();
  window_ = makeWindowStub(11);
  registerKeystoreIpc(() => window_ as never);
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mosaic-backup-"));
}

console.log("\nkey store channels");

check("no channel answers anything but the main window's main frame", async () => {
  createStore();
  for (const [channel, args] of [
    ["secrets:state", []],
    ["secrets:unlock", ["a passphrase"]],
    ["secrets:lock", []],
    ["secrets:set-passphrase", ["a good long passphrase"]],
    ["secrets:rewrap", ["a good long passphrase"]],
    ["secrets:backup-readiness", []],
    ["secrets:export", []],
    ["secrets:inspect-backup", ["a good long passphrase"]],
    ["secrets:reveal", ["wallet:evm"]],
  ] as [string, unknown[]][]) {
    for (const event of [fromElsewhere(), fromSubframe()]) {
      const result = (await invokeIpcWithEvent(channel, event, ...args)) as { ok: boolean };
      assert.strictEqual(result.ok, false, `${channel} answered a sender it should not have`);
    }
  }
});

check("the state says what it is and what it would take to back it up", async () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  const result = (await invokeIpcWithEvent("secrets:state", fromMainFrame())) as {
    ok: boolean;
    state: { status: string; hasPassphrase: boolean; entries: string[]; exposed: boolean };
  };
  assert.strictEqual(result.state.status, "unlocked");
  assert.strictEqual(result.state.hasPassphrase, false, "so a backup is not possible yet");
  assert.strictEqual(result.state.exposed, false);
  assert.deepStrictEqual(result.state.entries, ["agent:a1:apiKey"], "ids, never values");
});

check("unlocking and locking go through, and nonsense does not", async () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");

  const locked = (await invokeIpcWithEvent("secrets:lock", fromMainFrame())) as {
    state: { status: string };
  };
  assert.strictEqual(locked.state.status, "locked");

  const bad = (await invokeIpcWithEvent("secrets:unlock", fromMainFrame(), 42)) as { ok: boolean };
  assert.strictEqual(bad.ok, false);

  const opened = (await invokeIpcWithEvent("secrets:unlock", fromMainFrame())) as {
    ok: boolean;
    state: { status: string };
  };
  assert.strictEqual(opened.ok, true, "a keychain store opens with no passphrase");
  assert.strictEqual(opened.state.status, "unlocked");
});

check("setting a passphrase makes a backup possible", async () => {
  createStore();
  const before = (await invokeIpcWithEvent("secrets:backup-readiness", fromMainFrame())) as {
    readiness: { ready: boolean; needsPassphrase: boolean };
  };
  assert.strictEqual(before.readiness.ready, false);
  assert.strictEqual(before.readiness.needsPassphrase, true);

  const set = (await invokeIpcWithEvent(
    "secrets:set-passphrase",
    fromMainFrame(),
    "a good long passphrase",
  )) as { ok: boolean; state: { hasPassphrase: boolean } };
  assert.strictEqual(set.ok, true);
  assert.strictEqual(set.state.hasPassphrase, true);
});

check("the backup is written here, and its bytes never go back to the caller", async () => {
  createStore();
  put("wallet:evm", "wallet-key", "the seed words", { revealable: true });
  await invokeIpcWithEvent("secrets:set-passphrase", fromMainFrame(), "a good long passphrase");

  const target = path.join(scratch, "backup.json");
  setSaveDialogResult({ canceled: false, filePath: target });
  const result = (await invokeIpcWithEvent("secrets:export", fromMainFrame())) as {
    ok: boolean;
    path?: string;
    entries?: number;
    contents?: string;
  };
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.path, target);
  assert.strictEqual(result.entries, 1);
  assert.ok(!("contents" in result), "the file's bytes are not handed back");

  const written = fs.readFileSync(target, "utf8");
  assert.ok(!written.includes("the seed words"), "and the file holds no plaintext");
  assert.strictEqual(fs.statSync(target).mode & 0o777, 0o600);
});

check("a cancelled save writes nothing and says it was cancelled", async () => {
  createStore();
  await invokeIpcWithEvent("secrets:set-passphrase", fromMainFrame(), "a good long passphrase");
  const result = (await invokeIpcWithEvent("secrets:export", fromMainFrame())) as {
    ok: boolean;
    cancelled?: boolean;
  };
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.cancelled, true);
  assert.deepStrictEqual(fs.readdirSync(scratch), []);
});

check("an export is refused outright while there is no passphrase", async () => {
  createStore();
  setSaveDialogResult({ canceled: false, filePath: path.join(scratch, "backup.json") });
  const result = (await invokeIpcWithEvent("secrets:export", fromMainFrame())) as {
    ok: boolean;
    reason?: string;
  };
  assert.strictEqual(result.ok, false);
  assert.ok(result.reason!.includes("passphrase"));
  assert.deepStrictEqual(fs.readdirSync(scratch), [], "no file was offered or written");
});

// ── reveal ──────────────────────────────────────────────────────────────────

check("a reveal asks again and a cancel returns nothing", async () => {
  createStore();
  put("wallet:evm", "wallet-key", "the seed words", { revealable: true });

  // The stub's default answer is the cancel button, which is the point.
  const cancelled = (await invokeIpcWithEvent("secrets:reveal", fromMainFrame(), "wallet:evm")) as {
    ok: boolean;
    cancelled?: boolean;
    value?: string;
  };
  assert.strictEqual(cancelled.ok, false);
  assert.strictEqual(cancelled.cancelled, true);
  assert.ok(!cancelled.value);

  setMessageBoxResponse(0);
  const shown = (await invokeIpcWithEvent("secrets:reveal", fromMainFrame(), "wallet:evm")) as {
    ok: boolean;
    value?: string;
  };
  assert.strictEqual(shown.value, "the seed words");
});

check("agreeing to the dialog does not reveal something that is not revealable", async () => {
  // A wallet key is the one kind that can be generated rather than typed, so
  // it is shown only when whoever wrote it said it could be.
  createStore();
  put("wallet:generated", "wallet-key", "seed", { revealable: false });
  setMessageBoxResponse(0);
  const result = (await invokeIpcWithEvent("secrets:reveal", fromMainFrame(), "wallet:generated")) as {
    ok: boolean;
    value?: string;
  };
  assert.strictEqual(result.ok, false, "the dialog is not what decides it");
  assert.ok(!result.value);
});

check("a key the user typed in comes back once they agree to the dialog", async () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  setMessageBoxResponse(0);
  const result = (await invokeIpcWithEvent("secrets:reveal", fromMainFrame(), "agent:a1:apiKey")) as {
    ok: boolean;
    value?: string;
  };
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.value, "sk-value");
});

check("a locked store reveals nothing even with the dialog agreed", async () => {
  createStore();
  put("wallet:evm", "wallet-key", "the seed words", { revealable: true });
  lock();
  setMessageBoxResponse(0);
  const result = (await invokeIpcWithEvent("secrets:reveal", fromMainFrame(), "wallet:evm")) as {
    ok: boolean;
  };
  assert.strictEqual(result.ok, false);
});

check("asking for the state does not lock the store", async () => {
  // It did, for about ten minutes: `needsPassphrase` was computed through
  // `initCredentialStore()`, which locks on its way past by design, so every
  // state read from the renderer would have shut the store it was reporting on.
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");

  for (let i = 0; i < 3; i += 1) {
    const result = (await invokeIpcWithEvent("secrets:state", fromMainFrame())) as {
      state: { status: string };
    };
    assert.strictEqual(result.state.status, "unlocked", `locked itself on read ${i + 1}`);
  }
});

check("a machine that can protect a store is not told it needs a passphrase", async () => {
  createStore();
  const result = (await invokeIpcWithEvent("secrets:state", fromMainFrame())) as {
    state: { needsPassphrase: boolean };
  };
  assert.strictEqual(result.state.needsPassphrase, false);
});

check("creating a store refuses a passphrase too short to be one", async () => {
  safeStorage.getSelectedStorageBackend = () => "basic_text";
  const result = (await invokeIpcWithEvent("secrets:create", fromMainFrame(), "short")) as {
    ok: boolean;
    reason?: string;
  };
  assert.strictEqual(result.ok, false);
  assert.ok(result.reason!.includes("8 characters"));
});

check("unlocking migrates whatever arrived since the store was made", async () => {
  // Found by review 2026-12-02. A store whose only wrap is a passphrase is
  // never unlocked at startup — nothing has the passphrase then — so the
  // startup migration ran once at creation and never again. An agent added
  // afterwards kept its API key in the plain config file for ever, on exactly
  // the machines that had just been asked to protect their keys.
  createStore("a good long passphrase");
  lock();

  // An agent added while the store was shut, written the way the app writes.
  const agentsPath = path.join(app.getPath("userData"), "ai-agents.json");
  fs.writeFileSync(agentsPath, JSON.stringify([{ id: "later", name: "Added later", apiKey: "sk-later" }]));
  writeAgents(readAgentsStored());

  const opened = (await invokeIpcWithEvent(
    "secrets:unlock",
    fromMainFrame(),
    "a good long passphrase",
  )) as { ok: boolean; state: { status: string; entries: string[] } };
  assert.strictEqual(opened.ok, true);
  assert.ok(
    opened.state.entries.includes("agent:later:apiKey"),
    `the later key is still outside the store: ${JSON.stringify(opened.state.entries)}`,
  );

  const onDisk = JSON.parse(fs.readFileSync(agentsPath, "utf8")) as Record<string, unknown>[];
  assert.ok(
    String(onDisk.find((a) => a.id === "later")!.apiKey).startsWith("sec:v1:"),
    "and the config file still holds the value rather than a reference",
  );
});

check("creating a store does not overwrite one that is already there", async () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  const result = (await invokeIpcWithEvent(
    "secrets:create",
    fromMainFrame(),
    "a good long passphrase",
  )) as { ok: boolean; reason?: string };
  assert.strictEqual(result.ok, false, "a second store would strand the first one's entries");
  assert.ok(result.reason!.includes("already exists"));
});

(async () => {
  for (const { name, fn } of pending) {
    try {
      reset();
      await fn();
      passed += 1;
      console.log(`  ok  ${name}`);
    } catch (error) {
      console.error(`  FAIL ${name}`);
      console.error(`       ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n${passed} checks passed`);
})();
