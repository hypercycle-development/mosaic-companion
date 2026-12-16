# WP3 — JSON-sikker avkutting av store tool-resultater

**Status:** IMPLEMENTERT + VERIFISERT (2026-11-28).
Implementering og verifikasjon gjennomført etter brukers uttrykkelige godkjenning samme dag.
**Testbevis (2026-11-28):** 10/10 enhetstester i `tests/services/toolOutputTruncation.test.ts`
— dekker kriteriene 3.1–3.7 inkl. regresjon på de to 8160-tegns-resultatene fra
session-1795870834053 og den adversarielle størrelsesinvarianten; typecheck
(`tsc --noEmit`) exit 0; live regresjon WP2-pipeline 6/6 PASS mot ekte MiniMax-endepunkt
(api.minimax.io, MiniMax-M3.1-Flash) — full runde-tripp der tool-resultatet ble bygget
med `truncateToolOutput`, akseptert av API-et og konsumert av modellen.
**Opprettet:** 2026-11-28 (som forslag) · **Sist oppdatert:** 2026-11-28 (implementert + verifisert)
**Opphav:** Funn §9 i `docs/active-work/MINIMAX-M3.1-FLASH-HARDENING.md` — verifisert
på kodenivå og reprodusert 2026-11-27 (master §9.4).
**Språk:** Dokument på norsk. Kode, identifikatorer og API-navn på engelsk.

---

## 1. Bakgrunn og problemstilling

`src/components/Chatview.tsx` (linje 283–298) definerer `TOOL_OUTPUT_LIMIT = 8000` og
`truncateToolOutput(text, toolName)`, som kutter rått med `text.slice(0, 8000)` og legger
på en notislinje. Funksjonen er JSON-blind.

**Kodeverifisert 2026-11-28** (read-only): funksjonen har nøyaktig to kallsteder, og grep
over `src/` og `electron/` bekrefter at ingen andre produksjonsfiler refererer
`truncateToolOutput` eller `TOOL_OUTPUT_LIMIT`:

| Kallsted | Protokoll | Meldingsform | toolName-form |
|----------|-----------|--------------|---------------|
| `Chatview.tsx:872` | Native tool-flyt | tool-role-melding med `toolCallId` | `tc.name` (rent navn) |
| `Chatview.tsx:977` | MCP/Composio-flyt | user-role-melding, resultatet innpakket i `[Tool Output for server:tool]…[Instruction: …]` | `server:tool` (kolon-navnerom) |

Konsekvens (reprodusert 2026-11-27): tool-resultater større enn grensen som inneholder
JSON, kuttes midt i en streng og etterlater syntaktisk ugyldig JSON i modellkonteksten.
`JSON.parse` på begge 8160-tegns-resultatene i session-1795870834053 feiler med
«Bad control character in string literal in JSON at position 8000». Ingen test trener
i dag >8000-grenen (master §9.4 punkt 3).

## 2. Mål

- Alle tool-resultater som når modellkonteksten skal være enten **uendret**, **gyldig
  JSON-konvolutt med eksplisitt truncated-flagg** (JSON-innhold) eller **lesbar tekst
  med tydelig avkortingsmarkør og opprinnelig lengde** (ikke-JSON-innhold).
- Modellen skal aldri motta avkuttet, korrupt JSON.
- **Hard størrelsesgaranti:** den serialiserte konvolutten skal *aldri* overskride
  `TOOL_OUTPUT_LIMIT = 8000` — uansett hvor escapingskrevende innholdet er.
- Én implementering, én kontrakt — ingen duplisert avkuttingslogikk.

## 3. Scope (godkjent retning)

