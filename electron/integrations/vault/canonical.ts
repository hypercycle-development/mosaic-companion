/**
 * Canonical serialization for Vault transactional records (§11.6).
 *
 * One serialization contract for everything that must be byte-comparable
 * across files and runs: journal payloads in `box-txn.json`, snapshots and
 * tombstones in `box-versions.json`. Both files share this module so a digest
 * computed over a journal record matches the digest computed over the same
 * record read back from the version log.
 *
 * The canonical form is JSON with object keys sorted (by UTF-16 code unit —
 * `Array.prototype.sort`'s default, locale-independent), no whitespace, UTF-8.
 * `JSON.stringify` alone is not enough: its key order follows insertion
 * order, so two writes of the same logical value could produce two different
 * byte strings — and two different digests — for identical content.
 *
 * Digests are *logical* (§11.6): they identify content, they are never used
 * as filenames, and equal digests do not by themselves collapse two records —
 * two distinct proposals may carry identical content and remain distinct.
 * The digest is verified in recovery R2 before any rollback, and when a
 * journal record is read back before its commit phase.
 *
 * Deliberately out of scope: size limits (§11.7) and all I/O. This module is
 * pure so recovery code can call it before anything on disk is touched.
 */

import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Serialize `value` canonically: sorted object keys, no whitespace, UTF-8.
 *
 * JSON semantics are preserved on purpose, not by accident:
 *   - `undefined` and function values in objects drop their key;
 *   - `undefined` (and holes) in an array become `null`;
 *   - `NaN` and `Infinity` become `null`.
 * A JSON-safe value therefore round-trips through
 * `JSON.parse(canonicalize(v))` exactly as it would through `JSON.stringify`.
 *
 * Arrays keep their order — order is significant. Object key order is not,
 * which is the entire point of sorting it.
 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    // JSON.stringify returns `undefined` (not a string) for a bare `undefined`
    // or a function; their canonical form is `null`, matching how they behave
    // inside a container.
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    // Array.from visits holes as `undefined`, which canonicalize maps to
    // `null` — same as JSON.stringify. `.map` would skip holes and corrupt
    // the byte count.
    return `[${Array.from(value, (item) => canonicalize(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const item = record[key];
    // JSON.stringify drops these; dropping them here keeps the sorted walk
    // and the JSON semantics in one place.
    if (item === undefined || typeof item === "function") continue;
    parts.push(`${JSON.stringify(key)}:${canonicalize(item)}`);
  }
  return `{${parts.join(",")}}`;
}

/** SHA-256 over a canonical string, as lowercase hex. */
export function digestOfCanonical(canonical: string): string {
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Convenience: canonicalize, then digest, in one step. */
export function canonicalDigest(value: unknown): string {
  return digestOfCanonical(canonicalize(value));
}

/**
 * Verify a digest against a canonical string — the R2 check before rollback,
 * and the read-back check before a journal record's commit phase.
 *
 * A mismatch means the record on disk is not the record that was written:
 * treat it as corrupt (§11.8), never as content to repair in place.
 */
export function digestMatches(canonical: string, digest: string): boolean {
  const expected = digestOfCanonical(canonical);
  if (expected.length !== digest.length) return false;
  return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(digest, "utf8"));
}
