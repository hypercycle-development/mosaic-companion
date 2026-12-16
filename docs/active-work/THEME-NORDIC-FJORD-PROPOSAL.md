# Temaforslag — «Nordic Fjord»

**Status:** FORSLAG — venter på brukergodkjenning. Ingen kode er endret ennå.

## Bakgrunn

Appen har fire temaer i dag: Obsidian Dark, Daylight, Ice Blue og Solar Wind.
Tre av dem er lyse; det finnes bare ett mørkt tema. Forslaget legger til et
andre mørkt tema med dempet, arktisk karakter (Nord-inspirert) — et bevisst
annet uttrykk enn Obsidian Darks høye kontrast og elektriske aksenter.

## Omfang — én fil, ~30 linjer

Alt livet i et tema ligger i `shared/theme-tokens.ts` (single source of truth
for både renderer og main-prosess). Et nytt tema krever derfor:

1. Utvide `ThemeKey`-unionen med `"nordic"`.
2. Legge inn ett nytt `ThemeTokens`-objekt i `DEFAULT_THEMES` med alle 20
   fargenøklene (skjemaet under er komplett mot eksisterende temaer).

**Ingenting annet rører vi:**

- Temavelgeren i `SettingsPage.tsx` renderer fra `themes`-arrayet fra
  `useTheme()` — det nye temaet dukker automatisk opp i listen.
- `src/themes.ts` re-eksporterer allerede alt under gamle navn — ingen endring.
- `electron/addons/theme.ts` pusher `theme:changed` til addon-webviews fra de
  samme tokenene — addon-tema følger automatisk med.
- Persistens går via eksisterende `browser_theme_key` i localStorage — ingen
  migrering.

## Palett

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

Kontrastnotat: `text` (#eceff4) på `background` (#2e3440) gir svært høy
kontrast; `textMuted` (#a9b3c4) ligger på samme kontrastnivå som Obsidian
Darks (#94a3b8 på #0b1220). Aurora-fargene (success/warning/danger) er de
standardiserte Nord-tonene, alle lesbare på mørk bunn.

## Verifiseringsplan (etter godkjenning)

1. `npm run build` — typecheck passerer (ThemeKey-union oppdatert).
2. Start appen → Settings → temavelger viser «Nordic Fjord» → velg det og
   verifiser hoved-UI (bakgrunn, tekst, knapper, borders).
3. Åpne en addon-webview og verifiser at tokenene kommer gjennom via
   `theme:changed`.
4. Last appen på nytt — temaet skal persistere via localStorage.

## Estimat

Én fil, ~30 linjer, ingen arkitekturmessige berøringspunkter. Lav risiko.
