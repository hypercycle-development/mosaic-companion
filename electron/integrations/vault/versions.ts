/**
 * Vault version log — per-box revision sequence, snapshots and tombstones
 * (WP0 step 4, #110 rev 4 §11.2, D13/D14/D15/D16).
 *
 * The journal (`box-txn.json`) records what a transaction *intends* to do. It is
 * emptied after every transaction, so it cannot answer the questions asked
 * afterwards: "what did this entry look like before?" and "which revision is
 * this?". This module is that answer, and it owns the sequence both files use.
 *
 *   D14 — one global per-box revision number. The number is minted HERE and
 *         nowhere else; the journal borrows it at J-phase instead of keeping its
 *         own counter, which would restart at 1 after every cleared journal and
 *         break "monotonic per box". Both files name a revision by the same
 *         integer.
 *
 *   D13/D15 — eager retention. The snapshot is captured and written at commit
 *         time, in the same atomic write that advances the sequence — not
 *         computed later from the live box file. Lazy retention leaves the box
 *         itself as the only copy of "before", which the next write overwrites,
 *         so the guarantee would hold only until someone needed it. The
 *         obligation that comes with eager retention is discharged here: a
 *         revision never advances except in the write that stores its snapshot.
 *
 *   D17 — `lastSeq` is stored, not derived. How far a box's numbering has run
 *         is a fact about the box, not a function of how many rows survive in
 *         the file. Deriving it (`revisions.length + 1`) makes the sequence a
 *         consequence of retention: the first prune would rewind it, and the
 *         next append would mint a number that was already handed out. So the
 *         highest number ever recorded is persisted in its own field, and
 *         retention may shorten `revisions` without touching it.
 *
 * Deletion is not a missing row. An entry that is gone gets a tombstone (D14)
 * carrying the digest of the snapshot it supersedes, so a restore can prove it
 * revives the content that was actually deleted.
 *
 * Pruning policy is not settled here: a write that would exceed
 * MAX_VERSIONS_BYTES is refused rather than trimmed, because dropping the oldest
 * snapshot on the quiet is the failure retention exists to prevent. When
 * retention does run (§11.11) it goes through one deliberate path that shortens
 * `revisions` and leaves `lastSeq` alone. Nothing here repairs either — a log
 * that exists and cannot be understood blocks writes for the box (§11.3 R4) and
 * is left on disk intact.
 *
 * Deliberately NOT here: transaction orchestration, recovery rules R1–R4 over
 * the journal, and any pruning UI. Step 4 supplies the sequence and the records;
 * wiring them into the write path is step 5.
 */

import fs from "fs";
import path from "path";

import { app } from "electron";

import { writeFileAtomic } from "../../utils/atomicWrite";
import { canonicalDigest, canonicalize, digestMatches } from "./canonical";
import { openRecord, sealRecord } from "./record-envelope";

/**
 * Hard ceiling for one box's version log (§11.7).
 *
 * Same order of magnitude as the journal limit, for the same reason: a sealed
 * file is read and written whole, so its size bounds the cost of every read.
 * With eager retention (D15) the limit is a safety net, not an expected state:
 * retention runs in the same write, so normal operation never approaches it.
 */
export const MAX_VERSIONS_BYTES = 1024 * 1024;

/**
 * The shape of a log this build can read (§11.11).
 *
 * Written into every record and checked on every read. A log from a future build
 * is refused as unreadable rather than guessed at: a field this module does not
 * know about may be one it is about to overwrite.
 */
export const VERSION_LOG_FORMAT = 1;

/** A snapshot: the entry's value as it was *before* the write that follows it. */
export interface SnapshotRevision {
  /** Global per-box revision (§11.2), minted by this module. */
  seq: number;
  kind: "snapshot";
  entryId: string;
  /** The prior value, verbatim. */
  content: unknown;
  /** Logical digest of `content` (§11.6), verified on read. */
  digest: string;
  createdAt: string;
}

/**
 * A tombstone: the entry was deleted at this revision.
 *
 * `previousDigest` is the digest of the snapshot this revision supersedes, or
 * `null` when the entry is deleted with no recorded history — a real case for
 * content written before the version log existed. It is what makes a later
 * restore checkable: the revived content must hash to the value the delete was
 * recorded against.
 */
export interface TombstoneRevision {
  seq: number;
  kind: "tombstone";
  entryId: string;
  content: null;
  previousDigest: string | null;
  createdAt: string;
}

