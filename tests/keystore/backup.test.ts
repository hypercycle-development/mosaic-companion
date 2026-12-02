/**
 * Getting a secret off the machine, and back. Run with:
 *
 *   npx esbuild tests/keystore/backup.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/backup.test.cjs && node dist/backup.test.cjs
 *
 * The property this file exists for: **a backup that cannot be opened
 * elsewhere must never be offered as one.** A store wrapped only by this
 * machine's keychain produces a file that looks like a backup, restores
 * nowhere, and is discovered to be useless at exactly the moment it is needed.
 */

import assert from "assert";
import { resetUserData, resetSafeStorage, safeStorage, enableStubRoundTrip } from "../stubs/electron";
import {
  createStore,
  initCredentialStore,
  lock,
  put,
  resetCredentialStoreForTest,
  unlock,
} from "../../electron/keystore/store";
import {
  backupContents,
  backupReadiness,
  exportPortable,
  inspectPortable,
  reveal,
  setBackupPassphrase,
} from "../../electron/keystore/backup";

let passed = 0;
const pending: { name: string; fn: () => void }[] = [];
const check = (name: string, fn: () => void) => pending.push({ name, fn });

function reset(): void {
  resetUserData();
  resetSafeStorage();
  enableStubRoundTrip();
  resetCredentialStoreForTest();
  initCredentialStore();
}

console.log("\nbackup and reveal");

// ── reveal ──────────────────────────────────────────────────────────────────

check("a wallet key marked revealable can be shown", () => {
  createStore();
  put("wallet:evm", "wallet-key", "seed words here", { revealable: true });
  assert.deepStrictEqual(reveal("wallet:evm"), { ok: true, value: "seed words here" });
});

check("a key the user typed in can be shown back to them", () => {
  // Widened 2026-12-02. The migration moved these out of files the user could
  // read, so refusing for ever would be the store taking something away.
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  put("mcp:s1:env", "mcp-secret", "TOKEN=abc");
  assert.deepStrictEqual(reveal("agent:a1:apiKey"), { ok: true, value: "sk-value" });
  assert.deepStrictEqual(reveal("mcp:s1:env"), { ok: true, value: "TOKEN=abc" });
});

check("what cannot be shown refuses identically, whatever the reason", () => {
  createStore();
  put("wallet:other", "wallet-key", "seed", { revealable: false });

  const refusals = new Set<string>();
  for (const id of ["wallet:other", "nothing-at-all"]) {
    const result = reveal(id);
    assert.strictEqual(result.ok, false, `${id} was revealed`);
    refusals.add((result as { reason: string }).reason);
  }
  // A caller probing ids must not learn which exist from the wording.
  assert.strictEqual(refusals.size, 1, `refusals differ: ${[...refusals].join(" | ")}`);
});

check("a locked store reveals nothing", () => {
  createStore();
  put("wallet:evm", "wallet-key", "seed", { revealable: true });
  lock();
  assert.strictEqual(reveal("wallet:evm").ok, false);
});

// ── readiness ───────────────────────────────────────────────────────────────

check("a keychain-only store is not ready, and says a passphrase is what is missing", () => {
  createStore();
  const readiness = backupReadiness();
  assert.strictEqual(readiness.ready, false);
  assert.strictEqual(readiness.needsPassphrase, true);
  assert.strictEqual(exportPortable().ok, false, "and nothing is produced");
});

check("setting a passphrase makes it ready", () => {
  createStore();
  assert.deepStrictEqual(setBackupPassphrase("a good long passphrase"), { ok: true });
  assert.strictEqual(backupReadiness().ready, true);
});

check("a short passphrase is refused and changes nothing", () => {
  createStore();
  assert.strictEqual(setBackupPassphrase("short").ok, false);
  assert.strictEqual(backupReadiness().ready, false);
});

check("a locked store cannot have a passphrase set on it", () => {
  createStore();
  lock();
  assert.strictEqual(setBackupPassphrase("a good long passphrase").ok, false);
});

// ── export and inspect ──────────────────────────────────────────────────────

check("an export carries the entries and opens with the passphrase", () => {
  createStore();
  put("wallet:evm", "wallet-key", "seed words", { revealable: true });
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  setBackupPassphrase("a good long passphrase");

  const exported = exportPortable();
  assert.strictEqual(exported.ok, true);
  const contents = (exported as { contents: string }).contents;
  assert.strictEqual((exported as { entries: number }).entries, 2);

  const summary = inspectPortable(contents, "a good long passphrase");
  assert.strictEqual(summary.ok, true);
  assert.deepStrictEqual(summary.ids!.sort(), ["agent:a1:apiKey", "wallet:evm"]);
  assert.ok(summary.exportedAt);
});

