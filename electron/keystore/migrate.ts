/**
 * Moving secrets that already exist into the store.
 *
 * Additive, per secret, and never destructive: write, read back, compare the
 * bytes, and only then replace the old field with a reference. A failure at any
 * step leaves that secret exactly where it was, still being served by the old
 * reader, and the step is retried next launch. No old file is deleted.
 *
 * Runs once per launch, after a successful unlock, and never inside a reader —
 * a reader that migrates is a reader that writes, and this one rewrites the
 * whole agents file.
 */

import { getErrorMessage } from "../utils";
import { readAgentsStored, writeAgents, type AIAgent } from "../agents";
import { decryptKey, isEncryptedKey } from "../agentKeyCrypto";
import {
  encodeEnvEntry,
  pluginManagerInstance,
  type MCPPlugin,
} from "../integrations/mcp/plugin";
import { isStoreReference, referenceFor } from "./reference";
import { get, put, status } from "./store";

export interface MigrationReport {
  moved: number;
  alreadyDone: number;
  /** Secrets that could not be read from where they are. They stay there. */
  unreadable: string[];
  /** Secrets that could not be written to the store. They stay too. */
  failed: string[];
  /** Secrets this release deliberately leaves where they are. See DEFERRED_NAMES. */
  deferred: string[];
  skipped?: string;
}

export function agentKeyId(agentId: string | number): string {
  return `agent:${agentId}:apiKey`;
}

/**
 * Move agent API keys into the store.
 *
 * The read uses the *stored* form and decrypts it here, rather than going
 * through the reader that returns usable keys: that reader turns a key it
 * cannot decrypt into an empty string, and an empty string is exactly what must
 * never be migrated over the top of something.
 */
export function migrateAgentKeys(): MigrationReport {
  const report: MigrationReport = { moved: 0, alreadyDone: 0, unreadable: [], failed: [], deferred: [] };

  if (status() !== "unlocked") {
    report.skipped = "the store is not unlocked";
    return report;
  }

  let agents: AIAgent[];
  try {
    agents = readAgentsStored();
  } catch (error) {
    report.skipped = `the agents file could not be read: ${getErrorMessage(error)}`;
    return report;
  }

  // Two agents can share an id: the core add handler does not check, and a
  // numeric 1 and a string "1" are different agents to it but one id here.
  // Migrating both would point both fields at the same entry and the second
  // key would simply be gone, while the report claimed two moves.
  const seen = new Map<string, number>();
  for (const agent of agents) {
    const key = String(agent.id);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }

  let changed = false;
  const updated = agents.map((agent) => {
    const stored = agent.apiKey;
    if (typeof stored !== "string" || stored === "") return agent;
    if (isStoreReference(stored)) {
      report.alreadyDone += 1;
      return agent;
    }

    if ((seen.get(String(agent.id)) ?? 0) > 1) {
      report.failed.push(String(agent.id));
      return agent;
    }

    const id = agentKeyId(agent.id);
    const { value, failed } = isEncryptedKey(stored)
      ? decryptKey(stored)
      : { value: stored, failed: false };
    if (failed || !value) {
      // Already lost before this ran: the key was encrypted under a keychain
      // this machine no longer has. Migration cannot recover it and must not
      // write an empty string over it — the user has to enter it again.
      report.unreadable.push(String(agent.id));
      return agent;
    }

    const written = put(id, "agent-api-key", value);
    if (!written.ok) {
      report.failed.push(String(agent.id));
      return agent;
    }

    // Read back and compare before anything is replaced. A store that accepted
    // a write and cannot return it is a store this secret must not move into.
    const readBack = get(id);
    if (readBack.ok !== true || readBack.value !== value) {
      report.failed.push(String(agent.id));
      return agent;
    }

    report.moved += 1;
    changed = true;
    return { ...agent, apiKey: referenceFor(id) };
  });

  // One write for the whole file, and only if something actually moved.
  if (changed && !writeAgents(updated)) {
    // The store now holds copies the file does not point at. That is safe —
    // the old fields are intact and still served — and the next run finds the
    // same secrets and writes them again over the same ids.
    report.skipped = "the agents file could not be written; the old keys are untouched";
    report.moved = 0;
  }
  return report;
}

export function mcpApiKeyId(pluginId: string): string {
  return `mcp:${pluginId}:apiKey`;
}

export function mcpEnvId(pluginId: string): string {
  return `mcp:${pluginId}:env`;
}

/**
 * Environment variables MosAIc puts in an MCP server's map itself. The
 * node-tools adapter writes these on every launch, and not one of them is a
 * secret: a flag, a chain id, an endpoint.
 *
 * WALLET_PRIVATE_KEY IS DELIBERATELY ABSENT. The same adapter puts that in the
 * same map, and it is the most sensitive thing in the profile — so this list
 * is of names we are sure about, and anything else, including anything a
 * future field adds, counts as worth protecting.
 */
const OWN_PLUMBING = new Set([
  "ELECTRON_RUN_AS_NODE",
  "NM_CHAIN_ID",
  "NM_RPC_URL",
  "NM_CURRENCY_TYPE",
  "NM_TX_DRIVER",
]);

