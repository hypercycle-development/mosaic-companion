# Vault Write-server — WP-design

> Status: **forslag til godkjenning** — ikke implementert.
> Bygger på `vault-proposal-workflow-design.md` (WP1–WP5, implementert og akseptert) og `vault-bucket-bridge-design.md`.
> Kode: `electron/integrations/vault/` (`index.ts`, `proposals.ts`, `crypto.ts`, `types.ts`), `electron/integrations/mosaicbot/src/main/vault-tools.ts`.
>
> **Revisjon 3–5.** §0 er erstattet av de bekreftede beslutningene D1–D17. Versjonsloggens format, `lastSeq` og eager retention er presisert i §11.7 og §11.11. Se endringsloggen (§10).

## 0. Forutsetninger — bekreftede beslutninger (D1–D17)

Dette er **autoritativt grunnlag**. Ingenting annet i dokumentet kan leses i strid med disse. Der en tidligere formulering gjorde det, er formuleringen rettet — ikke beslutningen.

| # | Beslutning | Hvor den håndheves |
|---|---|---|
| D1 | Ingen direkte agentskriving til permanent Vault. | §1, I1, WP7 |
| D2 | `propose_entry` er eneste agentbaserte skriveinngang. | WP2, WP3 |
| D3 | Brukeren godkjenner alle permanente endringer. | §1, I1, WP4 |
| D4 | Ingen `writeAccess` i `VaultBox`. | I7, WP1, WP7 |
| D5 | `boxAccess` gir lesetilgang, ikke skrivetilgang. | I7, WP1 |
| D6 | Agentforslag kan representere `create` og `update`. | §3, WP1 |
| D7 | Agenten kan ikke utføre `update` eller `delete` direkte. | I8, WP3, WP4 |
| D8 | Sletting er en separat, eksplisitt brukerhandling. | §3, WP6 |
| D9 | Provenance må koble agent, proposal, godkjenningshendelse og lagret versjon. | I5, §3, WP6 |
| D10 | Versjonering og diff skal være innebygd fra første versjon. | I9, WP0, WP5 |
| D11 | Vault→Vault-linking er fremtidig arbeid og skal ikke implementeres nå. | §3, §8 |
| D12 | Versjonslager: eget `box-versions.json` per boks. Historikken bygges ikke inn i boksinnholdet, og krypteres med samme mekanisme og `boxId`-binding som Vault-innholdet. Atomicitet og gjenoppretting mellom versjonsfilen og boksfilen håndteres i WP0. | WP0, §9 |
| D13 | Retention: de 20 nyeste snapshot-versjonene per entry beholdes, pluss entryens opprinnelige snapshot — det vil si første snapshot for den aktuelle entryen, ikke global revisjon 1. Ingen tidsbasert prunning. Tombstones omfattes ikke av denne regelen. | WP0, §9 |
| D14 | Tombstones lagres i samme revisjonslogg (`box-versions.json`) som snapshots, ikke i en egen fil, og beholdes uten prunning i v1. En tombstone inneholder `kind: "tombstone"`, global revisjon, `entryId`, `deletedAt`, `lastLabel` og `lastContent`. | WP0, WP6, §9 |
| D15 | Eager retention: D13 håndheves i samme atomiske transaksjon som skriver revisjonen — gamle snapshots fjernes i samme skriving, ikke ved en egen opprydding i etterkant. `box-versions.json` vokser dermed ikke forbi retention-grensen i normal drift, og `MAX_VERSIONS_BYTES` er en sikring mot feil, ikke en forventet tilstand. | WP0, §11.7, §11.11 |
| D16 | Slettede entries beholder sine eksisterende snapshots i v1; sletting legger bare til en tombstone. Ingen særskilt pruning av snapshots ved sletting. | WP0, WP6, §11.11 |
| D17 | Versjonsloggen har eksplisitt formatversjon (`formatVersion: 1`) og en persistent `lastSeq`. `lastSeq` er monoton og kan ikke gå tilbake, heller ikke når retention eller sletting fjerner revisjoner. Neste revisjon utledes fra `lastSeq`, aldri fra `revisions.length`. | WP0, §11.11 |

Eldre forutsetninger som fortsatt gjelder, og som ikke er i konflikt med D1–D11: at forslags-køen finnes (`proposals.ts:209,376`), at dagens agentflate er `list_boxes`/`read_box`/`propose_entry` (`vault-tools.ts`), og at ulesbar boks (`BoxContentResult.state === "unreadable"`, `types.ts:91`) aldri må skrives til.

### 0.1 Presisering: intent-typer er ikke agent-rettigheter

Dette gjelder uansett hvordan kontrakten senere utvides:

- At `VaultWriteIntent` har — eller senere får — en `kind: "delete"` eller `kind: "link"`, betyr **ikke** at en agent har rett til å utføre sletting eller kobling. Typen finnes som kontraktsfesting av en operasjon brukeren kan utføre, eller som et fremtidig arbeidsspor — ikke som en tilgang agenten har.
- `parseIntent` avviser `delete` og `link` fra agent-kontekst **før** de når køen, med en grunn som sier hva agenten kan gjøre i stedet. Det er ikke en valideringsdetalj som kan konfigureres bort.
- Samme regel gjelder `merge`, fordi den inneholder sletting (se §3.4).
- Ingen fremtidig utvidelse av kontrakten kan gi agenten slettings- eller koblingsrett uten at D1/D3/D7/D8 først endres eksplisitt. Kontrakten kan ikke utvide agentens rettigheter stilltiende.

## 1. Hva write-serveren er — og ikke er

**Er:** den eneste sanksjonerte inngangsporten for *agent-initierte* mutasjoner. Den tar imot skriveintensjoner, validerer dem, legger dem i proposal-køen og lar brukeren avgjøre. Den eier også revalideringen i det brukeren trykker «godkjenn».

**Er ikke:** en ny skrivevei til disk, og ikke en rettighet. Ingen ny krypto, ingen omgåelse av `addEntry`/`updateEntry`/`deleteEntry`. Write-serveren er et *kontrakts- og valideringslag* foran den mekanismen som allerede virker.

