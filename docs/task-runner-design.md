# Autonomous Task Runner — design (rev. 2)

**Dato:** 16.11.2026 (rev. 2 etter kritisk designgjennomgang)
**Status:** Design revidert, implementering ikke påbegynt
**Modul:** `electron/integrations/mosaicbot/src/main/tasks/` (ny)

## Changelog rev. 2

- Persistert `next_run_at` + claim-filtrering; atomisk attempts-inkrement ved claim
- Lease/timeout-modell med recovery av utløpte leases
- Resultat skrives til DB **før** levering; `delivered_at` lagt til; restart leverer uten re-kjøring
- Typede LLM-feil (permanent vs. transient) + AbortController-timeout
- Ny status `awaiting_approval`; heartbeat-delegerte tasks krever godkjenning
- Append-only `task_runs`-tabell for full historikk
- `group_id`/`project_id` i skjema fra dag én
- Robust TASK-parsing (markdown-varianter, first-`|`-split, maks 5, audit-logg)
- Eksplisitt scheduler-mekanisme med per-agent og global concurrency-grense
- SQLite-invarianter: WAL, busy_timeout, transaksjoner, single-process-antakelse
- Testplan for kritiske feilscenarioer

## Mål

La MosAIc-agenter utføre flertrinnsoppgaver autonomt — utover heartbeatens
«sjekk og varsle»-løkke — med persistens, retry, godkjenning og kanallevering.
Heartbeatens rolle skifter fra «varsle menneske» til «delegere arbeid».

## Eksisterende infrastruktur som gjenbrukes

| Komponent | Fil | Gjenbrukes til |
| --- | --- | --- |
| Wake-kø (prioritet + koalesering) | `heartbeat/wake.ts` | Umiddelbar pickup av nye tasks |
| LLM-kall per agent | `llm.ts` (`callActiveLLM`) | Selve utførelsen |
| Curator-injection | `memory/inject.ts` + `setHeartbeatCuratorCaller` | Minne/kunnskap i task-prompt |
| Kanallevering | `channels/deliver.ts` | Levere resultat |
| SQLite | `better-sqlite3` (external i esbuild) | Task-persistens |
| Event-mønster | `HeartbeatEvent` | `TaskEvent` for UI/monitorering |

## Arkitektur

```
heartbeat/runner.ts ──(parser TASK:-linjer)──▶ tasks/queue.ts ──▶ tasks/runner.ts ──▶ llm.ts
       ▲                                             │                   │
       └── wake.ts ◀──(task done/failed)─────────────┘                   ▼
                                                                channels/deliver.ts
bruker/API ──enqueue()──────────────────────────────────────────┘
```

## Datamodell

Egen DB-fil: `mosaicbot/tasks.sqlite` (skiller task-tilstand fra memory-indeks;
memory-DB kan slettes/reindekseres uten å miste tasks).

```sql
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS tasks (
  id              TEXT PRIMARY KEY,
  agent_id        TEXT NOT NULL,
  group_id        TEXT,                -- prosjekt-/orkestreringstilknytning (v1: valgfri)
  title           TEXT NOT NULL,
  prompt          TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'queued',
                  -- queued | awaiting_approval | running | done | failed | cancelled
  priority        INTEGER NOT NULL DEFAULT 2,   -- samme skala som WAKE_PRIORITY
  origin          TEXT NOT NULL DEFAULT 'user', -- 'user' | 'heartbeat'
  created_at      INTEGER NOT NULL,
  started_at      INTEGER,
  finished_at     INTEGER,
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 3,
  next_run_at     INTEGER,             -- persistert retry-tidspunkt (epoch ms)
  lease_until     INTEGER,             -- claim-utløp (epoch ms); NULL når ikke running
  result          TEXT,                -- sist vellykkede LLM-svar
  error           TEXT,
  delivered_at    INTEGER,             -- NULL = resultat ikke levert ennå
  schedule        TEXT NOT NULL,       -- JSON: {"kind":"once"} | {"kind":"interval","intervalMs":N}
  approval        TEXT                 -- JSON: {requestedAt, decidedAt, decidedBy} for awaiting_approval
);
CREATE INDEX IF NOT EXISTS idx_tasks_claim
  ON tasks(status, priority DESC, next_run_at);
CREATE INDEX IF NOT EXISTS idx_tasks_group ON tasks(group_id);

-- Append-only utførelseslogg; aldri oppdatert eller slettet
CREATE TABLE IF NOT EXISTS task_runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      TEXT NOT NULL,
  attempt      INTEGER NOT NULL,
  started_at   INTEGER NOT NULL,
  finished_at  INTEGER,
  status       TEXT NOT NULL,          -- 'running' | 'done' | 'failed' | 'timeout'
  error        TEXT,
  result_preview TEXT                  -- første 500 tegn
);
CREATE INDEX IF NOT EXISTS idx_runs_task ON task_runs(task_id, attempt);
```

