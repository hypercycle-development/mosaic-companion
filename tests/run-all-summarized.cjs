#!/usr/bin/env node
/**
 * tests/run-all-summarized.cjs
 *
 * Runs each suite from package.json's `test` chain individually and prints ONLY
 * a one-line summary per suite. Rationale: the full chain prints ~66k chars and
 * the agent's terminal reader truncates to the first 8k, so the tail (summaries
 * and failures) is invisible. This runner inverts that: summaries first, full
 * logs on disk for post-mortem.
 *
 * Usage: node tests/run-all-summarized.cjs
 */
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const pkg = require(path.join(__dirname, "..", "package.json"));
const chain = pkg.scripts.test.split(" && ").map(s => s.replace(/^npm run /, ""));
const logDir = path.join(__dirname, "..", "dist", "test-logs");
fs.mkdirSync(logDir, { recursive: true });

const results = [];
let failedSuites = 0;

for (const suite of chain) {
  const started = Date.now();
  const r = spawnSync("npm", ["run", suite], {
    cwd: path.join(__dirname, ".."),
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  });
  const dur = ((Date.now() - started) / 1000).toFixed(1);
  const logFile = path.join(logDir, `${suite}.log`);
  fs.writeFileSync(logFile, (r.stdout || "") + (r.stderr || ""));

  const out = (r.stdout || "") + "\n" + (r.stderr || "");
  const totals = [...out.matchAll(/\{"total":(\d+),"passed":(\d+),"failed":(\d+),"ok":(true|false)\}/g)]
    .map(m => `${m[1]} total, ${m[2]} ok, ${m[3]} fail`);
  const passed = [...out.matchAll(/^(\d+) passed$/gm)].map(m => `${m[1]} passed`);
  const failedLines = [...out.matchAll(/^(\d+) failed/gm)].map(m => `${m[1]} FAILED`);
  const summary = [...totals, ...passed, ...failedLines].join(" · ") || "no summary line found";
  const ok = r.status === 0;
  if (!ok) failedSuites++;

  console.log(
    `${ok ? "PASS" : "FAIL"}  ${suite}  (${dur}s)  — ${summary}` +
    (ok ? "" : `  [log: ${logFile}]`)
  );
}

console.log(`\n${failedSuites === 0 ? "ALL SUITES GREEN" : `${failedSuites} SUITE(S) FAILED`} (${chain.length} suites)`);
process.exit(failedSuites === 0 ? 0 : 1);
