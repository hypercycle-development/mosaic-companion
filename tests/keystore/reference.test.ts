/**
 * References, and the readers that must not mistake one for a secret. Run:
 *
 *   npx esbuild tests/keystore/reference.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/reference.test.cjs && node dist/reference.test.cjs
 *
 * The damaging case is not a failed read, it is a successful WRITE. A reference
 * names a secret; a writer that takes it for a plaintext key will encrypt it,
 * and then the reference names nothing while the secret it pointed at stays in
 * the store with no way left to reach it. Every check here is about that.
 */

import assert from "assert";
import fs from "fs";
import path from "path";
import { userDataDir, resetUserData, resetSafeStorage, safeStorage, enableStubRoundTrip } from "../stubs/electron";
import {
  createStore,
  initCredentialStore,
  lock,
  put,
  resetCredentialStoreForTest,
  unlock,
} from "../../electron/keystore/store";
import { isStoreReference, referenceFor, resolveReference } from "../../electron/keystore/reference";
import { readAgents, readAgentsStored, writeAgents } from "../../electron/agents";

let passed = 0;
const pending: { name: string; fn: () => void }[] = [];
const check = (name: string, fn: () => void) => pending.push({ name, fn });

const agentsPath = path.join(userDataDir, "ai-agents.json");

function reset(): void {
  resetUserData();
  resetSafeStorage();
  enableStubRoundTrip();
  resetCredentialStoreForTest();
  initCredentialStore();
}

function writeAgentsFile(agents: Record<string, unknown>[]): void {
  fs.writeFileSync(agentsPath, JSON.stringify(agents, null, 2));
}

function storedAgent(id: string): Record<string, unknown> | undefined {
  const all = JSON.parse(fs.readFileSync(agentsPath, "utf8")) as Record<string, unknown>[];
  return all.find((a) => a.id === id);
}

console.log("\nkey store references");

check("a reference is recognised and resolves to its secret", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  const reference = referenceFor("agent:a1:apiKey");
  assert.ok(isStoreReference(reference));
  assert.ok(!isStoreReference("sk-value"));
  assert.ok(!isStoreReference(""));
  assert.deepStrictEqual(resolveReference(reference), { ok: true, value: "sk-value" });
});

check("a locked store is reported as locked, not as missing", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  lock();
  assert.deepStrictEqual(resolveReference(referenceFor("agent:a1:apiKey")), { ok: false, reason: "locked" });
});

check("an agent whose key is a reference reads through to the secret", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-live-value");
  writeAgentsFile([{ id: "a1", name: "One", apiKey: referenceFor("agent:a1:apiKey") }]);
  const agent = readAgents().find((a) => a.id === "a1");
  assert.strictEqual(agent!.apiKey, "sk-live-value");
  assert.ok(!agent!.apiKeyUnavailable);
});

check("a locked store leaves the agent marked locked rather than lost", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-live-value");
  lock();
  writeAgentsFile([{ id: "a1", name: "One", apiKey: referenceFor("agent:a1:apiKey") }]);
  const agent = readAgents().find((a) => a.id === "a1");
  assert.strictEqual(agent!.apiKey, "");
  assert.strictEqual(agent!.apiKeyLocked, true, "unlock to use this agent");
  assert.ok(!agent!.apiKeyUnavailable, "and not 'enter the key again'");
});

check("a reference to nothing reads as unavailable", () => {
  createStore();
  writeAgentsFile([{ id: "a1", name: "One", apiKey: referenceFor("agent:gone:apiKey") }]);
  const agent = readAgents().find((a) => a.id === "a1");
  assert.strictEqual(agent!.apiKey, "");
  assert.strictEqual(agent!.apiKeyUnavailable, true);
});

// ── the writes that would destroy it ────────────────────────────────────────

check("writing agents back leaves a reference exactly as it was", () => {
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  const reference = referenceFor("agent:a1:apiKey");
  writeAgentsFile([{ id: "a1", name: "One", apiKey: reference }]);

  writeAgents(readAgentsStored());
  assert.strictEqual(storedAgent("a1")!.apiKey, reference, "not encrypted into a blob");

  // And it still resolves afterwards, which is the point of the check above.
  assert.strictEqual(readAgents().find((a) => a.id === "a1")!.apiKey, "sk-value");
});

