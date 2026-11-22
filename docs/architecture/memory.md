# Memory-subsystemet

> **Status:** beskriver implementert kode, ikke en plan. Alle påstander under er
> lest ut av kildekoden i `electron/integrations/mosaicbot/src/main/` på
> `feat/context-economy`. Der doc og kode har gått fra hverandre, er koden fasit
> og avviket nevnt eksplisitt.
>
> Søsterdokument: `electron/integrations/mosaicbot/docs/memory.md` er
> OpenMosaic-arvens egen beskrivelse av backenden. Dette dokumentet er det
> kanoniske for MosAIc Companion og dekker i tillegg heartbeat-, curator- og
> IPC-lagene, som arvedokumentet ikke omtaler.

## 1. Hva subsystemet er

Memory gir agenter semantisk søk over Markdown-filer i arbeidsområdet. Det er
**ikke** en samtalehistorikk og **ikke** en vektordatabase for vilkårlige data:
kildene er Markdown-filer på disk, og indeksen er en avledet cache som kan
slettes og bygges opp igjen uten datatap.

To ting følger av det, og de er hele poenget med designet:

1. **Fila er sannheten.** Indeksen (`memory.db`) er regenererbar. Sletter du den,
   reindekseres alt fra Markdown-filene ved neste `sync`.
2. **Ingen skjult tilstand i renderer.** All indeksering og alt søk skjer i
   main-prosessen. Renderer ser bare resultater over IPC.

## 2. Filstruktur

```
electron/integrations/mosaicbot/src/main/memory/
  types.ts          159 linjer  Kontrakter: MemorySearchManager, konfig, resultat-typer
  schema.ts          82 linjer  SQLite-DDL: files, chunks, chunks_fts, chunks_vec, meta
  chunker.ts        123 linjer  Markdown -> chunks (token-budsjett + overlapp)
  embedding.ts      117 linjer  Provider-fabrikk: openai | ollama | none
  scoring.ts        213 linjer  Hybrid merge, temporal decay, MMR
  index.ts          171 linjer  getMemoryManager() + FallbackMemoryManager
  sqlite-backend.ts 846 linjer  SqliteMemoryManager (builtin-backend)
  qmd-backend.ts    550 linjer  QmdMemoryManager (ekstern qmd-CLI)
  inject.ts         245 linjer  Curator-bro: kandidater -> WASM -> kontekstblokk
```

## 3. Arkitektur

```
                       getMemoryManager(cfg)          memory/index.ts
                                |
              +-----------------+------------------+
              |                                    |
   backend: "qmd"                        backend: "builtin"
   QmdMemoryManager                      SqliteMemoryManager
   (subprocess)                          (better-sqlite3 + valgfri sqlite-vec)
              |                                    |
              +------------> FallbackMemoryManager <+
                             (primaer -> fallback)

  Forbrukere:
    heartbeat/runner.ts   -> memory.search() -> curateCandidates() -> WASM
    mosaicbot/index.ts    -> IPC: memory:search, memory:read, memory:sync, memory:status
```

`FallbackMemoryManager` er en fasade, ikke en egen backend: den holder en primær
og en fallback-manager, prøver primær først, og setter `primaryFailed` +
`lastError` når primær feiler, slik at påfølgende kall går rett på fallback.
Standardoppsettet bruker **builtin** som primær (ingen eksterne verktøy påkrevd);
`qmd` er opt-in.

## 4. Konfigurasjon

`BuiltinMemoryConfig` (i `types.ts`), med oppløste standardverdier fra
`resolveConfig()` i `sqlite-backend.ts`:

| Felt | Standard | Merknad |
|---|---|---|
| `workspaceDir` | — (påkrevd) | Rot for `MEMORY.md` og `memory/` |
| `dbPath` | — (påkrevd) | SQLite-fila |
| `chunking.tokens` | `400` | Token-budsjett per chunk |
| `chunking.overlap` | `80` | Overlapp mellom chunks |
| `search.maxResults` | `6` | |
| `search.minScore` | `0.0` | Filter etter `finalScore` |
| `search.vectorWeight` | `0.7` | Vekt i hybrid-merge |
| `search.textWeight` | `0.3` | Vekt i hybrid-merge |
| `search.mmr.enabled` | `false` | |
| `search.mmr.lambda` | `0.7` | |
| `search.temporalDecay.enabled` | `false` | |
| `search.temporalDecay.halfLifeDays` | `30` | |
| `sync.watchDebounceMs` | `1500` | Debounce for filwatcher |
| `extraPaths` | `[]` | Flere Markdown-røtter |

