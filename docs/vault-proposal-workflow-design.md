# Vault Proposal & Approval Workflow — Design

> Status: **Godkjent 2026-11-20** (brukerbeslutninger §2 innarbeidet). Implementert og akseptert (WP1–WP5, se `docs/vault.md` § Proposal Queue).
> Forutsetning: WP1–WP3 (Bucket Bridge) ferdig og akseptert 2026-11-19. Dette er
> en egen arbeidspakke og deler ingen kodepath med Bucket Bridge — jf. scope-
> grensen i vault-bucket-bridge-design.md §1: Memory Curators generelle
> godkjenningsflyt er en separat arkitekturoppgave. Dette dokumentet er den
> oppgaven.

## 1. Formål

Agenter kan i dag bare **lese** Vault (`vault-tools.ts`: list_boxes / read_box,
håndhevet via `canAgentAccessBox`). Skriv skjer kun via UI. Memory Curator-
designet (prosjekt/memory-curator-design.md, funksjon 5 «Promote») krever en
port: *agent foreslår, bruker godkjenner* — kriteriene er varig + gjenbrukbar +
verifisert. Denne arbeidspakken bygger porten som et generelt system:

- Retning: **agent → forslag → bruker → Vault**. Ingen agent skriver direkte.
- Kjerneprinsipp: et forslag er **data, ikke handling**. Skriv skjer først når
  brukeren godkjenner, og da gjennom samme skrivebane UI bruker i dag
  (`saveBoxContent` → `sealEntries()` → `writeFileAtomic()`). Ingen ny
  lagringsform for innhold, ingen ny krypto.
- Mønsteret gjenbrukes fra addon-buckets: forslag forholdes til **nåværende
  tilstand**, «nei» **huskes** (hosten slutter å spørre), godkjenning er en
  upsert mot live tilstand. Én vesentlig forskjell: bucket-forslag kan
  beregnes (de er fakta om deklarasjoner); agent-forslag bærer **innhold
  agenten har forfattet**, og må derfor lagres til de er avgjort.

## 2. Godkjente beslutninger

| # | Tema | Beslutning |
|---|------|------------|
| 1 | Skriveport | Kun brukeren skriver; agent-kanal produserer aldri et skriv |
| 2 | Målboks | Forslag gjelder **eksisterende** boks — aldri opprett/slett/endre metadata |
| 3 | Forutsetning | Agenten må ha lesetilgang til boksen (`canAgentAccessBox`) for å foreslå |
| 4 | Lagring | `userData/vault-proposals.json`, samme JSON-mønster som vault.json, atomisk skrevet |
| 5 | Provenans | Ny `VaultEntrySource`-variant: `{ via: "proposal"; agentId; proposalId }` |
| 6 | Dedup ved forslag | Normalisert innhold + label mot boksens entries og mot egne pending forslag |
| 7 | Nei huskes | Avslått forslag huskes på `agentId + boxId + innholds-hash`; hosten foreslår ikke igjen |
| 8 | TTL | Pending forslag utløper etter **14 dager**; neie-hukommelse eldes ut etter **30 dager** |
| 9 | Trust boundary | Godkjenning/avslag kun via renderer-user-kanal (`isTrustedMainRenderer`) |
| 10 | Kvote | Maks **20** pending forslag per agent; maks **256 KB** per forslag |
| 11 | Avslått historikk | Avslåtte forslag vises i VaultPage-historikk med dato og status; gjenopprettes **aldri** automatisk som pending |
| 12 | Gjenoppretting | Brukeren kan bevisst gjenopprette/gjeninnsende et avslått forslag |
| 13 | Total grense | `vault-proposals.json` totalt **1 MB**. Når grensen nås: nye forslag avvises med tydelig feilmelding («proposal storage full — resolve existing proposals»). **Aldri** taus forkastelse av pending forslag for å gjøre plass; brukeren må avgjøre eller slette eksisterende forslag først |

## 3. Datamodell

~~~ts
interface VaultProposal {
  id: string;              // "prop-<ms>-<rand>"
  agentId: string;
  agentName?: string;      // øyebildsnavn for visning
  boxId: string;           // eksisterende boks
  label?: string;
  content: string;         // ferdig tekst — aldri rådata/struktur
  rationale?: string;      // hvorfor agenten foreslår den
  createdAt: string;       // ISO
  expiresAt: string;       // ISO — createdAt + 14 dager
  status: "pending" | "approved" | "rejected";
  decidedAt?: string;      // ISO
}
~~~

Fil: `vault-proposals.json` → `{ schemaVersion: 1, proposals: VaultProposal[] }`.
Ukjente felter og poster som ikke matcher skjemaet **forkastes ved les** —
samme prinsipp som grants i addon-state: en halvlesen post skal aldri være
grunnen til at noe skrives.

Provenans (additivt, valgfritt — legacy upåvirket):

~~~ts
| { via: "proposal"; agentId: string; proposalId: string }
~~~