En presisering om «ingen ny fil-I/O»: WP0 innfører et versjonslager, så det tilkommer skriving av versjoner. Det er den eneste nye I/O-en, den skjer i samme atomiske operasjon som entry-mutasjonen, og den går gjennom `vault/`-laget — ikke rundt det. Alle andre skriveveier er uendret (jf. WP7).

**Er heller ikke:** en måte å gjøre sletting til en agent-operasjon. Sletting er en brukerhandling (D8) som write-serveren ikke formidler på agentens vegne.

Grunnen til å skille den ut: idag er `proposeEntry` create-only. Det holder for «her er noe du bør ta vare på», men ikke for kuratoren, som skal slå sammen duplikater og oppdatere utdaterte entries. `update` er den manglende brikken (D6). Sammenslåing som *forutsetter sletting* av de absorberte entries er derimot ikke en agent-operasjon — den blir en update av den overlevende pluss en brukerinitiert sletting (se §3.4 og WP3).

## 2. Invariantene

| # | Invariant | Håndheves i |
|---|---|---|
| I1 | Ingen agent-mutasjon uten brukerens godkjenning | `proposals.ts` (decide-laget) |
| I2 | Ett intent bærer base-revisjonen det ble beregnet mot | `write-intents.ts` + `types.ts` |
| I3 | Ulesbar boks skrives aldri til — verken ved forslag eller ved decide | `getBoxContent` → `unreadable` ⇒ avvis |
| I4 | Avvisning er billig, godkjenning er dyr: kvoter, dedup og batch før køen | `proposals.ts` (eksisterende tak) |
| I5 | Hver lagret versjon bærer provenance: `agentId` + `proposalId` + godkjenningshendelse + revisjon (D9) | `VaultEntrySource` |
| I6 | Write-serveren muterer kun gjennom de eksisterende entry-funksjonene | `index.ts:396,424,450` |
| I7 | Tilgang er lesetilgang: `boxAccess` gir ikke skrivetilgang, og `VaultBox` har intet `writeAccess`-felt (D4, D5) | `types.ts` + WP7 |
| I8 | Agenten kan ikke utføre `update` eller `delete` direkte; kun foreslå `create`/`update` (D6, D7) | WP3 + WP7 |
| I9 | Hver mutasjon etterlater en lesbar versjon med diff, fra første versjon (D10) | `versions`-laget (WP0) |

I2 og I9 er de nye og de viktigste. Et update-intent som er laget mot en entry som siden er endret, må **ikke** skrives blindt ved decide — det er samme klasse feil som `?? []`-buggen i `BoxContentResult`: en kollaps som ser vellykket ut og ødelegger data. Og uten versjoner finnes ingen måte å vise brukeren hva godkjenningen faktisk gjorde (D10).

## 3. Kontrakt: `VaultWriteIntent`

Ny fil `electron/integrations/vault/write-intents.ts`, typer i `types.ts`. Ren validering, ingen I/O.

### 3.1 Agent-tillatte kinds

```ts
/** Base for intents som rammer en eksisterende entry. */
interface WriteIntentBase {
  boxId: string;
  /** Entryens monotone revisjonsteller, lest av serveren ved innlevering. */
  baseRevision: number;
}

/** Det en agent kan foreslå (D6). Ingenting annet. */
export type VaultWriteIntent =
  | { kind: "create"; boxId: string; label?: string; content: string }
  | ({ kind: "update"; entryId: string; label?: string; content: string } & WriteIntentBase);
```

### 3.2 Reserverte kinds — ikke agent-rettigheter

Disse er dokumentert fordi kontrakten må være entydig, men de er **avvist for agenter** (§0.1):

| Kind | Status | Begrunnelse |
|---|---|---|
| `delete` | Finnes ikke som agent-intent. Sletting er en brukerhandling i UI. | D7, D8 |
| `link` | Ikke implementert. Fremtidig arbeid med eget design. | D11 |
| `merge` | Ikke en agent-intent i v1, fordi den inneholder sletting. | D7, D8 — se §3.4 |

En eventuell fremtidig `kind: "delete"` i typen er en operasjon **brukeren** kan initiere; den gir ikke agenten en ny inngang.

### 3.3 Revisjon: monotonisk teller, ikke `updatedAt`

`VaultEntry` får feltet `revision: number`.

- Tildeles av write-serveren ved hver vellykket mutasjon: `revision = forrige + 1`.
- Monotoni per entry, ikke per boks. Starter på 1 ved create.
- `baseRevision` er den `revision` entryen hadde da forslaget ble laget, og settes av serveren ved innlevering — aldri av agenten. Ellers kan agenten oppgi en revisjon den ikke har sett.
- `updatedAt` beholdes for visning og sortering, men brukes **ikke** til konfliktdeteksjon: et tidsstempel kan ikke skille to endringer i samme millisekund, og kan heller ikke skille «ingen endring» fra «endret og endret tilbake».

### 3.4 Sammenslåing uten agent-sletting

`merge` bandt tidligere `update` + `delete` i ett intent. Det strider mot D6/D7/D8. v1-modellen er todelt:

1. Agenten foreslår **én `update`** på den overlevende entryen, med innholdet sammenslått.
2. Brukeren sletter de absorberte entries som en egen, eksplisitt handling i UI (D8).

Konsekvens: en sammenslåing kan ikke fullføres av agenten alene, og den overlevende entryens `source` må føre videre hvilke `entryId`-er som ble absorbert (WP6), slik at slettingen kan forklares i ettertid.

### 3.5 Øvrige regler

- Ukjent `kind` avvises eksplisitt. Ingen coercing til `create` — en slik implisitt default er nettopp hvordan et feilklassifisert forslag havner som ny entry i stedet for å bli avvist.
- `parseIntent` avviser `delete`, `link` og `merge` fra agent-kontekst med egen grunn som peker på riktig vei (brukerhandling / ikke støttet), før køen nås.
- Intet intent uten boks-tilgang: `ctx` bærer `agentId`, `boxId` og `canAgentAccessBox`-resultatet (`index.ts:276`). Tilgangen er lesetilgang (D5) og sjekkes på nytt ved decide.
- `update` uten reell innholdsendring er ikke et gyldig forslag — ingen støy i godkjenningskøen.

## 4. WP-ene