### Task-livssyklus

```
                 ┌──────────────┐
  enqueue(user)─▶│    queued    │◀──────────────┐
                 └──────┬───────┘               │
                        │ origin='heartbeat'    │ retry (attempts<max, transient)
                        ▼                       │
              ┌──────────────────┐      ┌───────┴────────┐
              │ awaiting_approval│      │     failed     │ (attempts>=max ELLER permanent feil)
              └────────┬─────────┘      └────────────────┘
                       │ approve
                       ▼
                 ┌──────────────┐  claim (atomisk: status→running,
                 │    queued    │▶ attempts++, lease_until=now+LEASE_MS)
                 └──────┬───────┘
                        ▼
                 ┌──────────────┐   LLM ok → result skrives til DB FØR levering
                 │   running    │──┬──────────────────────────────┐
                 └──────────────┘  │                              ▼
                        │          │                    ┌──────────────────┐
        lease utløper   │          └─── feil ──────────▶│ done (result)    │
        → queued        │                               │ + deliver        │
        (recovery)      ▼                               │ + delivered_at   │
                 ┌──────────────┐                       └──────────────────┘
                 │    failed    │
                 └──────────────┘
```

Interval-tasks: etter `done` + levering settes `status='queued'`,
`next_run_at = now + intervalMs`, `attempts=0`, `delivered_at=NULL`.

## Kritiske invarianter (sikkerhet og recovery)

**I1 — Atomisk claim.** `claimNext()` er én enkelt SQL-setning (SQLite ≥ 3.35,
better-sqlite3 leverer 3.40+):

```sql
UPDATE tasks SET status='running', started_at=?, attempts=attempts+1,
                 lease_until=?
WHERE id = (
  SELECT id FROM tasks
  WHERE status='queued' AND (next_run_at IS NULL OR next_run_at <= ?)
  ORDER BY priority DESC, COALESCE(next_run_at, created_at) ASC
  LIMIT 1
)
RETURNING *;
```

Ingen SELECT-deretter-UPDATE. `attempts` inkrementeres i samme setning.

**I2 — Lease og recovery av hengende tasks.** `lease_until = now + LEASE_MS`
(standard 10 min, over konfigurerbar LLM-timeout). En recovery-sweep (kjøres ved
oppstart og hvert 60. sekund) resetter `running`-tasks der `lease_until < now`
til `queued` uten å inkrementere attempts på nytt (claim gjør det). Dette
begrenser skaden av et hengende kall selv om timeout sviktet.

**I3 — Resultat før levering (duplikatsikring).** Flyt ved vellykket kjøring:
1. Skriv `result` + `status='done'` i én transaksjon
2. Lever via kanal
3. Sett `delivered_at`

Ved oppstart: tasks med `status='done'` og `delivered_at IS NULL` **leveres på
nytt uten LLM-kjøring**. Resultatet finnes allerede.

**I4 — Kjent begrensning: krasj mellom levering og DB-registrering.** Hvis
prosessen dør mellom steg 2 og 3, leveres resultatet en gang til ved omstart
(at-least-once). Dette dokumenteres som akseptert for v1: kanallevering er
ikke transaksjonell mot SQLite. Idempotency: der kanalen støtter det (HTTP
webhook kan sende `X-Idempotency-Key: <task_id>-<attempts>`), sendes nøkkelen;
mottaker kan deduplisere. IPC-levering til lokal UI er idempotent per definisjon
(siste melding vises).

