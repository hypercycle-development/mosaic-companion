# Task Runner-integrasjon — implementeringsplan (v1)

**Dato:** 2026-12-13
**Grunnlag:** `docs/task-runner-design.md` rev. 3 (integrasjonsdesign + etapper),
`docs/task-runner-progress.md` (kjernen verifisert: `test:tasks-queue` 17/17,
`test:tasks-runner` 7/7, design-vs-kode 9/9 invarianter).
**Omfang:** Integrasjonslaget i MosaicBot. **Ingen endringer i `tasks/`-kjernen** —
den er ferdig testet og skal ikke røres.

## Avvik fra design rev. 3 (delusional-gjennomgang)

1. **Etappe 1:** Designets «midlertidig test-hook» byttes ut med å trekke
   `tasks:enqueue`-IPC-handleren frem fra Etappe 2. Permanent vei inn, ingen
   kastekode.
2. **Etappe 2 → 3-avhengighet:** Etappe 3 (TASK-parsing) avhenger kun av
   approve/reject-IPC, ikke av UI-listen. UI-listen kan skje parallelt.
3. **`creator_agent_id`-kolonne:** Utsettes. `group_id`-oppslag dekker
   retur til oppretter i v1 (design trinn 5, alternativ b).
4. **I9-parser:** Implementeres i Etappe 3 — den er spesifisert i designet,
   men finnes ikke i koden (T10/T11 udekket).

## Ikke-mål (v1)

- Cron-uttrykk, DAG-avhengigheter, auto-godkjenning, push-retur,
  transaksjonell kanallevering (samme utelatelser som design rev. 3).
- Verktøykall inne i en task (én task = én prompt → ett svar).

## Verifiseringsstrategi

- Hver etappe avsluttes med `npm run typecheck && npm run build` + relevante
  testpakker via MosaicTerminal (samme rutine som tidligere testfaser).
- Nye enhetstester: I9-parseren (T10/T11) og gruppeterminering (Etappe 4)
  får egne testpakker. Eksisterende pakker (`test:tasks-queue`,
  `test:tasks-runner`) skal forbli grønne — de er regresjonsnettet.
- Live-demo per etappe følger designets akseptansekriterier.

## Etappe 1 — Kjør runneren i MosaicBot (+ enqueue-IPC)

**Mål:** Første reelle fungerende forbedring — tasks kan enqueuees og kjøres
i produksjonsappen.

**Arbeid:**
- Ny fil `tasks/wire.ts`: `wireTaskRunner(deps)` — instansierer `TaskQueue`
  (DB-path `userData/mosaicbot/tasks.sqlite`) + `TaskRunner` med
  `onExecute = callActiveLLM` pakket inn i I6-klassifisering + `withTimeout`,
  `onDeliver = deliverMessage` via IPC-kanalen, `onEvent` → konsoll/UI-hook.
  Kaller `recoverExpiredLeases()`-sweepen (allerede i runnerens oppstart).
- `initMosaicBot()` i `main/index.ts`: kall `wireTaskRunner(...)`, lagre
  handle for stopp ved shutdown.
- IPC-handler `tasks:enqueue` (fra Etappe 2, se avvik 1) med
  renderer-autorisasjon (`isTrustedRenderer`, fail-closed som øvrige
  handlers).
- Preload: eksponer kun `tasks.enqueue` i denne etappen.

**Interfaces (eksisterende, verifisert):**
- `new TaskQueue(dbPath)` → `enqueue(input: EnqueueTaskInput)`,
  `claimNext(agentId, leaseMs)`, `approve(id)`, `reject(id)`, `list(filter)`.
- `new TaskRunner({ onExecute, onDeliver, onEvent?, ... })`,
  `runner.start()`, `runner.stop()`.
- `callActiveLLM(prompt, agentId)` fra `llm.ts`.
- `deliverMessage({ channel, to, text, ... })` fra `channels/deliver.ts`.

**Akseptansekriterier:**
- `tasks.sqlite` opprettes i `userData/mosaicbot/` ved oppstart.
- Task enqueued via `window.agent.tasks.enqueue(...)` kjøres av runneren og
  leveres til IPC-kanalen.
- Restart med udlevert `done`-task → re-levering uten LLM-kall (I3).

**Live-demo:** Start i dev, enqueue «sammendrag av dagens notater», se
resultatet i chatten; drepp appen midt i en task, restart, se recovery.