### WP0 — Revisjon og versjonslager (ny)

D10 gjør versjonering til en forutsetning, ikke et tillegg: WP4 kan ikke sammenligne `baseRevision` før feltet finnes, og WP5 kan ikke vise diff før versjonene lagres. Derfor nytt WP før intent-kontrakten — eneste endring i rekkefølgen, se §5.

- `types.ts`: `VaultEntry.revision: number`; `VaultEntryVersion` (`entryId`, `revision`, `label`, `content`, `source`, `createdAt`).
- Versjonen skrives i samme atomiske operasjon som entry-mutasjonen — ingen tilstand der entryen er oppdatert men versjonen mangler.
- Migrering: eksisterende entries får `revision: 1` ved første lesing/skriving; dagens filformat må kunne leses uendret.
- **Akseptanse:** create gir `revision 1`; to påfølgende updates gir 2 og 3; versjonen kan leses tilbake og matcher innholdet ved den revisjonen.

### WP1 — Intent-kontrakt og validering

- `types.ts`: `VaultWriteIntent`, `VaultWriteIntentKind`.
- `write-intents.ts`: `parseIntent(input: unknown, ctx) → Ok<intent> | Reject<reason>` og `describeIntent(intent) → string` (brukes av UI og revisjonslogg).
- `parseIntent` avviser `delete`, `link` og `merge` fra agent-kontekst med egen grunn (§0.1, §3.2).
- **Akseptanse:** `create` og `update` parser; `delete`/`link`/`merge` gir `Reject` med grunn som peker på riktig vei; ukjent kind og manglende felt gir `Reject` med lesbar grunn; modulen importeres i test uten Electron (ingen I/O i den).

### WP2 — Køen bærer intents

- `VaultProposal` får `intent: VaultWriteIntent`. Create-intents mappes 1:1 fra dagens `proposeEntry`-input, så eksisterende forslag på disk og `attachProposalSource` (`proposals.ts:498`) forblir kompatible.
- `proposeEntry` beholdes som tynn innpakning: `proposeEntry(x) ≡ proposeIntent({kind:"create", ...x})`. Én kodevei inn.
- Kvotene i `proposals.ts` (pending-TTL, maks pending per agent, total tak, dedup på normalisert innhold+label, avvisningsminne) gjelder **per intent**, ikke per kall. Det er det som gjør batch trygt.
- **Akseptanse:** samme create-forslag via gammel og ny inngang gir identisk `VaultProposal` (bortsett fra id/tid); TTL-utløp og avvisningsminne uendret; gammel lagret kø leses uten migrering.

### WP3 — Agentflate (fortsatt propose-only)

- `vault-tools.ts`: `propose_update` og `propose_batch`. **Ikke** `propose_delete` — sletting er ikke en agent-operasjon (D8) — og ingen `write_*`, ingen direkte `delete_entry`, ingen koblingsverktøy (D11).
- Verktøybeskrivelsene skal ikke antyde skriving: «foreslå», ikke «lagre». Feilmeldingen ved avvist intent skal si hva agenten kan gjøre i stedet (les entryen på nytt → nytt forslag), ikke bare «nei».
- Batch: maks **10** intents per kall (bekreftet, §9), alle eller ingen admitteres.
- **Akseptanse:** en agent uten boks-tilgang får avslag på begge verktøy; `propose_update` mot en entry som ikke finnes gir `Reject`, ikke et tomt forslag; et kall med 11 intents avvises før admit.

### WP4 — Decide-time revalidering

`decideProposal` (`proposals.ts:376`) må før skriving: lese boksen på nytt, avvise `unreadable`, slå opp entryen, sammenligne `baseRevision` mot `entry.revision`, og sjekke at agenten fortsatt har tilgang.

| Utfall | Betydning | Skriving |
|---|---|---|
| `applied` | Alt stemmer | Ja, via `addEntry`/`updateEntry` med `via:"proposal"`, ny `revision`, ny versjon |
| `stale` | `entry.revision > baseRevision` | Nei — forslaget får egen status `stale`, ligger synlig til TTL, kan ikke godkjennes |
| `conflicted` | Entryen finnes ikke lenger (slettet av bruker) | Nei — `update` mot borte entry er alltid konflikt |
| `invalid` | Boks utilgjengelig/ulesbar, eller ugyldig intent | Nei |

- `stale` og `conflicted` er **ikke** det samme som avvisning: de skal ikke inn i avvisningsminnet, ellers lærer agenten feil leksjon (at forslaget var dårlig, ikke at verden endret seg).
- Forslaget beholder sitt `intent.baseRevision` uendret gjennom hele levetiden; revalideringen er en sammenligning, ikke en oppdatering. Ellers kunne et forslag «helbredes» ved å bli liggende.
- **Akseptanse:** test som endrer entryen mellom forslag og decide gir `stale` og urørt boks; test som sletter boksen gir `invalid` og urørt fil; happy path gir `applied`, `source.via === "proposal"` og en ny lesbar versjon.

### WP5 — Diff i godkjennings-UI

- `VaultPage.tsx`: ett forslag = ett kort. Diffen hentes fra versjonslageret (WP0): `update` viser før (versjonen ved `intent.baseRevision`) og etter (intentens innhold) som linjevis `+`/`-`-diff. Ingen side-ved-side i v1.
- Diffen må komme fra samme revalidering som WP4 bruker. Ellers viser UI noe annet enn det som faktisk skrives — og da er godkjenningen ikke informert (D3).
- Et `propose_batch`-kall med N intents vises som *ett* gruppert kort med N rader, med «godkjenn alle» som en eksplisitt handling. Hver rad beholder egen status: en `stale` rad kan ikke godkjennes, men stopper ikke de andre.
- `stale` vises med *hva* som endret seg siden `baseRevision`, ikke bare «utdatert». Poenget er at brukeren skal kunne avgjøre om agentens forslag fortsatt er relevant før hen ber om et nytt.
- **Akseptanse:** batch med 3 intents gir 1 gruppert kort med 3 rader; `update` viser faktiske linjeforskjeller mot forrige versjon; `update` uten reell endring vises som «ingen endring» og kan ikke godkjennes.

### WP6 — Provenance og sporbarhet