**Avvik verdt å merke seg:** `resolveConfig()` har MMR og temporal decay av som
standard, men det faktiske oppsettet i `mosaicbot/src/main/index.ts` slår begge
**på** (`temporalDecay: { enabled: true, halfLifeDays: 30 }`,
`mmr: { enabled: true, lambda: 0.7 }`, `vectorWeight: 0.7`,
`textWeight: 0.3`). Standardverdiene i `resolveConfig` gjelder altså bare kallere
som ikke setter feltene selv. Dokumenterer du oppførsel uten å lese
wiring-koden, blir den feil.

Embedding-provider (`embedding.ts`):

| `provider` | Standard endepunkt | Nøkkel |
|---|---|---|
| `openai` | `https://api.openai.com/v1` (eller egen `baseUrl`) | `apiKey` påkrevd |
| `ollama` | `http://localhost:11434` | ingen |
| `none` | — | returnerer `NULL_PROVIDER` |

`NULL_PROVIDER` har `dimensions: 0`. Da hopper `vectorSearch()` rett ut, og søket
er rent BM25-basert. Det er en gyldig modus, ikke en feil.

## 5. SQLite-skjema (`schema.ts`)

| Tabell | Rolle |
|---|---|
| `files` | Én rad per indeksert fil: sti, source, hash, mtime |
| `chunks` | Én rad per chunk: id, path, source, start/slutt-linje, hash, model, tekst, `embedding` (JSON) |
| `chunks_fts` | FTS5-virtualtabell for BM25 |
| `chunks_vec` | `sqlite-vec`-virtualtabell, **valgfri** — bare når extenten er lastet og dimensjonene er kjent |
| `meta` | Nøkkel/verdi: `schema_version`, `embedding_model` |

`chunks_fts` og `chunks_vec` er akseleratorer. Mangler de, virker subsystemet
fortsatt — det går da på tregere stier (se §7).

## 6. Indeksering og synkronisering

`SqliteMemoryManager.sync()`:

1. Returnerer umiddelbart hvis `!this.dirty && !params.force`. `force: true` er
   det `memory:sync`-IPC-et bruker for manuell reindeksering.
2. **Dedupliserer** samtidige kall via `syncPromise`: to søk som treffer en
   skitten indeks samtidig utløser én indeksering, ikke to.
3. `listMemoryFiles()` finner kildene:
   - `MEMORY.md` og `memory.md` i `workspaceDir` (rot)
   - `memory/**/*.md` rekursivt
   - hver `extraPaths` (absolutt eller relativ til `workspaceDir`)
   - dedup på `${stat.dev}:${stat.ino}`, så samme fil nådd via to stier
     indekseres én gang. Symlinker og hardlinks kollapser dermed korrekt.
4. Per fil: `indexFileIfChanged()` -> hash-sammenligning -> `upsertChunks()`.
5. `deleteStale()` fjerner chunks og `files`-rader for stier som ikke lenger
   finnes, per `source`.
6. Skriving til `chunks`, `chunks_vec` og `chunks_fts` skjer i én transaksjon per
   fil. Feiler en vec- eller fts-insert, fanges den og indekseringen fortsetter —
   en manglende akselerator skal ikke velte hele synken.

**Modellbytte.** Hvis `meta.embedding_model` er ulik `provider.model` **og**
provideren faktisk leverer vektorer (`dimensions > 0`), tømmes `chunks`, `files`,
`chunks_fts` og `chunks_vec`, og alt reindekseres. Guarden på `dimensions > 0` er
det som hindrer at en midlertidig utilgjengelig provider sletter eksisterende
embeddings.

