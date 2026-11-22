# Vault Plaintext Offline — Design

> Status: **Forslag — ikke godkjent.** §2 må avgjøres av bruker før implementasjon.
> Forutsetning: les/godkjenn-flyten (`vault-proposal-workflow-design.md`) og
> Bucket Bridge er implementert og akseptert. Dette er en egen arbeidspakke:
> ingen del av den endrer forslags-, bucket- eller agent-koden. Eneste
> berøringspunkt mot eksisterende flyt er `vault_read_box`, som får ett
> additivt felt (§4).

## 1. Formål

Vault har i dag **tre** mulige oppførsler når OS-keyringen ikke er tilgjengelig,
og ingen av dem er valgt bevisst:

1. **Nekt skriving.** Ikke implementert.
2. **Skriv klartekst, si det i konsollen.** Dette er hva koden gjør i dag:
   `sealEntries()` fanger encrypt-feilen, logger `[Vault] safeStorage encryption
   unavailable; writing box content as plaintext` og returnerer
   `encrypted: false` (`electron/integrations/vault/crypto.ts:125–145`).
3. **Skjul at det skjedde.** Klartekst skrevet på denne måten er i dag usynlig i
   UI, inngår ikke i `getEncryptionStatus()`, og kan ikke skilles fra sealede
   entries ved lesing.

Resultatet er at den ene setningen brukeren faktisk ser
(`VaultPage.tsx:1308–1319`: «Box contents are encrypted with your operating
system's keychain. If the keychain is unavailable, contents fall back to
unencrypted storage on this device») beskriver en fallback som **allerede har
skjedd uten at noen fikk vite det**. Det er en dårligere kontrakt enn å nekte.

**Mål**

- Ingen entry skrives i klartekst uten at brukeren har valgt det, for den
  boksen, på denne maskinen.
- Når det er valgt: tilstanden er **synlig**, **reversibel** og **telles**.
- En feil kan aldri degradere eksisterende sealed data.

**Ikke-mål**

- Ingen ny krypto, ingen egen passphrase, ingen nøkkel-escrow, ingen sync.
- Erstatter ikke `obfuscated`-tilstanden på Linux (`basic_text`-backend); den får
  en egen visning, ikke en ny semantikk (§9, spørsmål 1).

## 2. Beslutninger som må tas

| # | Tema | Alternativer | Anbefaling |
|---|------|--------------|------------|
| 1 | Keyring utilgjengelig, ingen opt-in | (a) hard feil, (b) stille klartekst, (c) opt-in klartekst | **(c)** — (b) er dagens udokumenterte oppførsel og fjernes |
| 2 | Omfang av samtykke | (a) per entry, (b) per boks, (c) per app | **(b)** — per entry er én dialog per skriv; per app er for grovt til å være informert |
| 3 | Keyring finnes, men feiler midt i skrivingen | (a) fallback til klartekst, (b) hard feil | **(b)** — fallback er bare forsvarlig når keyringen *ikke finnes*, ikke når den svikter |
| 4 | Hva teller som «beskyttet» | (a) `encryptionStatus()`, (b) per-entry `encrypted`-flagg | **(b)** — statusen sier hva *platformen* kan, flagget sier hva *dataene* er |
| 5 | Reversibilitet | (a) engangsvalg, (b) re-seal-knapp | **(b)** — ellers blir en nødutgang permanent |
| 6 | Agent-lesing av plaintext-boks | (a) uendret, (b) nektet | **(a)** — å nekte gir ingen sikkerhet (dataene ligger i klartekst på disk) og bryter eksisterende flyter |
| 7 | Klartekst skrevet før denne pakken | (a) auto-seales, (b) merkes og vises | **(b)** — auto-seal gjør en tidligere feil om til en beslutning brukeren ikke tok |

## 3. Datamodell

Additivt og valgfritt, så legacy `vault.json` er upåvirket:

~~~ts
interface VaultBox {
  // ...eksisterende felter
  /** Utelatt = "sealed". Settes kun av trusted renderer ved opt-in. */
  protection?: "sealed" | "plaintext";
  /** ISO. Provenans for opt-in — når, og at det var en menneskehandling. */
  plaintextOptInAt?: string;
}
~~~