- Hver lagrede versjon bærer i `source`: `agentId`, `proposalId`, revisjon og tidspunkt for godkjenningshendelsen (D9). Uten denne koblingen kan ikke spørsmålet «hvor kom denne teksten fra, og hvem godkjente den» besvares i ettertid — og da er provenance en påstand, ikke et spor.
- Sletting utført av **brukeren** etterlater en tombstone i revisjonsloggen (`entryId`, `label`, `deletedAt`, `actor: "user"`, og `absorbedInto` når den ble slått sammen). Selve entryen fjernes som idag. Tombstone er det som gjør §3.4 sporbart: når brukeren sletter de absorberte entries etter en sammenslåing, skal loggen vise at de ble absorbert i en navngitt entry — ikke bare at de forsvant.
- Den overlevende entryens `source` fører videre hvilke `entryId`-er som ble absorbert, slik at sammenslåingen er lesbar fra begge sider.
- **Akseptanse:** en godkjent `update` gir en versjon der `source.proposalId` peker på forslaget som ble godkjent; en brukersletting gir tombstone med `actor: "user"` og ingen endring i de gjenstående entries.

### WP7 — Vakt mot direkte skriving

- Utvid den statiske testen som allerede dekker webview-/IPC-guards: ingen modul utenfor `vault/` (og utenom `main.ts` IPC-laget) skal kalle `addEntry`/`updateEntry`/`deleteEntry`/`saveBoxContent`. `vault-tools.ts` skal kun importere lese- og propose-funksjoner.
- **Akseptanse:** testen feiler hvis noen legger `addEntry` i `vault-tools.ts`. Det er I6 og I8 gjort kjørbart.

## 5. Rekkefølge og avhengigheter

WP0 → WP1 er hard avhengighet. WP1 → WP2 er hard avhengighet. WP3 krever WP2. WP4 krever WP0+WP1+WP2, men **ikke** WP3 (decide-laget kan testes uten agentflate). WP5 krever WP4. WP6 og WP7 er uavhengige og kan tas når som helst.

Anbefalt rekkefølge: **WP0 → WP1 → WP2 → WP4 → WP5 → WP3 → WP6 → WP7**. WP0 er nytt og ligger først fordi D10 gjør revisjon og versjoner til grunnlag, ikke påbygg (se §3.3). WP3 kommer etter WP4/WP5: å åpne agentflaten for update før revalidering og diff finnes, er å invitere datatap gjennom et grensesnitt brukeren ikke kan vurdere.

## 6. Feilmodi som må håndteres eksplisitt

| Feilmodi | Krav |
|---|---|
| To agenter foreslår update av samme entry | Begge kan ligge i køen; den andre blir `stale` ved decide |
| Bruker redigerer entryen for hånd mellom forslag og decide | Samme: `stale`. Brukeren er alltid vinneren |
| Boks låst/utilgjengelig under decide | `invalid`, ingen skriving, ingen halv tilstand |
| Krypto utilgjengelig (`encryptionStatus` ≠ protected) | Skriving nektes med samme grunn som ved lesing; ikke fall stille tilbake til klartekst |
| Batch der ett intent er ugyldig | Hele batchen avvises ved innlevering (I4), ikke delvis |
| Køen vokser over taket | Avvis nye intents med tydelig grunn; ikke kast eldste |

## 7. Testplan

- Enhet: `write-intents.ts` (parse/reject/describe; `delete`, `link`, `merge` avvises fra agent-kontekst).
- Enhet: `proposals.ts` (kvoter per intent, batch-atomicitet, `stale` vs avvisningsminne).
- Enhet: revisjon og versjonslager (WP0) — monotoni, atomicitet mellom entry og versjon, migrering av eksisterende fil.
- Enhet: revalideringsmatrisen i WP4, tabell-drevet.
- Integrasjon: forslag → decide → les boks → verifiser `source`, `revision` og at `updatedAt` er bumpet.
- Regresjon: gammel kø på disk leses; `attachProposalSource` uendret; eksisterende proposal-tester grønne uten endring.
- Statisk: WP7-vakten.

## 8. Ikke-mål for denne leveransen

- Ingen direkte agentskriving, ingen `writeAccess`, ingen utvidelse av `boxAccess` til skrivetilgang (D1, D4, D5).
- Ingen agent-`delete`. Sletting er en brukerhandling (D7, D8).
- Ingen `link`/Vault→Vault-kobling (D11). Koblingsprotokollen er eget fremtidig arbeid og skal designes før noe implementeres.
- Ingen `merge`-intent for agenter; sammenslåing skjer som `update` + brukersletting (§3.4).
- Ingen auto-godkjenning, ingen tidsstyrt kurator-skriving.
- Ingen flytting av entries mellom bokser.
- Ingen endring i kryptering, atomisk skriving eller `BoxContentResult`.
- **Ikke** utsatt: versjonering og diff. Det er innebygd fra første versjon (D10) og ligger i WP0 — ikke i denne listen.

## 9. Åpne punkter

Besluttet i revisjon 2 (se §0), og dermed ikke lenger åpne:

- Revisjonsidentifikator: monoton teller `revision` i `VaultEntry`, ikke `updatedAt` — D10 og §3.3.
- Batch-tak: 10 intents per `propose_batch`-kall — WP3.
- `stale`-forslagets levetid: ligger synlig til TTL, merket og ikke godkjennbart — WP4.
- Sammenslåing: agent foreslår `update`, bruker sletter de absorberte — §3.4.

Besluttet i revisjon 3 (se §0):

- **Versjonslagerets form:** eget `box-versions.json` per boks; historikken bygges ikke inn i boksinnholdet, og krypteres med samme mekanisme og `boxId`-binding som Vault-innholdet. Atomicitet og gjenoppretting mellom versjonsfilen og boksfilen håndteres i WP0 — D12.
- **Hvor lenge versjoner beholdes:** de 20 nyeste snapshot-versjonene per entry, pluss entryens opprinnelige snapshot (første snapshot for den aktuelle entryen, ikke global revisjon 1). Ingen tidsbasert prunning. Tombstones omfattes ikke — D13.
- **Tombstone-format:** tombstones ligger i samme revisjonslogg (`box-versions.json`) som snapshots, ikke i egen fil, og beholdes uten prunning i v1. Felter: `kind: "tombstone"`, global revisjon, `entryId`, `deletedAt`, `lastLabel`, `lastContent` — D14.