export type Revision = SnapshotRevision | TombstoneRevision;

/** The sealed body of `<boxId>.json`. */
export interface VersionLog {
  boxId: string;
  /** The record shape; see `VERSION_LOG_FORMAT`. */
  formatVersion: typeof VERSION_LOG_FORMAT;
  /**
   * The highest revision ever recorded for this box — 0 when none has been.
   *
   * Persisted, not derived (D17). The next revision is `lastSeq + 1`, and that
   * is the only reading of the field: it never goes backwards, and a log whose
   * `revisions` have been shortened still reports the numbering the box reached.
   */
  lastSeq: number;
  /**
   * Ordered by `seq`, oldest first. Not necessarily starting at 1: retention
   * removes the oldest rows, so a gap at the head is expected. The newest row
   * always carries `lastSeq`.
   */
  revisions: Revision[];
}

export type VersionLogState =
  | { state: "empty" } // nothing written yet; next seq is 1
  | { state: "open"; log: VersionLog }
  | { state: "corrupt"; reason: string }; // R4: block all writes for the box

export type RevisionResult =
  | { success: true; log: VersionLog; revision: Revision }
  | { success: false; error: string };

export type SeqResult =
  | { success: true; seq: number }
  | { success: false; error: string };

const HEX_DIGEST = /^[0-9a-f]{64}$/;

function versionsDir(): string {
  return path.join(app.getPath("userData"), "vault-versions");
}

function versionsPath(boxId: string): string {
  return path.join(versionsDir(), `${boxId}.json`);
}

/**
 * Validate the shape of a decrypted log. Pure: no I/O, no mutation.
 *
 * Two invariants carry the weight now that the number is stored rather than
 * counted: the revisions are strictly ordered, and they end at `lastSeq`.
 * Together they fail on a duplicate, on a log that lost its tail, and on a
 * `lastSeq` advanced by a write whose snapshot never landed. Operationally those
 * mean one thing — the numbering can no longer be trusted — so they are reported
 * the same way and the file is left alone.
 *
 * What is deliberately not required is that the rows are contiguous: retention
 * drops the oldest snapshots, so a log may legitimately begin at revision 40 of
 * 61. Only the head may be missing — the tail must reach `lastSeq`, which is
 * what catches a truncation.
 */
