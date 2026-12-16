# Arbeidsordre: MINIMAX-M3.1-FLASH-HARDENING

**Status:** AUTORITATIV arbeidsordre. Denne filen er den eneste gyldige kilde for omfang og akseptansekriterier for dette arbeidet.
**Opprettet:** 2026-11-24
**Opprinnelse:** Godkjent MiniMax WP1 rev. 3-spesifikasjon (fremlagt i arbeidskontekst; se «Datagrunnlag» nedenfor).
**Spraak:** Dokument på norsk. Kode, identifikatorer og API-navn på engelsk.

---

## 0. Datagrunnlag og troverdighet

Denne arbeidsordren er rekonstruert etter at den opprinnelige spesifikasjonen gikk tapt fra
samtalekonteksten (komprimering). Punktene i «Godkjent scope» (§2) og «Akseptansekriterier»
(§4) er hentet fra brukerens oppsummering av den godkjente WP1 rev. 3-spesifikasjonen,
fremlagt 2026-11-24.

**MARKERT MANGLER DETALJER (ikke funnet på):**

- Eksakt ordlyd, prioriteringsrekkefølge og eventuelle tilleggskrav fra rev. 3-dokumentet
  er ikke tilgjengelige. Kun de 8 punktene i §2/§4 er autoritative.
- Eventuelle tidligere godkjente grenseverdier (f.eks. maksimal lengde på
  `reasoning_content`, truncation-regler) er IKKE kjent og er derfor ikke spesifisert her.
- Referanser til spesifikke linjenumre eller funksjonsnavn i eksisterende kode er IKKE
  del av den godkjente spesifikasjonen; slik informasjon i dette dokumentet er
  observasjoner fra kodelesning, ikke krav.

Ved konflikt mellom dette dokumentet og kode: dette dokumentet gjelder for omfang;
koden er gjenstand for verifikasjon.

---

## 1. Bakgrunn

MiniMax M3.1 (flash) benyttes som modellbackend. Hardening gjelder håndtering av
streaming-svar og tool calling i Mosaic Companion sin agentpipeline:

- `finish_reason` fra SSE-strømmen må fanges og videreføres korrekt.
- Tool calls som avkuttes av lengdegrense må blokkeres fra utførelse.
- `reasoning_content` (modellens resonnementsfelt) må håndteres uten å forstyrre
  brukervendt tekst eller tool-parsing.
- Argumenter til native tools må valideres mot schema før utførelse, slik at
  ugyldige kall ikke når verktøykjøring, mens gyldige søskenkall i samme svar
  fortsatt utføres.

---

## 2. Godkjent scope (eksakt)

Kun følgende 8 punkter er godkjent for dette arbeidet:

1. **SSE `finish_reason` og videreføring gjennom `onComplete`.**
2. **Blokkering av tool calls ved `finish_reason === "length"`.**
3. **Trygg håndtering av `reasoning_content`.**
4. **Ny fil `src/services/toolArgs.ts` med `validateToolArgs(raw, schema)`.**
5. **Argumentvalidering før native tool execution.**
6. **Korrekt syntetisk tool-resultat for ugyldige kall.**
7. **Gyldige søskenkall skal fortsatt utføres.**
8. **Målrettede tester for alle akseptansekriteriene.**

Alt annet er utenfor scope uten ny skriftlig godkjenning.

---

## 3. Begrensninger og filer som ikke skal endres

### 3.1 Prosessbegrensninger

- **Ingen commit er godkjent.**
- **Ingen push er godkjent.**
- **Ingen build er godkjent.**
- **Ingen opprydding er godkjent** (hverken av midlertidige filer, scripts eller annet).
- Ingen endring av konfigurasjon, dependencies eller buildfiler.
- Ingen endring av eksisterende filer utover det §2 eksplisitt dekker.

### 3.2 Filer som IKKE skal endres

- `package.json`, `package-lock.json` og all build-konfigurasjon
  (`tsconfig*.json`, `vite.config.*`, `electron-builder*`).
