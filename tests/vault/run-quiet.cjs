// Quiet runner: buffers console output from the bundled vault tests and
// prints only the meaningful lines (results + summary), dropping the
// expected [Vault] fallback noise and stack frames so the tail is readable.
const lines = [];
const origLog = console.log;
const origErr = console.error;
const origWarn = console.warn;

function capture(args) {
  const s = args
    .map((a) => (typeof a === 'string' ? a : String(a)))
    .join(' ');
  for (const l of s.split('\n')) lines.push(l);
}

console.log = (...a) => capture(a);
console.error = (...a) => capture(a);
console.warn = (...a) => capture(a);

process.on('exit', (code) => {
  const keep = lines.filter((l) => {
    const t = l.trim();
    if (!t) return false;
    if (t.startsWith('[Vault]')) return false;
    if (t.startsWith('at ')) return false;
    if (t.startsWith('> ')) return false;
    return true;
  });
  origLog(keep.join('\n'));
  origLog(`[runner exit code: ${code}]`);
});

require('../../dist/vault.test.cjs');