**I5 — Retry-policy.** `attempts` og `next_run_at` ligger i DB og overlever
omstart. Ved transient feil: `next_run_at = now + retryDelayMs * 2^(attempts-1)`
(default `retryDelayMs = 30_000`), `status='queued'`. Ved permanent feil eller
`attempts >= max_attempts`: `status='failed'`, varsel via kanal.

**I6 — Typede LLM-feil.** `llm.ts` returnerer i dag `null` for både permanente
(«ingen aktiv agent») og transiente (API-feil) tilfeller — utvides med:

```ts
export type LLMErrorKind = "permanent" | "transient";
export class LLMError extends Error {
  constructor(public kind: LLMErrorKind, message: string, public cause?: unknown) { super(message); }
}
```

- `permanent`: ingen agent konfigurert/funnet, ukjent provider → `failed` uten retry
- `transient`: HTTP 429/5xx, nettverksfeil, timeout → retry med backoff (I5)
- Timeout: `AbortController` med `setTimeout(TASK_TIMEOUT_MS)` (default 120 s)
  rundt hver `fetch`; `abort` → `LLMError("transient", "timeout")`. Timeren
  ryddes i `finally` slik at kapasiteten frigjøres (se I8).

**I7 — Godkjenning.** Tasks med `origin='heartbeat'` enqueue-es som
`awaiting_approval`; tasks med `origin='user'` går rett til `queued`.
`tasks:approve(id)` / `tasks:reject(id)` setter status og `approval`-JSON.
`claimNext()` filtrerer på `status='queued'` — awaiting_approval-tasker kan
aldri claimes. **Minneinnhold kan ikke omgå godkjenningen:** TASK-linjer
parseres ut av heartbeat-svaret før curator-injection-prompten bygges om, og
parseren godtar kun task-tekst fra selve LLM-svaret — aldrig fra injisert
minne-/kunnskapsblokk. (Injisert innhold kan forsøke å få LLM-en til å emitte
TASK-linjer; derfor krever alle slike tasks godkjenning uansett.)

**I8 — Concurrency.** Scheduler-loop per agent (ett intervall, 500 ms):

```
per agent: while (inflight[agentId] < 1) { task = claimNext(agentId); if (!task) break; execute(task) }
globalt:   totalInflight < GLOBAL_MAX_LLM_CALLS (default 3) ellers vent
```

- Maks 1 aktiv task per agent i v1 (`inflight`-teller økes ved claim, senkes i
  `finally` — timeout/abort frigjør alltid plassen)
- Global grense på samtidige LLM-kall beskytter mot rate limits på tvers av agenter
- Single-process-antakelse: kun runneren skriver til tasks.sqlite fra én prosess.
  Dersom DB-en senere åpnes fra flere prosesser, kreves `busy_timeout` (satt)
  og gjenstående risiko dokumenteres da. WAL er aktivert som standard.

**I9 — TASK-parsing (tolerant).**

- Regex-varianter: `/^\s*(?:\*\*)?TASK(?:\*\*)?\s*[:：]\s*(.+)$/i` — fanger
  `TASK:`, `**TASK:**`, `Task:` og lignende
- Split på **første** `|` kun: `title | resten-er-prompt` (prompt kan inneholde `|`)
- Flerlinjes: påfølgende innrykkede linjer (> 2 mellomrom) appendes til prompt
- Maks **5** tasks per heartbeat; overskytende TASK-linjer logges og avvises
- Audit-logg: hver opprettet og avvist task logges med grunn (konsoll +
  `task_runs`-løs post med status `'rejected'`-kommentarfelt via `error`)
- Godkjenningskravet (I7) gjelder alle heartbeat-opprettede tasks

## Nye filer

### 1. `tasks/types.ts`
`Task`, `TaskStatus` (inkl. `awaiting_approval`), `TaskSchedule`, `TaskEvent`,
`LLMError`-typer som over.

### 2. `tasks/queue.ts` — persistens
Skjema over + API: `enqueue(task)`, `claimNext(agentId?)` (I1),
`update(id, patch)`, `setResult(id, result)` (transaksjonell, I3),
`markDelivered(id)`, `recoverExpiredLeases()` (I2), `list(filter)`,
`cancel(id)`, `approve(id)`, `reject(id)`. Alle multi-steg-mutasjoner i
transaksjoner (`db.transaction(...)`).

### 3. `tasks/runner.ts` — utførelse

