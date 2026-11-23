/**
 * Vault version log — the format contract
 * (WP0 step 4, #110 rev 4 §11.2, D14/D16). Run with:
 *
 *   npm run test:vault-versions
 *
 * Under test is the *shape* of `<boxId>.json`, not the pruning policy. The log
 * stores `formatVersion` and `lastSeq` in the file itself, which buys two things
 * this suite exists to pin down:
 *
 *   - a reader can tell a file from a future build from one that is scrambled,
 *     instead of guessing at fields it does not know;
 *   - how far the numbering has run is a fact about the box, not a count of
 *     surviving rows, so retention may shorten `revisions` without the next
 *     append minting a number that was already handed out.
 *
 * Every way of breaking the file — wrong format, rewound tail, duplicate row,
 * unattested digest, plaintext — is asserted to read as `corrupt` and to block
 * the box, because the alternative (repair on the quiet) is how history gets
 * laundered.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  MAX_VERSIONS_BYTES,
  VERSION_LOG_FORMAT,
  appendSnapshot,
  appendTombstone,
  latestSnapshot,
  peekNextSeq,
  readVersions,
} from "../../electron/integrations/vault/versions";
import { canonicalDigest } from "../../electron/integrations/vault/canonical";
import { sealRecord } from "../../electron/integrations/vault/record-envelope";
import {
  enableStubRoundTrip,
  resetSafeStorage,
  resetUserData,
  userDataDir,
} from "../stubs/electron";

// =============================================================================
// harness
// =============================================================================

let failures = 0;

function test(name: string, fn: () => void): void {
  // resetUserData only empties the directory. Sealing goes through
  // safeStorage, whose stub decrypt throws unless a test opts in — and the
  // envelope verifies on the way out, so every case here needs it.
  resetUserData();
  resetSafeStorage();
  enableStubRoundTrip();
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL ${name}`);
    console.log(
      `       ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

// =============================================================================
// fixtures
// =============================================================================

const BOX = "box-alpha";
const ENTRY = "entry-1";
const AT = "2026-01-01T00:00:00.000Z";

function versionsDir(): string {
  return path.join(userDataDir, "vault-versions");
}

function versionsPath(boxId: string): string {
  return path.join(versionsDir(), `${boxId}.json`);
}

/** Put a body on disk exactly as a committed write would, sealed and all. */
function writeSealed(boxId: string, body: unknown): void {
  fs.mkdirSync(versionsDir(), { recursive: true });
  fs.writeFileSync(versionsPath(boxId), sealRecord(boxId, body).json, "utf8");
}

/** Put bytes on disk that never went through the envelope — hostile on purpose. */
function writeRaw(boxId: string, text: string): void {
  fs.mkdirSync(versionsDir(), { recursive: true });
  fs.writeFileSync(versionsPath(boxId), text, "utf8");
}

function snapshotRow(
  seq: number,
  content: unknown = { text: `value ${seq}` },
  entryId: string = ENTRY,
): Record<string, unknown> {
  return {
    seq,
    kind: "snapshot",
    entryId,
    content,
    digest: canonicalDigest(content),
    createdAt: AT,
  };
}

function tombstoneRow(
  seq: number,
  previousDigest: string | null = null,
  entryId: string = ENTRY,
): Record<string, unknown> {
  return {
    seq,
    kind: "tombstone",
    entryId,
    content: null,
    previousDigest,
    createdAt: AT,
  };
}

/** A log around whatever rows a case wants to subject to `validate`. */
function logBody(
  revisions: Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const head = revisions.length > 0 ? revisions[revisions.length - 1].seq : 0;
  return {
    boxId: BOX,
    formatVersion: VERSION_LOG_FORMAT,
    lastSeq: head,
    revisions,
    ...overrides,
  };
}

function expectCorrupt(state: ReturnType<typeof readVersions>, match: RegExp) {
  assert.equal(state.state, "corrupt", "expected the log to read as corrupt");
  if (state.state !== "corrupt") return;
  assert.match(state.reason, match);
}

// =============================================================================
// the sequence
// =============================================================================

section("sequence");

test("an absent log is empty, not corrupt, and starts at revision 1", () => {
  assert.deepEqual(readVersions(BOX), { state: "empty" });
  const peeked = peekNextSeq(BOX);
  assert.equal(peeked.success, true);
  if (peeked.success) assert.equal(peeked.seq, 1);
});

