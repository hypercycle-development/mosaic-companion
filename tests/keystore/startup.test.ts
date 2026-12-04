/**
 * What the key store does at launch. Run with:
 *
 *   npx esbuild tests/keystore/startup.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/keystore-startup.test.cjs && node dist/keystore-startup.test.cjs
 *
 * The rule being tested: **launch never prompts and never creates a store it
 * cannot protect on its own.** A store that would need a passphrase is left for
 * a moment that can explain itself; a profile with nothing to move is left
 * entirely alone.
 */

import assert from "assert";
import fs from "fs";
import path from "path";
import { userDataDir, resetUserData, resetSafeStorage, safeStorage, enableStubRoundTrip } from "../stubs/electron";
import { createStore, lock, put, resetCredentialStoreForTest, status } from "../../electron/keystore/store";
import { isStoreReference } from "../../electron/keystore/reference";
import { startKeystore } from "../../electron/keystore/startup";
import { readAgentsStored, writeAgents } from "../../electron/agents";

let passed = 0;
const pending: { name: string; fn: () => void }[] = [];
const check = (name: string, fn: () => void) => pending.push({ name, fn });

const storePath = path.join(userDataDir, "secrets.enc.json");
const agentsPath = path.join(userDataDir, "ai-agents.json");

function reset(): void {
  resetUserData();
  resetSafeStorage();
  enableStubRoundTrip();
  resetCredentialStoreForTest();
}

function seedAgentWithKey(): void {
  fs.writeFileSync(agentsPath, JSON.stringify([{ id: "a1", name: "One", apiKey: "sk-value" }], null, 2));
  writeAgents(readAgentsStored());
}

function storedKey(): string {
  const all = JSON.parse(fs.readFileSync(agentsPath, "utf8")) as Record<string, unknown>[];
  return all.find((a) => a.id === "a1")!.apiKey as string;
}

console.log("\nkey store at launch");

check("a profile with nothing to move is left alone", () => {
  const report = startKeystore();
  assert.strictEqual(report.status, "absent");
  assert.strictEqual(report.created, false);
  assert.strictEqual(fs.existsSync(storePath), false, "no store was created");
});

check("a key still in the old place is moved, creating the store", () => {
  seedAgentWithKey();
  const report = startKeystore();
  assert.strictEqual(report.created, true);
  assert.strictEqual(report.status, "unlocked");
  assert.strictEqual(report.migrated!.agents.moved, 1);
  assert.ok(isStoreReference(storedKey()), "the old field now points at the store");
});

check("with no keychain it creates nothing and says what is missing", () => {
  seedAgentWithKey();
  safeStorage.isEncryptionAvailable = () => false;
  const report = startKeystore();
  assert.strictEqual(report.created, false);
  assert.strictEqual(fs.existsSync(storePath), false);
  assert.ok(report.note!.includes("passphrase"), "and does not demand one at launch");
  assert.ok(!isStoreReference(storedKey()), "the key stays where it is and keeps working");
});

check("an existing store is opened silently and anything left over is moved", () => {
  createStore();
  resetCredentialStoreForTest();
  seedAgentWithKey();

  const report = startKeystore();
  assert.strictEqual(report.status, "unlocked");
  assert.strictEqual(report.created, false);
  assert.strictEqual(report.migrated!.agents.moved, 1);
});

check("a store needing a passphrase stays locked, and nothing is moved", () => {
  safeStorage.isEncryptionAvailable = () => false;
  createStore("a good long passphrase");
  resetCredentialStoreForTest();
  seedAgentWithKey();

  const report = startKeystore();
  assert.strictEqual(report.status, "locked", "launch does not ask for the passphrase");
  assert.strictEqual(report.migrated, undefined);
  assert.ok(!isStoreReference(storedKey()), "and the old key is untouched");
});

check("a second launch moves nothing and leaves the file alone", () => {
  seedAgentWithKey();
  startKeystore();
  const after = fs.readFileSync(agentsPath, "utf8");
  resetCredentialStoreForTest();

  const report = startKeystore();
  assert.strictEqual(report.migrated!.agents.moved, 0);
  assert.strictEqual(report.migrated!.agents.alreadyDone, 1);
  assert.strictEqual(fs.readFileSync(agentsPath, "utf8"), after);
});

check("a store wrapped by something that is not protection is reported exposed", () => {
  createStore();
  const onDisk = JSON.parse(fs.readFileSync(storePath, "utf8"));
  onDisk.wraps[0].backend = "basic_text";
  fs.writeFileSync(storePath, JSON.stringify(onDisk));
  resetCredentialStoreForTest();
  safeStorage.getSelectedStorageBackend = () => "basic_text";

  const report = startKeystore();
  assert.strictEqual(report.exposed, true, "so the caller can offer a passphrase");
  assert.strictEqual(report.status, "unopenable", "and it is not trusted to open the store");
});

check("an unreadable store does not stop the app starting", () => {
  fs.writeFileSync(storePath, "{ not json");
  seedAgentWithKey();
  let report;
  assert.doesNotThrow(() => {
    report = startKeystore();
  });
  assert.strictEqual(report!.status, "unopenable");
  assert.ok(!isStoreReference(storedKey()), "and nothing was moved into it");
});

check("a key already lost is not moved and does not stop the others", () => {
  seedAgentWithKey();
  safeStorage.decryptString = () => {
    throw new Error("different machine");
  };
  const report = startKeystore();
  assert.deepStrictEqual(report.migrated!.agents.unreadable, ["a1"]);
  assert.strictEqual(report.migrated!.agents.moved, 0);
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
