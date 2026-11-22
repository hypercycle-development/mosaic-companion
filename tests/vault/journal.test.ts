/**
 * Vault journal — J phase, R4, P1, one-in-flight, size limit
 * (WP0 step 3, #110 rev 4 §11). Run with:
 *
 *   npm run test:vault-journal
 *
 * The journal is the write-ahead log: everything a transaction intends to
 * write lands here before any other file is touched, so every failure mode in
 * this module must *refuse*, never degrade. Tests that expect a successful
 * append call `enableStubRoundTrip()` first, because `sealRecord` verifies its
 * own seal and refuses when it cannot — the envelope's no-plaintext-fallback
 * contract, inherited here.
 *
 * Hostile inputs are built by sealing a bad record with `sealRecord` and
 * writing it where the journal reads, so the journal rejects it on its own
 * checks rather than because the bytes happened to be unreadable.
 */

import assert from "assert";
import fs from "fs";
import path from "path";
import { createHash } from "node:crypto";

import {
  enableStubRoundTrip,
  resetSafeStorage,
  resetUserData,
  safeStorage,
  userDataDir,
} from "../stubs/electron";
import * as journal from "../../electron/integrations/vault/journal";
import type {
  JournalRecord,
  JournalState,
} from "../../electron/integrations/vault/journal";
import { sealRecord } from "../../electron/integrations/vault/record-envelope";
import { canonicalize } from "../../electron/integrations/vault/canonical";

type AppendInput = Parameters<typeof journal.appendJournal>[1];

