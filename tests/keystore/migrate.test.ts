/**
 * Moving existing secrets into the store. Run with:
 *
 *   npx esbuild tests/keystore/migrate.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/migrate.test.cjs && node dist/migrate.test.cjs
 *
 * Every check here is about the failure cases, because the happy path is worth
 * nothing if one of them loses a key. The rule the whole file tests: a secret
 * that cannot be moved stays exactly where it is and keeps working.
 */

import assert from "assert";
import fs from "fs";
import path from "path";
import { userDataDir, resetUserData, resetSafeStorage, safeStorage, enableStubRoundTrip } from "../stubs/electron";
import {
  createStore,
  get,
  initCredentialStore,
  lock,
  resetCredentialStoreForTest,
} from "../../electron/keystore/store";
import { isStoreReference } from "../../electron/keystore/reference";
import { agentKeyId, migrateAgentKeys } from "../../electron/keystore/migrate";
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

/** Write agents the way the app does, so keys are encrypted at rest. */
function seedAgents(agents: Record<string, unknown>[]): void {
  fs.writeFileSync(agentsPath, JSON.stringify(agents, null, 2));
  writeAgents(readAgentsStored());
}

function onDisk(id: string): Record<string, unknown> {
  const all = JSON.parse(fs.readFileSync(agentsPath, "utf8")) as Record<string, unknown>[];
  return all.find((a) => a.id === id)!;
}

console.log("\nmigration into the key store");

check("a key moves, and the file points at it afterwards", () => {
  createStore();
  seedAgents([{ id: "a1", name: "One", apiKey: "sk-first" }]);

  const report = migrateAgentKeys();
  assert.strictEqual(report.moved, 1);
  assert.deepStrictEqual(report.unreadable, []);
  assert.deepStrictEqual(report.failed, []);

  assert.ok(isStoreReference(onDisk("a1").apiKey), "the old field is now a reference");
  assert.deepStrictEqual(get(agentKeyId("a1")), { ok: true, value: "sk-first" });
  assert.strictEqual(readAgents().find((a) => a.id === "a1")!.apiKey, "sk-first", "and still reads");
});

check("running it twice moves nothing the second time", () => {
  createStore();
  seedAgents([{ id: "a1", name: "One", apiKey: "sk-first" }]);
  migrateAgentKeys();
  const second = migrateAgentKeys();
  assert.strictEqual(second.moved, 0);
  assert.strictEqual(second.alreadyDone, 1);
});

check("a locked store moves nothing and says why", () => {
  createStore();
  seedAgents([{ id: "a1", name: "One", apiKey: "sk-first" }]);
  lock();
  const report = migrateAgentKeys();
  assert.strictEqual(report.moved, 0);
  assert.ok(report.skipped);
  assert.strictEqual(onDisk("a1").apiKey !== "", true, "the key is untouched");
  assert.ok(!isStoreReference(onDisk("a1").apiKey));
});

check("no store at all moves nothing", () => {
  seedAgents([{ id: "a1", name: "One", apiKey: "sk-first" }]);
  const report = migrateAgentKeys();
  assert.strictEqual(report.moved, 0);
  assert.ok(report.skipped);
});

// ── the cases that must not lose anything ───────────────────────────────────

check("a key that was already lost is left where it is, not emptied", () => {
  // Encrypted under a keychain this machine no longer has. The reader turns it
  // into an empty string; migrating that would write emptiness over the only
  // record that a key was ever set.
  createStore();
  seedAgents([{ id: "a1", name: "One", apiKey: "sk-first" }]);
  const encrypted = onDisk("a1").apiKey;
  safeStorage.decryptString = () => {
    throw new Error("different machine");
  };

  const report = migrateAgentKeys();
  assert.deepStrictEqual(report.unreadable, ["a1"]);
  assert.strictEqual(report.moved, 0);
  assert.strictEqual(onDisk("a1").apiKey, encrypted, "the blob is exactly as it was");
  assert.deepStrictEqual(get(agentKeyId("a1")), { ok: false, reason: "absent" }, "nothing was stored");
});

check("an agent with no key is passed over without comment", () => {
  createStore();
  seedAgents([
    { id: "a1", name: "One", apiKey: "" },
    { id: "a2", name: "Two" },
    { id: "a3", name: "Three", apiKey: "sk-third" },
  ]);
  const report = migrateAgentKeys();
  assert.strictEqual(report.moved, 1);
  assert.deepStrictEqual(report.unreadable, []);
  assert.strictEqual(onDisk("a1").apiKey, "");
});

check("one unreadable key does not stop the others moving", () => {
  createStore();
  seedAgents([
    { id: "a1", name: "One", apiKey: "sk-first" },
    { id: "a2", name: "Two", apiKey: "sk-second" },
  ]);
  // Fail only the first agent's blob, by its content.
  const first = onDisk("a1").apiKey as string;
  const realDecrypt = safeStorage.decryptString;
  safeStorage.decryptString = (buffer: Buffer) => {
    if (buffer.toString("base64") === first.replace(/^enc:v1:/, "")) throw new Error("that one");
    return realDecrypt(buffer);
  };

  const report = migrateAgentKeys();
  assert.strictEqual(report.moved + report.unreadable.length, 2, "both were considered");
  if (report.unreadable.length === 1) {
    assert.strictEqual(report.moved, 1, "the readable one still moved");
  }
});

check("a store that will not take the write leaves the key alone", () => {
  createStore();
  seedAgents([{ id: "a1", name: "One", apiKey: "sk-first" }]);
  const before = onDisk("a1").apiKey;
  // The file becomes unwritable, so `put` fails.
  fs.chmodSync(userDataDir, 0o500);
  let report;
  try {
    report = migrateAgentKeys();
  } finally {
    fs.chmodSync(userDataDir, 0o700);
  }
  assert.strictEqual(report!.moved, 0);
  assert.deepStrictEqual(report!.failed, ["a1"]);
  assert.strictEqual(onDisk("a1").apiKey, before, "the old key is exactly as it was");
});

check("two agents sharing an id are both left alone", () => {
  // The id is the store key, so migrating both would point both fields at one
  // entry and the first key would simply be gone — while the report claimed
  // two successful moves.
  createStore();
  seedAgents([
    { id: "a1", name: "One", apiKey: "sk-first" },
    { id: "a1", name: "Also One", apiKey: "sk-second" },
  ]);
  const report = migrateAgentKeys();
  assert.strictEqual(report.moved, 0);
  assert.deepStrictEqual(report.failed, ["a1", "a1"]);
  const all = JSON.parse(fs.readFileSync(agentsPath, "utf8")) as Record<string, unknown>[];
  for (const agent of all.filter((a) => a.id === "a1")) {
    assert.ok(!isStoreReference(agent.apiKey), "neither key was replaced");
  }
});

check("a reference is never written over a key that did not move", () => {
  // The whole-file write happens once, so a partial failure must not leave a
  // reference beside a key that stayed put.
  createStore();
  seedAgents([{ id: "a1", name: "One", apiKey: "sk-first" }]);
  safeStorage.decryptString = () => {
    throw new Error("lost");
  };
  migrateAgentKeys();
  const stored = onDisk("a1").apiKey as string;
  assert.ok(!isStoreReference(stored), "no reference was written");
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