check("reading does not rewrite the file just because a reference is not a key", () => {
  // The plaintext-migration pass looks for keys that are neither empty nor
  // encrypted. A reference is both of those things and must not trigger it.
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  writeAgentsFile([{ id: "a1", name: "One", apiKey: referenceFor("agent:a1:apiKey") }]);
  // Settle the file first: the first read merges the built-in agents in and
  // rewrites for that reason, which is not the thing under test.
  readAgentsStored();
  const before = fs.readFileSync(agentsPath, "utf8");
  readAgentsStored();
  readAgents();
  assert.strictEqual(fs.readFileSync(agentsPath, "utf8"), before, "the file was rewritten");
});

check("a round trip through the renderer's shape does not strip the key", () => {
  // The flags the reader adds are transient and must not reach the file.
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  lock();
  writeAgentsFile([{ id: "a1", name: "One", apiKey: referenceFor("agent:a1:apiKey") }]);
  const agents = readAgents();
  assert.strictEqual(agents[0].apiKeyLocked, true);
  writeAgents(agents);
  const onDisk = storedAgent("a1")!;
  assert.ok(!("apiKeyLocked" in onDisk), "the transient flag is stripped");
  assert.ok(!("apiKeyUnavailable" in onDisk));
  assert.strictEqual(onDisk.apiKey, "", "an emptied key writes empty, as it did before");
});

check("a store this machine cannot open reads as lost, not as locked", () => {
  // Locked means the user can get it back by unlocking. On a machine whose
  // keychain cannot undo the wrap there is nothing to unlock with, and telling
  // them "locked" shows an empty field with no explanation and no way forward.
  createStore();
  put("agent:a1:apiKey", "agent-api-key", "sk-value");
  writeAgentsFile([{ id: "a1", name: "One", apiKey: referenceFor("agent:a1:apiKey") }]);

  resetCredentialStoreForTest();
  resetSafeStorage();
  safeStorage.decryptString = () => {
    throw new Error("that keychain is on the other machine");
  };
  initCredentialStore();
  // What launch does: try the keychain once, silently. It is that attempt
  // failing — not the status — that distinguishes lost from merely shut.
  unlock();

  const agent = readAgents().find((a) => a.id === "a1");
  assert.strictEqual(agent!.apiKeyUnavailable, true, "so they are told to enter it again");
  assert.ok(!agent!.apiKeyLocked);
});

check("a damaged agents file is neither rewritten nor written over", () => {
  // The reader used to treat an unparseable file as empty, merge the built-in
  // agents in and save that — turning a damaged file into a lost one, with
  // every agent's name, provider and model gone. A torn write gets you here.
  fs.writeFileSync(agentsPath, "[{ not json");
  const damaged = fs.readFileSync(agentsPath, "utf8");

  readAgentsStored();
  assert.strictEqual(fs.readFileSync(agentsPath, "utf8"), damaged, "not rewritten on read");

  assert.strictEqual(writeAgents([{ id: "a1", name: "One" }]), false, "and not written over");
  assert.strictEqual(fs.readFileSync(agentsPath, "utf8"), damaged);
});

check("an ordinary key still encrypts, and an encrypted one still decrypts", () => {
  // The old path is untouched: nothing here depends on the store existing.
  writeAgentsFile([{ id: "a1", name: "One", apiKey: "sk-plain" }]);
  writeAgents(readAgentsStored());
  const onDisk = storedAgent("a1")!.apiKey as string;
  assert.notStrictEqual(onDisk, "sk-plain", "encrypted at rest");
  assert.ok(!isStoreReference(onDisk));
  assert.strictEqual(readAgents().find((a) => a.id === "a1")!.apiKey, "sk-plain");
});

check("a key that cannot be decrypted still reads as unavailable, not locked", () => {
  writeAgentsFile([{ id: "a1", name: "One", apiKey: "sk-plain" }]);
  writeAgents(readAgentsStored());
  safeStorage.decryptString = () => {
    throw new Error("different machine");
  };
  const agent = readAgents().find((a) => a.id === "a1");
  assert.strictEqual(agent!.apiKeyUnavailable, true);
  assert.ok(!agent!.apiKeyLocked);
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