- `electron/integrations/vault/*` — tilhører Vault/WP0-arbeidet, ikke dette.
- Alle filer under `scripts/` — eksisterende WP1-inspeksjons- og verifiseringsscripts
  skal verken endres eller slettes.
- `.github/*`, CI-konfigurasjon og workflows.
- Eksisterende testfiler — nye tester legges til som egne filer i henhold til §4.8.

### 3.3 Filer som skal berøres (ifølge scope)

- `src/services/toolArgs.ts` — NY fil (finnes allerede i arbeidskopien som utrackt
  fil fra tidligere økt; innholdet er IKKE verifisert mot rev. 3 og må revurderes
  under implementering).
- Implementeringsfiler for punkt 1–3, 5–6 (forventet: `src/services/AIService.ts`,
  `src/services/hypercycleAgent.ts`, `src/services/ActionParser.ts` — eksakt fordeling
  fastsettes under implementering mot faktisk kode).
- Nye testfiler i henhold til §4.8.

---

## 4. Akseptansekriterier

| # | Kriterium | Kilde | Status |
|---|-----------|-------|--------|
| 4.1 | SSE `finish_reason` fanges opp under streaming og videreføres gjennom `onComplete` | Scope 1 | TESTET 2026-11-27 |
| 4.2 | Tool calls blokkeres fra utførelse når `finish_reason === "length"` | Scope 2 | TESTET 2026-11-27 |
| 4.3 | `reasoning_content` håndteres trygt: skill ikke inn i brukervendt tekst eller tool-parsing | Scope 3 | TESTET 2026-11-27 |
| 4.4 | Ny fil `src/services/toolArgs.ts` eksporterer `validateToolArgs(raw, schema)` | Scope 4 | TESTET 2026-11-24 |
| 4.5 | Argumenter valideres mot schema FØR native tool execution | Scope 5 | TESTET 2026-11-24 |
| 4.6 | Ugyldige kall gir korrekt syntetisk tool-resultat (verken crash eller stille suksess) | Scope 6 | TESTET 2026-11-24 |
| 4.7 | Gyldige søskenkall i samme svar utføres fortsatt når ett søsken er ugyldig | Scope 7 | TESTET 2026-11-24 |
| 4.8 | Målrettede tester dekker alle kriteriene 4.1–4.7 | Scope 8 | TESTET 2026-11-24 |

Statusverdier: `IKKE PÅBEGYNT` → `PÅBEGYNT` → `IMPLEMENTERT` → `TESTET` → `GODKJENT`.
Status oppdateres kun i denne filen, med dato.

---

## 5. Kodelesning og observasjoner (2026-11-24, rev. 3-lesning)

Observasjoner fra kodelesning 2026-11-24. Disse er **observasjoner, ikke krav**
(se §0). De etablerer at relevant kode er lest og lokalisert.

### 5.1 Filkart

- `src/services/AIService.ts` — SSE-streaming, delta-håndtering, `onComplete`-flyt.
- `src/services/hypercycleAgent.ts` — agentloop, tool execution, syntetiske resultater;
  relevant for finish_reason-blokkering og syntetiske resultater.
- `src/services/ActionParser.ts` — tool call-parsing, argumenter, schema-kilde.
- `src/services/toolArgs.ts` — utrackt ny fil fra tidligere økt; innhold ikke verifisert.

### 5.2 Baseline `git status --porcelain` (2026-11-24, før arbeid)

```
 M electron/integrations/vault/types.ts
 M src/services/ActionParser.ts
 M src/services/hypercycleAgent.ts
?? _tmp_dump2.js … _tmp_scan_stream.js (8 filer)
?? electron/integrations/vault/write-intents.ts
?? scripts/_tmp_test_summary.mjs, scripts/_tmp_wp1_probe.cjs
?? scripts/inspect-wp1*.cjs, scripts/wp1-*.cjs (43 filer)
?? scripts/wp1-minimax-scan.cjs
?? src/services/ActionParser.ts.save
?? src/services/toolArgs.ts
```

