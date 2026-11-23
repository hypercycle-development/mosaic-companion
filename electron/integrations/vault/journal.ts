/**
 * Vault Journal (WP0 step 3, #110 rev 4 §11).
 *
 * The journal (`box-txn.json`) is the write-ahead log of the five-phase
 * transaction J → V → C → P → delete-J (§11.1): everything to be written
 * lands here before any other file is touched. One file per box, sealed with
 * the record envelope (§11.2), canonical payload + digest (§11.6).
 *
 * Scope of this module (per the approved WP0 plan, step 3):
 *   - the journal record format and the J phase: append + read-back verify
 *   - R4: an unreadable/corrupt journal blocks all writes for the box
 *   - P1 (idempotency key check) and the one-in-flight-transaction rule
 *   - size limit MAX_JOURNAL_BYTES (§11.7), checked before append
 *
 * Deliberately NOT here: recovery rollbacks R2/R3, the version log, the
 * proposal integration (P2–P4), deleteBox records — later steps wire those.
 *
 * Single-instance assumption (§11.9): mutations of shared files happen in
 * the main process without file locking, so this module adds no lock of its
 * own. `app.requestSingleInstanceLock()` provides exactly one writer only
 * while `MOSAIC_ALLOW_MULTI_INSTANCE !== "1"`; when that flag is set the lock
 * is bypassed entirely. Multi-instance is sound only if every process uses a
 * separate, isolated `MOSAIC_USER_DATA_DIR`; several processes sharing one
 * userData profile are unsupported and can produce concurrent writes.
 */

import { app } from "electron";
import { createHash } from "node:crypto";
import fs from "fs";
import path from "path";

import { canonicalize, digestMatches } from "./canonical";
import { openRecord, sealRecord } from "./record-envelope";
import { writeFileAtomic } from "../../utils/atomicWrite";

/** §11.7: total box-txn.json budget. Overshoot refuses the write, never prunes. */
export const MAX_JOURNAL_BYTES = 1024 * 1024;

const journalDir = () => path.join(app.getPath("userData"), "vault-txn");

function journalPath(boxId: string): string {
  return path.join(journalDir(), `${boxId}.json`);
}

/** The one normative journal record shape (§11.2). */
export interface JournalRecord {
  /** Monotonic per box; reused as the global revision in the version log (D14). */
  seq: number;
  /** Primary idempotency key for the whole transaction (P1). */
  proposalId: string;
  kind: string;
  entryId?: string;
  /** SHA-256 over the canonical form of `payload` (§11.6). */
  canonicalDigest: string;
  /** The intent payload, stored canonicalized. */
  payload: unknown;
  createdAt: string;
}

export type JournalState =
  | { state: "empty" } // R1: nothing in flight; proceed normally
  | { state: "open"; record: JournalRecord } // one transaction in flight
  | { state: "corrupt"; reason: string }; // R4: block all writes for the box

/**
 * Read the journal for a box. Never throws, never repairs.
 *
 * A `legacy` (plaintext) journal is treated as corrupt: §11.2 requires the
 * sealed envelope, and a plaintext write-ahead log would silently lose the
 * guarantee it exists to provide. The bytes stay untouched for inspection.
 */
export function readJournal(boxId: string): JournalState {
  let raw: string;
  try {
    raw = fs.readFileSync(journalPath(boxId), "utf8");
  } catch (error) {
    // Absent is the normal R1 state — no journal is created before first write.
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { state: "empty" };
    }
    // Anything else (EACCES, EISDIR, I/O error) means the journal may exist but
    // cannot be read. Reporting that as `empty` would invite the next append to
    // overwrite the only trace of a transaction in flight (R4).
    return {
      state: "corrupt",
      reason: `the journal could not be read (${
        (error as NodeJS.ErrnoException | undefined)?.code ??
        (error instanceof Error ? error.message : String(error))
      })`,
    };
  }
  if (raw.length > MAX_JOURNAL_BYTES) {
    return {
      state: "corrupt",
      reason: `the journal exceeds ${MAX_JOURNAL_BYTES} bytes`,
    };
  }
  const opened = openRecord(boxId, raw);
  if (opened.state === "corrupt" || opened.state === "legacy") {
    return {
      state: "corrupt",
      reason:
        opened.state === "legacy"
          ? "the journal is not sealed (plaintext); refusing to trust it"
          : opened.reason,
    };
  }
  const value = opened.value;
  if (value === null || value === undefined) {
    return { state: "empty" };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return { state: "corrupt", reason: "the journal record is not a record object" };
  }
  const record = value as Record<string, unknown>;
  const missing = (["seq", "proposalId", "kind", "canonicalDigest", "payload", "createdAt"] as const).filter(
    (key) => !(key in record),
  );
  if (missing.length > 0) {
    return {
      state: "corrupt",
      reason: `the journal record is missing required fields: ${missing.join(", ")}`,
    };
  }
  if (typeof record.seq !== "number" || !Number.isInteger(record.seq) || record.seq < 1) {
    return { state: "corrupt", reason: "the journal record has an invalid seq" };
  }
  const canonical = canonicalize(record.payload);
  if (!digestMatches(canonical, String(record.canonicalDigest))) {
    return {
      state: "corrupt",
      reason: "the journal record's digest does not match its payload",
    };
  }
  return { state: "open", record: value as unknown as JournalRecord };
}