## 4. Flyt

```
Agent (ToolRegistry, main)                    VaultPage (renderer, user)
  │                                              │
  │ vault.propose_entry(boxId, content, ...)     │ liste pending forslag
  ▼                                              ▼
proposals.ts — FASE A: valider (ingen skriv)   vault:list-proposals
  boks finnes + leselig (state "ok")           vault:decide-proposal
  kvote + størrelse + dedup                      │
  │                                              ├─ Godta → FASE C
  ▼                                              │    addEntry-path (atomisk,
FASE B: legg pending i vault-proposals.json      │    forseglet; boxAccess urørt)
  (atomisk skriv; agent får "proposed")          └─ Avslå → status rejected,
                                                      neie huskes
```

- **FASE A (validering):** boksen må eksistere og være leselig — et forslag inn
  i en `unreadable`-boks avvises (samme logikk som read_box: en agent skal
  aldri handle på en boks den ikke kan se innholdet i). Identisk pending fra
  samme agent gir «already proposed», ikke et nytt element.
- **FASE B (lagring):** forslaget lagres pending. Ingen boks røres.
- **FASE C (avgjørelse):** godkjent → eksisterende `addEntry`-bane i
  `vault/index.ts` (atomisk, forseglet, entry får `source.via = "proposal"`).
  Feil her rapporteres; forslaget forblir pending så brukeren kan prøve igjen.
  Avslått → rejected + neie-nøkkel.

## 5. Sikkerhet og trust boundary

- `propose_entry` er det eneste nye agent-utsatte kallet, og det kan aldri
  skrive. Den kjører i main via ToolRegistry med `ExecutionContext.agentId` —
  ingen ny renderer-IPC overflate for agenter.
- `vault:decide-proposal` og `vault:list-proposals` er renderer-user-only
  (`isTrustedMainRenderer`), aldri eksponert i addon-preload eller
  agent-verktøyliste. En agent kan aldri godkjenne sitt eget forslag.
- Forslagsinnhold vises i UI som **tekst**, aldri tolket som instruks — samme
  holdning som vault-tools sitt systemprompt.
- `boxAccess` røres aldri av forslag; forslag kan ikke endre boks-metadata.
- Kvote og TTL gjør køen ubrukelig som minne-DoS.

## 6. Ikke-mål (v1)

- Ingen auto-godkjenning, ingen batch-godkjenning.
- Ingen forslag om å opprette/slette bokser eller endre `boxAccess`.
- Ingen endring i Bucket Bridge; consolidate/link/prune forblir curator-scope.
- Ingen versjonering/diff av eksisterende entries (egen åpen tråd).

## 7. Filer berørt

| Fil | Endring |
|---|---|
| `electron/integrations/vault/proposals.ts` | ny — kø, validering, decide, TTL |
| `electron/integrations/vault/types.ts` | utvid `VaultEntrySource` med proposal-variant |
| `electron/main.ts` | IPC: `vault:list-proposals`, `vault:decide-proposal` |
| `electron/preload.ts` + `global.d.ts` | eksponering mot renderer |
| `electron/integrations/tools/modules/vault-tools.ts` | nytt verktøy `propose_entry` |
| `src/components/VaultPage.tsx` | Proposals-seksjon (pending, godta/avslå) |
| `tests/vault/proposals.test.ts` | ny — samme løperform som bucket-bridge.test.ts |
| `docs/vault.md` | seksjon om forslagskøen (WP5-stil) |

**Arbeidspakkerekkefølge (godkjent 2026-11-20):**

- **WP1 — Forslagslager:** `proposals.ts` (datamodell, validering, kvoter,
  TTL, neie-hukommelse, totalgrense) + `VaultEntrySource`-utvidelse i
  `types.ts`.
- **WP2 — Renderer-IPC:** `vault:list-proposals` / `vault:decide-proposal` i
  `main.ts`, eksponert kun for trusted renderer via preload.
- **WP3 — Agent-verktøy:** `vault.propose_entry` i `vault-tools.ts` — det
  eneste nye agent-utsatte kallet; kan aldri skrive.
- **WP4 — UI:** Proposals-seksjon i `VaultPage.tsx` (pending, godta/avslå,
  avslått historikk, gjenoppretting).
- **WP5 — Tester og dokumentasjon:** `proposals.test.ts` + seksjon i
  `docs/vault.md`.

## 8. Besluttede spørsmål (godkjent 2026-11-20)

1. TTL: 14 dager pending / 30 dager neie-hukommelse — **godkjent**.
2. Avslåtte forslag: **vises i VaultPage-historikk** med dato og status; aldri automatisk re-pending; bruker kan gjenopprette — **godkjent**.
3. Kvote: 20 pending/agent, 256 KB/forslag — **godkjent**. I tillegg totalgrense **1 MB** for vault-proposals.json (beslutning 13): full kø avviser nye forslag med eksplisitt feil, aldri taus forkastelse.