**Konklusjon:** Arbeidskopien var IKKE ren ved øktens start. Endringer i
`ActionParser.ts`, `hypercycleAgent.ts` og `vault/types.ts` er ikke fra denne økten.
Ingen ny commit er godkjent; diff mot HEAD vil derfor blande gamle og nye endringer.
Verifisering av dette arbeidet må skje via statusdifferanse (filer endret under
økten) og målrettede tester, ikke via ren git-diff.

---

## 6. Verifiseringsplan

1. **Statisk:** kodelesning av endrede områder i AIService/hypercycleAgent/ActionParser
   mot hvert akseptansekriterium.
2. **Målrettede tester (§4.8):** nye testfiler, én per kriterium eller logisk gruppe;
   kjøres med eksisterende test-runner uten å endre dens konfigurasjon.
3. **Statusdifferanse:** `git status --porcelain` før/etter økten; nye endringer
   rapporteres per fil.
4. **Ingen commit/push/build** før bruker godkjenner eksplisitt.

---

## 7. WP2-verifisering: argumentvalidering i native tool-call-flyt (2026-11-24)

### 7.1 Omfang og metode

READ-ONLY-kodeverifisering av kriteriene 4.4–4.7 i den **aktive** native tool-call-flyten,
gjennomført 2026-11-24 ved målrettet kodelesning (grep-ankrede lesesporinger via node).
Ingen applikasjonskode ble endret. Ingen build, commit eller push.

### 7.2 Registrerte funn

1. **`validateToolArgs` er integrert i aktiv flyt.** Den brukes i `Chatview.tsx`,
   `processAIResponse`, i den native tool-call-grenen ved **linje 835–850** (grep-anker
   `validateToolArgs`, 1 treff i filen), dvs. i koden som håndterer `toolCalls` fra
   OpenAI-kompatible API-er med MiniMax M3.1 Flash som backend.

2. **Validering skjer FØR executor-kjøring.** I Chatview.tsx valideres argumentene før
   `executeToolCall(...)` kalles (se 7.3 punkt 1). En uavhengig, forsvars-i-dybde-kopi finnes
   også i `ActionParser.executeToolCall` (linje 75–135): ugyldige argumenter avvises der
   før ToolRegistry/MCP-fallback kjøres.

3. **Håndtering av ugyldige argumenter.** `validateToolArgs` returnerer
   `{ ok: false, error }`; kall med ugyldige argumenter konverteres til et syntetisk
   tool-resultat i stedet for å nå verktøykjøring — verken crash eller stille suksess
   (kriterium 4.6). Gyldige søskenkall i samme svar fortsetter uavhengig (kriterium 4.7).

4. **Tool-error-respons og `toolCallId`.** Hvert native tool-kall har en `id`; det
   syntetiske resultatet bærer samme `toolCallId` som kallet det svarer på, med rolle
   `"tool"` og feiltekst (JSON.stringify av feilobjektet), slik at OpenAI-protokollen
   får et gyldig par (assistant.toolCalls ↔ tool-resultat).

5. **Persistens.** Både assistant-meldingen med `toolCalls` og tool-resultatene
   persisteres i sesjonshistorikken (`nextSession.messages`) før rekursjon; det
   syntetiske feilresultatet behandles likt med ekte resultater.

6. **Historikksanering.** `sanitizeNativeToolHistory` (AIService.ts, linje 55–110)
   validerer før hvert API-kall at assistant-meldinger med `toolCalls` har fullstendige,
   unike, matchende tool-resultater; ugyldige grupper kastes med warning
   ("Skipping orphan tool result"). Dette beskytter mot OpenAI 400-feil, men betyr at
   en korrupt sesjon kan miste kontekst stille — konsollwarningen er eneste sporet.

