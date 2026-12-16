# Task Runner — progresjonslogg

Sist oppdatert: 2026-12-13 (Etappe 1 integrert; Etappe 2 delvis). Design:
`docs/task-runner-design.md` (rev. 3). Kode:
`electron/integrations/mosaicbot/src/main/tasks/`.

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

### Etappe 1 — Integrasjon i MosaicBot (`wire.ts` + `index.ts`) ✅
- `tasks/wire.ts`: `startTaskRunner()` kobler `TaskQueue` + `TaskRunner`
  til produksjon: `onExecute = callActiveLLM` (med I6 hard timeout via
  AbortController), `onDeliver = deliverMessage` over ipc-kanalen.
- `index.ts` (`initMosaicBot()`): importerer og starter runneren med
  `dbPath: userData/mosaicbot/tasks.sqlite`, `agentIds: ["main"]`.
- IPC `tasks:enqueue`-handler i `index.ts` med fail-closed validering,
  `origin: "user"`, `agentId: "main"`.

## Gjenstår (oppdatert 2026-12-13 etter kodekartlegging)

Etappe 1 er nå implementert i MosaicBot, og Etappe 2 er delvis påbegynt
(se «Integrasjonsstatus» under). Roadmap-rekkefølgen står fast: (1) Vault
Bucket Bridge WP1–WP5, (2) Memory Curator-funksjoner, (3) Task
Runner-integrasjon.

Etappestatus mot design rev. 3 («Implementeringsetapper»):

1. ~~**Etappe 1 — Kjør runneren i MosaicBot**~~ ✅ — `tasks/wire.ts`
   instansierer `TaskQueue` + `TaskRunner` via `startTaskRunner()` i
   `initMosaicBot()` med `onExecute = callActiveLLM` (wire.ts legger på
   I6 hard timeout) og `onDeliver = deliverMessage` over ipc-kanalen.
2. **Etappe 2 — IPC + preload** 🔶 delvis: `tasks:enqueue` +
   `window.agent.tasks.enqueue` (preload) er på plass med fail-closed
   validering og `origin: "user"`. Mangler fortsatt:
   `tasks:list/cancel/approve/reject/runs` + tilhørende preload-API +
   read-only task-liste i UI. (Inkluderer det tidligere punktet
   «Approval-flyt (I7)» — queue-API-et er klart, UI/kanal-koblingen
   kommer her.)
3. **Etappe 3 — TASK-parsing i heartbeat** (I9 + I7-gate). ❌ Ikke
   påbegynt — `agentTurn.ts` kjenner kun SKILL-aktivering og
   HEARTBEAT_OK-konvensjonen.
4. **Etappe 4 — Mål → oppgaver → samlet rapport** (orkestrering). ❌

Verifisert ferdig 2026-02-25:

3. ~~**Interval-oppgaver**~~ ✅ — `markDelivered()` rescheduler interval-tasks
   i samme transaksjon som `delivered_at`-stemplingen (status → `queued`,
   `next_run_at = now + intervalMs`, attempts = 0). Dette lukker crash-vinduet
   (T12) der en levert interval-task aldri ble kjørt igjen. Dekket av
   tasks-queue-testpakken.

**Konklusjon 2026-12-13: Task Runner-kjernen (persistens + kjøreløkke) er
fullt verifisert — nå også kjøreløkka via `test:tasks-runner` (7/7) — og
Etappe 1-integrasjonen er på plass i `wire.ts`/`index.ts`. Etappe 2–4
gjenstår.**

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

## Testfase 2 — TaskRunner-kjøreløkke (kjørt 2026-12-13)

`test:tasks-runner` via MosaicTerminal, exit 0 — 7 passed, 0 failed
(`/tmp/task-runner-test-eJJcAS`):

- **T2** — crash etter LLM-svar, før levering → resultat redeliveres ved
  restart uten å kalle LLM på nytt (I3).
- **T5** — permanent `LLMError` → status `failed` umiddelbart, aldri
  claimet igjen (I6).