```ts
export type TaskRunnerOptions = {
  onExecute: (task: Task) => Promise<string | null>;  // callActiveLLM + timeout
  onDeliver: (task: Task, result: string) => Promise<void>;
  onEvent?: (evt: TaskEvent) => void;
  retryDelayMs?: number;      // default 30_000
  taskTimeoutMs?: number;     // default 120_000
  leaseMs?: number;           // default 600_000
  globalMaxLLMCalls?: number; // default 3
};
```

Flyt per kjøring: claim (I1) → bygg prompt (task.prompt + curator-injectet
minne, samme hjelpefunksjon som `buildPromptWithMemory`) → `onExecute` →
`setResult` (I3) → `onDeliver` → `markDelivered` → interval-reschedule.
Feil: klassifiser (I5/I6), retry eller `failed`. Recovery-sweep (I2) ved
oppstart + intervall; udleverte `done`-tasks leveres på nytt (I3).

### 4. Heartbeat-kobling
Standardprompt utvides med TASK-instruks (som rev. 1). Runneren parser
`TASK:`-linjer (I9) **før** HEARTBEAT_OK-stripping, enqueuer som
`awaiting_approval`, og leverer resten som vanlig varsel.

### 5. IPC / API

```
tasks:enqueue    (agentId, title, prompt, priority?, schedule?, groupId?)
tasks:list       (filter?)            — inkl. group_id-filter
tasks:cancel     (id)
tasks:approve    (id)
tasks:reject     (id)
tasks:runs       (taskId)             — historikk fra task_runs
tasks:events     (onEvent-abonnement)
```

## Bevisst utelatt i v1

- Cron-uttrykk (schedule er JSON-kolonne, utvidbart uten migrasjon)
- Task-avhengigheter (DAG) — `group_id` er forberedt for Project Orchestrator
- Flertrinns-checkpoints internt i en task (én prompt per task; `task_runs`
  gir grunnlaget når det trengs)
- Transaksjonell kanallevering (dokumentert begrensning, I4)

## Implementeringsrekkefølge (uendret)

1. `types.ts` + `queue.ts` (skjema + CRUD + recovery) — ingen avhengigheter
2. `runner.ts` med `onExecute`/`onDeliver` stubs + enhetstester
3. Wire i `index.ts` (IPC + deliver + curator)
4. Heartbeat `TASK:`-parsing
5. UI: task-liste i agent-panelet

## Testplan — kritiske feilscenarioer

| # | Scenario | Forventet |
| --- | --- | --- |
| T1 | To samtidige `claimNext()`-kall | Nøyaktig én får tasken; `attempts` = 1 totalt |
| T2 | Krasj etter LLM-svar, før levering; omstart | Resultat leveres på nytt, LLM **ikke** kalt igjen (I3) |
| T3 | Krasj midt i LLM-kall; omstart | Lease utløper → `queued`; attempts inkrementeres kun ved ny claim (I2) |
| T4 | Transient feil (500) ×3 | Backoff respektert: `next_run_at` i fremtiden; claim før da returnerer ingenting (I5) |
| T5 | Permanent feil (ingen agent) | `failed` umiddelbart, ingen retry (I6) |
| T6 | LLM-kall henger utover timeout | AbortController avbryter; `inflight` frigjøres; task retries (I6/I8) |
| T7 | `attempts >= max_attempts` | `failed` + varsel; aldri claimet igjen |
| T8 | Heartbeat-task enqueue | Status `awaiting_approval`; aldri claimet; kjører først etter `approve` (I7) |
| T9 | `reject` på task | Status `failed`/`cancelled` med årsak; audit-logg |
| T10 | 7 TASK-linjer i ett heartbeat-svar | 5 opprettes, 2 avvist med logg (I9) |
| T11 | `**TASK:**`-variant og `|` i prompt | Korrekt title/prompt-split (I9) |
| T12 | Interval-task fullført | Tilbake til `queued` med `next_run_at = now + intervalMs`, `attempts=0` |
| T13 | Global grense: 4 agenter samtidig | Maks 3 LLM-kall i luften; 4. venter (I8) |
| T14 | Restart med `running`-task og utløpt lease | Reset til `queued`, kjøres på nytt |
| T15 | Restart med `done` + `delivered_at` satt | Ingen re-levering, ingen re-kjøring |
