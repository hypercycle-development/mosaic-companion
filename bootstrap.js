// bootstrap.js — main-process launcher (package.json "main").
//
// WHY THIS FILE EXISTS
// The bundled main process captures app.getPath("userData") into module-level
// constants the moment it is require()d — ten of them: addon-state.json,
// vault.json, vault-content/, vault-proposals.json, app-settings.json,
// themes.json, update.log, agents_history/, input_history.csv, and the agent
// userData dir. Whatever path resolves at require() time is baked in for the
// life of the process. Running this launcher first means the redirect below is
// already in place before a single one of those constants is built.
//
// WHY IT LIVES AT THE REPO ROOT, NOT IN dist/
// dist/ is build output. A clean checkout starts with it empty (CI did, and
// shipping an asar whose dist/ artifact was missing is exactly what broke
// v0.1.10 — see the header comment of esbuild.config.mjs). A launcher kept
// inside dist/ would simply not exist on a fresh package. Root it is.
//
// WHY IT REQUIRES ./dist/main/main.js AND NOT ./main.js
// There is a stale 4.2 MB main.js sitting at the repo root. A bare
// require("./main.js") would silently load that dead copy instead of the real
// bundle. The path is spelled out.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { app } = require("electron");

// Fixed, versioned location — deliberately outside Desktop and outside
// Electron's per-app default, so neither a moved checkout nor a renamed app
// can relocate the profile. Bump SCHEMA_VERSION only on an incompatible
// on-disk format change, never per release: a per-release path would hand
// every update an empty profile.
const SCHEMA_VERSION = "v1";

function resolveUserDataDir() {
  const home = os.homedir();
  switch (process.platform) {
    case "darwin":
      return path.join(home, "Library", "Application Support", "Mosaic", "Companion", SCHEMA_VERSION);
    case "win32":
      return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Mosaic", "Companion", SCHEMA_VERSION);
    default:
      return path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "Mosaic", "Companion", SCHEMA_VERSION);
  }
}

const override = process.env.MOSAIC_PROFILE_ROOT;
// E2E tests launch with MOSAIC_USER_DATA_DIR (contract documented in
// electron/main.ts:228 and consumed by agents.ts). Honor an inherited value
// verbatim; MOSAIC_PROFILE_ROOT remains the user-controlled override and
// keeps its /v1 suffix.
const inherited = process.env.MOSAIC_USER_DATA_DIR;
const userDataDir = override
  ? path.join(path.resolve(override), SCHEMA_VERSION)
  : inherited
    ? path.resolve(inherited)
    : resolveUserDataDir();

// app.setPath throws if the target does not exist, so create it first.
fs.mkdirSync(userDataDir, { recursive: true });

// Deliberately unconditional: an inherited MOSAIC_USER_DATA_DIR must not be
// able to drift the profile back to the old location. We set it ourselves so
// that the one consumer that reads the env var directly (agents.ts:
// process.env.MOSAIC_USER_DATA_DIR || app.getPath("userData")) and the block
// in main.ts agree on the same directory.
process.env.MOSAIC_USER_DATA_DIR = userDataDir;
app.setPath("userData", userDataDir);
// Chromium keeps its own store (Cookies, Cache, Local Storage, Session Storage,
// IndexedDB, Preferences) under sessionData, which app.setPath("userData") does
// not move on its own. Pin it to the same directory so the whole profile is
// one tree and two instances never share a cookie jar or a SingletonLock.
app.setPath("sessionData", userDataDir);

// Only now — after the path is final — let the bundle execute.
require("./dist/main/main.js");