1. **Ny modul `src/services/toolOutput.ts`** med `truncateToolOutput(text, toolName)`
   (samme signatur som dagens funksjon). Kontrakt:
   - `!text || text.length <= TOOL_OUTPUT_LIMIT` → returneres uendret (dagens
     oppførsel bevart; gjelder også grensetilfellet nøyaktig 8000 tegn).
   - `> grense` og teksten parserer som gyldig JSON (`JSON.parse` try/catch på hele
     teksten) → returner en **JSON-konvolutt** bygget med `JSON.stringify`:

     ```json
     {
       "truncated": true,
       "tool": "<safeName>",
       "originalLength": 8160,
       "truncatedAt": 6000,
       "preview": "<rå fortekst av originalen, som ÉN streng>",
       "note": "[Tool output from <safeName> truncated: showing first N of M chars. If you need more, call the tool again with narrower arguments.]"
     }
     ```

     `preview` er en **streng i konvolutten** som inneholder det rå avkuttede hodet —
     aldri et ufullstendig JSON-fragment presentert som et gyldig objekt (godkjent
     beslutning). `safeName` arver dagens regel: `toolName` erstatter tegn utenfor
     `[a-zA-Z0-9_-]` med `_` og kappes ved 40 tegn (bevarer `server:tool` → `server_tool`).
   - **Hard størrelsesgaranti (serialiser–kontroller–krymp):** preview starter på
     `min(6000, text.length)` (godkjent siktverdi). Etter `JSON.stringify` kontrolleres
     `envelope.length <= TOOL_OUTPUT_LIMIT`; overskrides den, krympes previewen
     deterministisk og re-seriales inntil postbetingelsen er oppfylt (terminerer senest
     ved tom preview — konvolutten uten preview er alltid godt under grensen). Årsaken
     til loopen: `JSON.stringify` ekspanderer `"` → `\"`, `\` → `\\` og kontrolltegn,
     så en fast preview på 6000 tegn gir **ingen** størrelsesgaranti for slikt innhold.
   - `> grense` og teksten IKKE parserer som JSON (ren tekst) → dagens oppførsel:
     rått kutt + notislinje som inneholder **både** avkortingsmarkør **og** opprinnelig
     lengde (dagens notis oppfyller allerede begge; formaliseres i test).
2. **`src/components/Chatview.tsx`:** erstatt den lokale funksjonen (linje 283–298) med
   import fra den nye modulen; begge kallsteder (linje 872 og 977) arver ny kontrakt.
   Kallsted 977s eksisterende tekstinnpakning (`[Tool Output for …]` / `[Instruction: …]`)
   endres ikke — konvolutten forblir da en selvstendig parse-vennlig JSON-streng inne
   i innpakningen. Ingen andre endringer i filen.
3. **`tests/services/wp2-live-pipeline.test.ts`:** oppdater den repliserte kontrakten
   (linje 177–186 og 301) slik at test og produksjonskode igjen samsvarer.
4. **Ny testfil `tests/services/toolOutputTruncation.test.ts`** med målrettede tester
   for alle kriteriene i §4 og grensetilfellene i §5. De to faktiske resultatene fra
   session-1795870834053 (8160 tegn hver) **kopieres verbatim inn i testfilen** slik at
   testen er selvbærende og ikke avhenger av filer utenfor repoet.
5. Ingen andre filer berøres.

## 4. Akseptansekriterier

Kriteriene 3.1–3.6 er de seks opprinnelige, her skjerpet etter godkjenningen; 3.7 er
**nytt**, lagt til fordi bruker eksplisitt krevde kontroll av at serialiseringen selv
aldri overskrider 8000 tegn (se grensetilfellet i §5.5).

| # | Kriterium |
|---|-----------|
| 3.1 | Resultater ≤ `TOOL_OUTPUT_LIMIT` sendes gjennom uendret (byte-for-byte), inkl. grensetilfellene nøyaktig 8000 tegn og tom/falsy tekst |
| 3.2 | Resultater > grensen som er gyldig JSON (inkl. JSON-primitiver som tall/streng/array) gir gyldig, parse-vennlig konvolutt med `truncated: true`, `originalLength` og `preview` som **streng** — aldri et fragment presentert som objekt |
| 3.3 | Resultater > grensen som IKKE er gyldig JSON forblir lesbar tekst med tydelig avkortingsmarkør **og** opprinnelig lengde — verken crash eller stille tap |
| 3.4 | Begge kallsteder (native tool-flyt linje 872 og MCP/Composio-flyt linje 977) bruker samme implementering; ingen duplisert avkuttingskontrakt i produksjonskode. Tester trener begge protokollenes toolName-former: rent navn (`tc.name`) og `server:tool` |
| 3.5 | Replisert kontrakt i `wp2-live-pipeline.test.ts` samsvarer med produksjonskoden |
| 3.6 | Regresjon: de to faktiske 8160-tegns-resultatene fra session-1795870834053 gjennom ny funksjon → `JSON.parse` av returverdien lykkes, `truncated === true`, `originalLength === 8160`, konvolutt ≤ 8000 tegn |
| 3.7 | **Hard invariant:** for adversarialt innhold (tungt med `"`/`\`/kontrolltegn/newlines, f.eks. 20 000 tegn) er den serialiserte konvolutten aldri > `TOOL_OUTPUT_LIMIT`; krymp-loopen terminerer og postbetingelsen verifiseres i test |

