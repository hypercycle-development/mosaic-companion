/**
 * The credential store. Run with:
 *
 *   npx esbuild tests/keystore/store.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/keystore.test.cjs && node dist/keystore.test.cjs
 *
 * Three properties carry this file. **Nothing is ever written in the clear** —
 * there is a check that reads the raw bytes and looks for the secret. **An
 * edited file cannot relabel an entry**, because the tag binds the id and the
 * kind, which is what stops an API key becoming a revealable wallet key.
 * And **a file that cannot be read is never overwritten**, because it may hold
 * the only copy of something.
 *
 * The passphrase cases are deliberately few: the derivation is a second and
 * 128 MB by design, and that is the point of it.
 */

import assert from "assert";
import fs from "fs";
import path from "path";
import {
  userDataDir,
  resetUserData,
  resetSafeStorage,
  safeStorage,
  enableStubRoundTrip,
} from "../stubs/electron";
import {
  addPassphraseWrap,
  createStore,
  entryStatus,
  get,
  initCredentialStore,
  isExposed,
  isRevealable,
  listEntryIds,
  lock,
  put,
  putIfAbsent,
  remove,
  resetCredentialStoreForTest,
  rotateDataKey,
  status,
  unlock,
  unopenableReason,
} from "../../electron/keystore/store";

let passed = 0;
const pending: { name: string; fn: () => void }[] = [];
const check = (name: string, fn: () => void) => pending.push({ name, fn });

const storePath = path.join(userDataDir, "secrets.enc.json");

function reset(): void {
  resetUserData();
  resetSafeStorage();
  enableStubRoundTrip();
  resetCredentialStoreForTest();
  initCredentialStore();
}

/** A machine whose keyring is not one. */
function useWeakBackend(): void {
  safeStorage.getSelectedStorageBackend = () => "basic_text";
}

/** A machine with no keychain at all. */
function useNoKeychain(): void {
  safeStorage.isEncryptionAvailable = () => false;
}

const raw = () => fs.readFileSync(storePath, "utf8");
const parsed = () => JSON.parse(raw());

console.log("\ncredential store");

// ── the ordinary path ───────────────────────────────────────────────────────

check("a store is created, written tightly, and holds a secret", () => {
  assert.strictEqual(status(), "absent");
  assert.deepStrictEqual(createStore(), { ok: true });
  assert.strictEqual(status(), "unlocked");
  assert.strictEqual(fs.statSync(storePath).mode & 0o777, 0o600);

  assert.deepStrictEqual(put("agent:a1:apiKey", "agent-api-key", "sk-secret-value"), { ok: true });
  assert.deepStrictEqual(get("agent:a1:apiKey"), { ok: true, value: "sk-secret-value" });
});

check("the secret is nowhere in the file", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-the-actual-secret");
  const bytes = raw();
  assert.ok(!bytes.includes("sk-the-actual-secret"), "plaintext reached the file");
  assert.ok(!bytes.includes("sk-the-actual"), "nor a fragment of it");
  assert.ok(bytes.includes("agent:a1:apiKey"), "the id is readable, which is the known trade");
});

check("a locked store answers locked, and refuses a write", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "value");
  lock();
  assert.strictEqual(status(), "locked");
  assert.deepStrictEqual(get("agent:a1:apiKey"), { ok: false, reason: "locked" });
  assert.strictEqual(put("agent:a2:apiKey", "agent-api-key", "v").ok, false);
  assert.strictEqual(entryStatus("agent:a1:apiKey"), "locked");

  assert.strictEqual(unlock(), "unlocked", "the keychain wrap opens it again silently");
  assert.deepStrictEqual(get("agent:a1:apiKey"), { ok: true, value: "value" });
});

check("a secret survives a restart", () => {
  createStore();
  put("mcp:weather:env", "mcp-secret", '{"TOKEN":"abc"}');
  resetCredentialStoreForTest();
  assert.strictEqual(initCredentialStore(), "locked");
  assert.strictEqual(unlock(), "unlocked");
  assert.deepStrictEqual(get("mcp:weather:env"), { ok: true, value: '{"TOKEN":"abc"}' });
});

