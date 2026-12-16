# Autonomous Task Runner — design (rev. 3)

**Dato:** 2026-12-13 (rev. 3: statuskorrigering + integrasjonsdesign + implementeringsetapper)
**Status:** Kjerne implementert og isolert testet. **Ikke integrert i MosaicBot** — ingen oppstartskobling, IPC eller TASK-parsing i produksjonsflyten ennå.
**Modul:** `electron/integrations/mosaicbot/src/main/tasks/` (eksisterer, testet)

## Changelog rev. 3

- **Statuskorrigering:** rev. 2 sa «implementering ikke påbegynt» — dette er foreldet. Steg 1–2 er implementert og verifisert (se `task-runner-progress.md`).
- Nytt: komplett integrasjonsdesign for mål→oppgaver→agenter→resultat→rapport (del «Integrasjonsdesign rev. 3»).
- Nytt: implementeringsetapper med omfang, avhengigheter, berørte filer, akseptansekriterier og live-demo.
- Arkitekturdiagram oppdatert: tasks/-modulen er tegnet som *ikke tilkoblet*.

## Changelog rev. 2 (historisk)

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

## Nåværende implementeringsstatus (fasit: koden)

| Komponent | Status | Bevis |
| --- | --- | --- |
| `tasks/types.ts` + `tasks/queue.ts` (persistens) | ✅ Implementert, testet | `test:tasks-queue` 17 assertion groups, 0 failed |
| `tasks/runner.ts` (kjøreløkke) | ✅ Implementert, testet | `test:tasks-runner` 7/7 (T2/T5/T6/T7/T13/T15) |
| Oppstartskobling i `initMosaicBot()` | ❌ Mangler | Ingen importer av `tasks/` noe sted i kodebasen |
| IPC-handlere + preload-API | ❌ Mangler | `preload.ts` eksponerer kun `send`/`triggerHeartbeat`/`listSkills`/`onMessage` |
| TASK-parsing i heartbeat-replies | ❌ Mangler | `agentTurn.ts` kjenner kun HEARTBEAT_OK-konvensjonen |
| Produksjonsflyt demonstrert | ❌ Ikke mulig ennå | Runneren startes aldri |

**Konklusjon:** Task Queue og Task Runner er fullt implementert og isolert testet, men er ikke integrert eller startet i MosaicBot. Produksjonsflyten er derfor ikke demonstrert.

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

## Arkitektur (nåværende tilstand — tasks/ er ISOLERT)

```
heartbeat/runner.ts ──(parser TASK:-linjer)──✖ IKKE KOBLET ──▶ tasks/queue.ts ──▶ tasks/runner.ts ──▶ llm.ts
       ▲                                             (mangler)         │                   │
       └── wake.ts ◀──(task done/failed)──────────────────────────────┘                   ▼
bruker/API ──enqueue()──✖ IKKE KOBLET (mangler IPC/preload) ───────────────────── channels/deliver.ts
```

Etter integrasjon (målarkitektur):