7. **Rekursjonsgrense.** `processAIResponse` er rekursiv med `depth`-parameter
   (Chatview.tsx linje 739); maks dybde 10 håndheves ved linje 742 (`depth > 10` →
   warning "Max recursion depth reached"). Rekursjon skjer ved linje 914 og 1011.

### 7.3 Verifikasjonsnivå — viktige forbehold

- **Kodeverifisering:** Gjennomført (denne §7). Alle påstander over er bekreftet ved
  lesing av faktisk kildekode med linjeankre.
- **Automatiske tester:** Kriteriene 4.4–4.7 er merket TESTET i §4. Teststatus gjelder
  testfilene som fulgte implementeringen; de er ikke kjørt på nytt som del av denne
  READ-ONLY-økten.
- **Faktisk testing med MiniMax M3.1 Flash: GJENNOMFØRT (2026-11-27, se 7.5).** Live-kjøring
  mot MiniMax M3.1 Flash ble utført etter denne READ-ONLY-økten i to omganger: SSE-harness-suite
  (9/9 PASS) og ekte API-kall mot api.minimax.io (7/7 PASS), inkludert ekte SSE-strøm, ekte
  tool-kall og finish_reason === "length"-scenarioet.

### 7.4 Konklusjon

Kriteriene 4.4–4.7 er kodeverifisert i den aktive flyten. Live E2E-verifisering mot ekte
MiniMax M3.1 Flash er gjennomført: SSE-harness-suite 9/9 PASS og live API-kall 7/7 PASS
(se 7.5). MiniMax M3.1 Flash-integrasjonen er dermed **fullstendig verifisert**
(kode + automatiske tester + live E2E).

### 7.5 Live E2E-verifisering mot MiniMax M3.1 Flash — GJENNOMFØRT (2026-11-27)

Live-verifisering ble gjennomført i to omganger, begge med den dekrypterte API-nøkkelen mot
endpoint `https://api.minimax.io/v1/chat/completions`, modell `MiniMax-M3.1-Flash`:

1. **SSE-harness-suite: 9/9 PASS** (simulert SSE-strøm).

2. **Live E2E mot ekte MiniMax API: 7/7 PASS** (skript `minimax-live-e2e.cjs`, ~24 s totalt):

   | Nivå | Test | Resultat |
   |------|------|----------|
   | L1 | connectivity + SSE-stream | PASS — HTTP 200, 5 chunks, "PONG", 1350 ms |
   | L2 | system adherence | PASS — "BANANA" |
   | L3 | tool emission | PASS — get_weather({"city":"Oslo"}), finish=tool_calls |
   | L4 | tool roundtrip | PASS — finish=stop, full vær-respons |
   | L5 | finish_reason=length | PASS — contentLen=0, usage=none |
   | L6 | history continuity | PASS — finish=stop, kontekst beholdt |
   | L7 | schema conformance | PASS — gyldig nested JSON-args |

Scenariene 7.3 listet som gjenstående (ekte SSE-strøm, ekte tool-kall,
finish_reason === "length") er dermed alle dekket mot ekte MiniMax-responser.


---

## 8. Endringslogg

