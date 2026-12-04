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

function writeAgentsFile(agents: Record<string, unknown>[]): void {
  fs.writeFileSync(agentsPath, JSON.stringify(agents, null, 2));
}

function writePluginsFile(plugins: Record<string, unknown>[]): void {
  fs.writeFileSync(pluginsPath, JSON.stringify(plugins, null, 2));
}

function storedPlugin(id: string): Record<string, unknown> | undefined {
  const all = JSON.parse(fs.readFileSync(pluginsPath, "utf8")) as Record<string, unknown>[];
  return all.find((p) => p.id === id);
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

// ── the same two directions, for an MCP server ──────────────────────────────

check("an MCP key that is a reference is resolved for the connect call", () => {
  createStore();
  put("mcp:p1:apiKey", "mcp-secret", "mcp-live-key");
  writePluginsFile([
    { id: "p1", name: "One", transport: "http", url: "http://x", apiKey: referenceFor("mcp:p1:apiKey") },
  ]);
  const secrets = pluginSecrets(pluginManagerInstance().get("p1")!);
  assert.strictEqual(secrets.apiKey, "mcp-live-key");
  assert.deepStrictEqual(secrets.unreadable, []);
});

check("the whole environment comes back from one entry", () => {
  createStore();
  put("mcp:p1:env", "mcp-secret", encodeEnvEntry({ TOKEN: "t", REGION: "eu" }));
  writePluginsFile([
    { id: "p1", name: "One", transport: "stdio", command: "npx", env: referenceFor("mcp:p1:env") },
  ]);
  const secrets = pluginSecrets(pluginManagerInstance().get("p1")!);
  assert.deepStrictEqual(secrets.env, { TOKEN: "t", REGION: "eu" });
  assert.deepStrictEqual(secrets.unreadable, []);
});

check("a locked store leaves the key out and says it is locked", () => {
  createStore();
  put("mcp:p1:apiKey", "mcp-secret", "mcp-live-key");
  put("mcp:p1:env", "mcp-secret", encodeEnvEntry({ TOKEN: "t" }));
  lock();
  writePluginsFile([
    {
      id: "p1",
      name: "One",
      transport: "http",
      url: "http://x",
      apiKey: referenceFor("mcp:p1:apiKey"),
      env: referenceFor("mcp:p1:env"),
    },
  ]);
  const secrets = pluginSecrets(pluginManagerInstance().get("p1")!);
  assert.strictEqual(secrets.apiKey, undefined, "an empty key would read as the server refusing us");
  assert.strictEqual(secrets.env, undefined);
  assert.deepStrictEqual(
    secrets.unreadable.map((u) => `${u.field}:${u.reason}`).sort(),
    ["apiKey:locked", "env:locked"],
  );
});

check("a reference to nothing is reported, not passed on as a value", () => {
  createStore();
  writePluginsFile([
    { id: "p1", name: "One", transport: "http", url: "http://x", apiKey: referenceFor("mcp:gone:apiKey") },
  ]);
  const secrets = pluginSecrets(pluginManagerInstance().get("p1")!);
  assert.strictEqual(secrets.apiKey, undefined);
  assert.deepStrictEqual(secrets.unreadable, [{ field: "apiKey", reason: "absent" }]);
});

check("an entry that is not an environment map is corrupt, not empty", () => {
  createStore();
  put("mcp:p1:env", "mcp-secret", '["TOKEN=t"]');
  writePluginsFile([
    { id: "p1", name: "One", transport: "stdio", command: "npx", env: referenceFor("mcp:p1:env") },
  ]);
  const secrets = pluginSecrets(pluginManagerInstance().get("p1")!);
  assert.strictEqual(secrets.env, undefined);
  assert.deepStrictEqual(secrets.unreadable, [{ field: "env", reason: "corrupt" }]);
});

check("a plain key and a plain map are served exactly as they were", () => {
  // No store at all: the old fields still work, which is what makes a
  // half-migrated profile an ordinary profile.
  writePluginsFile([
    { id: "p1", name: "One", transport: "http", url: "http://x", apiKey: "plain-key" },
    { id: "p2", name: "Two", transport: "stdio", command: "npx", env: { TOKEN: "t" } },
  ]);
  const manager = pluginManagerInstance();
  assert.strictEqual(pluginSecrets(manager.get("p1")!).apiKey, "plain-key");
  assert.deepStrictEqual(pluginSecrets(manager.get("p2")!).env, { TOKEN: "t" });
});

// ── the writes that would destroy it ────────────────────────────────────────

check("listing plugins hands out the reference, never the secret", () => {
  // The renderer edits what `list()` returned and sends it back. If the list
  // carried the resolved value, that round trip would write the key over the
  // reference — so the resolving reader is deliberately not this one.
  createStore();
  put("mcp:p1:apiKey", "mcp-secret", "mcp-live-key");
  const reference = referenceFor("mcp:p1:apiKey");
  writePluginsFile([{ id: "p1", name: "One", transport: "http", url: "http://x", apiKey: reference }]);
  assert.strictEqual(pluginManagerInstance().list()[0].apiKey, reference);
});

check("updating another field leaves a reference exactly as it was", () => {
  createStore();
  put("mcp:p1:apiKey", "mcp-secret", "mcp-live-key");
  put("mcp:p1:env", "mcp-secret", encodeEnvEntry({ TOKEN: "t" }));
  const keyRef = referenceFor("mcp:p1:apiKey");
  const envRef = referenceFor("mcp:p1:env");
  writePluginsFile([
    {
      id: "p1",
      name: "One",
      transport: "http",
      url: "http://x",
      apiKey: keyRef,
      env: envRef,
      autoConnect: false,
    },
  ]);

  const manager = pluginManagerInstance();
  manager.update("p1", { autoConnect: true, description: "renamed" });

  assert.strictEqual(storedPlugin("p1")!.apiKey, keyRef, "not overwritten by the round trip");
  assert.strictEqual(storedPlugin("p1")!.env, envRef);
  // And both still resolve afterwards, which is the point of the check above.
  const secrets = pluginSecrets(manager.get("p1")!);
  assert.strictEqual(secrets.apiKey, "mcp-live-key");
  assert.deepStrictEqual(secrets.env, { TOKEN: "t" });
});

check("one secret moving into the store does not disturb the other", () => {
  createStore();
  put("mcp:p1:apiKey", "mcp-secret", "mcp-live-key");
  writePluginsFile([
    {
      id: "p1",
      name: "One",
      transport: "stdio",
      command: "npx",
      apiKey: referenceFor("mcp:p1:apiKey"),
      env: { TOKEN: "still-here" },
    },
  ]);
  const manager = pluginManagerInstance();
  put("mcp:p1:env", "mcp-secret", encodeEnvEntry({ TOKEN: "still-here" }));
  manager.replaceSecretsWithReferences("p1", { env: referenceFor("mcp:p1:env") });

  assert.strictEqual(storedPlugin("p1")!.apiKey, referenceFor("mcp:p1:apiKey"), "untouched");
  assert.strictEqual(storedPlugin("p1")!.env, referenceFor("mcp:p1:env"));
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