function validate(boxId: string, value: unknown): VersionLogState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { state: "corrupt", reason: "the version log is not a record object" };
  }
  const log = value as Record<string, unknown>;
  if (log.boxId !== boxId) {
    // Right key, wrong box: the sealed blob names a different box than the file.
    return { state: "corrupt", reason: "the version log belongs to a different box" };
  }
  if (log.formatVersion !== VERSION_LOG_FORMAT) {
    return {
      state: "corrupt",
      reason: `the version log is format ${String(
        log.formatVersion,
      )}, and this build reads format ${VERSION_LOG_FORMAT}`,
    };
  }
  if (
    typeof log.lastSeq !== "number" ||
    !Number.isInteger(log.lastSeq) ||
    log.lastSeq < 0
  ) {
    return { state: "corrupt", reason: "the version log has an invalid lastSeq" };
  }
  if (!Array.isArray(log.revisions)) {
    return { state: "corrupt", reason: "the version log has no revisions array" };
  }
  if (log.revisions.length === 0 && log.lastSeq !== 0) {
    return {
      state: "corrupt",
      reason: `the version log records no revisions but claims lastSeq ${log.lastSeq}`,
    };
  }

  const revisions = log.revisions;
  let previousSeq = 0;
  for (let index = 0; index < revisions.length; index += 1) {
    const raw = revisions[index];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {
        state: "corrupt",
        reason: `position ${index + 1} in the version log is not a record object`,
      };
    }
    const revision = raw as Record<string, unknown>;
    if (
      typeof revision.seq !== "number" ||
      !Number.isInteger(revision.seq) ||
      revision.seq < 1
    ) {
      return {
        state: "corrupt",
        reason: `the revision at position ${index + 1} has an invalid seq`,
      };
    }
    // Strictly increasing covers both a duplicate and an out-of-order row; the
    // ceiling keeps a row from outrunning the number the log claims to have
    // reached.
    if (revision.seq <= previousSeq) {
      return {
        state: "corrupt",
        reason: `revision ${revision.seq} follows revision ${previousSeq}; revisions must strictly increase`,
      };
    }
    if (revision.seq > log.lastSeq) {
      return {
        state: "corrupt",
        reason: `revision ${revision.seq} is beyond the log's lastSeq ${log.lastSeq}`,
      };
    }
    previousSeq = revision.seq;
    if (revision.kind !== "snapshot" && revision.kind !== "tombstone") {
      return {
        state: "corrupt",
        reason: `revision ${revision.seq} has an unknown kind`,
      };
    }
    if (typeof revision.entryId !== "string" || revision.entryId.length === 0) {
      return { state: "corrupt", reason: `revision ${revision.seq} has no entryId` };
    }
    if (
      typeof revision.createdAt !== "string" ||
      Number.isNaN(Date.parse(revision.createdAt))
    ) {
      return {
        state: "corrupt",
        reason: `revision ${revision.seq} has an invalid createdAt`,
      };
    }
    if (revision.kind === "snapshot") {
      if (!("content" in revision)) {
        return {
          state: "corrupt",
          reason: `revision ${revision.seq} is a snapshot with no content`,
        };
      }
      const digest = revision.digest;
      if (typeof digest !== "string" || !HEX_DIGEST.test(digest)) {
        return {
          state: "corrupt",
          reason: `revision ${revision.seq} has an invalid digest`,
        };
      }
      // §11.6: the digest must match the content it claims to describe. A
      // mismatch is not repairable — the content is unattested, and serving it
      // as history would launder it past the check that exists to catch this.
      if (!digestMatches(canonicalize(revision.content), digest)) {
        return {
          state: "corrupt",
          reason: `revision ${revision.seq}'s digest does not match its content`,
        };
      }
    } else {
      if (!("content" in revision) || revision.content !== null) {
        return {
          state: "corrupt",
          reason: `revision ${revision.seq} is a tombstone with content`,
        };
      }
      const previous = revision.previousDigest;
      if (
        previous !== null &&
        (typeof previous !== "string" || !HEX_DIGEST.test(previous))
      ) {
        return {
          state: "corrupt",
          reason: `revision ${revision.seq} has an invalid previousDigest`,
        };
      }
    }
  }

  // The newest row must be the highest number the log claims. Without this an
  // append could advance `lastSeq` past a tail that never landed, and the
  // number would be spent on a revision that does not exist.
  if (revisions.length > 0 && previousSeq !== log.lastSeq) {
    return {
      state: "corrupt",
      reason: `the version log records revisions up to ${previousSeq} but claims lastSeq ${log.lastSeq}`,
    };
  }

  return { state: "open", log: value as unknown as VersionLog };
}

/**
 * Read the version log for a box. Never throws, never repairs.
 *
 * A plaintext (`legacy`) log is treated as corrupt for the same reason the
 * journal does (§11.2): history written in the clear is not history this module
 * can stand behind, and re-sealing it here would launder it. The bytes stay
 * untouched for inspection.
 */
export function readVersions(boxId: string): VersionLogState {
  let raw: string;
  try {
    raw = fs.readFileSync(versionsPath(boxId), "utf8");
  } catch (error) {
    // Absent is the normal starting state — no file is created before a write.
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { state: "empty" };
    }
    // Anything else (EACCES, EISDIR, I/O error) means the log may exist but
    // cannot be read. Calling that `empty` would invite the next append to
    // overwrite the only copy of the box's history (R4).
    return {
      state: "corrupt",
      reason: `the version log could not be read (${
        (error as NodeJS.ErrnoException | undefined)?.code ??
        (error instanceof Error ? error.message : String(error))
      })`,
    };
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_VERSIONS_BYTES) {
    return {
      state: "corrupt",
      reason: `the version log exceeds ${MAX_VERSIONS_BYTES} bytes`,
    };
  }
  const opened = openRecord(boxId, raw);
  if (opened.state === "legacy") {
    return {
      state: "corrupt",
      reason: "the version log is not sealed (plaintext); refusing to trust it",
    };
  }
  if (opened.state === "corrupt") {
    return { state: "corrupt", reason: opened.reason };
  }
  return validate(boxId, opened.value);
}

/**
 * The revision the next commit should use (D14).
 *
 * A read, not a reservation: it mints nothing and writes nothing, so a
 * transaction that aborts before its J-phase leaves no trace here. The journal
 * takes this number at J-phase and hands it back to `appendSnapshot` at commit,
 * where it is checked against the log. That keeps the two files on one sequence
 * without ever writing a version record for a transaction that did not happen.
 */