Fortsatt reelt åpent:

Ingen. De tre spørsmålene som sto her, er besvart av D12–D14.

## 10. Endringslogg

Revisjon 2 erstatter §0 og bringer resten av dokumentet i samsvar med D1–D11. Konkrete endringer:

| Hvor | Før | Nå |
|---|---|---|
| §0 | F1–F6, rekonstruert fra arbeidsminnet | D1–D11, brukerbekreftet |
| §1 | «update/delete-intents» som løsningen for kuratoren | `update` er den manglende brikken; sletting er en brukerhandling |
| §2 | I5 dekket bare `via`/`agentId`/`proposalId` | I5 dekker også godkjenningshendelse og revisjon (D9); I7–I9 lagt til |
| §3 | Fem kinds, hvorav `delete`/`merge`/`link` var agent-tillatt | Kun `create`/`update` er agent-intents; `delete`/`merge`/`link` avvises eksplisitt |
| §3.3 | `baseRevision` = `updatedAt` | `revision`-teller; `updatedAt` bare til visning |
| §3.4 | `merge` = update + delete i ett intent | `update` + separat brukersletting |
| §4 | WP1–WP7 | WP0 (revisjon + versjoner) lagt til først |
| WP3 | `propose_delete` fantes | Fjernet; kun `propose_update` og `propose_batch` |
| WP5 | Diff kom «fra beslutningen» | Diff fra versjonslageret (WP0) |
| §8 | Versjonering+diff var ikke-mål | Versjonering+diff er innebygd (D10); det som er ikke-mål er `link`, agent-`delete` og `writeAccess` |
| §9 | Fire åpne spørsmål | Tre av dem er besvaret av D1–D11; tre nye, snevrere spørsmål står igjen |

Det viktigste å merke seg: `delete` er ikke lenger en agent-operasjon noe sted i dokumentet, og versjonering er flyttet fra «senere» til «først». Begge var motsetninger mot de bekreftede beslutningene, ikke smaksspørsmål.

### Revisjon 3 — D12–D14 besluttet og innarbeidet

WP0s tre åpne spørsmål i §9 er besluttet og innarbeidet: **D12** (eget `box-versions.json` per boks, kryptert som Vault-innholdet, atomicitet og gjenoppretting i WP0), **D13** (retention: 20 nyeste snapshots per entry pluss entryens opprinnelige snapshot; ingen tidsbasert prunning; tombstones unntatt) og **D14** (tombstones i samme revisjonslogg som snapshots, uten prunning i v1, med feltene `kind`, global revisjon, `entryId`, `deletedAt`, `lastLabel`, `lastContent`). Endret: §0-tabellen fikk D12–D14; §9 flyttet de tre spørsmålene fra «Fortsatt reelt åpent» til ny «Besluttet i revisjon 3». Ingen andre beslutninger, invariantet, WP-er eller tekniske føringer er endret.


### Revisjon 4 — Journal- og recovery-arkitekturen innarbeidet (§11)

Den separat godkjente beslutningsrapporten (J → V → C → P → slett J) er innarbeidet som §11: transaksjonsmodellen, kryptert `box-txn.json` med journal-envelope og crypto-API-krav (dagens `sealEntries`/`openRecord` støtter ikke journalformatet — generalisering er implementeringskrav, ikke eksisterende funksjonalitet), recovery R1–R4 med verifisering før rollback, proposal P1–P4 med `proposalId` (format `prop-<ms>-<rand>` fra eksisterende kode) som primær idempotensnøkkel og symmetrisk kobling til `entry.source`, deleteBox-recovery D1–D9, kanonisk serialisering med logiske SHA-256-digester, `MAX_ENTRY_BYTES` = 256 KB og `MAX_JOURNAL_BYTES` = 1 MB, skriveblokkering ved korrupt journal/versjonslogg, full serialiseringskontrakt med single-instance-forutsetningen (`app.requestSingleInstanceLock()`), og migrering/retention/snapshots/tombstones i samsvar med D12–D14. D1–D14 i §0, WP-rekkefølgen og avhengighetene er uendret; §11 er presisering av hvordan WP0/WP4 gjennomføres.

### Revisjon 5 — D15–D17: versjonsloggens format, `lastSeq` og eager retention

Tre beslutninger som ble synlige først da D12–D14 skulle omsettes i kode er besluttet og innarbeidet: **D15** (retention håndheves i samme atomiske transaksjon som skriver revisjonen, ikke som egen opprydding), **D16** (slettede entries beholder sine snapshots i v1; sletting legger bare til en tombstone) og **D17** (`formatVersion: 1` og persistent, monoton `lastSeq` i `box-versions.json`; neste revisjon utledes fra `lastSeq`, aldri fra `revisions.length`).

Endret: §0-tabellen fikk D15–D17 og overskriften er nå «D1–D17»; §11.7 fikk `MAX_VERSIONS_BYTES` = 1 MB, sjekket *etter* at eager retention har kjørt; ny **§11.11** beskriver formatversjon, `lastSeq` og eager retention i detalj, inkludert den nødvendige kodeendringen i `append` (`versions.ts`). §11-innledningen sier nå D1–D17. Ingen andre beslutninger, invarianter, WP-er eller tekniske føringer er endret.

Merk at D17 ikke er en kosmetisk presisering: dagens `append` (`versions.ts:424–435`) og `peekNextSeq` (`versions.ts:297–309`) utleder neste revisjon fra `revisions.length`. Med retention ville det dele ut nummer på nytt etter en prunning. `lastSeq` må derfor lagres, og kontiguitetssjekken må sammenligne mot `lastSeq + 1`.

---

## 11. Revisjon 4 — Journal- og recovery-arkitekturen (godkjent, innarbeidet)

> Denne delen innarbeider den tidligere separat godkjente journal- og recovery-arkitekturen
> (beslutningsrapporten J → V → C → P → slett J) som en del av det autoritative
> implementeringsgrunnlaget. D1–D17 i §0 gjelder uendret; alt her er presisering av **hvordan**
> WP0/WP4 skrivingen gjennomføres, ikke nye retninger.