Statusverdier som i master: `IKKE PÅBEGYNT` → `PÅBEGYNT` → `IMPLEMENTERT` → `TESTET` → `GODKJENT`.

## 5. Grensetilfelle-matrise (dekkes av kriteriene)

| # | Grensetilfelle | Håndtering | Kriterium |
|---|----------------|------------|-----------|
| 5.1 | `text.length` nøyaktig 8000 / 8001 | 8000 → uendret (`<=`-grense bevart); 8001 → konvolutt/markør | 3.1, 3.2 |
| 5.2 | Tom/falsy tekst | Returneres som-is (dagens oppførsel) | 3.1 |
| 5.3 | Gyldig JSON som ikke er objekt (9000-tegns tall/streng/array) | JSON-grenen (konvolutt) — preview forblir streng | 3.2 |
| 5.4 | JSON med omgivende whitespace | JSON-grenen (`JSON.parse` tolererer whitespace) | 3.2 |
| 5.5 | **Escapings-ekspansjon:** preview full av `"`/`\`/kontrolltegn dobler seg under serialisering | Serialiser–kontroller–krymp-loop garanterer ≤ 8000 | 3.7 |
| 5.6 | `toolName` med kolon / > 40 tegn | Dagens `safeName`-regel arves uendret (`server:tool` → `server_tool`) | 3.4 |
| 5.7 | Kallsted 977: konvolutt inni eksisterende tekstinnpakning | Innpakning endres ikke; konvolutten forblir selvstendig parse-vennlig | 3.4, 3.6 |
| 5.8 | Ugyldig JSON > grense (ren tekst) | Rått kutt + markør + opprinnelig lengde (dagens oppførsel) | 3.3 |

## 6. Beslutninger (godkjent av bruker 2026-11-28)

| # | Spørsmål | Beslutning |
|---|----------|------------|
| 1 | Konvolutt vs. grensekutt | **JSON-konvolutt** (master §9.3 retning 2); grensekutt avvist |
| 2 | Preview-størrelse | **Sikt ca. 6000 tegn**; hele den serialiserte konvolutten skal aldri overskride 8000 (håndheves via krymp-loop, jf. §3.1) |
| 3 | Plassering | **Ny modul `src/services/toolOutput.ts`** som felles produksjonsmodul |
| 4 | Ikke-JSON-grenen | **Behold tekst som tekst**, med tydelig avkortingsmarkør og opprinnelig lengde |
| — | Preview-format for JSON | Preview er **en streng i konvolutten**, aldri et ufullstendig JSON-fragment presentert som gyldig objekt |

## 7. Begrensninger

- `TOOL_OUTPUT_LIMIT`-verdien (8000) endres IKKE i dette WP-et.
- Ingen endring av `toolArgs.ts`, `AIService.ts`, `hypercycleAgent.ts`, `ActionParser.ts`
  — WP1-området er ferdigverifisert og røres ikke.
- Ingen andre filer eller workstreams berøres. Ingen build, commit, push eller opprydding.
- Ingen endring av `package.json`, test-runner-konfigurasjon eller buildfiler.
- Eksisterende testfiler endres kun der §3 punkt 3 dekker (replisert kontrakt).
- Kallsted 977s tekstinnpakning endres ikke (jf. §3 punkt 2).

## 8. Verifiseringsplan

1. **Statisk:** kodelesing av endret område mot hvert kriterium og hvert grensetilfelle i §5.
2. **Målrettede tester:** ny testfil + oppdatert `wp2-live-pipeline.test.ts`, kjørt med
   eksisterende test-runner uten konfigurasjonsendring.
3. **Regresjonsreproduksjon:** de to faktiske resultatene fra session-1795870834053
   (verbatim i testfilen, jf. §3 punkt 4) gjennom ny funksjon → `JSON.parse` lykkes
   (kilde: sesjonsloggen, master §9.5).
4. **Invarianttest:** adversarialt innhold (§4/3.7) → konvolutt ≤ 8000 tegn.
5. **Statusdifferanse:** `git status --porcelain` før/etter; endringer rapporteres per fil
   (forventet: `src/services/toolOutput.ts` ny, `src/components/Chatview.tsx`,
   `tests/services/wp2-live-pipeline.test.ts`, `tests/services/toolOutputTruncation.test.ts` ny).

## 9. Kilder

- Master: `docs/active-work/MINIMAX-M3.1-FLASH-HARDENING.md` §9 (observasjon, risiko,
  løsningsretninger, verifikasjon, kilder).
- `src/components/Chatview.tsx` linje 283–298 (`TOOL_OUTPUT_LIMIT`, `truncateToolOutput`);
  kallsteder linje 872 (native) og 977 (MCP/Composio) — kodeverifisert 2026-11-28.
- `tests/services/wp2-live-pipeline.test.ts` linje 177–186 og 301 (replisert kontrakt).
- Sesjonslogg: `~/Library/Application Support/mosaic-companion/agents_history/agent-1795562478853/session-1795870834053.json`

## 10. Endringslogg

| Dato | Hendelse |
|------|----------|
| 2026-11-28 | Forslag opprettet med fire åpne beslutningspunkter (§6). |
| 2026-11-28 | Kodeverifisering (read-only): begge kallsteder bekreftet (linje 872/977), grep bekrefter at ingen andre produksjonsfiler refererer funksjonen/grensen. Escapings-ekspansjon identifisert som grensetilfelle — fast preview gir ingen størrelsesgaranti. |
| 2026-11-28 | Bruker godkjente løsningsretningen med fire beslutninger (§6). Forslag omarbeidet til arbeidsordre: konvoluttspesifikasjon, krymp-loop, kriteriene 3.1–3.6 skjerpet, nytt kriterium 3.7 (hard størrelsesinvariant), grensetilfelle-matrise §5 lagt til, regresjons-payloadene forblir med (nå inline i testfilen). Venter implementeringsegodkjenning. |
| 2026-11-28 | Implementering godkjent av bruker og gjennomført: ny modul `src/services/toolOutput.ts` (kontrakt §3.1), `Chatview.tsx` erstattet lokal funksjon (linje 283–298) med import — begge kallsteder arver kontrakten (tidl. linje 872/977, nå 860/965), replisert kontrakt i `wp2-live-pipeline.test.ts` oppdatert, ny testfil `tests/services/toolOutputTruncation.test.ts` med regresjons-payloadene inline. Verifisert samme dag: 10/10 enhetstester (kriteriene 3.1–3.7), typecheck exit 0, live WP2-pipeline 6/6 PASS mot api.minimax.io (MiniMax-M3.1-Flash). Ingen build/commit/push; fixtures og midlertidige filer beholdt. |

---