export function peekNextSeq(boxId: string): SeqResult {
  const existing = readVersions(boxId);
  if (existing.state === "corrupt") {
    return {
      success: false,
      error: `the version log is unreadable (${existing.reason}); writes are blocked for this box until it is recovered (R4)`,
    };
  }
  return {
    success: true,
    seq: existing.state === "empty" ? 1 : existing.log.lastSeq + 1,
  };
}

/** The most recent snapshot recorded for one entry, if any. */
export function latestSnapshot(
  boxId: string,
  entryId: string,
): SnapshotRevision | undefined {
  const existing = readVersions(boxId);
  if (existing.state !== "open") return undefined;
  for (let index = existing.log.revisions.length - 1; index >= 0; index -= 1) {
    const revision = existing.log.revisions[index];
    if (revision.kind === "snapshot" && revision.entryId === entryId) {
      return revision;
    }
  }
  return undefined;
}

/** All revisions recorded for one entry, oldest first. */
export function revisionsFor(boxId: string, entryId: string): Revision[] {
  const existing = readVersions(boxId);
  if (existing.state !== "open") return [];
  return existing.log.revisions.filter((r) => r.entryId === entryId);
}

/**
 * Append a snapshot revision — the value an entry had before the pending write.
 *
 * `seq` is not counted locally: the caller passes the number it took from
 * `peekNextSeq` at J-phase, and a mismatch is refused rather than corrected. A
 * gap means another writer advanced the log, or a commit is being replayed;
 * either way the safe outcome is to write nothing.
 */
export function appendSnapshot(
  boxId: string,
  input: {
    /** The revision this snapshot belongs to (from `peekNextSeq`). */
    seq: number;
    entryId: string;
    /** The entry's prior value; any JSON-safe value. */
    content: unknown;
    createdAt: string;
  },
): RevisionResult {
  return append(boxId, input, (seq) => ({
    seq,
    kind: "snapshot",
    entryId: input.entryId,
    content: input.content,
    digest: canonicalDigest(input.content),
    createdAt: input.createdAt,
  }));
}

/**
 * Append a tombstone revision — the entry was deleted at this revision.
 *
 * `previousDigest` is taken from the log when the caller does not supply it, so
 * the common case records the link automatically. An entry deleted with no
 * history in the log gets `null`, recorded as what it is rather than
 * back-filled with a guess.
 */
export function appendTombstone(
  boxId: string,
  input: {
    seq: number;
    entryId: string;
    previousDigest?: string | null;
    createdAt: string;
  },
): RevisionResult {
  return append(boxId, input, (seq) => ({
    seq,
    kind: "tombstone",
    entryId: input.entryId,
    content: null,
    previousDigest:
      input.previousDigest !== undefined
        ? input.previousDigest
        : (latestSnapshot(boxId, input.entryId)?.digest ?? null),
    createdAt: input.createdAt,
  }));
}

/**
 * How many snapshot revisions per entry the log keeps (§11.11 D13).
 *
 * The entry's *first* snapshot is kept on top of these, so a restore can always
 * go back to where the entry started; the newest {@link KEEP_SNAPSHOTS_PER_ENTRY}
 * are what a user can realistically undo to. Tombstones are never pruned.
 */
export const KEEP_SNAPSHOTS_PER_ENTRY = 20;

/**
 * Apply D13 retention to a list of revisions (§11.11).
 *
 * Per entry: the newest {@link KEEP_SNAPSHOTS_PER_ENTRY} snapshots plus the
 * entry's first snapshot. Tombstones are left alone (D16) so a delete stays
 * visible as history even when the snapshots around it age out.
 *
 * Called from `append` *after* the new revision is added and *before* sealing,
 * so the revision just written can never be pruned (it is the newest for its
 * entry) and the size check sees the bytes retention actually leaves behind.
 * Pruning is self-healing: a log that already holds more than the limit is
 * trimmed on its next write, with no separate compact step.
 */
