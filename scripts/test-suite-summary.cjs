#!/usr/bin/env node
/**
 * RUNNER - runs the test chain and summarises it.
 *
 * Responsibility split against scripts/test-summary.cjs:
 *   - this file EXECUTES every `test:*` script (including `test:e2e`) and
 *     summarises exit codes; it never reads a report file.
 *   - scripts/test-summary.cjs does the opposite: it runs nothing, it only
 *     reads and validates an already produced JSON test report.
 *
 * Only exit codes and the last lines of each suite are kept, so the
 * output stays readable in restricted terminals.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const cwd = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));

const suites = Object.keys(pkg.scripts || {})
  .filter((k) => k.startsWith('test:') && k !== 'test')
  .sort();

// Every suite prints its verdict in its own dialect, so the old single
// /(\d+) passed/ left the JSON, "assertion(s)" and bare-PASS suites at "(none)".
const JSON_SUMMARY = /\{"total":\s*(\d+),\s*"passed":\s*(\d+),\s*"failed":\s*(\d+)/;
const COUNT_SHAPES = [
  [/\b(\d+) assertion group\(s\) passed\b/, (n) => `${n} assertion groups passed`],
  [/\b(\d+) assertion\(s\) passed\b/, (n) => `${n} assertions passed`],
  [/\b(\d+) fixture cases passed\b/, (n) => `${n} fixture cases passed`],
  [/\b(\d+) passed\b/, (n) => `${n} passed`],
];
// Only a NON-ZERO failed count is a failure: a bare /(\d+) failed/ also matches
// the literal "0 failed", which once made every green suite look red.
const FAIL_SHAPES = [
  /\b([1-9]\d*) failed\b/,
  /\{"total":\s*\d+,\s*"passed":\s*\d+,\s*"failed":\s*([1-9]\d*)/,
  /^\s*FAIL\b/m,
];

function summarise(text) {
  const labels = [];
  const json = JSON_SUMMARY.exec(text);
  if (json) labels.push(`${json[2]}/${json[1]} passed`);
  for (const [re, fmt] of COUNT_SHAPES) {
    const m = re.exec(text);
    if (!m) continue;
    const label = fmt(m[1]);
    if (!labels.includes(label)) labels.push(label);
  }
  if (labels.length === 0) {
    const passLines = (text.match(/^\s*PASS\b.*$/gm) || []).length;
    if (passLines > 0) labels.push(`${passLines} PASS line(s), no count`);
  }
  return labels.length > 0 ? labels.join(', ') : '(none)';
}

const out = [];
let failed = 0;

for (const name of suites) {
  const started = Date.now();
  const res = spawnSync('npm', ['run', '--silent', name], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CI: '1' },
  });
  const ms = Date.now() - started;
  const text = `${res.stdout || ''}${res.stderr || ''}`;
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  const tail = lines.slice(-25);
  const summary = summarise(text);
  const failedText = FAIL_SHAPES.some((re) => re.test(text));
  const code = res.status === null ? 'null' : res.status;
  if (code !== 0 || failedText) failed += 1;
  out.push(
    [
      `===== ${name} :: exit=${code} :: ${ms}ms`,
      `summary: ${summary}`,
      ...tail.map((l) => `  | ${l}`),
      '',
    ].join('\n'),
  );
}

const header = `suites=${suites.length} failed=${failed}\n\n`;
fs.writeFileSync(path.join(cwd, 'dist', 'test-summary.txt'), header + out.join('\n'));
process.stdout.write(header);
process.stdout.write(`written: dist/test-summary.txt\n`);
process.exit(failed === 0 ? 0 : 1);
