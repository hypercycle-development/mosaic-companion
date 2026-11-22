# Vault WP0 — Implementation Plan

Work package 0: foundations for the vault write-server (design baseline v3, journal architecture rev 4).
Branch: `feat/context-economy`.

## Status

| Step | Description | Status |
|------|-------------|--------|
| 1 | Canonical identity module + tests + summarized test runner | ✅ Done (`62c040e`) |
| 2 | Write-server skeleton (HTTP listener, port discovery, health endpoint) | ⬜ Not started |
| 3 | Journal append path with atomic write + fsync | ⬜ Not started |
| 4 | Canonical identity wired into write path (dedupe + idempotency) | ⬜ Not started |
| 5 | Integration tests against running server | ⬜ Not started |
| 6 | Docs + journal architecture alignment (rev 4) | ⬜ Not started |

## Step details

### Step 1 — Canonical identity (done)
- `electron/integrations/vault/canonical.ts`: canonical identity computation (88 lines).
- `tests/vault/canonical.test.ts`: 160 lines of tests covering canonical form, edge cases.
- `tests/run-all-summarized.cjs`: summarized test runner (52 lines) so full-suite output stays compact.
- `package.json`: test script wired to summarized runner.

### Step 2 — Write-server skeleton
- HTTP listener bound to loopback only, ephemeral port by default.
- Port discovery file written under the app data dir, removed on shutdown.
- `GET /health` returns `{ ok: true, pid, version }`.
- No write endpoints yet — skeleton only.
- Acceptance: server starts/stops cleanly; health endpoint answers; port file lifecycle correct.

### Step 3 — Journal append path
- Single append endpoint writing to the journal file (rev 4 layout).
- Atomic write strategy: append with fsync before ack.
- Acceptance: kill -9 mid-write never leaves a torn entry; entries replay cleanly.

### Step 4 — Canonical identity in write path
- Every write carries canonical identity; duplicate writes are idempotent (same identity → same result, no duplicate journal entry).
- Acceptance: replaying the same write twice yields one entry; tests cover the dedupe.

### Step 5 — Integration tests
- Start server on ephemeral port, run write scenarios, assert journal contents.
- Use `tests/run-all-summarized.cjs` so CI output stays readable.
- Acceptance: full suite green via summarized runner.

### Step 6 — Docs alignment
- Update vault docs to match implemented behavior (baseline v3 + rev 4 journal).
- Acceptance: docs reviewed against code; no contradictions.

## Conventions
- Commits: conventional commits, scope `vault` for vault work.
- Tests live under `tests/vault/`.
- No network exposure: loopback only, always.
