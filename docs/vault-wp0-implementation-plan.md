# Vault WP0 — Write Layer Foundations (Implementation Plan)

Work package 0: foundations for the vault write layer (design baseline v3, journal architecture rev 4).
Terminology: there is no "write-server" in the network sense — the write path is the
main process's IPC-mediated, sanctioned write entry (see fase 2 of the roadmap and §11.9).
Branch: `feat/context-economy`.

> **Revised 2026-11-22.** This plan originally described an HTTP listener with port
> discovery and network-based integration tests. That framing contradicts the approved
> design rev 4, §11.9: all shared-file writes happen **in the main process** via
> `writeFileAtomic`; renderer and agents never touch files directly — everything goes
> through the IPC layer and the approved propose-only surface. There is no network
> service, no port file, no loopback listener. The plan below has been corrected.

## Status

| Step | Description | Status |
|------|-------------|--------|
| 1 | Canonical identity module + tests + summarized test runner | ✅ Done (`62c040e`) |
| 2 | Record envelope (generic seal/open, strict no-plaintext-fallback) | ✅ Done (`06dd1d5`) |
| 3 | Journal module and journal format | ✅ Done (`4709771`) |
| 4 | Version store, snapshots and tombstones | ✅ Done (`55d69a5`) |
| 5 | Wire J→V→C→P→delete-J into the approved write flow | ⬜ Not started |
| 6 | Crash, recovery and integration tests | ⬜ Not started |
| 7 | Docs alignment and preparation for the next work packages | ⬜ Not started |

## Step details

### Step 1 — Canonical identity (done, unchanged)
- `electron/integrations/vault/canonical.ts`: canonical serialization and logical digests (§11.6).
- `tests/vault/canonical.test.ts`: byte-contract tests (canonical form, edge cases).
- `tests/run-all-summarized.cjs`: summarized test runner keeping full-suite output compact.
- `package.json`: test scripts wired to the summarized runner.

### Step 2 — Record envelope (done, unchanged)
- `electron/integrations/vault/record-envelope.ts`: generic sealed envelope for
  machine-authored records (§11.2) — same CANARY/boxId-binding envelope contract as
  `crypto.ts`, but content-agnostic and **strict**: no plaintext fallback, ever.
- `tests/vault/record-envelope.test.ts`: seal/open round-trips, cross-box substitution
  refused, obfuscated backend refuses to seal, corrupt/truncated blobs are `unreadable`.

### Step 3 — Journal module and journal format (done)
- Landed in `4709771`: `electron/integrations/vault/journal.ts` and a 588-line
  `tests/vault/journal.test.ts` covering empty state, round-trip, digest mismatch,
  foreign boxId, plaintext rejection, corrupt/unreadable journals, over-budget
  append, duplicate proposalId and a concurrent transaction.
- Append stays pure I/O: J phase only. Recovery rollback R2/R3, the version store
  and the propose/decide wiring follow in steps 4–6.
- Module owning the journal
  record format and the J phase: append to `box-txn.json` (sealed with the record
  envelope, `boxId`-bound, canonical payload + digest per §11.6).
- Journal is the write-ahead log: everything to be written lands in J before any other
  file is touched (§11.1). Pure module first — no wiring into decide yet.
- **Single ongoing transaction per box:** the journal model permits at most one
  in-flight transaction per box at any time, per design rev. 4. A second J append for
  the same box while a transaction is open is an error, not a queue.
- **Field schema is normative by reference:** the journal record's exact field schema
  follows §11.3, and canonical payload + digest follow §11.6. This plan introduces no
  alternative schema; any deviation found during implementation is a design question,
  not an implementation choice.
- Acceptance: journal round-trips; digest verification (R2 read-back) works; a record
  for a foreign boxId is rejected; a second concurrent transaction for the same box is
  rejected; sealed format, no plaintext.

### Step 4 — Version store, snapshots and tombstones (done)
- Landed in `55d69a5`: `electron/integrations/vault/versions.ts` and
  `tests/vault/versions.test.ts` (37 checks), wired into `npm test` via
  `test:vault-versions`; design doc updated in the same commit.
- **Open clarification resolved — retention trigger is eager (D15):** retention runs
  inside the same atomic write as each append, after the new revision is in the list
  and before sealing. The revision just written can therefore never be pruned, and
  the 1 MiB size check sees the bytes retention actually leaves behind. Lazy
  (read-time) retention was rejected: it leaves the live box file as the only copy
  of "before" until someone happens to read.