check("absent, present, remove, and never overwriting by accident", () => {
  createStore();
  assert.deepStrictEqual(get("nothing"), { ok: false, reason: "absent" });
  assert.strictEqual(entryStatus("nothing"), "absent");

  put("wallet:evm", "wallet-key", "seed-one", { revealable: true });
  assert.strictEqual(entryStatus("wallet:evm"), "present");
  assert.strictEqual(isRevealable("wallet:evm"), true);
  assert.strictEqual(putIfAbsent("wallet:evm", "wallet-key", "seed-two").ok, false);
  assert.deepStrictEqual(get("wallet:evm"), { ok: true, value: "seed-one" }, "not overwritten");

  assert.deepStrictEqual(listEntryIds(), ["wallet:evm"]);
  assert.strictEqual(remove("wallet:evm").ok, true);
  assert.deepStrictEqual(get("wallet:evm"), { ok: false, reason: "absent" });
  assert.strictEqual(remove("wallet:evm").ok, false, "removing twice is not a success");
});

check("an api key is not revealable however it was written", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "v", { revealable: true });
  assert.strictEqual(isRevealable("agent:a1:apiKey"), false, "only a wallet key can be revealed");
});

// ── an edited file ──────────────────────────────────────────────────────────

check("relabelling an entry's kind makes it unreadable, not a wallet key", () => {
  // The tag binds the id and the kind, so an editor cannot promote an API key
  // into something revealable.
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  const onDisk = parsed();
  onDisk.entries["agent:a1:apiKey"].kind = "wallet-key";
  onDisk.entries["agent:a1:apiKey"].revealable = true;
  fs.writeFileSync(storePath, JSON.stringify(onDisk));

  resetCredentialStoreForTest();
  initCredentialStore();
  unlock();
  assert.deepStrictEqual(get("agent:a1:apiKey"), { ok: false, reason: "corrupt" });
  assert.strictEqual(entryStatus("agent:a1:apiKey"), "corrupt");
});

check("moving an entry to another id makes it unreadable", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  const onDisk = parsed();
  onDisk.entries["agent:a2:apiKey"] = onDisk.entries["agent:a1:apiKey"];
  fs.writeFileSync(storePath, JSON.stringify(onDisk));

  resetCredentialStoreForTest();
  initCredentialStore();
  unlock();
  assert.deepStrictEqual(get("agent:a2:apiKey"), { ok: false, reason: "corrupt" });
  assert.deepStrictEqual(get("agent:a1:apiKey"), { ok: true, value: "sk-value" }, "the original still reads");
});

check("a corrupt entry is kept and reported, never replaced by a write", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  const onDisk = parsed();
  onDisk.entries["agent:a1:apiKey"].ct = Buffer.from("rubbish").toString("base64");
  fs.writeFileSync(storePath, JSON.stringify(onDisk));
  resetCredentialStoreForTest();
  initCredentialStore();
  unlock();

  assert.strictEqual(entryStatus("agent:a1:apiKey"), "corrupt");
  // It can be replaced deliberately, which is the point of `remove` existing.
  assert.strictEqual(remove("agent:a1:apiKey").ok, true);
  assert.strictEqual(put("agent:a1:apiKey", "agent-api-key", "fresh").ok, true);
  assert.deepStrictEqual(get("agent:a1:apiKey"), { ok: true, value: "fresh" });
});

check("a file that will not parse is never overwritten", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  fs.writeFileSync(storePath, "{ not json at all");

  resetCredentialStoreForTest();
  assert.strictEqual(initCredentialStore(), "unopenable");
  assert.strictEqual(put("agent:a2:apiKey", "agent-api-key", "v").ok, false);
  assert.strictEqual(createStore().ok, false, "nor does a new store replace it");
  assert.strictEqual(raw(), "{ not json at all", "the file is exactly as it was");
});

// ── machines without a keychain ─────────────────────────────────────────────

check("no keychain and no passphrase means no store at all", () => {
  useNoKeychain();
  const result = createStore();
  assert.strictEqual(result.ok, false);
  assert.ok(!result.ok && result.reason.includes("passphrase"));
  assert.strictEqual(fs.existsSync(storePath), false, "nothing weak was written instead");
});

