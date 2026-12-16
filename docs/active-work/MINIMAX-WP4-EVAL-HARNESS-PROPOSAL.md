# WP4 — Eval-harness for MiniMax M3.1 Flash (levende regresjonsmåling)

**Status:** FORSLAG (2026-11-28) — VENTER GODKJENNING.
Ingen kode er endret. Implementering starter først etter brukers uttrykkelige godkjenning.
**Opprinnelse:** Oppfølging etter ferdigstilt WP1–WP3. Målet (overordnet arbeidsordre) er at
MiniMax M3.1 Flash skal være stabil nok til daglig drift; WP1–WP3 verifiserte mekanismene
én gang. WP4 gjør verifiseringen **gjentakbar**: en avgrenset, levende eval-suite som måler
den integrerte pipeline (ekte validering + ekte avkutting + ekte SSE-parser) mot den ekte
endepunktet, slik at modell-drift og regresjoner fanges systematisk i stedet for via
engangsprober.

---

## 1. Bakgrunn

- WP2 etablerte og verifiserte en levende pipeline-harness
  (`tests/services/wp2-live-pipeline.test.ts`): keychain → PBKDF2 → AES-128-CBC-nøkkelvei,
  `streamChat` SSE-parser, `check()`-påstandsmønster, én begrenset runde.
- WP3 leverte `src/services/toolOutput.ts` (JSON-sikker avkutting) med kontraktstester.
- Survey 2026-11-28 (midlertidige skript, slettet etter bruk) fant:
  - **Ingen eksisterende eval-harness** i repoet — dette er grønnmark.
  - Enhetstester følger mønsteret esbuild-bundle → node via `test:*`-skript i package.json.
  - Playwright e2e bruker mock OpenAI-server; levende MiniMax-kjøring er ikke kjedet inn
    i `npm test` (korrekt: kostnad, latenstid og nøkkelavhengighet).
  - De to ekte 8160-tegns-payloadene fra session-1795870834053 ligger som fixtures
    (`tests/services/_wp3_fixture_6.txt`, `_wp3_fixture_8.txt`).

## 2. Formål

Én kommando skal kunne svare på: **"Oppfører MiniMax M3.1 Flash seg fortsatt riktig i vår
pipeline — tool-kall, argumentvalidering, avkutting, gjenoppretting etter feil?"** — med
strukturerte, binære resultater per scenario og en maskinlesbar rapport.

## 3. Godkjent scope (forslag, eksakt)

| # | Endring | Type |
|---|---------|------|
| 3.1 | `tests/services/minimax-live-helpers.ts` — ny modul: nøkkelvei (keychain → PBKDF2 → AES), `streamChat` SSE-parser, `check()`-rammeverk, miljødeteksjon | Ny fil |
| 3.2 | `tests/services/wp4-minimax-evals.ts` — selve harnessen med scenariene i §5 | Ny fil |
| 3.3 | `tests/services/run-wp4-build.cjs` — esbuild-byggerunner (speiler `run-wp2-build.cjs`) | Ny fil |
| 3.4 | `package.json`: nytt skript `test:wp4evals` (bygg + kjør). **Ikke** lagt inn i standard `test`-kjeden | Endring |
| 3.5 | Master-arbeidsordre: ny §10 (WP4) + statuslinje + endringsloggrad | Dok |

**Frosne filer (røres ikke):** `tests/services/wp2-live-pipeline.test.ts` er TESTET og
godkjent; refaktorering av den til å bruke hjelpemodulen er bevisst utelatt (ville kreve
ny levende E2E-verifisering uten funksjonell gevinst). Kjent duplisering mellom
hjelpefilen og WP2s inline-kopier aksepteres og kommenteres i koden; samling kan gjøres
i en senere rydde-WP ved ønske.

## 4. Akseptansekriterier

| # | Kriterium |
|---|-----------|
| 4.1 | `npm run test:wp4evals` bygger og kjører harnessen frittstående; exit 0 ⇔ alle scenarier PASS |
| 4.2 | Nøkkelvei identisk med WP2 (keychain → PBKDF2 → AES-128-CBC); API-nøkkel skrives eller lagres aldri |
| 4.3 | Standardkjøring ≤ 8 levende requests; hver request tidsbegrenset (60 s) og max_tokens-begrenset |
| 4.4 | Kun strukturelle påstander (finish_reason, parsebarhet, tilstedeværelse, lengdegrenser) — ingen eksakte tekstforventninger til modellens naturlige språk |
| 4.5 | E4 bruker de ekte 8160-tegns-fixturene og den **ekte** `truncateToolOutput` fra `src/services/toolOutput.ts` |
| 4.6 | E5 bruker den **ekte** `validateToolArgs` for både aksept- og avvisningsgrenen |
| 4.7 | Manglende miljø (ingen credentials/nøkkelchain) → tydelig SKIP-melding og exit 2 — aldri stille pass |
| 4.8 | JSON-rapport skrives til `dist/wp4-evals-report.json` (gitignored): scenario, PASS/FAIL, finish_reason, ms, feildetaljer; konsolloppsummering kompakt (én linje per scenario) |
| 4.9 | Standard `npm test`-kjede er uendret; `git diff package.json` viser kun tillegget av `test:wp4evals` |
| 4.10 | `npm run typecheck` passerer |