**Filwatcher.** `chokidar` på `MEMORY.md`, `memory.md`, `memory/**/*.md` og
`extraPaths`, med `ignoreInitial: true` og `node_modules`/`.git` ignorert.
`add`/`change`/`unlink` setter en debounce-timer på `watchDebounceMs` som til
slutt setter `dirty = true`. Watcheren indekserer altså ikke selv — den markerer
bare, og neste `search()`/`sync()` gjør jobben. Derfor kan et søk rett etter en
filendring returnere gammelt innhold, til `dirty`-flagget har slått inn.

**Embedding-kall.** `batchEmbed()` pakker tekster i batcher begrenset av
`EMBED_BATCH_MAX_BYTES`, og `embedWithRetry()` prøver på nytt med eksponentiell
backoff (jitter 0–20 %, tak 8 s). Retry gjelder transiente API-feil, ikke
programmeringsfeil.

## 7. Søk

`search(query, opts)`:

```
           +-- vectorSearch(query, maxResults x 2) --+
           |                                          +- mergeResults(vekter)
           +-- keywordSearch(query, maxResults x 2) -+
                          |
                 applyTemporalDecay (hvis paa)
                          |
                 applyMMR (hvis paa, ellers slice)
                          |
                 filter finalScore >= minScore
                          |
                 MemorySearchResult[]
                   { path, startLine, endLine, score, snippet, source }
```

Begge søkene kjøres parallelt med `Promise.all`, og begge henter **dobbelt** så
mange kandidater som `maxResults` — headroom for merge, decay og MMR.

**Vektorsøk.** Primærstien er `sqlite-vec`: `vec_distance_cosine(v.embedding, ?)`
med `WHERE c.model = ?`, sortert på distanse, `score = max(0, 1 - dist)`.
Er `sqlite-vec` ikke lastet — det er standardtilfellet, `sqlite-vec` står som
*absent* i `package.json` — eller feiler spørringen, brukes
`vectorSearchFallback()`: brute-force kosinus i JS over `chunks.embedding` for
aktiv modell. Samme resultat, lineær tid i antall chunks.

**Nøkkelordsøk.** BM25 over `chunks_fts`.

**Scoring (`scoring.ts`).**

- `mergeResults(vectorRows, keywordRows, { vector, text })` — vektet
  sammenslåing av de to rangerte listene.
- `applyTemporalDecay(rows, halfLifeDays)` — `decayedScore = score ×
  e^(−λ × ageInDays)`. Etter `halfLifeDays` dager er scoren halvert.
- `applyMMR(rows, lambda, maxResults)` — `mmrScore(c) = λ × relevance(c) −
  (1−λ) × max_sim(c, valgt)`. Fjerner redundans mens relevans bevares.

`minScore` filtreres **etter** decay og MMR, på `finalScore`. En høy rå-score kan
altså falle under terskelen fordi dokumentet er gammelt. Det er tilsiktet.

## 8. Curator-broen (`inject.ts`)

Memory er ikke bare søk; resultatene går gjennom en budsjettstyrt
utvelgelsesrunde før de når prompten:

```
memory.search(query, { maxResults })
   -> curateContext(results, { tokenBudget, maxDocs })
       -> resultsToCuratorCandidates()       host-skaar normaliseres 0..1
       -> WASM: ext:memory-curator:inject    { candidates, tokenBudget, maxDocs }
   -> formatMemoryContext(selection)
   -> { selected, omitted, estimatedTokens, contextBlock }
```

Poenget med å legge utvelgelsen i WASM er at den er **deterministisk og
testbar** uten nettverk eller database: verten skår-er og leverer kandidater,
modulen rangerer og pakker innenfor budsjettet. `inject.ts` gjør ingen I/O.

`formatMemoryContext()` lager den ferdige tekstblokken som settes inn i
systemprompten. Er `selected` tom, produseres ingen blokk — heartbeat kjører
videre uten minnekontekst i stedet for å sende tomme seksjoner.

## 9. IPC-overflate

Eksponert fra `mosaicbot/src/main/index.ts`:

| Kanal | Retning | Formål |
|---|---|---|
| `memory:search` | invoke | Søk med `{ query, maxResults? }` -> `MemorySearchResult[]` |
| `memory:read` | invoke | Les én Markdown-fil: `(relPath, from?, lines?)` -> `{ text, path }`. Avvises hvis stien ikke er en gyldig memory-sti |
| `memory:sync` | invoke | Tving reindeksering (`force: true`) |
| `memory:status` | invoke | `MemoryProviderStatus`: backend, provider, model, files, chunks, dirty, dbPath, vector-helse |

`memory:status` er den eneste kanalen som avslører om vektorsøk faktisk er
tilgjengelig (`vector.enabled` / `vector.available`). Bruk den når du feilsøker
«hvorfor er søket bare nøkkelord-basert».

## 10. Feilmodi og hvordan de oppdages

| Symptom | Sannsynlig årsak | Sjekk |
|---|---|---|
| Søk gir bare treff på eksakte ord | `provider: "none"` eller `sqlite-vec` mangler | `memory:status` -> `vector.enabled` |
| Nye filer dukker ikke opp | `dirty` ikke satt ennå (debounce) | Kall `memory:sync` |
| Alt reindekseres ved oppstart | `embedding_model` i `meta` stemmer ikke med provider | `meta`-tabellen |
| `primaryFailed` satt, alt går på fallback | `qmd`-CLI utilgjengelig | `lastError` på manageren |
| Ingen minnekontekst i heartbeat | `selected` tom — budsjett eller `minScore` | `estimatedTokens`, `omitted` |

## 11. Testdekning

| Testfil | Dekker |
|---|---|
| `tests/heartbeat/curator-inject.test.ts` | `curateContext` / `formatMemoryContext`: budsjett, rangering, tomt utvalg |
| `tests/tools/wasm/test-memory-curator*` | WASM-modulens kandidatkontrakt og innpakning |

`inject.ts` er testet uten database. Backendene (`sqlite-backend.ts`,
`qmd-backend.ts`) har ingen dedikert enhetstestdekning — de verifiseres indirekte
gjennom heartbeat-testene. Det er en kjent svakhet, ikke en påstand om at de er
testet.

## 12. Designvalg og hvorfor

- **Markdown som kilde, SQLite som cache.** Lar brukeren redigere minnet i en
  teksteditor og beholde git-historikk. Indeksen er aldri autoritativ, og hele
  `memory.db` kan slettes uten tap.
- **Hybrid søk framfor bare vektorer.** Norske fagord og kodeidentifikatorer
  treffer dårlig på embedding alene; BM25 fanger dem. Derfor BM25 + kosinus,
  ikke ett av dem.
- **Valgfri akselerator, obligatorisk fallback.** `sqlite-vec` er en ytelsesvei,
  ikke en avhengighet. Det gjør installasjonen enkel og gjør et manglende
  native-modul til et ytelsesspørsmål i stedet for en krasj.
- **Utvelgelse i WASM, ikke i main.** Deterministisk, testbart og uten I/O i
  selve utvelgelsen.
- **Watcher som markerer, ikke indekserer.** Unngår å indeksere midt i en
  skriveserie når editoren lagrer flere ganger.

## 13. Åpne punkter

Disse er ikke implementert i dag, og dokumenteres som hull — ikke som planer:

1. **Ingen enhetstester for backendene.** `sqlite-backend.ts` (846 linjer) er den
   største utestete fila i subsystemet.
2. **`sqlite-vec` er ikke en avhengighet.** Vektorsøk går i praksis alltid på
   JS-fallbacken med mindre extenten lastes manuelt. `memory:status` bør sjekkes
   før man antar at vec-indeksen brukes.
3. **Ingen inkrementell vektorindeks ved modellbytte.** Alt tømmes og bygges på
   nytt; på store `memory/`-trær er det en merkbar pause.
4. **`qmd`-backend er ikke verifisert i dette dokumentet.** Den er beskrevet ut
   fra `qmd-backend.ts` og krever den eksterne `qmd`-CLI-en for å kunne kjøres.
