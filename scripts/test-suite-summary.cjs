#!/usr/bin/env node
/**
 * Runs each test:* script sequentially and writes a compact summary.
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
  const passed = (text.match(/\b(\d+) passed\b/g) || []).join(', ');
  // Only a NON-ZERO failed count is a failure. A bare /(\d+) failed/ also matches
  // the literal "0 failed", which made every green suite look red.
  const failMatch = /\b([1-9]\d*) failed\b/.exec(text);
  const code = res.status === null ? 'null' : res.status;
  if (code !== 0 || failMatch) failed += 1;
  out.push(
    [
      `===== ${name} :: exit=${code} :: ${ms}ms`,
      passed ? `summary: ${passed}` : 'summary: (none)',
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