## 5. Scenarier og grensetilfeller

| # | Scenario | Levende kall | Strukturell påstand |
|---|----------|--------------|---------------------|
| E1 | Baseline uten tools | 1 | finish=stop; content ikke-tom |
| E2 | Tool-kall-emisjon (get_weather tilgjengelig) | 1 | tool call til stede; name=get_weather; args parsebar JSON |
| E3 | Full pipeline: kall → ekte validateToolArgs → stub-utførelse → tool-resultat (≤8000, passthrough) → sluttvar | 2 | E2-kriterier + sluttvar finish=stop, content ikke-tom, refererer stub-verdi ("light snow") |
| E4 | Overstort JSON-resultat: ekte fixture (8160 tegn) gjennom ekte truncateToolOutput → konvolutt tilbake til modellen | 2 | Konvolutt parsebar; truncated=true; originalLength=8160; ≤8000 tegn; sluttvar finish=stop uten crash |
| E5 | Ugyldige args: E2-kallet korrumperes før validering → ekte validateToolArgs avviser → syntetisk feilresultat → modellen gjenoppretter | 2 | Avvisning registrert; sluttvar finish=stop; ingen ny tool-kall-crash |
| E6 | finish_reason=length: max_tokens=16 med tools | 1 | finish registrert (typisk "length"); ingen unntak; rapporteres som PASS (observasjon) |

Grensetilfeller:

| # | Tilfelle | Forventet oppførsel |
|---|----------|---------------------|
| 5.1 | Modell svarer uten tool call i E2 | Scenario FAIL med tydelig diff — reell eval-feil, ikke crash |
| 5.2 | Args ikke parsebar som JSON i E2 | Scenario FAIL (struktur) |
| 5.3 | HTTP-feil / rate limit | Scenario FAIL med statuskode i rapport; ingen crash |
| 5.4 | Fixture-fil mangler | E4 FAIL med filnavn; ingen crash |
| 5.5 | Nøkkelchain/credentials utilgjengelige | SKIP, exit 2, melding med årsak |
| 5.6 | Timeout per request (60 s) | Abort → scenario FAIL med "timeout"; prosessen avslutter rent |

## 6. Eksplisitt utenfor scope

- CI-wiring, Playwright-integrasjon, kjøring i standard `npm test`.
- Multi-modell-sammenligning, prompt-optimalisering, statistikk over gjentatte kjøringer
  (`--repeat`) — kan bli egen WP senere.
- Refaktorering av WP2 til delt hjelpefil (se §3).
- Endringer i produksjonskode (`src/`, `electron/`) — WP4 er ren test/verktøy.

## 7. Risiko og begrensninger

- **LLM-nondeterminisme:** modellens naturlige språk varierer. Mottiltak: kun strukturelle
  påstander (4.4); tekst-sjekken i E3 er begrenset til å inneholde en stub-verdi som
  modellen realistisk sett må sitere for å svare på spørsmålet.
- **Kostnad/latens:** ≤ 8 kall per kjøring, max_tokens ≤ 1024 (E6: 16), 60 s timeout.
  Harnessen kjøres kun eksplisitt.
- **Miljøavhengighet:** krever macOS-nøkkelchain og eksisterende kryptert MiniMax-agent.
  Fravær er en SKIP (exit 2), aldri feil-still-quiet.
- **Ikke flak-fri garantert:** et enkelt FAIL kan være modell-varians. Rapporten skiller
  strukturelle feil (crash/parse) fra atferdsfeil (uventet finish/tool-fravær) slik at
  brukeren kan vurdere re-kjøring.

## 8. Verifiseringsplan

1. Statisk: kodelesing av hver ny fil mot hvert kriterium i §4 og grensetilfelle i §5.
2. `node tests/services/run-wp4-build.cjs` → BUILD OK.
3. Én begrenset levende kjøring (`npm run test:wp4evals`) → alle 6 scenarier PASS,
   rapport skrevet til `dist/wp4-evals-report.json`.
4. `npm run typecheck` → 0 feil.
5. `git diff package.json` → kun `test:wp4evals` lagt til; `test`-kjede uendret (4.9).
6. SKIP-banen verifiseres ved tørr kjøring med utilgjengelig miljø (f.eks. tomt
   AGENTS_FILE-oppslag via midlertidig miljøvariabel) → exit 2 med melding.
7. Master-arbeidsordre oppdateres (§10, status, endringslogg); midlertidige skript fjernes.

## 9. Kilder

- Master: `docs/active-work/MINIMAX-M3.1-FLASH-HARDENING.md` (§8 verifiseringsplan, §9 funn)
- WP3: `docs/active-work/MINIMAX-WP3-JSON-SAFE-TRUNCATION-PROPOSAL.md` (ferdig, godkjent)
- WP2-harness: `tests/services/wp2-live-pipeline.test.ts` (mønster for nøkkelvei, SSE, check())
- Fixtures: `tests/services/_wp3_fixture_6.txt`, `tests/services/_wp3_fixture_8.txt` (8160 tegn)
- Survey 2026-11-28: test-infrastruktur kartlagt (ingen eksisterende eval-harness; esbuild→node-mønster; Playwright = mock)
