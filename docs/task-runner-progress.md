# Task Runner — progresjonslogg

Status per siste økt. Design: `docs/task-runner-design.md` (rev. 2).
Kode: `electron/integrations/mosaicbot/src/main/tasks/`.

## Ferdig

### Steg 1 — Persistens (`types.ts`, `queue.ts`) ✅
- `types.ts`: `Task`, `TaskRun`, `TaskEvent`, `TaskSchedule` (once/interval),
  `TaskApproval` (I7-gate), `TaskPriority` (samme skala som WAKE_PRIORITY),
  `DEFAULT_RETRY_POLICY` (3 forsøk, 30 s base), `LEASE_MS` = 10 min.
- `queue.ts`: ren persistens-modul (ingen electron-importer; DB-path injiseres
  av `index.ts` → `userData/mosaicbot/tasks.sqlite`).
  - Skjema: `tasks` + `task_runs` (append-only historikk), indekser for
    claim (`status, priority DESC, next_run_at`) og gruppe.
  - Invarianter: I1 atomisk `claimNext()` (UPDATE…RETURNING), I2
    `recoverExpiredLeases()` uten attempts-økning, I3 `setResult()` +
    `markDelivered()` i to faser, I5 attempts/next_run_at i DB, I7
    `awaiting_approval` er unclaimable til `approve()`, I8 WAL +
    busy_timeout.

### Steg 2 — Kjøreløkke (`runner.ts`) ✅
- `TaskRunner` med injiserte `onExecute`/`onDeliver` (enhetstestbar uten
  Electron/nettverk).
- Per-agent scheduler-løkker med inflight-tak (I8) + global LLM-konsensusgrense.
- `LLMError` med `permanent`/`transient`-klassifisering → retry vs. failed (I5/I6).
- Oppstartsrecovery: lease-sweep + gjenlevering av uleverte resultater (I2/I3).

## Gjenstår (utsatt etter roadmap-prioritering)

Kjernen er ferdig verifisert. De to gjenværende integrasjonsoppgavene er
utsatt etter avtalt roadmap-rekkefølge: (1) Vault Bucket Bridge WP1–WP5,
(2) Memory Curator-funksjoner, (3) Task Runner-integrasjon. Kode står urørt
til vi gjenopptar.

Når Task Runner gjenopptas, i denne rekkefølgen:

1. **Approval-flyt (I7)**: UI/IPC for å godkjenne heartbeat-originated tasks;
   `awaiting_approval` → `queued` ved godkjonning (queue-API-et er klart,
   mangler UI/kanal-kobling).
2. **Levering**: koble `onDeliver` til channels (proaktiv levering av
   ferdige resultater til riktig agent/kanal).

Verifisert ferdig 2026-02-25:

3. ~~**Interval-oppgaver**~~ ✅ — `markDelivered()` rescheduler interval-tasks
   i samme transaksjon som `delivered_at`-stemplingen (status → `queued`,
   `next_run_at = now + intervalMs`, attempts = 0). Dette lukker crash-vinduet
   (T12) der en levert interval-task aldri ble kjørt igjen. Dekket av
   tasks-queue-testpakken.

**Konklusjon 2026-02-25: Task Runner-kjernen (persistens + kjøreløkke) er
fullt verifisert og står urørt til roadmap-punkt 3.**

## Testfase (kjørt 2026-02-25)

Full testpakke kjørt via MosaicTerminal, alle exit 0:

- `test:vault` — 34 passed
- `test:gatekeeper` — 25 passed
- `test:addons` — withdrawal 32 + manifest-buckets 32 + buckets +
  mcp-terminal-guard, alle grønne
- `test:memory-curator` — 77 assertions / 14 fixture cases, 0 failed
- `test:tasks-queue` — 17 assertion groups, 0 failed
  (enqueue/claim/approval-gate/retry/lease-recovery/persistens)
- `npm run typecheck` og `npm run build` — rene

Merk: vault-testene logger forventede `[Vault] Failed to encrypt/decrypt`-
linjer (stub-miljø uten safeStorage) — dette er dekninger for
fail-open-til-plaintext-stien, ikke feil.

## Beslutninger tatt
- SQLite via better-sqlite3, én skribent-prosess; WAL for fremtidige lesere.
- Ren persistens uten electron-importer for testbarhet (DB-path injiseres).
- Resultat lagres før levering (I3); `delivered_at` stempling separat.
