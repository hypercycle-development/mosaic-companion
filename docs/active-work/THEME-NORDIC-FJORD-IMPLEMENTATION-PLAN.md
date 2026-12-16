# Implementasjonsplan — «Nordic Fjord»-tema

**Status:** IMPLEMENTERT ✅ (typecheck + build verifisert, alle 20 tokens manuelt kontrollert)
**Autor:** ASI1 — utarbeidet fra godkjent forslag
**Dato:** implementert 2026-12-11
**Estimert innsats:** ~30–45 min inkl. manuell verifisering

**Kilde:** `docs/active-work/THEME-NORDIC-FJORD-PROPOSAL.md` (godkjent forslag)

---

## Bakgrunn

Appen har fire temaer definert i `shared/theme-tokens.ts` (single source of
truth for både renderer og main-prosess). Denne planen legger til et femte,
mørkt tema «Nordic Fjord» iht. det godkjente forslaget. Omfang: én kildefil,
~30 linjer, pluss statusoppdatering av forslagsdokumentet.

Fakta implementøren trenger (verifisert i kodebasen):

- `shared/theme-tokens.ts` eksporterer `ThemeKey` (union, ca. linje 14) og
  `DEFAULT_THEMES` (array med 4 temaer, i rekkefølge: dark, light, blue,
  solarized).
- Temavelgeren i `SettingsPage.tsx` renderer fra `themes` via `useTheme()` —
  det nye temaet dukker automatisk opp i UI.
- `src/themes.ts` re-eksporterer tokenene under gamle navn;
  `electron/addons/theme.ts` pusher `theme:changed` til addon-webviews fra
  samme kilde. Ingen av disse filene skal røres.
- Persistens går via eksisterende `browser_theme_key` i localStorage — ingen
  migrering.
- Repoet har ingen enhetstester for temaer (verifisert: ingen
  `*theme*.test.*`-filer). Verifisering er derfor typecheck + build + manuell
  UI-sjekk.

---

## Globale begrensninger

1. **Kun `shared/theme-tokens.ts` redigeres** — med ett unntak: statuslinjen
   i `docs/active-work/THEME-NORDIC-FJORD-PROPOSAL.md` (oppgave 5).
2. Eksisterende temaer (dark, light, blue, solarized) røres ikke. Ingen
   omorganisering — nytt tema legges sist i `DEFAULT_THEMES`
   (`findThemeTokens` fallback er `DEFAULT_THEMES[0]`, dvs. dark, og skal
   ikke endres).
3. Palettverdiene i oppgave 2 er autoritative — kopier ordrett.
4. Ingen nye avhengigheter, ingen nye filer, ingen API-endringer.
5. Følg filens eksisterende stil (2-melloms innrykk, trailing kommaer).

---

## Gjennomgangsfokus (review-sjekkliste)

- [ ] `ThemeKey`-unionen inneholder `"nordic"` som femte og siste medlem.
- [ ] Nytt `ThemeTokens`-objekt er siste element i `DEFAULT_THEMES`.
- [ ] Alle 20 fargenøkler er til stede med eksakte verdier (sjekkliste i
  oppgave 2). **VIKTIG:** `colors` er typet `Record<string, string>` —
  typecheck fanger IKKE manglende nøkler. Sjekk listen manuelt.
- [ ] `git diff --stat` viser kun `shared/theme-tokens.ts` (+ statuslinjen i
  forslagsdokumentet + selve planfilen).
- [ ] `npm run typecheck` og `npm run build` passerer.

---

## Oppgaver

### Oppgave 1: Utvid `ThemeKey`-unionen

I `shared/theme-tokens.ts`, ca. linje 14:

- [ ] Erstatt:

  ```ts
  export type ThemeKey = "light" | "dark" | "blue" | "solarized";
  ```

  med:

  ```ts
  export type ThemeKey = "light" | "dark" | "blue" | "solarized" | "nordic";
  ```

- [ ] Kjør `npm run typecheck` fra repo-roten — skal passere.

### Oppgave 2: Legg inn «Nordic Fjord» i `DEFAULT_THEMES`