- `lastSeq` is persisted, not derived (D17): retention may shorten `revisions` without
  rewinding the numbering; the next revision is always `lastSeq + 1`, minted here and
  borrowed by the journal at J-phase (D14).
- Tombstones are never pruned (D16) and carry `previousDigest` — the digest of the
  snapshot they supersede, or `null` when the entry had no recorded history — so a
  later restore is checkable against what was actually deleted.
- Over-budget writes are refused, not trimmed: a write that would exceed
  `MAX_VERSIONS_BYTES` (1 MiB) records no revision. Pruning is self-healing — a log
  already over the per-entry limit is trimmed on its next write, no separate
  compact step.
- Deliberately not here: transaction orchestration and recovery R1–R4 over the
  journal — wiring the five phases into the write path is step 5.
- Acceptance: met — snapshot append with D13 retention (20 newest per entry + the
  entry's first snapshot); tombstones recorded; digest verification on read; corrupt
  or foreign logs block writes for the box (R4); sealed format, no plaintext.

### Step 5 — Wire J→V→C→P→delete-J into the approved write flow

> **Contract clarifications closed 2026-11-22; implementation NOT started.** The P3
> commit-reference question and the R2 recovery model are pinned against design rev 4
> below. No code, tests or Git state have been changed.

- The five-phase transaction over the two shared files (§11.1): J (append journal) →
  V (write version record) → C (apply to box file via existing mutators) →
  P (mark proposal `applied` with commit reference) → delete J.
- Recovery R1–R4 checked at write start (and at decide) before any recovery action (§11.3).
- **R2 is forward recovery — completion of the interrupted transaction (§11.3):** when a
  journal record exists and C has not run, the candidate state is decrypted and validated
  first — correct `boxId`, canonical form, digest matches (§11.6). Only after successful
  verification is the interrupted transaction completed in phase order V → C → P →
  delete J (J already exists). Verification failure ⇒ refuse and report `invalid`, keep
  the journal for inspection; no plaintext fallback, no blind file copy, no silent repair.
- **Seq alignment after R2 recovery:** since V has not run, `lastSeq` is untouched, so
  re-running J→V mints the same `lastSeq + 1` and the box `revision` lands on that
  same number — journal, version store and box stay aligned after recovery.
- Write blocking on corrupt state: unreadable box file, version log or journal refuses
  all writes to that box — no partial fallback, no silent repair (§11.8).
- All writes from the main process via `writeFileAtomic`; the decide path in
  `proposals.ts` is the only integration point in this step.
- **Resolved — P's commit reference (design rev 4, §11.4 P3):** at `applied` the
  proposal record gets exactly `appliedAt`, `revision` (the new entry revision) and
  the journal's `seq`. No journal digest or version-record id is added beyond P3.
- Acceptance: a decide that succeeds end-to-end leaves journal empty, version record
  present, box updated, proposal `applied`; a crash between any two phases leaves a
  recoverable state per R1–R4.

### Step 6 — Crash, recovery and integration tests
- Tests for each crash window between phases (J written, V not; V written, C not; etc.),
  recovery outcomes R1–R4, read-back digest verification, and the corrupt-state write
  block (§11.8).
- Run through `tests/run-all-summarized.cjs` so CI output stays readable.
- **Open clarification (resolve during Step 6):** the kill -9 acceptance criterion is
  inherited from the earlier plan draft; true kill -9 of the main process under test is
  impractical. Expect simulated crash windows (truncated/half-written files) as the
  testable strategy; confirm the substitution before writing the suite.
- Acceptance: full suite green via the summarized runner; kill -9 mid-write never leaves
  a torn or silently lost entry.

### Step 7 — Docs alignment and preparation for the next work packages
- Update vault docs to match implemented behavior (baseline v3 + rev 4 journal).
- Update the WP-status table here; prepare the handoff to WP1.
- Acceptance: docs reviewed against code; no contradictions.

## Conventions
- Commits: conventional commits, scope `vault` for vault work.
- Tests live under `tests/vault/`.
- No network exposure: there is **no server, no listener, no port** — all writes are
  main-process file operations via `writeFileAtomic` (§11.9).
- Single-instance assumption per §11.9: the app runs under
  `app.requestSingleInstanceLock()`; mutations of shared files happen without file
  locking in v1. If multi-instance is ever enabled (`MOSAIC_ALLOW_MULTI_INSTANCE`),
  a file lock or serialization must be introduced **before** — the journal model does
  not by itself protect against two concurrent writers.
