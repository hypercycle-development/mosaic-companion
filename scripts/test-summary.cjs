// Ad-hoc: run the full test suite and report a compact summary + tail.
// Usage: node scripts/test-summary.cjs
const { spawnSync } = require('child_process')
const fs = require('fs')

const r = spawnSync('npm run test', {
  shell: true,
  encoding: 'utf8',
  maxBuffer: 256 * 1024 * 1024,
})

const all = (r.stdout || '') + (r.stderr || '')
fs.writeFileSync('/tmp/mosaic-test-full.log', all)

const lines = all.split('\n')
const passLines = lines.filter((l) => /^\s*\d+ passed/.test(l))
const failLines = lines.filter(
  (l) => /^\s*(not ok|fail|FAIL)/.test(l) || /AssertionError|Error:/.test(l),
)
const tail = lines.slice(-25)

console.log(
  JSON.stringify(
    {
      exitCode: r.status,
      signal: r.signal,
      bytes: all.length,
      passedPerSuite: passLines,
      totalPassed: passLines.reduce((n, l) => n + parseInt(l, 10), 0),
      failCount: failLines.length,
      failLines: failLines.slice(0, 15),
      tail,
    },
    null,
    1,
  ),
)