### 11.1 Transaksjonsmodellen: J → V → C → P → slett J

Hver vellykket mutasjon (create/update via decide, og brukerredigering som skal ha versjon)
gjennomføres som en femfaset transaksjon over to delte filer:

| Fase | Handling | Fil |
|---|---|---|
| **J** (journal) | Append en intent-record med `proposalId`, canonical digest og innhold | `box-txn.json` (kryptert) |
| **V** (versjon) | Skriv ny snapshot/tombstone i versjonsloggen | `box-versions.json` (kryptert) |
| **C** (commit) | Skriv ny boksinnholdstilstand (entries + `revision`) | boksfilen |
| **P** (proposal) | Marker proposal-record som `applied` med commit-referanse | `vault-proposals.json` |
| **slett J** | Fjern journal-recorden | `box-txn.json` |

- Journalen er **write-ahead-loggen**: alt som skal skrives lander i J før noen annen fil berøres.
- En crash mellom to faser etterlater en gjenopprettbar tilstand (§11.3). En crash etter «slett J»
  er en fullført transaksjon.
- Fase P før slett J: proposal-markeringen skrives **før** journalen tømmes, slik at en crash
  mellom dem gir idempotent re-run (§11.4), ikke dobbelt-skriving.
- **Ærlig begrensning (kryptering vs. rollback):** boksfilen og versjonsloggen er kryptert med
  `boxId`-binding. Ved rollback kan vi verifisere at en kandidat-tilstand *tilhører riktig boks*
  (envelope kan åpnes), men vi kan ikke billigt sammenligne to krypterte tilstander uten å
  dekryptere begge. Recovery-verifisering (R2) krever derfor dekryptering av kandidaten —
  rollback er ikke en blind filkopiering. Dersom nøkkelmateriale er utilgjengelig, nektes
  rollback og tilstanden rapporteres som `invalid` (samme holdning som §6: aldri fall tilbake
  til klartekst).

### 11.2 Journal-envelope og crypto-API-krav

- `box-txn.json` bruker samme sealed-envelope-format som boksinnhold og versjonslogg
  (`CANARY`-prefiks, `boxId`-binding, AAD), men det er et **krav til implementeringen**:
  dagens `sealEntries`/`openRecord` i `crypto.ts` er skrevet for boksinnhold og støtter
  **ikke** journalformatet per i dag. WP0 må enten generalisere seal/open til en
  innholdsagnostisk envelope-API (`sealRecord(boxId, canonicalJson)` /
  `openRecord(boxId, raw)` med `state: "sealed" | "legacy" | "corrupt"`), eller legge en
  tynn journal-spesifikk innpakning over samme primitiver. Ingen av delene er implementert.
- Journal-recorden er én intent om gangen (append, ikke array-merge): `{ seq, proposalId,
  kind, entryId?, canonicalDigest, payload, createdAt }`.
- `seq` er monotonisk per boks og gjenbrukes som global revisjon i versjonsloggen (D14).

### 11.3 Recovery R1–R4 (verifisering før rollback)

Ved oppstart av en skriveoperasjon (og ved decide) sjekkes journalen først. Tilstander:

| Regel | Tilstand | Handling |
|---|---|---|
| **R1** | Journal tom/ingen record | Ingen recovery; fortsett normalt |
| **R2** | Record finnes; C ikke utført | **Verifiser før rollback**: dekrypter og valider kandidat-tilstand (riktig `boxId`, kanonisk form, digest stemmer). Kun etter vellykket verifisering rulles tilstanden inn (fullfør C → P → slett J). Verifisering feiler → `invalid`, ingen skriving, journalen beholdes til inspeksjon |
| **R3** | C utført, P eller slett J mangler | Idempotent fullføring: marker proposal (hvis ikke markert), slett J. **Ikke** skriv boksinnhold på nytt |
| **R4** | Journal uleselig/korrupt (dekryptering feiler, envelope ødelagt) | **Skriving blokkeres helt** for boksen — samme nektelse som §6 for uleselig boksfil. Ingen automatisk sletting av journalen; den er eneste sporet av hva som var underveis |

Rekkefølgen er bevisst: **verifisering før rollback**. En kryptert fil kan være intakt som
fil, men feil boks eller feil innhold; blind gjenoppretting ville kunne overskrive nyere,
gyldig tilstand.

### 11.4 Proposal P1–P4: idempotens og kobling

| Regel | Innhold |
|---|---|
| **P1** | `proposalId` er primær idempotensnøkkel for hele transaksjonen. Før J skrives, sjekkes om en record med samme `proposalId` allerede finnes i journalen (ufullstendig forrige run) — da gjenopptas den, ikke dupliseres |
| **P2** | Proposal-recorden i `vault-proposals.json` bærer `proposalId` i formatet eksisterende kode allerede genererer: `prop-<ms>-<rand>` (se `proposals.ts`). Formatet endres ikke; det som er nytt er at samme id brukes som journal- og commit-nøkkel |
| **P3** | Ved `applied` skrives commit-referansen inn i proposal-recorden: `appliedAt`, `revision` (ny entry-revisjon) og journal-`seq`. Koblingen proposal → skrevet tilstand blir dermed eksplisitt, ikke utledet |
| **P4** | `entry.source` (WP6/D9) peker tilbake med `proposalId` + `revision`. Koblingen er dermed symmetrisk og verifiserbar fra begge sider: proposal-record → commit → entry.source → proposal-record |

Idempotenskonsekvens: en og samme godkjenningshendelse kan trygt re-kjøres (crash mellom P og
slett J) uten at entryen får ny revisjon eller duplikat-versjon — R3 fullfører bare
bokføringsfasene.

### 11.5 deleteBox-recovery D1–D9 (boks-sletting)

Sletting av en hel boks er en egen transaksjon med egen journal-record i `box-txn.json`
(`kind: "deleteBox"`). Reglene D1–D9 fra den godkjente recovery-tabellen:

- **D1:** Sletting starter med journal-record før boksfilen berøres (samme J-fase).
- **D2:** Boksfilen og versjonsloggen arkiveres (omdøpes til `.deleted-<ts>`), ikke hardt
  slettes, før bekreftelsesfasen.