```
bruker/mål ──▶ MosaicBot (mål-LLM) ──▶ tasks/queue.ts ──▶ tasks/runner.ts ──▶ callActiveLLM
                    │                      ▲   ▲                │                   │
                    │  TASK-linjer (I9)    │   │  IPC/preload   ▼                   ▼
                    └──▶ heartbeat ────────┘   └────────── channels/deliver.ts ◀── resultat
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

## Nye filer (status: 1–3 eksisterer og er testet; 4–6 mangler)

### 1. `tasks/types.ts` ✅
`Task`, `TaskStatus` (inkl. `awaiting_approval`), `TaskSchedule`, `TaskEvent`,
`LLMError`-typer som over.

### 2. `tasks/queue.ts` — persistens ✅
Skjema over + API: `enqueue(task)`, `claimNext(agentId?)` (I1),
`update(id, patch)`, `setResult(id, result)` (transaksjonell, I3),
`markDelivered(id)`, `recoverExpiredLeases()` (I2), `list(filter)`,
`cancel(id)`, `approve(id)`, `reject(id)`. Alle multi-steg-mutasjoner i
transaksjoner (`db.transaction(...)`).

### 3. `tasks/runner.ts` — utførelse ✅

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

### 4. Heartbeat-kobling ❌
Standardprompt utvides med TASK-instruks (som rev. 1). Runneren parser
`TASK:`-linjer (I9) **før** HEARTBEAT_OK-stripping, enqueuer som
`awaiting_approval`, og leverer resten som vanlig varsel.

### 5. IPC / API ❌

```
tasks:enqueue    (agentId, title, prompt, priority?, schedule?, groupId?)
tasks:list       (filter?)            — inkl. group_id-filter
tasks:cancel     (id)
tasks:approve    (id)
tasks:reject     (id)
tasks:runs       (taskId)             — historikk fra task_runs
tasks:events     (onEvent-abonnement)
```

### 6. Preload-API ❌
`window.agent.tasks.*` (enqueue/list/cancel/approve/reject/runs/onTaskEvent)
slik at renderer kan vise og administrere tasks.

---

# Integrasjonsdesign rev. 3 — Fra mål til samlet rapport

Dette er den komplette arbeidsflyten vi ønsker å oppnå. Skill mellom
**nødvendige komponenter** (v1) og **fremtidige forbedringer** (v2+).

## Arbeidsflyt: 9 trinn

**1. Mål mottatt i MosaicBot.**
Nødvendig: Brukeren sender et mål via chat (eksisterende IPC `send`). Målet
lagres som en *orkestrering* med `group_id` i tasks.sqlite (kolonnen finnes
allerede). Ingen ny infrastruktur — målet er bare teksten i en melding.
Fremtidig: mål via HTTP-kanal og eksterne kallere.

**2. Oppdeling i konkrete oppgaver.**
Nødvendig: Én LLM-kall («planner-turn») der målet sendes til `callActiveLLM`
med en planner-prompt som krever TASK-linjer i I9-format (tittel | prompt,
maks 5). Planneren kan bruke curator-injection (samme mekanisme som
heartbeat) for relevant minne/kunnskap. Parseren er identisk med I9 — én
parser, to innsamlingspunkter (heartbeat-reply og planner-reply).
Fremtidig: flertrinns-planlegging, avhengigheter (DAG via `group_id`).

**3. Valg og tildeling av agenter.**
Nødvendig: Planneren angir målagent i TASK-linjen (`@agent`-prefiks eller
`agent_id`-felt); ukjent agent → fallback til aktiv agent. Tildeling = bare
`agent_id`-kolonnen ved `enqueue()`. Runnerens per-agent scheduler (I8)
håndterer resten automatisk.
Fremtidig: kapasitetsbasert tildeling, agent-spesifikke skill-snapshots i
planner-prompten.

**4. Utførelse via eksisterende Task Runner.**
Nødvendig: Ingen ny kode i selve utførelsen — `TaskRunner` med
`onExecute = callActiveLLM` (+ timeout/LLMError, I6) og
`onDeliver = deliverMessage`. Curator/knowledge-injection gjenbrukes i
promptbygging. Alt dette er allerede testet.
Fremtidig: agent-spesifikke verktøykall inne i en task (per i dag er én task
én prompt → ett svar).

**5. Intern retur av resultater til oppretteragenten.**
Nødvendig: Ved `done` skrives resultatet til DB (I3). Oppretteragentens
`agent_id` lagres på tasken (ny kolonne `creator_agent_id` eller gjenbruk av
`group_id`-oppslag). Retur skjer via `deliverMessage` til oppretteragentens
kanal, eller ved at oppretterens neste heartbeat/turn injiserer
`tasks:list({groupId})`-resultater — sistnevnte krever ingen ny leveringssti.
Fremtidig: push-basert retur med wake-utløsning av oppretteragenten.

**6. Videre delegering og oppfølging.**
Nødvendig: En agent som mottar et resultat kan selv emitte nye TASK-linjer
(samme I9-parser) — men med `origin='heartbeat'`-regelen: alle agent-genererte
tasks krever godkjenning (I7) til brukeren har aktivert auto-godkjenning per
gruppe. Oppfølging = plannerens neste turn leser taskstatus.
Fremtidig: auto-godkjenning per `group_id`/agent med tillitsnivå.

**7. Uavhengig kvalitetssikring.**
Nødvendig (minimal): Én egen «QA-task» per gruppe, enqueued av planneren med
prompt «verifiser resultatene for gruppe X mot målet, svar GODKJENT eller
avvik: …». QA-agenten skal helst være en annen agent enn utføreren. Dette
gjenbruker hele pipeline — ingen ny komponent.
Fremtidig: strukturerte sjekklister, automatisk re-kjøring ved avvik.

**8. Samlet rapport til brukeren.**
Nødvendig: Når alle tasks i gruppen er terminale (`done`/`failed`), komponerer
orkestreringsagenten en sammendrags-LLM-turn over `tasks:list({groupId})` +
`task_runs`-historikk og leverer via `deliverMessage` til brukerkanalen.
Fremtidig: progressiv rapportering per task i UI-et.

**9. Gjenopptakelse etter omstart.**
Nødvendig: Allerede dekket av I2/I3/I5 — leases recovery, udleverte
resultater re-leveres, retries overlever omstart. Grupper gjenopptas ved at
orkestreringsagenten ved oppstart leser `tasks:list({status:'queued'})` og
fortsetter. Ingen ny kode utover oppstartskoblingen.

## Gjenbruksoversikt

| Eksisterende komponent | Brukes i trinn |
| --- | --- |
| `callActiveLLM` (llm.ts) | 2 (planlegging), 4 (utførelse), 7 (QA), 8 (sammendrag) |
| Curator + knowledge-injection | 2, 4, 7 |
| `TaskQueue` + `TaskRunner` | 4, 5, 9 (allerede testet) |
| `deliverMessage` (channels) | 5, 8 |
| Heartbeat + wake-kø | 6 (oppfølging), 9 (gjenopptakelse) |
| I9 TASK-parser | 2, 6 |
| I7 godkjenningsgate | 6 (sikkerhet ved delegering) |

## Nødvendig ny kode (v1) — alt i integrasjonslaget, ikke i kjernen

1. Oppstartskobling i `initMosaicBot()`: instansier `TaskQueue` + `TaskRunner`,
   koble `onExecute`/`onDeliver`/`onEvent`.
2. IPC-handlere + preload-API (liste over kanaler over).
3. TASK-parsing i heartbeat-reply (I9) + planner-turn for måloppdeling.
4. Gruppeterminering: sjekk «alle tasks i gruppe terminale» → sammendragsturn.

## Bevisst utelatt i v1

- Cron-uttrykk (schedule er JSON-kolonne, utvidbart uten migrasjon)
- Task-avhengigheter (DAG) — `group_id` er forberedt for Project Orchestrator
- Flertrinns-checkpoints internt i en task (én prompt per task; `task_runs`
  gir grunnlaget når det trengs)
- Transaksjonell kanallevering (dokumentert begrensning, I4)
- Auto-godkjenning, kapasitetsbasert agentvalg, push-retur (se trinnene over)

---

# Implementeringsetapper

## Etappe 1 — Kjør runneren i MosaicBot (første reelle fungerende forbedring)

**Omfang:** Instansier `TaskQueue` + `TaskRunner` i `initMosaicBot()` med
`onExecute = callActiveLLM` (+ I6-feilklassifisering/timeout) og
`onDeliver = deliverMessage`. Recovery-sweep ved oppstart (allerede i runner).
**Berørte filer:** `electron/integrations/mosaicbot/src/main/index.ts`
(initMosaicBot), evt. liten wire-fil `tasks/wire.ts`.
**Avhengigheter:** Ingen — kjernen er ferdig og testet.
**Akseptansekriterier:**
- `tasks.sqlite` opprettes i `userData/mosaicbot/` ved oppstart
- En task enqueued via en midlertidig testkrok (eller direkte kall i dev-modus)
  kjøres av runneren og leveres til IPC-kanalen
- Restart med udlevert `done`-task → re-levering uten LLM-kall (I3, allerede
  testet, nå verifisert i live app)
**Live-demo:** Start MosaicBot i dev, enqueue én task («sammendrag av dagens
notater»), se resultatet dukke opp i chatten; drepp appen midt i en task,
restart, se recovery-loggen.

## Etappe 2 — IPC + preload: task-liste og manuell enqueue

**Omfang:** IPC-handlere (`tasks:enqueue/list/cancel/approve/reject/runs`) +
preload-API + enkel task-liste i agent-panelet (read-only først).
**Berørte filer:** `electron/main.ts` (eller mosaicbot IPC-modul), `preload.ts`,
`src/components/` (task-liste-komponent).
**Avhengigheter:** Etappe 1.
**Akseptansekriterier:** Bruker kan enqueue en task fra UI, se status endre seg
queued → running → done, og lese resultatet; approve/reject fungerer på
awaiting_approval-tasker.
**Live-demo:** Opprett task i UI-et, følg den live, godkjenn en heartbeat-task.

## Etappe 3 — TASK-parsing i heartbeat (delegering fra hjerteslag)

**Omfang:** I9-parser i heartbeat-reply-stien (før HEARTBEAT_OK-stripping),
enqueue som `awaiting_approval` (I7), TASK-instruks i standardprompten.
**Berørte filer:** `heartbeat/runner.ts`/`agentTurn.ts`, prompt-maler.
**Avhengigheter:** Etappe 1 (parser kan skrives og testes isolert tidligere).
**Akseptansekriterier:** T8–T11-scenarioene fra testplanen verifisert i live
app; injisert minne kan ikke trigge tasks uten godkjenning.
**Live-demo:** Heartbeat som finner en påminnelse emitterer TASK-linje; task
ligger i godkjenningskø; etter godkjenning kjøres og leveres den.

## Etappe 4 — Mål → oppgaver → samlet rapport (orkestrering)

**Omfang:** Planner-turn (trinn 2–3), gruppeoppretting med `group_id`,
QA-task (trinn 7), gruppeterminering + sammendragsturn (trinn 8),
oppretter-retur (trinn 5, liste-basert variant).
**Berørte filer:** ny `tasks/orchestrator.ts`, `index.ts`, prompt-maler.
**Avhengigheter:** Etappe 1–3.
**Akseptansekriterier:** Et mål i chatten gir 2–5 tasks fordelt på agenter,
utført via runneren, QA-verifisert, med én samlet rapport; omstart midt i
gruppen gjenopptar flyten (trinn 9).
**Live-demo:** «Undersøk X og lag en rapport» → full pipeline kjøres og
rapporteres; drepp appen midt i, restart, flyten fullføres.

## Anbefalt rekkefølge

Etappe 1 → 2 → 3 → 4. Etappe 1 gir umiddelbar, synlig verdi (runneren lever i
app-en) med minst ny kode; hver etappe er selvstendig testbar og demonstrerbar.

---

## Testplan — kritiske feilscenarioer

| # | Scenario | Forventet | Status |
| --- | --- | --- | --- |
| T1 | To samtidige `claimNext()`-kall | Nøyaktig én får tasken; `attempts` = 1 totalt | ✅ testet (queue) |
| T2 | Krasj etter LLM-svar, før levering; omstart | Resultat leveres på nytt, LLM **ikke** kalt igjen (I3) | ✅ testet (runner) |
| T3 | Krasj midt i LLM-kall; omstart | Lease utløper → `queued`; attempts inkrementeres kun ved ny claim (I2) | ✅ testet (queue) |
| T4 | Transient feil (500) ×3 | Backoff respektert: `next_run_at` i fremtiden; claim før da returnerer ingenting (I5) | ✅ testet (queue) |
| T5 | Permanent feil (ingen agent) | `failed` umiddelbart, ingen retry (I6) | ✅ testet (runner) |
| T6 | LLM-kall henger utover timeout | AbortController avbryter; `inflight` frigjøres; task retries (I6/I8) | ✅ testet (runner) |
| T7 | `attempts >= max_attempts` | `failed` + varsel; aldri claimet igjen | ✅ testet (runner) |
| T8 | Heartbeat-task enqueue | Status `awaiting_approval`; aldri claimet; kjører først etter `approve` (I7) | ✅ testet (queue); live-verifisering i etappe 3 |
| T9 | `reject` på task | Status `failed`/`cancelled` med årsak; audit-logg | ✅ testet (queue) |
| T10 | 7 TASK-linjer i ett heartbeat-svar | 5 opprettes, 2 avvist med logg (I9) | etappe 3 |
| T11 | `**TASK:**`-variant og `|` i prompt | Korrekt title/prompt-split (I9) | etappe 3 |
| T12 | Interval-task fullført | Tilbake til `queued` med `next_run_at = now + intervalMs`, `attempts=0` | ✅ testet (queue) |
| T13 | Global grense: 4 agenter samtidig | Maks 3 LLM-kall i luften; 4. venter (I8) | ✅ testet (runner) |
| T14 | Restart med `running`-task og utløpt lease | Reset til `queued`, kjøres på nytt | ✅ testet (queue) |
| T15 | Restart med `done` + `delivered_at` satt | Ingen re-levering, ingen re-kjøring | ✅ testet (runner) |