export type AppendResult =
  | { success: true; record: JournalRecord }
  | { success: false; error: string };

/**
 * Append the J-phase record for a transaction (§11.1 J, §11.2).
 *
 * Refuses (never repairs, never prunes, never falls back to plaintext) when:
 *   - the existing journal is corrupt (R4) — writes stay blocked for the box
 *   - a transaction is already in flight for the box (one at a time)
 *   - the same proposalId is already journaled (P1: resume, don't duplicate —
 *     the caller should recover the in-flight transaction instead)
 *   - the append would exceed MAX_JOURNAL_BYTES (§11.7)
 *   - the record cannot be sealed (no plaintext fallback, §11.2)
 *
 * Every append is verified by reading it back and re-checking the digest
 * before success is reported (§11.2 read-back, §11.6).
 *
 * `seq` is caller-supplied: it is the box's next global revision, owned by the
 * version log (D14), and reusing it in the journal keeps the two files on one
 * sequence (§11.2). Step 4 supplies it; until then callers pass 1.
 */
export function appendJournal(
  boxId: string,
  input: {
    /** Next per-box sequence (§11.2); supplied by the version log, not minted here. */
    seq: number;
    proposalId: string;
    kind: string;
    entryId?: string;
    payload: unknown;
    createdAt: string;
  },
): AppendResult {
  if (typeof boxId !== "string" || boxId.length === 0) {
    return { success: false, error: "boxId is required" };
  }
  if (!Number.isInteger(input.seq) || input.seq < 1) {
    return { success: false, error: "seq must be a positive integer" };
  }
  if (typeof input.proposalId !== "string" || input.proposalId.length === 0) {
    return { success: false, error: "proposalId is required" };
  }
  if (typeof input.kind !== "string" || input.kind.length === 0) {
    return { success: false, error: "kind is required" };
  }
  if (typeof input.createdAt !== "string" || Number.isNaN(Date.parse(input.createdAt))) {
    return { success: false, error: "createdAt must be an ISO timestamp" };
  }

  const existing = readJournal(boxId);
  if (existing.state === "corrupt") {
    return {
      success: false,
      error: `the journal is unreadable (${existing.reason}); writes are blocked for this box until it is recovered (R4)`,
    };
  }
  if (existing.state === "open") {
    if (existing.record.proposalId === input.proposalId) {
      return {
        success: false,
        error: `a transaction for proposal ${input.proposalId} is already in flight (P1); resume it instead of appending`,
      };
    }
    return {
      success: false,
      error: `a transaction is already in flight for this box (proposal ${existing.record.proposalId}, seq ${existing.record.seq}); only one transaction per box may be open`,
    };
  }

  // `seq` is not minted here: the journal is emptied after every transaction, so a
  // counter kept in this file would restart at 1 and break the "monotonic per box"
  // contract (§11.2). The caller passes the next revision from the version log (D14).
  const record: JournalRecord = {
    seq: input.seq,
    proposalId: input.proposalId,
    kind: input.kind,
    ...(input.entryId !== undefined ? { entryId: input.entryId } : {}),
    canonicalDigest: createHash("sha256")
      .update(canonicalize(input.payload), "utf8")
      .digest("hex"),
    payload: input.payload,
    createdAt: input.createdAt,
  };

  const canonicalRecord = canonicalize(record);
  // sealRecord throws rather than fall back to plaintext; this function's
  // contract is to *return* a refusal, so the throw is translated here. Either
  // way nothing is written: the box keeps its last verified state.
  let sealed: ReturnType<typeof sealRecord>;
  try {
    sealed = sealRecord(boxId, record);
  } catch (error) {
    return {
      success: false,
      error: `failed to seal the journal record: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (sealed.json.length > MAX_JOURNAL_BYTES) {
    return {
      success: false,
      error: `the journal record would exceed the ${MAX_JOURNAL_BYTES}-byte journal limit (§11.7)`,
    };
  }

  try {
    fs.mkdirSync(journalDir(), { recursive: true });
    writeFileAtomic(journalPath(boxId), sealed.json);
  } catch (error) {
    return {
      success: false,
      error: `failed to write the journal: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  // Read-back verification (§11.2/§11.6): the record on disk must be the
  // record we wrote, digest intact. A mismatch is corrupt, not retried.
  const verify = readJournal(boxId);
  if (
    verify.state !== "open" ||
    verify.record.proposalId !== input.proposalId ||
    verify.record.seq !== input.seq ||
    canonicalize(verify.record) !== canonicalRecord
  ) {
    return {
      success: false,
      error: "the journal read-back did not match the record that was written",
    };
  }
  return { success: true, record: verify.record };
}

export type DeleteResult = { success: true } | { success: false; error: string };

/**
 * Remove the journal record — the final phase (§11.1 "slett J").
 *
 * Only allowed when the journal currently holds a verified record: a delete
 * against an empty journal is a no-op success (idempotent completion), and a
 * delete against a corrupt journal is refused — the journal is the only
 * trace of what was under way (R4).
 */
export function clearJournal(boxId: string): DeleteResult {
  const existing = readJournal(boxId);
  if (existing.state === "corrupt") {
    return {
      success: false,
      error: `the journal is unreadable (${existing.reason}); it is kept for inspection (R4)`,
    };
  }
  if (existing.state === "empty") {
    return { success: true };
  }
  try {
    fs.unlinkSync(journalPath(boxId));
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: `failed to remove the journal: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}
