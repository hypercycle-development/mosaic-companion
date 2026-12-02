/**
 * A reference to a stored secret, as it appears in an older record.
 *
 * Migration rewrites a field that held a secret as `sec:v1:<id>`. Readers
 * resolve the reference and fall back to the old field when they do not find
 * one, so a profile that is half migrated is an ordinary profile.
 *
 * A reference is not a secret: it names one. It is safe in a config file, and
 * it must never be encrypted or re-encrypted by a writer that mistakes it for
 * a plaintext value — which is the trap every caller here is avoiding.
 */

import { get, hasPassphraseWrap, silentUnlockHasFailed, status } from "./store";

const PREFIX = "sec:v1:";

export function isStoreReference(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(PREFIX);
}

export function referenceFor(id: string): string {
  return `${PREFIX}${id}`;
}

export function idFromReference(value: string): string {
  return value.slice(PREFIX.length);
}

export type Resolved =
  | { ok: true; value: string }
  | { ok: false; reason: "locked" | "absent" | "corrupt" };

/**
 * Resolve a reference. A caller holding a value that may or may not be one
 * should test with `isStoreReference` first: this returns `absent` for
 * anything that is not a reference, which is not the same as the value being
 * unusable.
 */
export function resolveReference(value: string): Resolved {
  if (!isStoreReference(value)) return { ok: false, reason: "absent" };
  if (status() === "unopenable") return { ok: false, reason: "absent" };

  const result = get(idFromReference(value));
  if (result.ok === true || result.reason !== "locked") return result;

  // **"Locked" has to mean the user can get it back.** If the silent unlock
  // has already failed and there is no passphrase for them to enter, nothing
  // they can type will help — so this reports absent, which tells them to
  // enter the key again rather than showing an empty field and no explanation.
  // A store simply not opened yet still reports locked, so `lock()` keeps
  // meaning what it says.
  if (silentUnlockHasFailed() && !hasPassphraseWrap()) return { ok: false, reason: "absent" };
  return result;
}