Per-entry `encrypted: boolean` finnes allerede som returverdi fra
`sealEntries()` (`crypto.ts:112,125`) og er sannheten om hva som ligger på disk.
**WP1 må verifisere** at feltet faktisk når renderer gjennom `BoxContentResult`;
gjør det ikke det, legges det til der (kontrakt-utvidelse, ikke
lagringsendring).

### 3.1 Lagringsinvarianten

Kjernen i pakken. Den skal kunne leses som pseudokode:

~~~
skriv(boks, entry):
  status = encryptionStatus()      # "protected" | "obfuscated" | "unavailable"

  if status == "unavailable":
      if boks.protection != "plaintext":  → NEKT  (state: "locked")
      ellers:                             → skriv klartekst, encrypted: false
  ellers:
      forsett seal                        # ingen fallback-gren her
      hvis seal feiler                    → NEKT  (aldri klartekst når keyring finnes)
~~~

Konsekvensene, eksplisitt:

- `protection: "plaintext"` har **bare effekt** mens `encryptionStatus()` er
  `unavailable`. Kommer keyringen tilbake, seales nye skriv som normalt, og UI
  tilbyr re-seal for det som allerede står i klartekst.
- Det finnes ingen kodebane som skriver `encrypted: false` for en boks uten
  `protection: "plaintext"`.
- Re-seal er den eneste veien tilbake, og den er aldri automatisk.

## 4. IPC-kontrakt

| Kanal | Endring |
|-------|---------|
| `vault:set-protection` (ny) | `{ boxId, protection: "sealed" \| "plaintext" }` → `{ ok }`. Trust: `isTrustedMainRenderer`, samme boundary som forslags-godkjenning. `"sealed"` er re-seal-ensrettet: den setter feltet, men sealer ikke data (§5 WP3) |
| `vault:re-seal` (ny) | `{ boxId }` → `{ sealed: n, failed: m }`. Nekter med `encryptionStatus() === "unavailable"`. Sletter aldri: en entry som feiler forblir uendret |
| `vault:getBoxContent` (utvides) | Resultatet bærer `protection` og per-entry `encrypted`. Ny `state`-variant `"locked"` for «keyring mangler, ingen opt-in». Dagens `"unreadable"` er **uendret** — en låst boks er ikke en ødelagt boks |
| `vault:getEncryptionStatus` (utvides) | Aggregat: antall bokser og entries per tilstand. Aldri innhold, aldri labels |
| `vault_read_box` (agent) | Uendret funksjonelt. Svaret får `protection` så agent og logg ser at innholdet ikke er beskyttet |

## 5. Arbeidspakker

| WP | Innhold | Filer | Avhenger av |
|----|---------|-------|-------------|
| WP1 | Kontrakt + invariant: `protection` i skjema, `state: "locked"`, `encrypted` ut til renderer, skriveporten i §3.1 | `vault.ts`, `crypto.ts`, preload-typer | — |
| WP2 | UI-tilstander: badge per boks, låst panel uten skrivefelt, erstattet storage-notice med tre tilstander | `VaultPage.tsx` (§ BoxContentPanel, storage-notice) | WP1 |
| WP3 | Opt-in-dialog + re-seal. Opt-in krever at brukeren skriver boksnavnet, ikke bare klikker OK | `VaultPage.tsx`, `vault:set-protection`, `vault:re-seal` | WP1, WP2 |
| WP4 | Migrering/merking av eksisterende klartekst (§8) | `vault.ts`, `VaultPage.tsx` | WP1 |
| WP5 | Tester: invariantene I1–I5 i §6 som enhetstester på skriveporten | `vault.test.ts` el. tilsv. | WP1–WP3 |
| WP6 | Dokumentasjon: seksjon i `docs/vault.md` + oppdatert storage-notice-tekst | `docs/vault.md` | WP1–WP5 |

## 6. Sikkerhetsinvariantene (testbare)