check("a passphrase store opens with the passphrase and not without", () => {
  useNoKeychain();
  assert.deepStrictEqual(createStore("correct horse"), { ok: true });
  put("agent:a1:apiKey", "agent-api-key", "sk-value");

  resetCredentialStoreForTest();
  initCredentialStore();
  assert.strictEqual(status(), "locked");
  assert.strictEqual(unlock(), "locked", "no passphrase, no entry");
  assert.strictEqual(unlock("wrong one"), "locked", "and the tag catches a wrong one");
  assert.strictEqual(unlock("correct horse"), "unlocked");
  assert.deepStrictEqual(get("agent:a1:apiKey"), { ok: true, value: "sk-value" });
});

check("a keychain-only store cannot be opened on another machine", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  // The new machine: a keychain, but not the one that wrapped this key.
  resetCredentialStoreForTest();
  resetSafeStorage();
  safeStorage.decryptString = () => {
    throw new Error("not this machine's keychain");
  };
  assert.strictEqual(initCredentialStore(), "locked");
  assert.strictEqual(unlock(), "locked");
  assert.strictEqual(fs.existsSync(storePath), true, "and the file is left alone");
});

check("a restored store with no passphrase wrap says what it needs", () => {
  createStore();
  resetCredentialStoreForTest();
  useNoKeychain();
  assert.strictEqual(initCredentialStore(), "unopenable");
  const reason = unopenableReason();
  assert.ok(reason);
  assert.deepStrictEqual(reason!.methods, ["os-keychain"]);
  assert.strictEqual(reason!.needsPassphrase, true);
});

// ── a keyring that is not one ───────────────────────────────────────────────

check("a weak backend is never written as a wrap", () => {
  useWeakBackend();
  assert.strictEqual(createStore().ok, false, "with no passphrase there is nothing to write");
  assert.deepStrictEqual(createStore("a passphrase"), { ok: true });
  assert.deepStrictEqual(parsed().wraps.map((w: { method: string }) => w.method), ["passphrase"]);
  assert.strictEqual(isExposed(), false);
});

check("a store found under a weak wrap is exposed, and refuses a wallet key", () => {
  // Written by an earlier version, or by a machine whose keyring has gone.
  createStore();
  const onDisk = parsed();
  onDisk.wraps[0].backend = "basic_text";
  fs.writeFileSync(storePath, JSON.stringify(onDisk));
  resetCredentialStoreForTest();
  useWeakBackend();
  initCredentialStore();

  assert.strictEqual(isExposed(), true);
  assert.strictEqual(status(), "unopenable", "a weak wrap is not trusted to open it either");
});

check("once a passphrase is set, a wallet key is accepted", () => {
  useWeakBackend();
  createStore("a passphrase");
  assert.strictEqual(isExposed(), false);
  assert.strictEqual(put("wallet:evm", "wallet-key", "seed", { revealable: true }).ok, true);
  assert.deepStrictEqual(get("wallet:evm"), { ok: true, value: "seed" });
});

// ── wraps and rotation ──────────────────────────────────────────────────────

check("a passphrase wrap is the second way in, and the last way in cannot go", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  assert.strictEqual(addPassphraseWrap("export me").ok, true);
  assert.strictEqual(parsed().wraps.length, 2);

  resetCredentialStoreForTest();
  resetSafeStorage();
  safeStorage.decryptString = () => {
    throw new Error("different machine");
  };
  initCredentialStore();
  assert.strictEqual(unlock("export me"), "unlocked", "the passphrase is the way in");
  assert.deepStrictEqual(get("agent:a1:apiKey"), { ok: true, value: "sk-value" });
});

check("rotation re-seals everything and the secrets still read", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-one");
  put("mcp:w:env", "mcp-secret", "two");
  const before = parsed().entries["agent:a1:apiKey"].ct;

  assert.strictEqual(rotateDataKey().ok, true);
  assert.notStrictEqual(parsed().entries["agent:a1:apiKey"].ct, before, "re-sealed under a new key");
  assert.deepStrictEqual(get("agent:a1:apiKey"), { ok: true, value: "sk-one" });
  assert.deepStrictEqual(get("mcp:w:env"), { ok: true, value: "two" });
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
