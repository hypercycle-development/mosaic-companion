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
import { isStoreReference, referenceFor } from "./reference";
import { get, put, status } from "./store";

export interface MigrationReport {
  moved: number;
  alreadyDone: number;
  /** Secrets that could not be read from where they are. They stay there. */
  unreadable: string[];
  /** Secrets that could not be written to the store. They stay too. */
  failed: string[];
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
  const report: MigrationReport = { moved: 0, alreadyDone: 0, unreadable: [], failed: [] };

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

/**
 * Everything that migrates, in one call, for a caller at startup. More passes
 * join this as their readers learn to resolve a reference.
 */
export function migrateSecrets(): { agents: MigrationReport } {
  return { agents: migrateAgentKeys() };
}