- **I1.** Ingen skrivebane kan produsere `encrypted: false` uten at boksen har
  `protection: "plaintext"`. (Testes ved å tvinge `sealEntries` til å feile.)
- **I2.** `protection` kan bare settes gjennom trusted renderer-kanal. En
  addon-, agent- eller proposal-bane kan ikke sette den.
- **I3.** Re-seal sletter aldri data. Ved feil forblir entries byte-identiske.
- **I4.** Et sealed innhold kan ikke bli klartekst av en feil — bare av en
  eksplisitt opt-in.
- **I5.** En boks merket `plaintext` med null entries er fortsatt merket. Den
  skal ikke se «ren» ut fordi den er tom.

## 7. UI

Storage-noticet (`VaultPage.tsx:1308–1319`) er i dag betingetløst og derfor
feil i to av tre tilstander. Det erstattes av tre presise tilstander:

| `encryptionStatus()` | Tekst | Alvor |
|---|---|---|
| `protected` | Innhold er forseglet med OS-keyringen | nøytral |
| `obfuscated` | Forseglet, men med en svak Linux-backend — ikke ekte kryptering | gul |
| `unavailable` | Keyringen er utilgjengelig. Bokser er låst til du velger klartekst for dem | rød |

Per boks, i `BoxContentPanel`: `Sealed` / `Plaintext on this device` /
`Locked — keyring unavailable` / `Unreadable`. De to siste må ikke kunne
forveksles: `unreadable` betyr «filen finnes, men kunne ikke leses» (eksisterende
kommentar på `VaultPage.tsx:252–255`), `locked` betyr «bevisst nektet».

**Kritisk UI-regel:** i `locked`-tilstand skal panelet ikke tilby skrivefelt.
Det er nøyaktig feilen kommentaren på `VaultPage.tsx:274–280` beskriver — en boks
som ikke kunne leses ble presentert som tom og skrivbar. Ny tilstand må inn i
samme gren, ikke ved siden av.

Opt-in-dialogen skal si hva som skjer (innholdet lagres lesbart for alle med
tilgang til filen), at det gjelder denne boksen, og at det kan reverseres.
Bekreftelse ved å skrive boksnavnet — ikke en OK-knapp.

## 8. Migrering

Klartekst skrevet før denne pakken kan bare oppdages ved å lese `encrypted` per
entry. Regelen:

- Har en boks minst én entry med `encrypted: false` og mangler `protection`, skal
  den **vises** som `Plaintext on this device`.
- `protection` settes **ikke** automatisk. Brukeren får en «Seal this box»-handling
  (WP3). Auto-seal ville gjort en tidligere feil om til en beslutning.
- Ingen sletting, ingen omskriving ved bare å åpne boksen.

## 9. Åpne spørsmål

1. Skal `obfuscated` (Linux `basic_text`) regnes som beskyttet i telleren?
   *Anbefaling: nei — men heller ikke som klartekst. Egen tredje badge.*
2. Skal opt-in huskes per maskin eller per vault? `vault.json` følger filen, ikke
   maskinen. *Anbefaling: per boks i `vault.json`, med `plaintextOptInAt` som
   provenans — enklest, og valget er da synlig for den som leser filen.*
3. Skal en plaintext-boks kunne få nye *forslag* (proposal-flyten)?
   *Anbefaling: ja, uendret — forslaget er data, og godkjenning går gjennom
   samme skriveport som alt annet.*

## 10. Akseptkriterier

- I1–I5 er dekket av tester som feiler hvis fallback-grenen i `sealEntries()`
  gjeninnføres.
- Med `encryptionStatus() === "unavailable"` og ingen opt-in: skriving nektes, og
  UI viser `locked` uten skrivefelt.
- Med opt-in: skriving lykkes, boksen merkes, og re-seal fører den tilbake til
  `sealed` uten tap.
- Storage-noticet samsvarer med faktisk tilstand i alle tre `encryptionStatus()`
  -tilfeller, og lyver ikke når klartekst er valgt.
- Ingen endring i forslags-, bucket- eller agent-kode utover det additive feltet
  i `vault_read_box`.