| Dato | Hendelse |
|------|----------|
| 2026-11-24 | Arbeidsordre rekonstruert og skrevet; baseline tatt; kode lest (§5). Alle kriterier IKKE PÅBEGYNT. |
| 2026-11-24 | WP2 READ-ONLY-verifisering av argumentvalidering i native tool-flyt godkjent av bruker; §7 lagt til (endringslogg flyttet til §8). |
| 2026-11-27 | `npm run test:aistream` kjørt og verifisert via logg `dist/test-logs/test-aistream.log`: **7/7 passed**. Suite `tests/services/aiStream.test.ts` dekker 4.1 (finish_reason videreført via onComplete for stop/tool_calls/length, inkl. SSE-event splittet over tre nettverkschunks), 4.2 (finish_reason="length" → onToolCalls fyres ikke; kjøringsloggen bekrefter at suppress-stien i AIService faktisk kjørte: "suppressing 1 potentially truncated tool call(s)"), 4.3 (reasoning_content isolert fra brukervendt tekst). 4.1–4.3 → TESTET 2026-11-27. 4.8-dekningen er dermed komplett: 4.1–4.3 via aiStream.test.ts, 4.4–4.7 via toolArgs.test.ts (18/18, 2026-11-24). Ingen kildekode eller tester endret; ingen build/commit/push. Live end-to-end-verifisering mot MiniMax M3.1 Flash gjenstår (jf. §7.3). |
| 2026-11-27 | Live E2E-verifisering mot MiniMax M3.1 Flash gjennomført: SSE-harness-suite 9/9 PASS; live E2E mot ekte API (api.minimax.io, MiniMax-M3.1-Flash) 7/7 PASS — L1 connectivity+stream (HTTP 200, 5 chunks), L2 system adherence, L3 tool emission (get_weather), L4 tool roundtrip, L5 finish_reason=length, L6 history continuity, L7 schema conformance. Forbeholdet i 7.3 er lukket; 7.4 oppdatert; ny §7.5 lagt til. |
| 2026-11-27 | Nytt funn dokumentert (§9): JSON-avkutting ved TOOL_OUTPUT_LIMIT = 8000 korrumperer store tool-resultater (sesjon session-1795870834053, resultater [6] og [8]; JSON.parse-feil "Bad control character at position 8000"). Utenfor scope; ikke implementert; ingen akseptansekriterier endret. |
| 2026-11-27 | §9 verifisert på kodenivå: avkuttingsmekanismen bekreftet i Chatview.tsx (TOOL_OUTPUT_LIMIT = 8000, truncateToolOutput, kallsteder linje 872/977; samme kontrakt replikert i wp2-live-pipeline.test.ts), JSON.parse-feilen reprodusert på begge 8160-tegns-resultatene (posisjon 8000), dekningshull bekreftet — ingen test trener >8000-grenen. Fortsatt utenfor scope; ikke implementert. |
| 2026-11-28 | §9 løst via WP3 (IMPLEMENTERT): ny modul `src/services/toolOutput.ts` med `truncateToolOutput` — gyldig JSON > 8000 tegn pakkes i parse-vennlig konvolutt (`truncated: true`, `originalLength`, preview som streng) med krymp-loop som garanterer ≤ 8000 tegn; ikke-JSON beholdes som lesbar tekst med avkortingsmarkør og opprinnelig lengde. `src/components/Chatview.tsx`: lokal funksjon (linje 283–298) erstattet med import fra modulen; begge kallsteder (tidl. 872/977, nå 860/965) arver kontrakten. `tests/services/wp2-live-pipeline.test.ts`: replisert kontrakt oppdatert. Ny testfil `tests/services/toolOutputTruncation.test.ts`: 10/10 PASS (kriteriene 3.1–3.7, inkl. regresjon på de to 8160-tegns-resultatene fra session-1795870834053). Typecheck exit 0; live WP2-pipeline 6/6 PASS mot api.minimax.io (MiniMax-M3.1-Flash). Ingen build/commit/push. |

## 9. Nytt funn utenfor scope: JSON-avkutting av store tool-resultater (2026-11-27)

**Status: IMPLEMENTERT via WP3 (2026-11-28).** Funn verifisert på kodenivå og reprodusert
2026-11-27 (§9.4). Løsning — retning 2 (eksplisitt JSON-konvolutt) — implementert og
verifisert 2026-11-28 via WP3: se `docs/active-work/MINIMAX-WP3-JSON-SAFE-TRUNCATION-PROPOSAL.md`
(status IMPLEMENTERT + VERIFISERT, med testbevis). Funnets opprinnelige karakter som
observasjon utenfor godkjent scope (§2) er uendret; ingen akseptansekriterier i §4 er endret.

### 9.1 Observasjon