- **D3:** Konfigurasjonsoppføringen (`vault.json`) fjernes først etter at filene er arkivert.
- **D4:** Crash etter arkivering, før konfigurasjonsfjerning → ved neste oppstart R2-analog:
  verifiser arkivfilene (åpne envelope, riktig `boxId`), fullfør deretter konfigurasjonsfjerning.
- **D5:** Crash før arkivering → boksen finnes fortsatt intakt; journal-record rulles tilbake
  (fjernes etter verifisering at boksfilen er uendret og lesbar).
- **D6:** Verifisering før irreversible steg gjelder også her: aldri slett/arkiver basert på
  en antakelse om tilstand.
- **D7:** Arkivfilene beholdes til brukeren bekrefter endelig sletting i UI (soft-delete-
  periode); ingen automatisk hard sletting i v1.
- **D8:** En boks med uleselig journal (R4-tilstand) kan ikke slettes av agent-initiert flyt
  — sletting er uansett kun brukerhandling (D8 i §0); ved sletting av en slik boks kreves
  eksplisitt brukerbekreftelse på at journalen forkastes.
- **D9:** Etter fullført sletting etterlates en tombstone-record i en global slettelogg
  (`boxId`, `deletedAt`, `actor: "user"`) slik at slettingen er sporbar i ettertid.

### 11.6 Canonicalisering v1 og logiske digester

- Alle journal-payloads og versjonsrecords serialiseres **kanonisk**: sorterte nøkler, ingen
  whitespace, UTF-8, `JSON.stringify` med stabil nøkkelorden (egen `canonicalize()`-funksjon,
  ikke standard stringify — dennes nøkkelorden følger innsettingsrekkefølge).
- `canonicalDigest` = SHA-256 over den kanoniske strengen. Digester er **logiske**: de
  identifiserer innhold, lagres ikke som filnavn og brukes ikke til dedup alene — to records
  med lik digest kan likevel være distinkte forslag (forskjellig `proposalId`).
- Digest verifiseres i R2 før rollback og ved lesing av journal-record før C.
- Versjons- og tombstone-records (D14) bærer samme kanoniske form, slik at
  `box-versions.json` og `box-txn.json` deler én serialiseringskontrakt.

### 11.7 Størrelsesgrenser

| Grense | Verdi | Håndheving |
|---|---|---|
| `MAX_ENTRY_BYTES` | **256 KB** (kanonisk JSON av entry-innhold) | Avvises i `parseIntent`/validering før J — forslaget får `invalid`, aldri kø |
| `MAX_JOURNAL_BYTES` | **1 MB** (total `box-txn.json`) | Sjekkes før append; overskrides → skriving nektes med tydelig grunn, ingen kasting av eldste records (jf. §6-køprinsippet) |
| `MAX_VERSIONS_BYTES` | **1 MB** (total `box-versions.json`) | Sjekkes etter at eager retention (§11.11) har kjørt, før skriving. Grensen kan dermed ikke avvise en skriving som retention selv ville ha løst. Overskrides den likevel → skriving nektes med tydelig grunn; historikk kastes aldri stille |

### 11.8 Skriveblokkering ved korrupt tilstand

Samme holdning som §6, nå utvidet til alle delte filer: hvis **boksfilen**, **versjonsloggen**
eller **journalen** er uleselig/korrupt (dekrypterings- eller parsefeil), nektes all skriving
til boksen — ingen delvis fallback, ingen stille reparasjon, ingen klartekst-fallback. Lesing
kan rapportere `corrupt` (som `BoxContentResult` allerede gjør for boksfilen); skriving
returnerer `invalid` med grunn som peker på hvilken fil som blokkerer.

### 11.9 Serialiseringskontrakt og single-instance-forutsetningen

- De delte filene (`vault.json`, boksfil, `box-versions.json`, `box-txn.json`,
  `vault-proposals.json`) skrives utelukkende fra **main-prosessen**, via
  `writeFileAtomic` (write-temp-then-rename med fsync — eksisterende primitiv).
- **Single-instance-forutsetningen:** Electron-appen tar `app.requestSingleInstanceLock()`
  (`main.ts`), som gir **én skriveprosess** så lenge `MOSAIC_ALLOW_MULTI_INSTANCE !== "1"`.
  WP-designet forutsetter at det finnes nøyaktig én skriveprosess, og alle mutasjoner av
  delte filer skjer derfor uten låsing i v1. Dette er en forutsetning, ikke en garanti som
  håndheves i filformatet.
- **Når `MOSAIC_ALLOW_MULTI_INSTANCE=1`, omgås låsen fullstendig:** `main.ts` kaller da ikke
  `requestSingleInstanceLock()` i det hele tatt, og to prosesser kan skrive til de samme
  filene samtidig. Multi-instance er bare forsvarlig når **hver prosess bruker en separat,
  isolert `MOSAIC_USER_DATA_DIR`** — slik E2E-oppsettet gjør, ved at
  `MOSAIC_ALLOW_MULTI_INSTANCE=1` alltid settes sammen med `MOSAIC_USER_DATA_DIR` mot en
  scratch-profil. Flere prosesser mot **samme** userData-profil er **ikke støttet** og kan gi
  samtidige writes til `vault.json`, boksfilen, `box-versions.json`, `box-txn.json` og
  `vault-proposals.json`.
- Dersom multi-instance mot en delt profil noen gang skal åpnes, må en fil-lås eller
  tilsvarende serialisering innføres **før** — journalmodellen gir ikke i seg selv beskyttelse
  mot to samtidige skrivere.
- Renderer og agenter får aldri direkte filtilgang; alt går via IPC-laget og
  propose-only-flaten (D1–D5 uendret).

### 11.10 Migrering, retention, snapshots og tombstones

Uendret fra revisjon 3, nå med journal-arkitekturen som rammeverk:

- **Migrering:** eksisterende boksfil (legacy, ukryptert eller kryptert) leses uendret;
  `revision: 1` tildeles ved første mutasjon. Ingen journal eller versjonslogg opprettes
  før første skriving. Journalformatet er nytt fra v1 — det finnes ingen legacy-journal å
  migrere.