/**
 * Is there anything in this map that is not ours?
 *
 * Measured 2026-12-03: a brand-new profile already has one MCP server, which
 * MosAIc registers for node tools, carrying `ELECTRON_RUN_AS_NODE: "1"` and a
 * chain id. Counting a non-empty map as a secret therefore made EVERY fresh
 * profile one with something to protect — a store created out of nothing on
 * macOS, and on Linux a passphrase asked of a user who has added no secret at
 * all. The bias stays where it was: unknown means protect.
 */
export function envWorthProtecting(env: Record<string, unknown>): boolean {
  return Object.keys(env).some((name) => !OWN_PLUMBING.has(name));
}

/**
 * Names whose migration waits for the release that can move them properly.
 *
 * Only the wallet key, and the reason is that moving it here would be worse
 * than leaving it. The node-tools adapter decrypts the wallet and writes this
 * into its server's environment on every launch, BEFORE the store starts — so
 * a copy taken into the store is replaced by plaintext at the next start and
 * protects nothing that lasts. What the copy does do is land under a kind the
 * store will reveal on request, where a `wallet-key` entry is revealable only
 * behind a flag of its own. Found by review 2026-12-03.
 *
 * So the map stays in the config file, which is owner-only as of this release,
 * and a second copy is not made. Ending it properly means the adapter not
 * persisting the key at all, which is the wallet work and needs a signing path
 * to test against.
 */
const DEFERRED_NAMES = new Set(["WALLET_PRIVATE_KEY"]);

/** Does this map hold something this release has decided not to move? */
export function envMigrationDeferred(env: Record<string, unknown>): boolean {
  return Object.keys(env).some((name) => DEFERRED_NAMES.has(name));
}

/**
 * Move MCP server secrets into the store: the API key, and the whole `env` map
 * as one JSON entry.
 *
 * The map moves whole rather than per variable, because deciding per field
 * which value is a secret would fall to whoever adds the next field.
 *
 * Counted per secret, not per plugin: a server whose key moves and whose map
 * does not is one move and one failure, and the one that failed is retried next
 * launch on its own.
 */
export function migrateMcpSecrets(): MigrationReport {
  const report: MigrationReport = { moved: 0, alreadyDone: 0, unreadable: [], failed: [], deferred: [] };

  if (status() !== "unlocked") {
    report.skipped = "the store is not unlocked";
    return report;
  }

  let manager: ReturnType<typeof pluginManagerInstance>;
  let plugins: MCPPlugin[];
  try {
    manager = pluginManagerInstance();
    plugins = manager.list();
  } catch (error) {
    report.skipped = `the MCP plugins could not be read: ${getErrorMessage(error)}`;
    return report;
  }

  for (const plugin of plugins) {
    const references: { apiKey?: string; env?: string } = {};

    if (typeof plugin.apiKey === "string" && plugin.apiKey !== "") {
      if (isStoreReference(plugin.apiKey)) {
        report.alreadyDone += 1;
      } else {
        const id = mcpApiKeyId(plugin.id);
        if (store(id, plugin.apiKey)) references.apiKey = referenceFor(id);
        else report.failed.push(`${plugin.id}:apiKey`);
      }
    }

    if (typeof plugin.env === "string") {
      // A string is either a reference, already done, or a corruption that has
      // no map in it to move. Neither is overwritten.
      if (isStoreReference(plugin.env)) report.alreadyDone += 1;
      else report.unreadable.push(`${plugin.id}:env`);
    } else if (plugin.env && envMigrationDeferred(plugin.env)) {
      report.deferred.push(`${plugin.id}:env`);
    } else if (plugin.env && envWorthProtecting(plugin.env)) {
      const id = mcpEnvId(plugin.id);
      if (store(id, encodeEnvEntry(plugin.env))) references.env = referenceFor(id);
      else report.failed.push(`${plugin.id}:env`);
    }

    const moving = Object.keys(references).length;
    if (moving === 0) continue;

    if (manager.replaceSecretsWithReferences(plugin.id, references)) {
      report.moved += moving;
    } else {
      // The store holds copies the file does not point at, which is safe: the
      // old fields are intact and still served, and the next run writes the
      // same secrets over the same ids.
      for (const field of Object.keys(references)) report.failed.push(`${plugin.id}:${field}`);
    }
  }

  return report;
}

/**
 * Write one secret and prove it can be read back before anything replaces it.
 * A store that accepted a write and cannot return it is a store this secret
 * must not move into.
 */
function store(id: string, value: string): boolean {
  const written = put(id, "mcp-secret", value);
  if (!written.ok) return false;
  const readBack = get(id);
  return readBack.ok === true && readBack.value === value;
}

/**
 * Everything that migrates, in one call, for a caller at startup. More passes
 * join this as their readers learn to resolve a reference.
 */
export function migrateSecrets(): { agents: MigrationReport; mcp: MigrationReport } {
  return { agents: migrateAgentKeys(), mcp: migrateMcpSecrets() };
}