- [ ] Lim inn følgende objekt som **siste element** i `DEFAULT_THEMES` —
  etter `solarized`-oppføringens avsluttende `},` og før den avsluttende
  `];`:

  ```ts
  {
    key: "nordic" as ThemeKey,
    name: "Nordic Fjord",
    description: "Muted arctic blues with frost accents.",
    colors: {
      background: "#2e3440",              // polar night base
      surface: "#3b4252",
      surfaceAlt: "#434c5e",
      overlay: "rgba(46, 52, 64, 0.78)",
      border: "#4c566a",
      borderMuted: "#434c5e",
      text: "#eceff4",                    // snow storm
      textMuted: "#a9b3c4",
      primary: "#88c0d0",                 // frost blue
      primaryStrong: "#5e81ac",
      accent: "#b48ead",                  // aurora purple
      accentSoft: "rgba(180, 142, 173, 0.2)",
      muted: "#6d7887",
      success: "#a3be8c",                 // aurora green
      warning: "#ebcb8b",                 // aurora yellow
      danger: "#bf616a",                  // aurora red
      highlight: "rgba(136, 192, 208, 0.14)",
      selection: "rgba(136, 192, 208, 0.28)",
      code: "#d8dee9",
      shadow: "rgba(0, 0, 0, 0.4)",
    },
  },
  ```

- [ ] Sjekkliste — alle 20 nøkler med eksakt verdi:

  | Nøkkel | Verdi |
  |---|---|
  | background | `#2e3440` |
  | surface | `#3b4252` |
  | surfaceAlt | `#434c5e` |
  | overlay | `rgba(46, 52, 64, 0.78)` |
  | border | `#4c566a` |
  | borderMuted | `#434c5e` |
  | text | `#eceff4` |
  | textMuted | `#a9b3c4` |
  | primary | `#88c0d0` |
  | primaryStrong | `#5e81ac` |
  | accent | `#b48ead` |
  | accentSoft | `rgba(180, 142, 173, 0.2)` |
  | muted | `#6d7887` |
  | success | `#a3be8c` |
  | warning | `#ebcb8b` |
  | danger | `#bf616a` |
  | highlight | `rgba(136, 192, 208, 0.14)` |
  | selection | `rgba(136, 192, 208, 0.28)` |
  | code | `#d8dee9` |
  | shadow | `rgba(0, 0, 0, 0.4)` |

- [ ] Kjør `npm run typecheck` — skal passere.

### Oppgave 3: Full build

- [ ] Kjør `npm run build` (tsc + vite build) — skal passere uten feil.

### Oppgave 4: Manuell verifisering

- [ ] Start appen (`npm start`, Electron via electron-forge).
- [ ] Settings → temavelgeren lister «Nordic Fjord» → velg det.
- [ ] Verifiser hoved-UI: mørk arktisk bunn (#2e3440), lys snøhvit tekst
  (#eceff4), frost-blå primærfarge (#88c0d0), synlige borders.
- [ ] Åpne en addon-webview → verifiser at temaet følger via `theme:changed`.
- [ ] Last appen på nytt → temaet persisterer via localStorage
  (`browser_theme_key`).

### Oppgave 5: Oppdater forslagsstatus

- [ ] I `docs/active-work/THEME-NORDIC-FJORD-PROPOSAL.md`, erstatt
  statuslinjen:

  ```
  **Status:** FORSLAG — venter på brukergodkjenning. Ingen kode er endret ennå.
  ```

  med:

  ```
  **Status:** IMPLEMENTERT — <dato>. Se THEME-NORDIC-FJORD-IMPLEMENTATION-PLAN.md.
  ```

---

## Fullføringskriterier

- Alle avkrysningsruter over er haket av.
- `git diff --stat` viser kun `shared/theme-tokens.ts`, statuslinjen i
  forslagsdokumentet og selve planfilen.
- Typecheck og build passerer; manuell verifisering gjennomført.

## Tilbakerulling

Ved feil: `git checkout -- shared/theme-tokens.ts` og gjenopprett statuslinjen
i forslagsdokumentet. Ingen andre filer er berørt.