- **Retention (D13):** 20 nyeste snapshots per entry + entryens opprinnelige snapshot;
  ingen tidsbasert prunning; tombstones unntatt.
- **Tombstones (D14):** i samme `box-versions.json`, uten prunning i v1, med feltene
  `kind: "tombstone"`, global revisjon (= journal-`seq`), `entryId`, `deletedAt`,
  `lastLabel`, `lastContent`.
- **Atomicitet:** entry-mutasjon og versjonsskriving skjer innenfor én og samme
  transaksjon (§11.1) — revisjon 3-kravet «samme atomiske operasjon» er dermed realisert
  som J→V→C, ikke som to uavhengige filskriv.

### 11.11 Versjonslogg: formatversjon, `lastSeq` og eager retention (D15–D17)

Tre beslutninger presiserer hvordan `box-versions.json` skrives. De henger sammen: retention
(D13) komprimerer loggen, og komprimering er bare trygt når revisjonsnummeret er persistent
og filformatet er eksplisitt versjonert.

#### Formatversjon

`box-versions.json` bærer `formatVersion: 1` på toppnivå, ved siden av `boxId`:

```json
{ "kind": "version-log", "formatVersion": 1, "boxId": "…", "lastSeq": 42, "revisions": [ … ] }
```

Lesing validerer `formatVersion` før noe annet. Ukjent eller manglende verdi gir
`corrupt`-tilstand med egen grunn (`unsupported formatVersion`), som blokkerer skriving etter
§11.8 — ingen stille tolkning, ingen «beste forsøk»-parsing. Migrering skjer i én funksjon
`migrateVersionLog(raw)`, som returnerer loggen i gjeldende format eller en feil, og kalles
kun fra leseveien, aldri fra skriveveien. Det finnes ingen legacy-versjonslogg i v1 (§11.10),
så migrering er i praksis strukturell validering: funksjonen finnes for at en fremtidig
`formatVersion: 2` skal ha ett sted å bo.

#### `lastSeq` — persistent, ikke utledet

Dagens kode har allerede rekkefølgen som invariant, men den er *utledet av lengden*:

- `versions.ts:94` — `seq` er «Next revision to hand out; equals `revisions.length + 1` by invariant».
- `peekNextSeq` (`versions.ts:297–309`) returnerer `log.seq`, altså neste ledige nummer.
- `append` (`versions.ts:424–435`) krever `input.seq === revisions.length + 1` og skriver
  `seq: expected + 1`.

Altså: før en append er `log.seq = lastUsed + 1`, det vil si `lastSeq = seq − 1`. Dette er
verifisert mot koden, ikke antatt.

Med retention er `revisions.length` ikke lenger et uttrykk for historikken: prunes det, faller
lengden, og både `peekNextSeq` og kontiguitetssjekken i `append` ville dele ut nummer på nytt.
Derfor:

- `lastSeq` lagres eksplisitt i filen (format v1) og er autoritativ.
- Neste revisjon = `lastSeq + 1`. Kontiguitetssjekken i `append` må sammenligne mot
  `lastSeq + 1`, **ikke** `revisions.length + 1`. Dette er en nødvendig kodeendring i WP0.
- `lastSeq` er monoton: den kan bare øke, også når retention eller sletting fjerner revisjoner.
  En logg der `lastSeq` er mindre enn høyeste `revision.seq` i `revisions` er korrupt og
  blokkerer skriving (§11.8).
- Tombstones (D14) bruker samme teller: en tombstone får `lastSeq + 1` som global revisjon.

#### Eager retention (D15)

Retention (D13) håndheves **i samme atomiske transaksjon som skriver revisjonen**, altså i
V-steget i J→V→C (§11.1), ikke som en egen opprydding i etterkant:

1. Les loggen, valider `formatVersion` og `lastSeq`, bygg den nye revisjonen.
2. Legg revisjonen til i listen og sett `lastSeq` til revisjonens nummer.
3. Prune den resulterende listen etter D13: per `entryId` beholdes de 20 nyeste
   snapshot-revisjonene pluss entryens *første* snapshot; tombstones røres ikke.
4. Serialiser, sjekk `MAX_VERSIONS_BYTES` (§11.7) og skriv.

Pruning skjer altså *etter* at den nye revisjonen er lagt til, men *innen* samme skriving. Det
gir tre egenskaper:

- Revisjonen som nettopp ble skrevet kan aldri prunes bort — den er den nyeste for sin entry.
- «Entryens første snapshot» slås opp i listen etter innsetting, så regelen gjelder også når
  entryen er ny.
- Filen vokser aldri forbi retention-grensen i normal drift. `MAX_VERSIONS_BYTES` blir dermed
  en sikring mot feil (korrupt tilstand, uventet mange entries), ikke en forventet tilstand —
  og den kan ikke avvise en skriving som retention selv ville ha løst, fordi retention allerede
  har kjørt.

Pruning er selvhelende: en logg som av en eller annen grunn har flere enn 20 snapshots for en
entry (eldre data, gjenoppretting fra backup) trimmes til D13-grensen ved neste skriving til
boksen. Ingen egen «compact»-operasjon og ingen tidsstyrt jobb.

Feiler prunningen, eller feiler `sealRecord`/skriving etter prunning, går hele transaksjonen
tilbake etter §11.3 og den gamle loggen står uendret. Det finnes ingen mellomtilstand der
revisjonen er skrevet men historikken er kuttet.

#### Sletting (D16)

Sletting av en entry legger til en tombstone (D14) og lar entryens eksisterende
snapshot-revisjoner bli stående i v1. Det er ingen særskilt pruning ved sletting: historikken
for en slettet entry er fortsatt lesbar til retention (D13) selv fjerner de eldste, og
`lastContent` i tombstonen gjør den siste kjente tilstanden tilgjengelig uten å gå via
snapshotene. Begrunnelsen er at sletting skal være reverserbar i v1, og at tombstonen alene
ikke viser hva som ble slettet når brukeren angrer.

Konsekvens for størrelse: en boks med mange slettinger beholder snapshots til retention tar
dem. Det er akseptert i v1, og `MAX_VERSIONS_BYTES` (§11.7) er grensen som fanger det hvis det
blir et problem.
