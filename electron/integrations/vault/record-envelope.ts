/**
 * Generic sealed envelope for machine-authored records (WP0 step 2, #110 rev 4 §11.2).
 *
 * Vault box content is sealed by `crypto.ts`, whose contracts are
 * content-specific (`sealEntries(boxId, entries)` with a plaintext fallback).
 * Journal records (`box-txn.json`) and version records need the same
 * protection with a different, stricter contract:
 *
 *   - content-agnostic: the payload is canonical JSON, not an entries array
 *   - NO plaintext fallback, under any circumstance. A journal entry that
 *     silently degrades to plaintext defeats the write-ahead-log guarantee
 *     it exists to provide. §6/§11.2: never fall back to cleartext; refuse
 *     instead.
 *   - refuses an unavailable OR obfuscated (`basic_text`) backend: writing a
 *     journal record under obfuscation would look protected while it is not,
 *     and the caller cannot tell the difference afterwards.
 *   - the seal is verified by a full decrypt round-trip before it is
 *     returned; a blob that cannot be opened again is never handed to a
 *     caller that is about to write it.
 *
 * Deliberately NOT here (WP0 step 3+): journal append logic, seq numbering,
 * recovery R1–R4, version log, proposal integration.
 *
 * This module shares the CANARY and the `{boxId, enc}` file shape with
 * `crypto.ts` on purpose — one format, two contracts — but imports nothing
 * from it, so neither module's contract can drift into the other's.
 */

import { app, safeStorage } from "electron";

/** Same canary line as `crypto.ts`. Integrity check + format version. */
const CANARY = "MOSAIC-VAULT-V1";

/**
 * What a raw record file turned out to be.
 *
 * `legacy` is a plaintext record: readable, but the caller must treat it as
 * needing re-seal on the next write, and must never serve it as if it had
 * been protected.
 *
 * `corrupt` is a file that exists and cannot be understood. The caller must
 * refuse every write and never touch the file — presenting corrupt data as
 * empty is what invites the next save to overwrite it (§11.3 R4).
 */
export type OpenedRecord =
  | { state: "sealed"; value: unknown }
  | { state: "legacy"; value: unknown }
  | { state: "corrupt"; reason: string };

/** The file body to write. `encrypted` is always true; see `sealRecord`. */
export interface SealedRecord {
  json: string;
  encrypted: true;
}

/**
 * Whether the current backend may be trusted with a generic record.
 * Reuses the same three-state judgement as `crypto.ts`, isolated here so this
 * module does not import vault-content code.
 */
function backendStatus(): "protected" | "obfuscated" | "unavailable" {
  try {
    if (!app.isReady()) return "unavailable";
    if (!safeStorage.isEncryptionAvailable()) return "unavailable";
    if (process.platform === "linux") {
      try {
        if (safeStorage.getSelectedStorageBackend?.() === "basic_text") {
          return "obfuscated";
        }
      } catch {
        // Backend query unsupported/failed: treat as protected, like crypto.ts.
      }
    }
    return "protected";
  } catch {
    return "unavailable";
  }
}

/**
 * Seal an arbitrary canonical-JSON value into the record envelope.
 *
 * Throws instead of degrading: there is no plaintext fallback. A caller that
 * cannot seal must not write the record at all — for a write-ahead journal
 * that is the correct outcome, because the intended change simply does not
 * happen and the box stays in its last verified state.
 *
 * The seal is verified by decrypting it again before it is returned (§11.2
 * read-back). A blob that does not open again is the one outcome from which
 * there is no recovery.
 */
export function sealRecord(boxId: string, canonicalJson: unknown): SealedRecord {
  const status = backendStatus();
  if (status !== "protected") {
    throw new Error(
      status === "obfuscated"
        ? "encryption backend only obfuscates (basic_text); refusing to seal a record without real encryption"
        : "safeStorage encryption unavailable; refusing to seal a record (no plaintext fallback)",
    );
  }

  // boxId goes INSIDE the envelope. The outer boxId field is unauthenticated
  // convenience; the sealed one is what `openRecord` binds the blob to, so a
  // blob copied from another box's file is refused on open.
  const payload = `${CANARY}\n${JSON.stringify({ boxId, value: canonicalJson })}`;
  let buffer: Buffer;
  try {
    buffer = safeStorage.encryptString(payload);
    if (safeStorage.decryptString(buffer) !== payload) {
      throw new Error("round-trip verification failed");
    }
  } catch (error) {
    throw new Error(
      `failed to seal record for box ${boxId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return {
    json: JSON.stringify({ boxId, enc: buffer.toString("base64") }, null, 2),
    encrypted: true,
  };
}

/**
 * Parse and, if necessary, decrypt a raw record file's text. Never throws.
 *
 * `boxId` is the box the file was read from; an encrypted record must carry
 * the same id inside its envelope to be accepted.
 *
 * Corrupt, unknown or undecryptable data is reported, never repaired and
 * never treated as empty: the caller must refuse writes so the original
 * bytes stay available for manual recovery (§11.3 R4).
 */
export function openRecord(boxId: string, raw: string): OpenedRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: "corrupt", reason: "the record is not valid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { state: "corrupt", reason: "the record is not a record object" };
  }

  const record = parsed as { enc?: unknown; value?: unknown };

  // A plaintext value beside an encrypted blob is the `{...content, enc}`
  // accident: the two halves can disagree (stale plaintext beside a fresh
  // blob), and no rule can tell which the author meant. Serving either would
  // launder unauthenticated data past the envelope, so the file is corrupt.
  if (typeof record.enc === "string") {
    if ("value" in record) {
      return {
        state: "corrupt",
        reason: "the record has both a plaintext value and an encrypted blob",
      };
    }
    return openSealed(boxId, record.enc);
  }
  if ("value" in record) {
    return { state: "legacy", value: record.value };
  }
  return { state: "corrupt", reason: "the record has neither a value nor an encrypted blob" };
}

function openSealed(boxId: string, enc: string): OpenedRecord {
  let plain: string;
  try {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("safeStorage encryption unavailable");
    }
    plain = safeStorage.decryptString(Buffer.from(enc, "base64"));
  } catch (error) {
    console.error("[Vault:record] Failed to decrypt record:", error);
    return {
      state: "corrupt",
      reason: "the record could not be unlocked on this device",
    };
  }

  // Wrong key, right padding. See CANARY in crypto.ts.
  if (!plain.startsWith(`${CANARY}\n`)) {
    return {
      state: "corrupt",
      reason: "the record could not be unlocked on this device",
    };
  }

  let body: unknown;
  try {
    body = JSON.parse(plain.slice(CANARY.length + 1));
  } catch {
    return { state: "corrupt", reason: "the decrypted record is not valid JSON" };
  }
  const sealed = body as { boxId?: unknown; value?: unknown } | null;
  if (sealed?.boxId !== boxId) {
    // Right key, wrong box: this blob belongs to a different box's file.
    return { state: "corrupt", reason: "this record belongs to a different box" };
  }
  if (!("value" in sealed)) {
    return { state: "corrupt", reason: "the decrypted record has no value" };
  }
  return { state: "sealed", value: sealed.value };
}