check("the export carries no plaintext and no machine-bound wrap", () => {
  createStore();
  put("wallet:evm", "wallet-key", "the actual seed words", { revealable: true });
  setBackupPassphrase("a good long passphrase");
  const contents = (exportPortable() as { contents: string }).contents;

  assert.ok(!contents.includes("the actual seed words"), "plaintext reached the backup");
  const wraps = JSON.parse(contents).wraps as { method: string }[];
  assert.deepStrictEqual(wraps.map((w) => w.method), ["passphrase"], "the keychain wrap is dropped");
});

check("the wrong passphrase does not open a backup", () => {
  createStore();
  put("wallet:evm", "wallet-key", "seed", { revealable: true });
  setBackupPassphrase("a good long passphrase");
  const contents = (exportPortable() as { contents: string }).contents;
  const summary = inspectPortable(contents, "not the passphrase");
  assert.strictEqual(summary.ok, false);
  assert.ok(!summary.ids, "and says nothing about what is inside");
});

check("rubbish, and a backup with no passphrase wrap, are both refused clearly", () => {
  createStore();
  assert.strictEqual(inspectPortable("not json", "whatever").ok, false);
  assert.strictEqual(inspectPortable(JSON.stringify({ wraps: [], entries: {} }), "whatever").ok, false);
  // schemaVersion included, or the version check answers first and this stops
  // testing the thing it is named for.
  const onlyKeychain = JSON.stringify({ schemaVersion: 1, wraps: [{ method: "os-keychain" }], entries: {} });
  const summary = inspectPortable(onlyKeychain, "whatever");
  assert.strictEqual(summary.ok, false);
  assert.ok(summary.reason!.includes("passphrase"));
});

check("a backup opens after the machine that made it is gone", () => {
  // The whole point: the keychain that wrapped the original is unavailable.
  createStore();
  put("wallet:evm", "wallet-key", "seed words", { revealable: true });
  setBackupPassphrase("a good long passphrase");
  const contents = (exportPortable() as { contents: string }).contents;

  resetCredentialStoreForTest();
  resetSafeStorage();
  safeStorage.decryptString = () => {
    throw new Error("that keychain is on the old machine");
  };
  assert.strictEqual(inspectPortable(contents, "a good long passphrase").ok, true);
});

check("a backup from a different version is refused rather than half-read", () => {
  createStore();
  put("wallet:evm", "wallet-key", "seed", { revealable: true });
  setBackupPassphrase("a good long passphrase");
  const contents = JSON.parse((exportPortable() as { contents: string }).contents);
  contents.schemaVersion = 2;
  const summary = inspectPortable(JSON.stringify(contents), "a good long passphrase");
  assert.strictEqual(summary.ok, false);
  assert.ok(summary.reason!.includes("different version"));
});

check("an entry that would not restore is named, not listed as good", () => {
  // Finding out at restore time is finding out too late, so every entry is
  // opened here rather than counted.
  createStore();
  put("wallet:evm", "wallet-key", "seed", { revealable: true });
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  setBackupPassphrase("a good long passphrase");
  const contents = JSON.parse((exportPortable() as { contents: string }).contents);
  contents.entries["agent:a1:apiKey"].tag = Buffer.alloc(16).toString("base64");

  const summary = inspectPortable(JSON.stringify(contents), "a good long passphrase");
  assert.strictEqual(summary.ok, true, "the backup still opens");
  assert.deepStrictEqual(summary.ids, ["wallet:evm"], "but only what would really come back");
  assert.deepStrictEqual(summary.unreadable, ["agent:a1:apiKey"]);
});

check("what a backup would contain can be listed before making one", () => {
  createStore();
  put("wallet:evm", "wallet-key", "seed", { revealable: true });
  put("agent:a1:apiKey", "agent-api-key", "sk");
  assert.deepStrictEqual(backupContents().sort(), ["agent:a1:apiKey", "wallet:evm"]);
});

check("a passphrase set on one machine still opens the store on this one", () => {
  // The wrap is the way back in, not only the way out.
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  setBackupPassphrase("a good long passphrase");
  resetCredentialStoreForTest();
  resetSafeStorage();
  safeStorage.decryptString = () => {
    throw new Error("no keychain here");
  };
  initCredentialStore();
  assert.strictEqual(unlock("a good long passphrase"), "unlocked");
});

for (const { name, fn } of pending) {
  try {
    reset();
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    console.error(`       ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

console.log(`\n${passed} checks passed`);