test("peeking mints nothing — no file appears until a revision is recorded", () => {
  peekNextSeq(BOX);
  assert.equal(fs.existsSync(versionsPath(BOX)), false);
  assert.deepEqual(readVersions(BOX), { state: "empty" });
});

test("a snapshot is recorded at the revision it was handed", () => {
  const content = { text: "before the write" };
  const result = appendSnapshot(BOX, {
    seq: 1,
    entryId: ENTRY,
    content,
    createdAt: AT,
  });
  assert.equal(result.success, true, result.success ? "" : result.error);
  if (!result.success) return;

  assert.equal(result.revision.seq, 1);
  assert.equal(result.revision.kind, "snapshot");
  assert.equal(result.log.boxId, BOX);
  assert.equal(result.log.formatVersion, VERSION_LOG_FORMAT);
  assert.equal(result.log.lastSeq, 1);
  assert.equal(result.log.revisions.length, 1);
});

test("a snapshot keeps the prior value verbatim and attests it by digest", () => {
  const content = {
    nested: { list: [1, "to", null], flag: true },
    text: "kvittering",
  };
  const result = appendSnapshot(BOX, {
    seq: 1,
    entryId: ENTRY,
    content,
    createdAt: AT,
  });
  assert.equal(result.success, true, result.success ? "" : result.error);
  if (!result.success || result.revision.kind !== "snapshot") return;

  assert.deepEqual(result.revision.content, content);
  assert.equal(result.revision.digest, canonicalDigest(content));
});

test("revisions accumulate in order and lastSeq tracks the head", () => {
  for (const seq of [1, 2, 3]) {
    const result = appendSnapshot(BOX, {
      seq,
      entryId: ENTRY,
      content: { n: seq },
      createdAt: AT,
    });
    assert.equal(result.success, true, result.success ? "" : result.error);
  }
  const read = readVersions(BOX);
  assert.equal(read.state, "open");
  if (read.state !== "open") return;

  assert.deepEqual(
    read.log.revisions.map((revision) => revision.seq),
    [1, 2, 3],
  );
  assert.equal(read.log.lastSeq, 3);

  const peeked = peekNextSeq(BOX);
  assert.equal(peeked.success, true);
  if (peeked.success) assert.equal(peeked.seq, 4);
});

test("the first revision cannot be 2 — the sequence starts at 1 or not at all", () => {
  const result = appendSnapshot(BOX, {
    seq: 2,
    entryId: ENTRY,
    content: { n: 1 },
    createdAt: AT,
  });
  assert.equal(result.success, false);
  if (!result.success) assert.match(result.error, /expected 1/);
  assert.deepEqual(readVersions(BOX), { state: "empty" });
});

test("a skipped revision is refused and records nothing", () => {
  appendSnapshot(BOX, {
    seq: 1,
    entryId: ENTRY,
    content: { n: 1 },
    createdAt: AT,
  });
  const result = appendSnapshot(BOX, {
    seq: 3,
    entryId: ENTRY,
    content: { n: 2 },
    createdAt: AT,
  });
  assert.equal(result.success, false);
  if (!result.success) assert.match(result.error, /expected 2/);

  const read = readVersions(BOX);
  assert.equal(read.state, "open");
  if (read.state === "open") {
    assert.equal(read.log.lastSeq, 1);
    assert.equal(read.log.revisions.length, 1);
  }
});

test("a reused revision number is refused — D14 forbids handing one out twice", () => {
  appendSnapshot(BOX, {
    seq: 1,
    entryId: ENTRY,
    content: { n: 1 },
    createdAt: AT,
  });
  const result = appendSnapshot(BOX, {
    seq: 1,
    entryId: ENTRY,
    content: { n: 2 },
    createdAt: AT,
  });
  assert.equal(result.success, false);
  if (!result.success) {
    assert.match(result.error, /may not be reused or skipped/);
  }

  const read = readVersions(BOX);
  assert.equal(read.state, "open");
  if (read.state === "open") {
    assert.equal(read.log.lastSeq, 1);
    assert.equal(read.log.revisions.length, 1);
  }
});