- **T6/T6b** — hengende `onExecute` avbrytes ved timeout → transient retry,
  slot frigjort; `withTimeout` konverterer abort til transient `LLMError`.
- **T7** — utmattelse av `max_attempts` ved gjentatte transiente feil →
  `failed`.
- **T13** — global LLM-konsensusgrense: 4 agenter → maks 3 samtidige
  `onExecute`-kall.
- **T15** — fullt levert task (`done` + `delivered_at` satt) berøres ikke
  ved restart.

Forventede stderr-linjer i loggen (`channel down`, `no agent configured`,
`500`) er dekningene for T2/T5/T7-feilstiene — ikke feil.

## Design-vs-kode-verifisering (2026-12-13)

Design rev. 3 (`docs/task-runner-design.md`) lest i sin helhet og krysset mot
koden — 9/9 invarianter verifisert til stede i `queue.ts`/`runner.ts`:

- I1 atomisk `claimNext()` (UPDATE…RETURNING) ✅
- I2 `recoverExpiredLeases()` + kall i runnerens oppstart ✅
- I3 `setResult()`/`markDelivered()` to-fase levering ✅
- I7 `approve()`/`reject()` på `awaiting_approval` ✅
- I6 `LLMError` permanent/transient + AbortController-timeout ✅
- I5/I12 interval-rescheduler i `markDelivered()` ✅

Designets testplan T1–T15: 12/15 dekket av eksisterende testpakker
(`test:tasks-queue`, `test:tasks-runner`); T10/T11 (TASK-parsing) og
live-verifisering hører til etappe 3. Ingen kode endret i denne økten —
ren design-/kode-kartlegging.

## Beslutninger tatt
- SQLite via better-sqlite3, én skribent-prosess; WAL for fremtidige lesere.
- Ren persistens uten electron-importer for testbarhet (DB-path injiseres).
- Resultat lagres før levering (I3); `delivered_at` stempling separat.

## Integrasjonsstatus (oppdatert 2026-12-13 — Etappe 1 verifisert i kode)

Task Runner-kjernen er implementert, isolert testet og nå **integrert og
startet i MosaicBot** (Etappe 1). Produksjonsflyten (enque → kjør → lever)
er koblet, men live-verifisering i app og Etappe 2/3/4 gjenstår.

| Komponent | Status | Bevis |
| --- | --- | --- |
| `tasks/types.ts` + `tasks/queue.ts` | ✅ Implementert, testet | `test:tasks-queue` 17 assertion groups, 0 failed |
| `tasks/runner.ts` | ✅ Implementert, testet | `test:tasks-runner` 7/7 |
| `tasks/wire.ts` + oppstart i `initMosaicBot()` | ✅ Implementert (Etappe 1) | `index.ts` importerer `startTaskRunner` og starter runneren med `dbPath: userData/mosaicbot/tasks.sqlite`, `agentIds: ["main"]`, `onExecute = callActiveLLM`, `onDeliver = deliverMessage` |
| IPC: `tasks:enqueue` + preload `agent.tasks.enqueue` | ✅ Implementert (Etappe 2, delvis) | `index.ts` handler med fail-closed validering, `origin: "user"`, `agentId: "main"`; `preload.ts` eksponerer `tasks.enqueue` |
| IPC: `tasks:list/cancel/approve/reject/runs` + preload + UI | ❌ Mangler (Etappe 2) | `preload.ts` eksponerer kun `send`/`triggerHeartbeat`/`listSkills`/`tasks.enqueue`/`onMessage` |
| TASK-parsing i heartbeat-replies | ❌ Mangler (Etappe 3) | `agentTurn.ts` kjenner kun HEARTBEAT_OK-konvensjonen |
| Mål → oppgaver-orkestrering | ❌ Mangler (Etappe 4) | — |

Konklusjon: Etappe 1 er implementert og verifisert ved kodekartlegging;
Etappe 2 er påbegynt (enqueue-kjeden komplett, resten mangler). Live-
verifisering av produksjonsflyten i appen er ikke utført ennå.