let passed = 0;
function check(name: string, fn: () => void): void {
  const realPlatform = process.platform;
  resetSafeStorage();
  resetUserData();
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    console.error(
      `       ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  } finally {
    Object.defineProperty(process, "platform", { value: realPlatform });
  }
}

// -----------------------------------------------------------------------------
// helpers
// -----------------------------------------------------------------------------

/** The path the module itself computes, derived from the stub's userData root. */
function journalPath(boxId: string): string {
  return path.join(userDataDir, "vault-txn", `${boxId}.json`);
}

function writeRaw(boxId: string, raw: string): void {
  fs.mkdirSync(path.dirname(journalPath(boxId)), { recursive: true });
  fs.writeFileSync(journalPath(boxId), raw);
}

/** Seal an arbitrary (possibly invalid) record where `readJournal` will see it. */
function sealHostile(boxId: string, value: unknown): void {
  enableStubRoundTrip();
  writeRaw(boxId, sealRecord(boxId, value).json);
}

const PAYLOAD = { op: "append", text: "hunter2" };
const CREATED_AT = "2024-05-01T10:00:00.000Z";

function input(over: Record<string, unknown> = {}): AppendInput {
  return {
    seq: 1,
    proposalId: "p-1",
    kind: "append",
    entryId: "e-1",
    payload: PAYLOAD,
    createdAt: CREATED_AT,
    ...over,
  } as AppendInput;
}

/** Append that must succeed; the stub is made able to seal first. */
function appendOk(
  boxId: string,
  over: Record<string, unknown> = {},
): JournalRecord {
  enableStubRoundTrip();
  const result = journal.appendJournal(boxId, input(over));
  assert.equal(
    result.success,
    true,
    `expected success, got: ${(result as { error?: string }).error}`,
  );
  return (result as { record: JournalRecord }).record;
}

/** Append that must be refused, returning its error text. */
function appendRefused(
  boxId: string,
  over: Record<string, unknown> = {},
): string {
  enableStubRoundTrip();
  const result = journal.appendJournal(boxId, input(over));
  assert.equal(result.success, false, "expected the append to be refused");
  return (result as { error: string }).error;
}

/**
 * Append that must be refused *without* re-enabling the safeStorage stub.
 *
 * `appendRefused` restores a working round trip so the module can seal, but a
 * test about a device that cannot unlock the journal needs the stub to stay
 * broken — re-enabling it would hide the state under test.
 */
function appendRefusedAsIs(
  boxId: string,
  over: Record<string, unknown> = {},
): string {
  const result = journal.appendJournal(boxId, input(over));
  assert.equal(result.success, false, "expected the append to be refused");
  return (result as { error: string }).error;
}

function openRecordOf(state: JournalState): JournalRecord {
  assert.equal(
    state.state,
    "open",
    `expected an open journal, got ${state.state}`,
  );
  return (state as { record: JournalRecord }).record;
}

function reasonOf(state: JournalState): string {
  assert.equal(state.state, "corrupt", `expected corrupt, got ${state.state}`);
  return (state as { reason: string }).reason;
}

function assertEmpty(state: JournalState): void {
  assert.equal(state.state, "empty", `expected empty, got ${state.state}`);
}

function expectedDigest(value: unknown): string {
  return createHash("sha256")
    .update(canonicalize(value), "utf8")
    .digest("hex");
}

// =============================================================================

console.log("\nModule surface");

check("the module exposes only the J-phase verbs and the size budget", () => {
  assert.deepEqual(Object.keys(journal).sort(), [
    "MAX_JOURNAL_BYTES",
    "appendJournal",
    "clearJournal",
    "readJournal",
  ]);
  assert.equal(journal.MAX_JOURNAL_BYTES, 1024 * 1024);
});

console.log("\nJ phase: append and read-back");

check("a fresh box has no journal at all (R1: nothing in flight)", () => {
  assertEmpty(journal.readJournal("box-1"));
  assert.equal(
    fs.existsSync(journalPath("box-1")),
    false,
    "reading created a file",
  );
});

check("an append is readable afterwards, with the record intact", () => {
  const written = appendOk("box-1");
  const read = openRecordOf(journal.readJournal("box-1"));
  assert.deepEqual(read, written);
  assert.equal(read.seq, 1);
  assert.equal(read.proposalId, "p-1");
  assert.equal(read.kind, "append");
  assert.equal(read.entryId, "e-1");
  assert.equal(read.createdAt, CREATED_AT);
  assert.deepEqual(read.payload, PAYLOAD);
});

check("the record carries the digest its payload canonicalizes to (§11.6)", () => {
  assert.equal(appendOk("box-1").canonicalDigest, expectedDigest(PAYLOAD));
});

check("the digest is over the canonical form, so key order cannot change it", () => {
  const given = { b: 2, a: [3, { d: 4, c: 5 }] };
  appendOk("box-1", { payload: given });
  const read = openRecordOf(journal.readJournal("box-1"));
  assert.equal(read.canonicalDigest, expectedDigest(given));
  // The same data typed in a different order digests identically (§11.6).
  assert.equal(
    read.canonicalDigest,
    expectedDigest({ a: [3, { c: 5, d: 4 }], b: 2 }),
  );
});

check("seq is stored exactly as supplied — the journal mints nothing (D14)", () => {
  appendOk("box-1", { seq: 42 });
  assert.equal(openRecordOf(journal.readJournal("box-1")).seq, 42);
});

check("an omitted entryId is not invented on read-back", () => {
  appendOk("box-1", { entryId: undefined });
  const read = openRecordOf(journal.readJournal("box-1"));
  assert.equal("entryId" in read, false, "entryId was stored as a key");
});

check("an append reports the record the file actually holds", () => {
  const written = appendOk("box-1", { payload: { nested: { deep: [1, "two"] } } });
  const read = openRecordOf(journal.readJournal("box-1"));
  // appendJournal returns the record from its own read-back, not the in-memory
  // one it built, so this equality is the read-back verification (§11.2).
  assert.deepEqual(read, written);
  assert.equal(read.canonicalDigest, written.canonicalDigest);
});

console.log("\nNo plaintext reaches the journal file (§11.2)");

check("the file is a sealed envelope with no trace of the payload", () => {
  appendOk("box-1");
  const raw = fs.readFileSync(journalPath("box-1"), "utf8");
  assert.equal(raw.includes("hunter2"), false, "payload leaked into the journal");
  assert.equal(raw.includes("payload"), false, "a record key leaked");
  assert.equal(raw.includes("p-1"), false, "the proposalId leaked");
  const parsed = JSON.parse(raw);
  assert.equal(parsed.boxId, "box-1");
  assert.equal(typeof parsed.enc, "string");
  assert.equal("value" in parsed, false, "a plaintext value sits beside the blob");
});

check("appending refuses rather than write plaintext when sealing fails", () => {
  // Default stub: decryptString throws, so sealRecord cannot verify its own
  // seal and refuses. The append must then leave no file behind at all.
  const result = journal.appendJournal("box-1", input());
  assert.equal(result.success, false);
  assert.match(
    (result as { error: string }).error,
    /failed to seal the journal record/,
  );
  assert.equal(
    fs.existsSync(journalPath("box-1")),
    false,
    "a journal file was written without a verified seal",
  );
  assertEmpty(journal.readJournal("box-1"));
});

check("an obfuscated (basic_text) backend refuses the append", () => {
  enableStubRoundTrip();
  Object.defineProperty(process, "platform", { value: "linux" });
  safeStorage.getSelectedStorageBackend = () => "basic_text";
  const result = journal.appendJournal("box-1", input());
  assert.equal(result.success, false);
  assert.match((result as { error: string }).error, /basic_text|obfuscat/);
  assert.equal(fs.existsSync(journalPath("box-1")), false);
});

console.log("\nboxId binding");

check("box A's journal is not served as box B's", () => {
  appendOk("box-a");
  fs.mkdirSync(path.dirname(journalPath("box-b")), { recursive: true });
  fs.copyFileSync(journalPath("box-a"), journalPath("box-b"));
  assert.match(reasonOf(journal.readJournal("box-b")), /different box/);
});

check("a journal whose outer boxId lies is still bound by the sealed one", () => {
  appendOk("box-1");
  const parsed = JSON.parse(fs.readFileSync(journalPath("box-1"), "utf8"));
  parsed.boxId = "box-9"; // an unauthenticated convenience field only
  writeRaw("box-1", JSON.stringify(parsed));
  assert.deepEqual(openRecordOf(journal.readJournal("box-1")).payload, PAYLOAD);
});

console.log("\nR4: a corrupt journal blocks every write");

check("unparseable bytes are corrupt, and no append overwrites them", () => {
  writeRaw("box-1", "{ this is not json");
  assert.match(reasonOf(journal.readJournal("box-1")), /not valid JSON/);
  assert.match(appendRefused("box-1"), /R4/);
  assert.equal(
    fs.readFileSync(journalPath("box-1"), "utf8"),
    "{ this is not json",
    "the original bytes were replaced",
  );
});

check("a plaintext (legacy) journal is corrupt, never re-sealed in place", () => {
  const record = appendOk("box-1");
  writeRaw("box-1", JSON.stringify({ value: record }));
  assert.match(reasonOf(journal.readJournal("box-1")), /not sealed/);
  assert.match(appendRefused("box-1"), /R4/);
  // Still plaintext on disk: the read did not launder it into a seal.
  assert.equal("value" in JSON.parse(fs.readFileSync(journalPath("box-1"), "utf8")), true);
});

check("a plaintext value beside an encrypted blob is corrupt", () => {
  const record = appendOk("box-1");
  const parsed = JSON.parse(fs.readFileSync(journalPath("box-1"), "utf8"));
  parsed.value = record;
  writeRaw("box-1", JSON.stringify(parsed));
  assert.match(
    reasonOf(journal.readJournal("box-1")),
    /both a plaintext value and an encrypted blob/,
  );
  assert.match(appendRefused("box-1"), /R4/);
});

check("a record whose digest disagrees with its payload is corrupt", () => {
  sealHostile("box-1", {
    seq: 1,
    proposalId: "p-1",
    kind: "append",
    canonicalDigest: "0".repeat(64),
    payload: PAYLOAD,
    createdAt: CREATED_AT,
  });
  assert.match(
    reasonOf(journal.readJournal("box-1")),
    /digest does not match its payload/,
  );
  assert.match(appendRefused("box-1"), /R4/);
});

check("a record missing required fields names them", () => {
  sealHostile("box-1", {
    seq: 1,
    proposalId: "p-1",
    canonicalDigest: expectedDigest(PAYLOAD),
    payload: PAYLOAD,
    createdAt: CREATED_AT,
  }); // no `kind`
  const reason = reasonOf(journal.readJournal("box-1"));
  assert.match(reason, /missing required fields/);
  assert.match(reason, /kind/);
});

check("a non-object record is corrupt, not empty", () => {
  sealHostile("box-1", ["not", "a", "record"]);
  assert.match(reasonOf(journal.readJournal("box-1")), /not a record object/);
  assert.match(appendRefused("box-1"), /R4/);
});

check("an invalid seq is corrupt, not silently accepted", () => {
  for (const seq of [0, -1, 1.5, "1"]) {
    sealHostile("box-1", {
      seq,
      proposalId: "p-1",
      kind: "append",
      canonicalDigest: expectedDigest(PAYLOAD),
      payload: PAYLOAD,
      createdAt: CREATED_AT,
    });
    assert.match(
      reasonOf(journal.readJournal("box-1")),
      /invalid seq/,
      `seq ${JSON.stringify(seq)} was accepted`,
    );
    assert.match(appendRefused("box-1"), /R4/);
  }
});

check("a journal that will not decrypt blocks the box", () => {
  appendOk("box-1");
  resetSafeStorage(); // decryptString now throws
  assert.match(
    reasonOf(journal.readJournal("box-1")),
    /could not be unlocked on this device/,
  );
  // Not `appendRefused`: that helper restores the stub, which would decrypt the
  // journal and turn this into a P1 (already in flight) refusal instead.
  assert.match(appendRefusedAsIs("box-1"), /R4/);
});

check("a journal larger than the budget is corrupt, and is not pruned", () => {
  writeRaw("box-1", "x".repeat(journal.MAX_JOURNAL_BYTES + 1));
  assert.match(reasonOf(journal.readJournal("box-1")), /exceeds 1048576 bytes/);
  assert.match(appendRefused("box-1"), /R4/);
  assert.equal(
    fs.statSync(journalPath("box-1")).size,
    journal.MAX_JOURNAL_BYTES + 1,
    "the oversized journal was pruned or rewritten",
  );
});

check("an unreadable path (EISDIR) is corrupt, never 'empty'", () => {
  fs.mkdirSync(journalPath("box-1"), { recursive: true });
  assert.match(reasonOf(journal.readJournal("box-1")), /EISDIR/);
  assert.match(appendRefused("box-1"), /R4/);
});

console.log("\nP1: the idempotency key");

check("P1: re-appending the in-flight proposal is refused, not doubled", () => {
  appendOk("box-1");
  const error = appendRefused("box-1", { seq: 2 });
  assert.match(error, /already in flight \(P1\)/);
  assert.match(error, /resume it instead of appending/);

  const state = journal.readJournal("box-1");
  assert.equal(state.state, "open", "the refused append cleared the journal");
  if (state.state === "open") {
    assert.equal(state.record.proposalId, "p-1");
    assert.equal(state.record.seq, 1, "the refused append overwrote the record");
  }
});

check("the P1 refusal leaves the in-flight record byte-identical", () => {
  appendOk("box-1");
  const before = fs.readFileSync(journalPath("box-1"), "utf8");
  appendRefused("box-1", {
    seq: 2,
    payload: { op: "append", text: "a second attempt" },
  });
  assert.equal(fs.readFileSync(journalPath("box-1"), "utf8"), before);
});

check("a different proposal is refused by one-in-flight, not as P1", () => {
  appendOk("box-1", { seq: 4, proposalId: "p-1" });
  const error = appendRefused("box-1", { seq: 5, proposalId: "p-2" });
  assert.match(error, /only one transaction per box may be open/);
  assert.doesNotMatch(
    error,
    /\(P1\)/,
    "a different proposal is not the idempotency-key case",
  );
  assert.match(
    error,
    /proposal p-1, seq 4/,
    "the refusal must name what is blocking the box",
  );
});

check("one-in-flight is per box: two boxes may each hold a transaction", () => {
  appendOk("box-1", { proposalId: "p-1" });
  const second = appendOk("box-2", { proposalId: "p-2" });
  assert.equal(second.proposalId, "p-2");
  assert.equal(journal.readJournal("box-1").state, "open");
  assert.equal(journal.readJournal("box-2").state, "open");
});

console.log("\n§11.7: the size budget, checked before anything is written");

check("MAX_JOURNAL_BYTES is the documented 1 MiB budget", () => {
  assert.equal(journal.MAX_JOURNAL_BYTES, 1024 * 1024);
});

check("a record inside the budget is appended normally", () => {
  // base64 of the sealed blob is ~1.37x the payload, so ~600 kB of text seals
  // to ~820 kB: comfortably inside 1 MiB, and proves the check is on the sealed
  // size rather than a blanket cap on payloads.
  const record = appendOk("box-1", {
    payload: { op: "append", text: "x".repeat(600_000) },
  });
  assert.equal(record.proposalId, "p-1");
  const size = fs.statSync(journalPath("box-1")).size;
  assert.ok(
    size < journal.MAX_JOURNAL_BYTES,
    `sealed journal was ${size} bytes, expected under the budget`,
  );
});

check("a record over the budget is refused and NOTHING is written", () => {
  // ~800 kB of text seals to ~1.1 MiB: over the limit.
  const error = appendRefused("box-1", {
    payload: { op: "append", text: "x".repeat(800_000) },
  });
  assert.match(error, /exceed the 1048576-byte journal limit/);
  assert.equal(
    fs.existsSync(journalPath("box-1")),
    false,
    "an over-budget record must be refused before the file is created",
  );
  assert.equal(
    journal.readJournal("box-1").state,
    "empty",
    "a refused overshoot must leave the box open for a smaller write",
  );
});

check("an overshoot does not evict the transaction already in flight", () => {
  appendOk("box-1", { proposalId: "p-1", seq: 1 });
  const error = appendRefused("box-1", {
    proposalId: "p-2",
    seq: 2,
    payload: { op: "append", text: "x".repeat(800_000) },
  });
  // One-in-flight is judged first, so the size cap is never the last word
  // while a transaction is open — the refusal order is part of the contract.
  assert.match(error, /already in flight/);
  const state = journal.readJournal("box-1");
  assert.equal(state.state, "open");
  if (state.state === "open") assert.equal(state.record.proposalId, "p-1");
});

console.log("\nDelete-J: clearJournal (§11.1 final phase)");

check("clearing an empty journal is an idempotent success", () => {
  const result = journal.clearJournal("box-1");
  assert.equal(result.success, true);
  assert.equal(
    fs.existsSync(journalPath("box-1")),
    false,
    "a no-op clear must not create a journal file",
  );
});

check("clearing an open journal removes the file and empties the box", () => {
  appendOk("box-1");
  assert.equal(fs.existsSync(journalPath("box-1")), true);
  const result = journal.clearJournal("box-1");
  assert.equal(result.success, true);
  assert.equal(fs.existsSync(journalPath("box-1")), false);
  assert.equal(journal.readJournal("box-1").state, "empty");
});

check("clearJournal refuses a corrupt journal and keeps it for inspection", () => {
  writeRaw("box-1", "{ not json");
  const before = fs.readFileSync(journalPath("box-1"), "utf8");
  const result = journal.clearJournal("box-1");
  assert.equal(result.success, false);
  assert.match((result as { error: string }).error, /kept for inspection \(R4\)/);
  assert.equal(
    fs.readFileSync(journalPath("box-1"), "utf8"),
    before,
    "R4: the only trace of the interrupted transaction must survive",
  );
});

check("clearJournal is per box and leaves other boxes untouched", () => {
  appendOk("box-1", { proposalId: "p-1" });
  appendOk("box-2", { proposalId: "p-2" });
  assert.equal(journal.clearJournal("box-1").success, true);
  assert.equal(journal.readJournal("box-1").state, "empty");
  const other = journal.readJournal("box-2");
  assert.equal(other.state, "open");
  if (other.state === "open") assert.equal(other.record.proposalId, "p-2");
});

check("seq is taken from the caller, never minted by the journal", () => {
  // After a completed transaction the file is gone, so a counter kept in this
  // module would restart at 1 and break per-box monotonicity (§11.2 / D14).
  // The journal must therefore store exactly the seq it was handed — a gap is
  // the caller's business, not a value to be papered over here.
  appendOk("box-1", { proposalId: "p-1", seq: 1 });
  assert.equal(journal.clearJournal("box-1").success, true);
  const next = appendOk("box-1", { proposalId: "p-2", seq: 7 });
  assert.equal(next.seq, 7, "the journal substituted a seq of its own");
  const state = journal.readJournal("box-1");
  assert.equal(state.state, "open");
  if (state.state === "open") assert.equal(state.record.seq, 7);
});

check("a completed transaction can be followed by a new one in the same box", () => {
  appendOk("box-1", { proposalId: "p-1", seq: 1 });
  journal.clearJournal("box-1");
  const second = appendOk("box-1", {
    proposalId: "p-2",
    seq: 2,
    entryId: "e-2",
    payload: { op: "append", text: "second" },
  });
  assert.equal(second.proposalId, "p-2");
  assert.equal(second.entryId, "e-2");
});

console.log(
  `\n${passed} checks passed${process.exitCode ? " — with failures" : ""}`,
);