function prune(revisions: Revision[]): Revision[] {
  const snapshotsByEntry = new Map<string, SnapshotRevision[]>();
  for (const revision of revisions) {
    if (revision.kind !== "snapshot") continue;
    const list = snapshotsByEntry.get(revision.entryId);
    if (list === undefined) {
      snapshotsByEntry.set(revision.entryId, [revision]);
    } else {
      list.push(revision);
    }
  }

  // Object identity, not seq: `revisions` is the array being written, so the
  // rows kept here are the exact objects that go to disk.
  const keep = new Set<Revision>();
  for (const snapshots of snapshotsByEntry.values()) {
    keep.add(snapshots[0]);
    const newest = snapshots.slice(-KEEP_SNAPSHOTS_PER_ENTRY);
    for (const snapshot of newest) keep.add(snapshot);
  }

  return revisions.filter(
    (revision) => revision.kind === "tombstone" || keep.has(revision),
  );
}

/** Shared append path: read, check the sequence, seal, write, read back. */
function append(
  boxId: string,
  input: { seq: number; entryId: string; createdAt: string },
  build: (seq: number) => Revision,
): RevisionResult {
  if (typeof boxId !== "string" || boxId.length === 0) {
    return { success: false, error: "boxId is required" };
  }
  if (typeof input.entryId !== "string" || input.entryId.length === 0) {
    return { success: false, error: "entryId is required" };
  }
  if (
    typeof input.createdAt !== "string" ||
    Number.isNaN(Date.parse(input.createdAt))
  ) {
    return { success: false, error: "createdAt must be an ISO timestamp" };
  }
  if (!Number.isInteger(input.seq) || input.seq < 1) {
    return { success: false, error: "seq must be a positive integer" };
  }

  const existing = readVersions(boxId);
  if (existing.state === "corrupt") {
    return {
      success: false,
      error: `the version log is unreadable (${existing.reason}); writes are blocked for this box until it is recovered (R4)`,
    };
  }

  const revisions = existing.state === "empty" ? [] : existing.log.revisions;
  const expected = existing.state === "empty" ? 1 : existing.log.lastSeq + 1;
  if (input.seq !== expected) {
    return {
      success: false,
      error: `seq ${input.seq} is not the next revision for this box (expected ${expected}); revision numbers may not be reused or skipped`,
    };
  }

  const revision = build(input.seq);
  const next: VersionLog = {
    boxId,
    formatVersion: VERSION_LOG_FORMAT,
    lastSeq: input.seq,
    // Retention runs here — inside the same write, after the new revision is in
    // the list (§11.11 D15). `lastSeq` is *not* recomputed from the pruned
    // list: revision numbers are spent, not reclaimed, so a prune never hands
    // the same number out twice.
    revisions: prune([...revisions, revision]),
  };

  // Seal and encode before touching the disk: a `sealRecord` failure (missing
  // key, crypto error) then leaves the log exactly as it was rather than half
  // written, and the size check below sees the real bytes that would land.
  //
  // `sealRecord` throws rather than degrading — it has no plaintext fallback —
  // so the throw is caught here and turned into the same refusal shape as every
  // other failure in this function. `sealed.json` is the file body; the
  // envelope's leading fields are not ours to write.
  let sealed: string;
  try {
    sealed = sealRecord(boxId, next).json;
  } catch (error) {
    return {
      success: false,
      error: `the version log could not be sealed (${
        error instanceof Error ? error.message : String(error)
      }); no revision was recorded`,
    };
  }
  const bytes = Buffer.byteLength(sealed, "utf8");
  if (bytes > MAX_VERSIONS_BYTES) {
    return {
      success: false,
      error: `this write would take the version log to ${bytes} bytes, over the ${MAX_VERSIONS_BYTES}-byte limit; no revision was recorded`,
    };
  }

  try {
    fs.mkdirSync(versionsDir(), { recursive: true });
    writeFileAtomic(versionsPath(boxId), sealed);
  } catch (error) {
    return {
      success: false,
      error: `the version log could not be written (${
        error instanceof Error ? error.message : String(error)
      })`,
    };
  }

  // Read back through the same validating path the next reader will use. The
  // write is atomic, so this cannot see a half file; what it catches is the
  // write that succeeded and still does not round-trip — the case where
  // reporting `success` would hand the caller a revision number that the log
  // does not actually contain.
  const written = readVersions(boxId);
  if (written.state !== "open" || written.log.lastSeq !== input.seq) {
    return {
      success: false,
      error: `the version log did not read back after writing revision ${input.seq}; the box must be recovered before its next write`,
    };
  }

  return { success: true, log: written.log, revision };
}

