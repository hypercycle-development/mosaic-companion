#!/usr/bin/env node
// Tests for the Electron build resolver in scripts/find-electron.cjs.
//
// Two layers, no app build and no Electron launch:
//   * pure cases    - selectBuild() over synthetic build lists with an injected arch
//   * fixture cases - a throwaway out/ tree in the OS temp dir, read with the real
//                     listPackagedBuilds()/executablesInBuild() helpers
//
// Run: node scripts/find-electron.test.cjs

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { selectBuild, listPackagedBuilds, executablesInBuild } = require('./find-electron.cjs');

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`FAIL ${name}`);
    console.log(`     ${err.message}`);
  }
}

const build = (target) => ({ name: `mosaic-companion-${target}`, target, dir: `/virtual/${target}` });

// --- pure resolver cases -------------------------------------------------
test('only darwin-x64 is selected', () => {
  const r = selectBuild([build('darwin-x64')], 'x64');
  assert.equal(r.status, 'ok');
  assert.equal(r.build.target, 'darwin-x64');
});

test('only darwin-arm64 is selected as fallback', () => {
  const r = selectBuild([build('darwin-arm64')], 'x64');
  assert.equal(r.status, 'ok');
  assert.equal(r.reason, 'only-build');
  assert.equal(r.build.target, 'darwin-arm64');
});

test('darwin-x64 beats darwin-arm64 when process.arch is x64', () => {
  const r = selectBuild([build('darwin-arm64'), build('darwin-x64')], 'x64');
  assert.equal(r.status, 'ok');
  assert.equal(r.reason, 'arch-match');
  assert.equal(r.build.target, 'darwin-x64');
});

test('darwin-arm64 beats darwin-x64 when process.arch is arm64', () => {
  const r = selectBuild([build('darwin-x64'), build('darwin-arm64')], 'arm64');
  assert.equal(r.status, 'ok');
  assert.equal(r.reason, 'arch-match');
  assert.equal(r.build.target, 'darwin-arm64');
});

test('several builds with no arch match fails instead of picking the first', () => {
  const r = selectBuild([build('darwin-x64'), build('darwin-arm64')], 'ia32');
  assert.equal(r.status, 'no-arch-match');
  assert.equal(r.wanted, 'darwin-ia32');
  assert.deepEqual(r.targets, ['darwin-arm64', 'darwin-x64']);
  assert.equal(r.build, undefined);
});

test('no builds fails clearly', () => {
  const r = selectBuild([], 'arm64');
  assert.equal(r.status, 'none');
});

// --- fixture cases (real fs, temp dir) -----------------------------------
const roots = [];
function makeOut(layout) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mosaic-find-electron-'));
  roots.push(root);
  const out = path.join(root, 'out');
  fs.mkdirSync(out, { recursive: true });
  for (const [target, execName] of Object.entries(layout)) {
    const macos = path.join(out, `mosaic-companion-${target}`, 'Mosaic Companion.app', 'Contents', 'MacOS');
    fs.mkdirSync(macos, { recursive: true });
    fs.writeFileSync(path.join(macos, execName), '');
  }
  return out;
}

// Mirrors main(): discover build dirs, keep the ones holding an executable, resolve.
function resolveFrom(out, arch) {
  const { builds, error } = listPackagedBuilds(out);
  const candidates = builds
    .map((b) => ({ ...b, execs: executablesInBuild(b.dir) }))
    .filter((b) => b.execs.length > 0);
  return { error, selection: selectBuild(candidates, arch) };
}

test('fixture: single darwin-x64 directory resolves with its executable', () => {
  const out = makeOut({ 'darwin-x64': 'Mosaic Companion' });
  const { error, selection } = resolveFrom(out, 'x64');
  assert.equal(error, null);
  assert.equal(selection.status, 'ok');
  assert.equal(selection.build.target, 'darwin-x64');
  assert.equal(selection.build.execs.length, 1);
  assert.ok(selection.build.execs[0].endsWith(path.join('MacOS', 'Mosaic Companion')));
});

test('fixture: dual-arch tree picks arm64 for arm64', () => {
  const out = makeOut({ 'darwin-x64': 'a', 'darwin-arm64': 'b' });
  const { selection } = resolveFrom(out, 'arm64');
  assert.equal(selection.status, 'ok');
  assert.equal(selection.build.target, 'darwin-arm64');
  assert.ok(selection.build.execs[0].endsWith(path.join('MacOS', 'b')));
});

test('fixture: dual-arch tree picks x64 for x64', () => {
  const out = makeOut({ 'darwin-x64': 'a', 'darwin-arm64': 'b' });
  const { selection } = resolveFrom(out, 'x64');
  assert.equal(selection.status, 'ok');
  assert.equal(selection.build.target, 'darwin-x64');
  assert.ok(selection.build.execs[0].endsWith(path.join('MacOS', 'a')));
});

test('fixture: dual-arch tree with an unmatched arch refuses to choose', () => {
  const out = makeOut({ 'darwin-x64': 'a', 'darwin-arm64': 'b' });
  const { selection } = resolveFrom(out, 'ia32');
  assert.equal(selection.status, 'no-arch-match');
  assert.deepEqual(selection.targets, ['darwin-arm64', 'darwin-x64']);
});

test('fixture: empty out/ resolves to none', () => {
  const out = makeOut({});
  const { error, selection } = resolveFrom(out, 'x64');
  assert.equal(error, null);
  assert.equal(selection.status, 'none');
});

test('fixture: missing out/ reports ENOENT and resolves to none', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mosaic-find-electron-'));
  roots.push(root);
  const { error, selection } = resolveFrom(path.join(root, 'out'), 'x64');
  assert.equal(error, 'ENOENT');
  assert.equal(selection.status, 'none');
});

test('fixture: build directory without .app is not a candidate', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mosaic-find-electron-'));
  roots.push(root);
  const out = path.join(root, 'out');
  fs.mkdirSync(path.join(out, 'mosaic-companion-darwin-x64'), { recursive: true });
  const { selection } = resolveFrom(out, 'x64');
  assert.equal(selection.status, 'none');
});

// --- cleanup + summary ---------------------------------------------------
for (const root of roots) fs.rmSync(root, { recursive: true, force: true });

const total = results.length;
const failed = results.filter((r) => !r.ok).length;
const summary = { total, passed: total - failed, failed, ok: failed === 0 && total > 0 };
console.log('');
console.log(JSON.stringify(summary));
process.exitCode = summary.ok ? 0 : 1;
