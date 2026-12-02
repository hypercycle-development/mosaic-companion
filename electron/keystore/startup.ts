/**
 * What happens to the key store when the app starts.
 *
 * Read the file, open it if this machine can do so without asking, and move
 * anything still living in an older place into it. Nothing here prompts: a
 * store that needs a passphrase stays locked until something asks the user,
 * and the parts of the app that need a secret report `locked` meanwhile.
 *
 * The store is created here only when there is something to move into it and
 * this machine can protect it without the user's help. Otherwise the first
 * `put` creates it, at a moment that can explain itself.
 */

import { getErrorMessage } from "../utils";
import { readAgentsStored } from "../agents";
import { isStoreReference } from "./reference";
import {
  createStore,
  initCredentialStore,
  isExposed,
  keychainAvailable,
  status,
  unlock,
} from "./store";
import { migrateSecrets, type MigrationReport } from "./migrate";

export interface StartupReport {
  status: ReturnType<typeof status>;
  /** True when the data key is protected by something that is not protection. */
  exposed: boolean;
  created: boolean;
  migrated?: { agents: MigrationReport };
  note?: string;
}

/** Is anything still living in an older place? Cheap, and reads no secret. */
function hasSecretsToMove(): boolean {
  try {
    return readAgentsStored().some(
      (agent) =>
        typeof agent.apiKey === "string" && agent.apiKey !== "" && !isStoreReference(agent.apiKey),
    );
  } catch (error) {
    console.error(`[keystore] could not check for secrets to move: ${getErrorMessage(error)}`);
    return false;
  }
}

/**
 * Call once, after the app is ready and before anything that reads a secret.
 *
 * `safeStorage` reports no encryption before the app is ready, so a store
 * initialised earlier concludes this machine has no keychain and demands a
 * passphrase it did not need.
 */
export function startKeystore(): StartupReport {
  let current = initCredentialStore();

  if (current === "absent") {
    if (!hasSecretsToMove()) {
      return { status: current, exposed: false, created: false, note: "nothing to move" };
    }
    if (!keychainAvailable()) {
      // Creating one here would mean demanding a passphrase at launch, before
      // the user has been told why. The first `put` will ask instead.
      return {
        status: current,
        exposed: false,
        created: false,
        note: "a passphrase is needed before secrets can be moved into a store",
      };
    }
    const created = createStore();
    if (created.ok !== true) {
      return { status: status(), exposed: false, created: false, note: created.reason };
    }
    current = status();
    const migrated = migrateSecrets();
    return { status: current, exposed: isExposed(), created: true, migrated };
  }

  if (current === "locked") {
    // Silent: the keychain wrap or nothing. A passphrase store stays locked
    // until something asks the user for it.
    current = unlock();
  }

  if (current !== "unlocked") {
    return { status: current, exposed: isExposed(), created: false };
  }

  return { status: current, exposed: isExposed(), created: false, migrated: migrateSecrets() };
}