## Etappe 2 — IPC + preload + read-only task-liste i UI

**Mål:** Fullt administrasjonsgrensesnitt for tasks.

**Arbeid:**
- IPC-handlere: `tasks:list` (med `TaskListFilter`), `tasks:cancel`,
  `tasks:approve`, `tasks:reject`, `tasks:runs` (historikk fra `task_runs`),
  `tasks:events` (onEvent-abonnement → renderer).
- Preload: `window.agent.tasks.{list,cancel,approve,reject,runs,onTaskEvent}`.
- UI: read-only task-liste i agent-panelet (status, agent, forsøk, resultat).
- Approve/reject-flyt for `awaiting_approval`-tasker (I7).

**Akseptansekriterier:**
- Bruker kan enqueue fra UI, følge status queued → running → done, og lese
  resultatet.
- Approve/reject fungerer på heartbeat-tasker.

## Etappe 3 — TASK-parsing i heartbeat (delegering)

**Mål:** Agenter kan delegere arbeid via heartbeat-replies.

**Arbeid:**
- Implementer I9-parseren (nytt: finnes ikke i koden): robust parsing av
  `TASK:`-linjer — markdown-varianter, first-`|`-split, maks 5 tasks per
  reply, audit-logg. Enhetstester = designets T10/T11.
- `heartbeat/runner.ts`: parser TASK-linjer **før** HEARTBEAT_OK-stripping;
  enqueuer som `origin='heartbeat'` → `awaiting_approval` (I7-gate);
  resten av replyen leveres som vanlig varsel.
- TASK-linjeformat utvides med målagent (`@agent`-prefiks); ukjent agent →
  fallback til aktiv agent.

**Akseptansekriterier:**
- En heartbeat-reply med TASK-linjer enqueue-r tasks i
  `awaiting_approval`; brukeren godkjenner i UI-et (Etappe 2); tasken
  kjøres og leveres.
- Ugyldige TASK-linjer logges og ignoreres uten å knekke varselet.

## Etappe 4 — Mål → oppgaver → samlet rapport (orkestrering)

**Mål:** Komplett arbeidsflyt fra design rev. 3 trinn 1–9.

**Arbeid:**
- Planner-turn: mål fra bruker → `callActiveLLM` med planner-prompt som
  krever TASK-linjer (samme I9-parser, andre innsamlingspunkt).
  Curator/knowledge-injection gjenbrukes i promptbygging.
- Gruppeterminering: når alle tasks i en `group_id` er terminale
  (`done`/`failed`) → sammendrags-LLM-turn over `tasks:list({groupId})` +
  `task_runs` → `deliverMessage` til brukerkanalen.
- QA-task per gruppe (design trinn 7): planneren enqueue-r én
  verifiseringstask, helst til en annen agent enn utføreren.
- Gjenopptakelse: orkestreringsagenten leser `tasks:list({status:'queued'})`
  ved oppstart og fortsetter (I2/I3/I5 dekker resten).

**Akseptansekriterier:**
- Et mål i chatten gir maks 5 tasks, utførelse, QA og én samlet rapport.
- Delegerte tasks fra agenter krever godkjenning (I7) — ingen
  auto-godkjenning i v1.
- Restart midt i en gruppe gjenopptar gruppen uten duplikat-kjøring.

**Egen testpakke:** gruppeterminering (ingen rapport før alle terminale;
rapport nøyaktig én gang; failed-task rapporteres som avvik).

## Etapperekkefølge og avhengigheter

```
Etappe 1 (runner + enqueue-IPC)
   └─▶ Etappe 2 (IPC + UI)  ──┐
   └─▶ Etappe 3 (TASK-parsing)│  [avhenger kun av approve/reject-IPC]
                              ▼
                       Etappe 4 (orkestrering)
```

Etappe 2 og 3 kan delvis parallelliseres etter Etappe 1. Etappe 4 krever
alle tre.

## Etter hver etappe

- Oppdater `docs/task-runner-progress.md` (ny seksjon per etappe, samme
  format som testfasene).
- Oppdater `docs/task-runner-design.md` kun ved avvik fra rev. 3
  (changelog rev. 4 ved behov).
- Lagre varige lærdommer i Vault (KNOWLEDGE_AND_PROJECTS) — én entry per
  etappe, ikke per økt.
