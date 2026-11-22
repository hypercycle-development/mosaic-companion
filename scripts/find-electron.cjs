#!/usr/bin/env node
// Diagnose which Electron binaries are available for launching the companion app.
//
// Paths are derived from this file's own location so the script works from any
// checkout, and the packaged build is discovered rather than hard-coded to one
// architecture.
//
// Architecture selection is deterministic (never "first match wins"):
//   1. a build whose target is exactly `darwin-<process.arch>`  -> RESOLVE ok (arch-match)
//   2. exactly one darwin-* build                               -> RESOLVE ok (only-build)
//   3. several builds, none matching process.arch               -> RESOLVE no-arch-match (exit 3)
//   4. no build at all                                          -> RESOLVE none         (exit 1)
//   5. one build holding 2+ executables                         -> RESOLVE ambiguous    (exit 2)
//
// The selection logic is exported as a pure function so it can be tested without
// building or launching the packaged app.

const fs = require('fs');
const path = require('path');

// scripts/ -> repository root
const ROOT = path.resolve(__dirname, '..');
// Isolated build output lives next to the repo (sibling of the repo root).
const ISO = path.resolve(ROOT, '..', 'mosaic-build-isolated');
const OUT = path.join(ISO, 'out');

const DEV_ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
const BUILD_PREFIX = 'mosaic-companion-';

// --- pure resolution -----------------------------------------------------
// builds: [{ name, target, dir, ... }] where target looks like "darwin-arm64".
// arch:   the architecture to prefer, normally process.arch.
// Returns one of:
//   { status: 'ok',           build, reason: 'arch-match' | 'only-build' }
//   { status: 'no-arch-match', arch, wanted, targets }
//   { status: 'none' }
function selectBuild(builds, arch) {
  const list = Array.isArray(builds) ? builds : [];
  if (list.length === 0) return { status: 'none' };

  const wanted = `darwin-${arch}`;
  const match = list.find((b) => b.target === wanted);
  if (match) return { status: 'ok', build: match, reason: 'arch-match' };

  if (list.length === 1) return { status: 'ok', build: list[0], reason: 'only-build' };

  return {
    status: 'no-arch-match',
    arch,
    wanted,
    targets: list.map((b) => b.target).sort(),
  };
}

// --- discovery -----------------------------------------------------------
// Directories look like: out/mosaic-companion-darwin-arm64/mosaic-companion.app
function listPackagedBuilds(outDir) {
  let entries;
  try {
    entries = fs.readdirSync(outDir, { withFileTypes: true });
  } catch (err) {
    return { builds: [], error: err.code || String(err) };
  }
  const builds = entries
    .filter((e) => e.isDirectory() && e.name.startsWith(BUILD_PREFIX))
    .map((e) => ({
      name: e.name,
      // e.g. "darwin-arm64" / "darwin-x64"
      target: e.name.slice(BUILD_PREFIX.length),
      dir: path.join(outDir, e.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { builds, error: null };
}

// macOS layout: <build>/<something>.app/Contents/MacOS/<executable>
function executablesInBuild(buildDir) {
  let apps;
  try {
    apps = fs.readdirSync(buildDir, { withFileTypes: true });
  } catch (err) {
    return [];
  }
  const execs = [];
  for (const app of apps) {
    if (!app.isDirectory() || !app.name.endsWith('.app')) continue;
    const macosDir = path.join(buildDir, app.name, 'Contents', 'MacOS');
    let names;
    try {
      names = fs.readdirSync(macosDir, { withFileTypes: true });
    } catch (err) {
      continue;
    }
    for (const n of names) {
      const full = path.join(macosDir, n.name);
      if (n.isFile()) execs.push(full);
    }
  }
  return execs.sort();
}

// --- cli -----------------------------------------------------------------
function report(label, p) {
  if (fs.existsSync(p)) {
    const st = fs.statSync(p);
    console.log(`OK   ${label}  ${p}  (${st.size} bytes)`);
    return true;
  }
  console.log(`MISS ${label}  ${p}`);
  return false;
}

function main() {
  const arch = process.arch;

  // --- development Electron ----------------------------------------------
  report('dev-electron', DEV_ELECTRON);

  // --- packaged builds --------------------------------------------------
  const { builds, error } = listPackagedBuilds(OUT);
  const candidates = [];

  if (error) {
    console.log(`MISS packaged       ${OUT}  (cannot read out/: ${error})`);
  } else if (builds.length === 0) {
    console.log(`MISS packaged       ${OUT}  (no ${BUILD_PREFIX}* directories)`);
  } else {
    for (const build of builds) {
      const execs = executablesInBuild(build.dir);
      if (execs.length === 0) {
        // A build directory with no .app/Contents/MacOS executable is not a
        // candidate. Report it as missing: printing OK for a directory would
        // claim an Electron was found when none is launchable.
        console.log(`MISS packaged       ${build.dir}  (no .app/Contents/MacOS executable)`);
        continue;
      }
      for (const exec of execs) {
        report('packaged', exec);
      }
      candidates.push({ ...build, execs });
    }
  }

  // --- resolution -------------------------------------------------------
  console.log('');
  console.log(`arch  process.arch=${arch}`);

  const selection = selectBuild(candidates, arch);

  if (selection.status === 'none') {
    console.log('RESOLVE none  (no packaged Electron executable found under out/)');
    process.exitCode = 1;
    return;
  }

  if (selection.status === 'no-arch-match') {
    console.log(`RESOLVE no-arch-match  (no build for ${selection.wanted}; refusing to pick the first one)`);
    console.log(`  available: ${selection.targets.join(', ')}`);
    console.log(`Build the matching target, e.g. \`npm run make:mac:${arch}\`, or keep only one build under out/.`);
    process.exitCode = 3;
    return;
  }

  const chosen = selection.build;
  if (chosen.execs.length > 1) {
    console.log(`RESOLVE ambiguous  (${chosen.execs.length} executables inside ${chosen.name}; refusing to pick one)`);
    for (const exec of chosen.execs) console.log(`  ${exec}`);
    console.log('Keep exactly one .app in the build directory.');
    process.exitCode = 2;
    return;
  }

  const why = selection.reason === 'arch-match'
    ? `matches process.arch=${arch}`
    : `only build available (process.arch=${arch})`;
  console.log(`RESOLVE ok  target=${chosen.target}  (${why})`);
  console.log(`ELECTRON=${chosen.execs[0]}`);
  process.exitCode = 0;
}

if (require.main === module) main();

module.exports = {
  selectBuild,
  listPackagedBuilds,
  executablesInBuild,
  BUILD_PREFIX,
};