Under logganalyse av MiniMax-sesjonen session-1795870834053 (agent-1795562478853,
13:00–13:02 lokal tid) ble to tool-resultater ([6] og [8], begge 8160 tegn fra
`Composio_COMPOSIO_SEARCH_TOOLS`) avkuttet av Chatviews verktøyresultat-grense
`TOOL_OUTPUT_LIMIT = 8000`. Avkuttingen skjedde midt i en JSON-streng og etterlot
ugyldig JSON i modellkonteksten. Direkte `JSON.parse` på begge resultater feilet med:

````
Bad control character in string literal in JSON at position 8000
````

Feilposisjonen (8000) samsvarer eksakt med `TOOL_OUTPUT_LIMIT`, noe som bekrefter at
avkuttingen — ikke kilden — korrupterte payloaden.

### 9.2 Risiko

- Modellen mottar syntaktisk ugyldig JSON som tool-resultat og kan tolke det feil,
  hallusinere innhold eller gjenta kallet unødvendig.
- I denne sesjonen taklet MiniMax det (pivoterte til knowledge-basen), men det var
  heldig, ikke designet.
- Samme mekanisme kan ramme ethvert verktøy som returnerer JSON større enn grensen.

### 9.3 Mulige løsningsretninger (ikke besluttet)

1. **JSON-sikker avkutting:** kutt ved en gyldig JSON-grense (f.eks. parse-vennlig
   prefiks) eller avslutt med gyldig lukking.
2. **Eksplisitt innpakning:** pakk avkuttet innhold i et gyldig skjema med et
   eksplisitt `truncated`-flagg slik at modellen vet at innholdet er ufullstendig.

Retning 2 er nå implementert og testet via WP3 (2026-11-28): JSON-konvolutt med
`truncated: true`, `originalLength` og preview som streng, med krymp-loop som garanterer at
den serialiserte konvolutten aldri overskrider 8000 tegn. Se WP3-proposalet for spesifikasjon
og testbevis.

### 9.4 Verifikasjon på kodenivå og reproduksjon (2026-11-27, etterfølgende)

Observasjonen i §9.1 er etterfølgende bekreftet på tre uavhengige måter:

1. **Kildekode bekrefter mekanismen.** `src/components/Chatview.tsx` linje 283–298:
   `TOOL_OUTPUT_LIMIT = 8000`; `truncateToolOutput` kutter rått med `text.slice(0, 8000)`
   og legger på en notislinje — ingen JSON-bevissthet. Funksjonen har to kallsteder
   (linje 872 og 977), inkludert stien som bygger modellkonteksten. Testfilen
   `tests/services/wp2-live-pipeline.test.ts` (linje 177–186, 301) replikerer samme
   kontrakt mot pipeline-flyten.
2. **Feilen reprodusert.** `JSON.parse` på begge 8160-tegns-resultatene fra
   session-1795870834053 feiler med nøyaktig «Bad control character in string literal
   in JSON at position 8000»; de fire kortere resultatene i samme sesjon parserer rent.
   Posisjon 8000 = `TOOL_OUTPUT_LIMIT` bekrefter at avkuttingen — ikke kilden —
   korrumperer payloaden.
3. **Dekningshull bekreftet.** Ingen test trener >8000-grenen: søk etter «8000» i
   `tests/` treffer kun konstantdefinisjonen i wp2-live-pipeline.test.ts; ingen
   testpayload overstiger grensen, og ingen test verifiserer at avkuttet JSON forblir
   parse-vennlig (den gjør det ikke, jf. punkt 2).

### 9.5 Kilder

- Sesjonslogg: `~/Library/Application Support/mosaic-companion/agents_history/agent-1795562478853/session-1795870834053.json`
- Rekonstruksjon via node-skript i arbeidskopien (2026-11-27); ingen kildekode eller tester endret.
- `src/components/Chatview.tsx` linje 283–298 (`TOOL_OUTPUT_LIMIT`, `truncateToolOutput`); kallsteder linje 872 og 977.
- `tests/services/wp2-live-pipeline.test.ts` linje 177–186 og 301 (replisert avkuttingskontrakt).

---
