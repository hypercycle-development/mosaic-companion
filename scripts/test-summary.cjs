#!/usr/bin/env node
// READER - summarises a test run from its already produced JSON reporter output.
// It runs no tests itself. To execute the test chain and get a summary of that
// run, use scripts/test-suite-summary.cjs instead; that one runs the suites,
// this one only reads and validates a report someone else produced.
//
// Usage: node scripts/test-summary.cjs [results.json]   (default: test-results.json)
//
// The file must be produced by a JSON-capable reporter, e.g.
//   npx playwright test --reporter=json > test-results.json
//   node --test --test-reporter=json > test-results.json
//
// Both shapes are understood:
//   Playwright / Jest: { numTotalTests, numPassedTests, numFailedTests }
//   node --test:       { stats: { tests, passes, fails } }
//
// Exits 1 when a test failed, when the file is missing or unparseable, and when
// the run contains no tests at all: an empty results file must never look green.

const fs = require('fs');
const os = require('os');
const path = require('path');

const inPath = process.argv[2] || 'test-results.json';

if (!fs.existsSync(inPath)) {
  console.error(`Missing ${inPath}`);
  console.error(`Produce it first, e.g. \`node --test --test-reporter=json > ${inPath}\``);
  process.exit(1);
}

const raw = fs.readFileSync(inPath, 'utf8');
fs.writeFileSync(path.join(os.tmpdir(), 'mosaic-test-full.log'), raw);

let data;
try {
  data = JSON.parse(raw);
} catch (err) {
  console.error(`Invalid JSON in ${inPath}: ${err.message}`);
  process.exit(1);
}

// `??` rather than `||` so an explicit 0 in one shape is not silently replaced
// by a fallback from the other.
const stats = (data && data.stats) || {};
const numTotal = data.numTotalTests ?? stats.tests ?? 0;
const numPassed = data.numPassedTests ?? stats.passes ?? 0;
const numFailed = data.numFailedTests ?? stats.fails ?? 0;

const ok = numFailed === 0 && numTotal > 0;

console.log(JSON.stringify({ total: numTotal, passed: numPassed, failed: numFailed, ok }, null, 2));

if (numTotal === 0) {
  console.error(`No tests found in ${inPath} - treating an empty run as a failure.`);
}

// Derived from `ok` so the printed verdict and the exit code cannot disagree.
process.exitCode = ok ? 0 : 1;
