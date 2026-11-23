// Compact test runner: runs each suite, prints one line per suite.
// Usage: node scripts/compact-test-runner.cjs
const { spawnSync } = require("child_process");
const path = require("path");
const pkg = require(path.join(__dirname, "..", "package.json"));

const suites = Object.keys(pkg.scripts).filter((s) => s.startsWith("test:"));

let failed = 0;
for (const suite of suites) {
  const r = spawnSync("npm", ["run", suite], {
    encoding: "utf8",
    cwd: path.join(__dirname, ".."),
    timeout: 180000,
  });
  const out = ((r.stdout || "") + (r.stderr || "")).trim();
  const tail = out.split("\n").slice(-3).join(" | ");
  const status = r.status === 0 ? "PASS" : "FAIL";
  if (r.status !== 0) failed++;
  console.log(`${status} ${suite} (exit ${r.status}) :: ${tail.slice(-220)}`);
}
console.log(failed === 0 ? "ALL SUITES PASSED" : `${failed} SUITE(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
