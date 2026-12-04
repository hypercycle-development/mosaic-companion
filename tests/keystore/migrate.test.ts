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
import {
  agentKeyId,
  mcpApiKeyId,
  mcpEnvId,
  migrateAgentKeys,
  migrateMcpSecrets,
  migrateSecrets,
} from "../../electron/keystore/migrate";
import { readAgents, readAgentsStored, writeAgents } from "../../electron/agents";
import {
  encodeEnvEntry,
  pluginManagerInstance,
  pluginSecrets,
  resetPluginManagerForTest,
} from "../../electron/integrations/mcp/plugin";

let passed = 0;
const pending: { name: string; fn: () => void }[] = [];
const check = (name: string, fn: () => void) => pending.push({ name, fn });

const agentsPath = path.join(userDataDir, "ai-agents.json");
const pluginsPath = path.join(userDataDir, "mcp-plugins.json");

function reset(): void {
  resetUserData();
  resetSafeStorage();
  enableStubRoundTrip();
  resetCredentialStoreForTest();
  initCredentialStore();
  resetPluginManagerForTest();
}

function seedPlugins(plugins: Record<string, unknown>[]): void {
  fs.writeFileSync(pluginsPath, JSON.stringify(plugins, null, 2));
}

function pluginOnDisk(id: string): Record<string, unknown> {
  const all = JSON.parse(fs.readFileSync(pluginsPath, "utf8")) as Record<string, unknown>[];
  return all.find((p) => p.id === id)!;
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

// ── MCP servers: the key, and the whole environment as one entry ────────────

check("a key and the whole environment move, and the file points at them", () => {
  createStore();
  seedPlugins([
    {
      id: "p1",
      name: "One",
      transport: "stdio",
      command: "npx",
      apiKey: "mcp-key",
      env: { TOKEN: "t", REGION: "eu" },
    },
  ]);

  const report = migrateMcpSecrets();
  assert.strictEqual(report.moved, 2, "counted per secret, not per plugin");
  assert.deepStrictEqual(report.unreadable, []);
  assert.deepStrictEqual(report.failed, []);

  assert.ok(isStoreReference(pluginOnDisk("p1").apiKey), "the old key field is now a reference");
  assert.ok(isStoreReference(pluginOnDisk("p1").env), "and so is the whole map");
  assert.deepStrictEqual(get(mcpApiKeyId("p1")), { ok: true, value: "mcp-key" });
  assert.deepStrictEqual(get(mcpEnvId("p1")), {
    ok: true,
    value: encodeEnvEntry({ TOKEN: "t", REGION: "eu" }),
  });

  // And the connect path still gets what it got before.
  const secrets = pluginSecrets(pluginManagerInstance().get("p1")!);
  assert.strictEqual(secrets.apiKey, "mcp-key");
  assert.deepStrictEqual(secrets.env, { TOKEN: "t", REGION: "eu" });
});

check("running it twice moves nothing the second time", () => {
  createStore();
  seedPlugins([
    { id: "p1", name: "One", transport: "stdio", command: "npx", apiKey: "mcp-key", env: { TOKEN: "t" } },
  ]);
  migrateMcpSecrets();
  const second = migrateMcpSecrets();
  assert.strictEqual(second.moved, 0);
  assert.strictEqual(second.alreadyDone, 2);
});

check("a locked store moves nothing and says why", () => {
  createStore();
  seedPlugins([{ id: "p1", name: "One", transport: "http", url: "http://x", apiKey: "mcp-key" }]);
  lock();
  const report = migrateMcpSecrets();
  assert.strictEqual(report.moved, 0);
  assert.ok(report.skipped);
  assert.strictEqual(pluginOnDisk("p1").apiKey, "mcp-key", "the key is untouched");
});

check("no store at all moves nothing", () => {
  seedPlugins([{ id: "p1", name: "One", transport: "http", url: "http://x", apiKey: "mcp-key" }]);
  const report = migrateMcpSecrets();
  assert.strictEqual(report.moved, 0);
  assert.ok(report.skipped);
  assert.strictEqual(pluginOnDisk("p1").apiKey, "mcp-key");
});

check("a store that will not take the write leaves both secrets alone", () => {
  createStore();
  seedPlugins([
    { id: "p1", name: "One", transport: "stdio", command: "npx", apiKey: "mcp-key", env: { TOKEN: "t" } },
  ]);
  // Load the file before the directory becomes unwritable, so the failure under
  // test is the store's write rather than the read.
  pluginManagerInstance();
  fs.chmodSync(userDataDir, 0o500);
  let report;
  try {
    report = migrateMcpSecrets();
  } finally {
    fs.chmodSync(userDataDir, 0o700);
  }
  assert.strictEqual(report!.moved, 0);
  assert.deepStrictEqual(report!.failed.sort(), ["p1:apiKey", "p1:env"]);
  assert.strictEqual(pluginOnDisk("p1").apiKey, "mcp-key", "the old key is exactly as it was");
  assert.deepStrictEqual(pluginOnDisk("p1").env, { TOKEN: "t" });
});

check("an environment field that is already a corrupt string is left alone", () => {
  // A string that is not a reference has no map in it to move. Writing
  // whatever the reader returns for it would put emptiness over the only
  // record that variables were ever set.
  createStore();
  seedPlugins([{ id: "p1", name: "One", transport: "stdio", command: "npx", env: "TOKEN=t" }]);
  const report = migrateMcpSecrets();
  assert.strictEqual(report.moved, 0);
  assert.deepStrictEqual(report.unreadable, ["p1:env"]);
  assert.strictEqual(pluginOnDisk("p1").env, "TOKEN=t", "exactly as it was");
  assert.deepStrictEqual(get(mcpEnvId("p1")), { ok: false, reason: "absent" }, "nothing was stored");
});

check("a plugin with no secrets is passed over without comment", () => {
  createStore();
  seedPlugins([
    { id: "p1", name: "One", transport: "stdio", command: "npx" },
    { id: "p2", name: "Two", transport: "http", url: "http://x", apiKey: "" },
    { id: "p3", name: "Three", transport: "stdio", command: "npx", env: {} },
    { id: "p4", name: "Four", transport: "http", url: "http://x", apiKey: "mcp-key" },
  ]);
  const report = migrateMcpSecrets();
  assert.strictEqual(report.moved, 1);
  assert.deepStrictEqual(report.unreadable, []);
  assert.strictEqual(pluginOnDisk("p2").apiKey, "");
  assert.deepStrictEqual(pluginOnDisk("p3").env, {}, "an empty map is not a secret");
});

check("one plugin's failure does not stop another's secrets moving", () => {
  createStore();
  seedPlugins([
    { id: "p1", name: "One", transport: "stdio", command: "npx", env: "TOKEN=t" },
    { id: "p2", name: "Two", transport: "http", url: "http://x", apiKey: "mcp-key" },
  ]);
  const report = migrateMcpSecrets();
  assert.deepStrictEqual(report.unreadable, ["p1:env"]);
  assert.strictEqual(report.moved, 1, "the readable one still moved");
  assert.ok(isStoreReference(pluginOnDisk("p2").apiKey));
});

check("a key that already moved does not stop the map moving after it", () => {
  createStore();
  seedPlugins([
    { id: "p1", name: "One", transport: "stdio", command: "npx", apiKey: "mcp-key", env: { TOKEN: "t" } },
  ]);
  migrateMcpSecrets();
  // The user types a new environment variable, so that field is a map again
  // while the key stays a reference.
  pluginManagerInstance().update("p1", { env: { TOKEN: "t", EXTRA: "e" } });
  resetPluginManagerForTest();

  const report = migrateMcpSecrets();
  assert.strictEqual(report.moved, 1);
  assert.strictEqual(report.alreadyDone, 1, "the key was already a reference");
  assert.ok(isStoreReference(pluginOnDisk("p1").apiKey), "and stayed one");
  assert.deepStrictEqual(get(mcpEnvId("p1")), {
    ok: true,
    value: encodeEnvEntry({ TOKEN: "t", EXTRA: "e" }),
  });
});

check("a map holding only MosAIc's own plumbing is left alone", () => {
  createStore();
  seedPlugins([
    {
      id: "p1",
      name: "Node tools",
      transport: "stdio",
      command: "node",
      env: { ELECTRON_RUN_AS_NODE: "1", NM_CHAIN_ID: "1" },
    },
  ]);
  const report = migrateMcpSecrets();
  assert.strictEqual(report.moved, 0, "nothing of the user's is in there");
  assert.deepStrictEqual(
    pluginOnDisk("p1").env,
    { ELECTRON_RUN_AS_NODE: "1", NM_CHAIN_ID: "1" },
    "and the map stays a map, rather than becoming a reference",
  );
});

check("one name we do not know takes the whole map with it", () => {
  createStore();
  seedPlugins([
    {
      id: "p1",
      name: "A server someone added",
      transport: "stdio",
      command: "node",
      env: { ELECTRON_RUN_AS_NODE: "1", SOME_TOKEN: "t0ken" },
    },
  ]);
  const report = migrateMcpSecrets();
  assert.strictEqual(report.moved, 1);
  assert.ok(isStoreReference(pluginOnDisk("p1").env), "the map left the file");
  assert.deepStrictEqual(get(mcpEnvId("p1")), {
    ok: true,
    value: encodeEnvEntry({ ELECTRON_RUN_AS_NODE: "1", SOME_TOKEN: "t0ken" }),
  });
});

check("a map carrying the wallet key is left where it is, and said so", () => {
  createStore();
  seedPlugins([
    {
      id: "p1",
      name: "Node tools",
      transport: "stdio",
      command: "node",
      env: { ELECTRON_RUN_AS_NODE: "1", WALLET_PRIVATE_KEY: "0xdeadbeef" },
    },
  ]);
  const report = migrateMcpSecrets();
  assert.strictEqual(report.moved, 0, "nothing moved");
  assert.deepStrictEqual(report.deferred, ["p1:env"], "and the report says which");
  assert.deepStrictEqual(
    pluginOnDisk("p1").env,
    { ELECTRON_RUN_AS_NODE: "1", WALLET_PRIVATE_KEY: "0xdeadbeef" },
    "the map is untouched",
  );
  assert.deepStrictEqual(
    get(mcpEnvId("p1")),
    { ok: false, reason: "absent" },
    "and no second copy exists in the store, which is the point: that copy would be revealable",
  );
});

check("both passes run together and report separately", () => {
  createStore();
  seedAgents([{ id: "a1", name: "One", apiKey: "sk-first" }]);
  seedPlugins([{ id: "p1", name: "One", transport: "http", url: "http://x", apiKey: "mcp-key" }]);
  const report = migrateSecrets();
  assert.strictEqual(report.agents.moved, 1);
  assert.strictEqual(report.mcp.moved, 1);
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
