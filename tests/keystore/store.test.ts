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
  hasPassphraseWrap,
  initCredentialStore,
  isExposed,
  isRevealable,
  listEntryIds,
  lock,
  put,
  putIfAbsent,
  remove,
  removeWrap,
  resetCredentialStoreForTest,
  rewrapExposed,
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

check("the kinds the user typed in are revealable, and a wallet key still needs its flag", () => {
  // Widened 2026-12-02: an API key and an MCP secret are things the user
  // entered and could once read back from a file, so hiding them for ever is
  // the store taking something away. A wallet key is the one kind that can be
  // GENERATED rather than typed, so it keeps the explicit flag.
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "v");
  put("mcp:s1:apiKey", "mcp-secret", "v");
  put("wallet:evm", "wallet-key", "seed");
  put("wallet:other", "wallet-key", "seed", { revealable: true });

  assert.strictEqual(isRevealable("agent:a1:apiKey"), true);
  assert.strictEqual(isRevealable("mcp:s1:apiKey"), true);
  assert.strictEqual(isRevealable("wallet:evm"), false, "a wallet key without the flag stays hidden");
  assert.strictEqual(isRevealable("wallet:other"), true);
  assert.strictEqual(isRevealable("nothing:here"), false, "and an id with no entry is not revealable");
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

// ── found by review: the ways a store could be lost ─────────────────────────

check("a store that cannot be opened here is read-only, including to remove", () => {
  createStore();
  put("wallet:evm", "wallet-key", "the only copy", { revealable: true });
  const before = raw();
  resetCredentialStoreForTest();
  resetSafeStorage();
  safeStorage.decryptString = () => {
    throw new Error("that keychain is on the other machine");
  };
  initCredentialStore();

  assert.strictEqual(remove("wallet:evm").ok, false, "deleting out of a store nothing can read");
  assert.strictEqual(raw(), before, "the file is byte-identical");
});

check("a store that appeared on disk is not overwritten by creating one", () => {
  assert.strictEqual(initCredentialStore(), "absent");
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  const restored = raw();
  resetCredentialStoreForTest();

  assert.strictEqual(createStore().ok, false, "it did not look only at memory");
  assert.strictEqual(raw(), restored, "the restored file is untouched");
});

check("rotating without the passphrase is refused, and with it keeps the way back in", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  addPassphraseWrap("a good long passphrase");

  assert.strictEqual(rotateDataKey().ok, false, "that would discard the backup silently");
  assert.strictEqual(hasPassphraseWrap(), true);

  assert.strictEqual(rotateDataKey("a good long passphrase").ok, true);
  assert.strictEqual(hasPassphraseWrap(), true);
  resetCredentialStoreForTest();
  resetSafeStorage();
  safeStorage.decryptString = () => {
    throw new Error("no keychain here");
  };
  initCredentialStore();
  assert.strictEqual(unlock("a good long passphrase"), "unlocked", "and it still opens");
});

check("removing the last wrap that works here is refused", () => {
  createStore();
  addPassphraseWrap("a good long passphrase");
  resetCredentialStoreForTest();
  resetSafeStorage();
  safeStorage.decryptString = () => {
    throw new Error("this keychain cannot undo that wrap");
  };
  initCredentialStore();
  unlock("a good long passphrase");

  // Two wraps remain by count; only one of them opens anything here.
  assert.strictEqual(removeWrap("passphrase").ok, false);
  assert.strictEqual(hasPassphraseWrap(), true);
});

check("rotating is refused while an entry cannot be read", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  const onDisk = parsed();
  onDisk.entries["agent:a1:apiKey"].ct = Buffer.from("rubbish").toString("base64");
  fs.writeFileSync(storePath, JSON.stringify(onDisk));
  resetCredentialStoreForTest();
  initCredentialStore();
  unlock();

  const result = rotateDataKey();
  assert.strictEqual(result.ok, false, "rotation would make it permanently unreadable");
  assert.ok(!result.ok && result.reason.includes("agent:a1:apiKey"), "and says which");
});

check("a weak wrap can be replaced, which is the only way out of one", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  const onDisk = parsed();
  onDisk.wraps[0].backend = "basic_text";
  fs.writeFileSync(storePath, JSON.stringify(onDisk));
  resetCredentialStoreForTest();
  useWeakBackend();
  initCredentialStore();

  assert.strictEqual(isExposed(), true);
  assert.strictEqual(status(), "unopenable", "the ordinary path refuses it");
  assert.strictEqual(rewrapExposed("a good long passphrase").ok, true);
  assert.strictEqual(isExposed(), false, "and it is no longer under a public key");
  assert.deepStrictEqual(get("agent:a1:apiKey"), { ok: true, value: "sk-value" }, "with nothing lost");
});

check("a weak wrap beside a good one still counts as exposed", () => {
  createStore();
  addPassphraseWrap("a good long passphrase");
  const onDisk = parsed();
  onDisk.wraps.find((w: { method: string }) => w.method === "os-keychain").backend = "basic_text";
  fs.writeFileSync(storePath, JSON.stringify(onDisk));
  resetCredentialStoreForTest();
  initCredentialStore();
  // The data key is still sitting in the file under a fixed public key.
  assert.strictEqual(isExposed(), true);
});

check("a file from a later version is left alone, not rewritten as this one", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  const onDisk = parsed();
  onDisk.schemaVersion = 2;
  onDisk.retiredWraps = ["something this build knows nothing about"];
  const future = JSON.stringify(onDisk);
  fs.writeFileSync(storePath, future);

  resetCredentialStoreForTest();
  assert.strictEqual(initCredentialStore(), "unopenable");
  assert.strictEqual(put("agent:a2:apiKey", "agent-api-key", "v").ok, false);
  assert.strictEqual(raw(), future, "including the field this build would have dropped");
});

check("a wrap this build does not understand does not hide the one it does", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  addPassphraseWrap("a good long passphrase");
  const onDisk = parsed();
  onDisk.wraps = [{ method: "hardware-token", slot: 3 }, null, ...onDisk.wraps];
  fs.writeFileSync(storePath, JSON.stringify(onDisk));

  resetCredentialStoreForTest();
  resetSafeStorage();
  safeStorage.decryptString = () => {
    throw new Error("no keychain here");
  };
  initCredentialStore();
  assert.doesNotThrow(() => unlock("a good long passphrase"));
  assert.deepStrictEqual(get("agent:a1:apiKey"), { ok: true, value: "sk-value" });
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