test("append refuses malformed input before it touches the disk", () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [
      { seq: 0, entryId: ENTRY, content: {}, createdAt: AT },
      /positive integer/,
    ],
    [
      { seq: 1.5, entryId: ENTRY, content: {}, createdAt: AT },
      /positive integer/,
    ],
    [{ seq: 1, entryId: "", content: {}, createdAt: AT }, /entryId is required/],
    [
      { seq: 1, entryId: ENTRY, content: {}, createdAt: "yesterday" },
      /ISO timestamp/,
    ],
  ];
  for (const [input, match] of cases) {
    const result = appendSnapshot(BOX, input as never);
    assert.equal(result.success, false, JSON.stringify(input));
    if (!result.success) assert.match(result.error, match);
  }
  assert.equal(fs.existsSync(versionsPath(BOX)), false);
});

// =============================================================================
// the file on disk
// =============================================================================

section("on disk");

test("the log is sealed — no entry content appears in the bytes", () => {
  const secret = "the value that must not sit in the clear";
  appendSnapshot(BOX, {
    seq: 1,
    entryId: ENTRY,
    content: { text: secret },
    createdAt: AT,
  });
  const raw = fs.readFileSync(versionsPath(BOX), "utf8");
  assert.equal(raw.includes(secret), false);
  assert.equal(readVersions(BOX).state, "open");
});

test("a plaintext log is corrupt, not adopted (§11.2)", () => {
  writeRaw(BOX, JSON.stringify(logBody([snapshotRow(1)])));
  // The envelope is what refuses it: a plaintext body is record-shaped but carries no
  // sealed blob, so it is reported as such rather than adopted as a legacy record.
  expectCorrupt(
    readVersions(BOX),
    /neither a value nor an encrypted blob|not sealed|plaintext/,
  );
});

test("a log sealed for another box is refused by the envelope", () => {
  fs.mkdirSync(versionsDir(), { recursive: true });
  fs.writeFileSync(
    versionsPath(BOX),
    sealRecord("box-somewhere-else", logBody([snapshotRow(1)])).json,
    "utf8",
  );
  expectCorrupt(readVersions(BOX), /box/i);
});

test("a log over the size ceiling is refused rather than read", () => {
  writeRaw(BOX, "x".repeat(MAX_VERSIONS_BYTES + 1));
  expectCorrupt(readVersions(BOX), /exceeds/);
});

test("a write that would cross the ceiling is refused, and the log is left alone", () => {
  appendSnapshot(BOX, {
    seq: 1,
    entryId: ENTRY,
    content: { n: 1 },
    createdAt: AT,
  });

  // Big enough that the sealed, base64-encoded body cannot fit under the cap.
  const huge = "x".repeat(MAX_VERSIONS_BYTES);
  const result = appendSnapshot(BOX, {
    seq: 2,
    entryId: ENTRY,
    content: { huge },
    createdAt: AT,
  });
  assert.equal(result.success, false);

  const read = readVersions(BOX);
  assert.equal(read.state, "open");
  if (read.state === "open") {
    assert.equal(read.log.lastSeq, 1);
    assert.equal(read.log.revisions.length, 1);
  }
});

test("an unreadable path is corrupt, not empty — R4 blocks rather than overwrites", () => {
  // A directory where the file should be: the read fails with something other
  // than ENOENT, which must never be mistaken for "no history yet".
  fs.mkdirSync(versionsPath(BOX), { recursive: true });
  expectCorrupt(readVersions(BOX), /could not be read/);
});

// =============================================================================
// validate(): the stored format
// =============================================================================

section("stored format");

test("a log from a future build is refused, not guessed at", () => {
  writeSealed(
    BOX,
    logBody([snapshotRow(1)], { formatVersion: VERSION_LOG_FORMAT + 1 }),
  );
  expectCorrupt(readVersions(BOX), /format 2/);
});

test("a missing or malformed lastSeq is corrupt", () => {
  for (const lastSeq of [undefined, -1, 1.5, "3", null]) {
    resetUserData();
    writeSealed(BOX, logBody([snapshotRow(1)], { lastSeq }));
    expectCorrupt(readVersions(BOX), /lastSeq/);
  }
});

test("a log with no revisions array is corrupt", () => {
  writeSealed(BOX, logBody([], { revisions: "nope" }));
  expectCorrupt(readVersions(BOX), /no revisions array/);
});

test("a log that records nothing but claims a lastSeq is corrupt", () => {
  writeSealed(BOX, logBody([], { lastSeq: 5 }));
  expectCorrupt(readVersions(BOX), /records no revisions but claims lastSeq 5/);
});

test("a duplicate revision is corrupt", () => {
  writeSealed(BOX, logBody([snapshotRow(1), snapshotRow(1)], { lastSeq: 1 }));
  expectCorrupt(readVersions(BOX), /strictly increase/);
});

