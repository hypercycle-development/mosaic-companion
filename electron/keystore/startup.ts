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
import {
  envMigrationDeferred,
  envWorthProtecting,
  migrateSecrets,
  type MigrationReport,
} from "./migrate";
import { pluginManagerInstance } from "../integrations/mcp/plugin";

export interface StartupReport {
  status: ReturnType<typeof status>;
  /** True when the data key is protected by something that is not protection. */
  exposed: boolean;
  created: boolean;
  migrated?: { agents: MigrationReport; mcp: MigrationReport };
  note?: string;
}

/**
 * Is anything still living in an older place?
 *
 * Both kinds, not only agent keys: a profile whose only unmigrated secrets
 * belong to MCP plugins would otherwise answer no, no store would be created,
 * and nothing would ever move.
 *
 * Note that this is not as cheap as it looks — `readAgentsStored` reads the
 * agents file and may rewrite it, for reasons of its own that predate this.
 */
function hasSecretsToMove(): boolean {
  const unmigrated = (value: unknown): boolean =>
    typeof value === "string" && value !== "" && !isStoreReference(value);

  try {
    if (readAgentsStored().some((agent) => unmigrated(agent.apiKey))) return true;
  } catch (error) {
    console.error(`[keystore] could not check the agents for secrets to move: ${getErrorMessage(error)}`);
  }

  try {
    return pluginManagerInstance()
      .list()
      .some(
        (plugin) =>
          unmigrated(plugin.apiKey) ||
          (plugin.env !== undefined && plugin.env !== null && !isStoreReference(plugin.env) &&
            // A map this release has decided not to move is not a reason to
            // make a store — otherwise a wallet holder is asked to protect
            // something that is then left where it was.
            !envMigrationDeferred(plugin.env as Record<string, unknown>) &&
            envWorthProtecting(plugin.env as Record<string, unknown>)),
      );
  } catch (error) {
    console.error(`[keystore] could not check the MCP plugins for secrets to move: ${getErrorMessage(error)}`);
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
/**
 * Is there something to protect that this machine cannot protect on its own?
 *
 * The case is Linux with no working secret service: `startKeystore` will not
 * create a store, because creating one would mean demanding a passphrase at
 * launch before the user has been told why — and so, without this, NOTHING
 * EVER ASKS and the secrets stay in config files in the clear for ever. The
 * renderer uses it to say so, and `createProtectedStore` is the way out.
 */
export function needsPassphraseToStart(): boolean {
  // `status()`, NEVER `initCredentialStore()`: init LOCKS the store on its way
  // past, by design, so asking this question through it would lock an unlocked
  // store every time the renderer asked for its state. Caught by the keystore
  // tests the moment it was written.
  return status() === "absent" && !keychainAvailable() && hasSecretsToMove();
}

/**
 * Create the store behind a passphrase and move what is waiting into it.
 *
 * The same two steps `startKeystore` runs on a machine with a keychain, in the
 * order it runs them: without the migration the store exists and the secrets
 * are still sitting in their old files.
 */
export function createProtectedStore(passphrase: string): StartupReport {
  if (typeof passphrase !== "string" || passphrase.length < 8) {
    return { status: status(), exposed: false, created: false, note: "A passphrase needs at least 8 characters" };
  }
  // Same reason as above: ask, do not re-init.
  if (status() !== "absent") {
    return { status: status(), exposed: isExposed(), created: false, note: "a store already exists" };
  }
  const created = createStore(passphrase);
  if (created.ok !== true) {
    return { status: status(), exposed: false, created: false, note: created.reason };
  }
  return { status: status(), exposed: isExposed(), created: true, migrated: migrateSecrets() };
}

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