test("an out-of-order revision is corrupt", () => {
  writeSealed(BOX, logBody([snapshotRow(2), snapshotRow(1)], { lastSeq: 2 }));
  expectCorrupt(readVersions(BOX), /strictly increase/);
});

test("a revision beyond lastSeq is corrupt", () => {
  writeSealed(BOX, logBody([snapshotRow(1), snapshotRow(2)], { lastSeq: 1 }));
  expectCorrupt(readVersions(BOX), /beyond the log's lastSeq/);
});

test("a tail that stops short of lastSeq is corrupt — this catches a truncation", () => {
  writeSealed(BOX, logBody([snapshotRow(1), snapshotRow(2)], { lastSeq: 3 }));
  expectCorrupt(readVersions(BOX), /up to 2 but claims lastSeq 3/);
});

test("a snapshot whose digest does not match its content is corrupt (§11.6)", () => {
  const row = snapshotRow(1);
  writeSealed(
    BOX,
    logBody([{ ...row, digest: canonicalDigest({ other: true }) }]),
  );
  expectCorrupt(readVersions(BOX), /digest does not match its content/);
});

test("a snapshot with no content, or a malformed digest, is corrupt", () => {
  const withoutContent = snapshotRow(1);
  delete withoutContent.content;
  writeSealed(BOX, logBody([withoutContent]));
  expectCorrupt(readVersions(BOX), /snapshot with no content/);

  resetUserData();
  writeSealed(BOX, logBody([{ ...snapshotRow(1), digest: "abc" }]));
  expectCorrupt(readVersions(BOX), /invalid digest/);
});

test("a tombstone carrying content is corrupt; a bad previousDigest is corrupt", () => {
  writeSealed(
    BOX,
    logBody([{ ...tombstoneRow(1), content: { text: "still here" } }]),
  );
  expectCorrupt(readVersions(BOX), /tombstone with content/);

  resetUserData();
  writeSealed(
    BOX,
    logBody([{ ...tombstoneRow(1), previousDigest: "not-a-digest" }]),
  );
  expectCorrupt(readVersions(BOX), /invalid previousDigest/);
});

test("an unknown kind, a missing entryId and a bad createdAt are all corrupt", () => {
  writeSealed(BOX, logBody([{ ...snapshotRow(1), kind: "patch" }]));
  expectCorrupt(readVersions(BOX), /unknown kind/);

  resetUserData();
  writeSealed(BOX, logBody([{ ...snapshotRow(1), entryId: "" }]));
  expectCorrupt(readVersions(BOX), /no entryId/);

  resetUserData();
  writeSealed(BOX, logBody([{ ...snapshotRow(1), createdAt: "not a date" }]));
  expectCorrupt(readVersions(BOX), /invalid createdAt/);
});

test("a position that is not a record object is corrupt", () => {
  writeSealed(BOX, logBody([snapshotRow(1), "loose" as never], { lastSeq: 2 }));
  expectCorrupt(readVersions(BOX), /is not a record object/);
});

// =============================================================================
// D16: retention shortens rows, never the sequence
// =============================================================================

section("retention");

test("a log whose oldest rows were pruned still reads, and numbering continues", () => {
  // Rows 1–59 gone, head gap at 60–61: exactly what a prune leaves behind.
  writeSealed(
    BOX,
    logBody([snapshotRow(60), snapshotRow(61)], { lastSeq: 61 }),
  );

  const read = readVersions(BOX);
  assert.equal(read.state, "open");
  if (read.state !== "open") return;
  assert.equal(read.log.lastSeq, 61);

  // The next revision is 62 — not `revisions.length + 1`.
  const peeked = peekNextSeq(BOX);
  assert.equal(peeked.success, true);
  if (peeked.success) assert.equal(peeked.seq, 62);

  const result = appendSnapshot(BOX, {
    seq: 62,
    entryId: ENTRY,
    content: { n: 62 },
    createdAt: AT,
  });
  assert.equal(result.success, true, result.success ? "" : result.error);
  if (result.success) assert.equal(result.log.lastSeq, 62);
});

// =============================================================================
// tombstones
// =============================================================================

section("tombstones");

test("a tombstone records the digest of the snapshot it supersedes", () => {
  const appended = appendSnapshot(BOX, {
    seq: 1,
    entryId: ENTRY,
    content: { text: "about to go" },
    createdAt: AT,
  });
  assert.equal(appended.success, true, appended.success ? "" : appended.error);
  const snapshotDigest = (appended as { revision: { digest: string } }).revision
    .digest;

  const result = appendTombstone(BOX, {
    seq: 2,
    entryId: ENTRY,
    createdAt: AT,
  });
  assert.equal(result.success, true, result.success ? "" : result.error);
  if (!result.success) return;

  assert.equal(result.revision.kind, "tombstone");
  if (result.revision.kind !== "tombstone") return;
  assert.equal(result.revision.content, null);
  assert.equal(result.revision.previousDigest, snapshotDigest);
  assert.equal(result.log.lastSeq, 2);
});

test("a delete with no recorded history records null, not a guess", () => {
  const result = appendTombstone(BOX, {
    seq: 1,
    entryId: "entry-never-seen",
    createdAt: AT,
  });
  assert.equal(result.success, true, result.success ? "" : result.error);
  if (!result.success || result.revision.kind !== "tombstone") return;
  assert.equal(result.revision.previousDigest, null);
});

test("an explicit previousDigest is kept as given", () => {
  const explicit = "a".repeat(64);
  const result = appendTombstone(BOX, {
    seq: 1,
    entryId: ENTRY,
    previousDigest: explicit,
    createdAt: AT,
  });
  assert.equal(result.success, true, result.success ? "" : result.error);
  if (!result.success || result.revision.kind !== "tombstone") return;
  assert.equal(result.revision.previousDigest, explicit);
});

test("a tombstone survives the round trip through disk", () => {
  appendSnapshot(BOX, {
    seq: 1,
    entryId: ENTRY,
    content: { text: "gone" },
    createdAt: AT,
  });
  appendTombstone(BOX, { seq: 2, entryId: ENTRY, createdAt: AT });

  const read = readVersions(BOX);
  assert.equal(read.state, "open");
  if (read.state !== "open") return;

  const last = read.log.revisions[read.log.revisions.length - 1];
  assert.equal(last.kind, "tombstone");
  assert.equal(last.content, null);
});

// =============================================================================
// latestSnapshot()
// =============================================================================

section("latestSnapshot");

test("latestSnapshot returns the newest snapshot for one entry only", () => {
  appendSnapshot(BOX, {
    seq: 1,
    entryId: "entry-a",
    content: { text: "a1" },
    createdAt: AT,
  });
  appendSnapshot(BOX, {
    seq: 2,
    entryId: "entry-b",
    content: { text: "b1" },
    createdAt: AT,
  });
  appendSnapshot(BOX, {
    seq: 3,
    entryId: "entry-a",
    content: { text: "a2" },
    createdAt: AT,
  });

  const latest = latestSnapshot(BOX, "entry-a");
  assert.ok(latest, "expected a snapshot for entry-a");
  assert.equal(latest.seq, 3);
  assert.deepEqual(latest.content, { text: "a2" });

  assert.equal(latestSnapshot(BOX, "entry-unknown"), undefined);
});

test("latestSnapshot reports nothing rather than trusting a corrupt log", () => {
  writeRaw(BOX, JSON.stringify(logBody([snapshotRow(1)])));
  assert.equal(latestSnapshot(BOX, ENTRY), undefined);
});

// =============================================================================
// R4: a log that cannot be understood blocks the box
// =============================================================================

section("R4");

test("a corrupt log blocks the next append instead of overwriting history", () => {
  const bytes = JSON.stringify(logBody([snapshotRow(2)]));
  writeRaw(BOX, bytes);

  const result = appendSnapshot(BOX, {
    seq: 1,
    entryId: ENTRY,
    content: { n: 1 },
    createdAt: AT,
  });
  assert.equal(result.success, false);
  if (!result.success) assert.match(result.error, /writes are blocked/);

  // The bytes are left exactly as they were, for inspection.
  assert.equal(fs.readFileSync(versionsPath(BOX), "utf8"), bytes);
});

test("a corrupt log blocks the next revision from being peeked", () => {
  writeRaw(BOX, JSON.stringify(logBody([snapshotRow(1)], { lastSeq: 9 })));
  const peeked = peekNextSeq(BOX);
  assert.equal(peeked.success, false);
  if (!peeked.success) assert.match(peeked.error, /writes are blocked/);
});

// =============================================================================
// summary
// =============================================================================

if (failures > 0) {
  console.log(`\n${failures} test(s) failed`);
  process.exit(1);
}
console.log("\nall version-log tests passed");
