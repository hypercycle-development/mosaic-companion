/**
 * The record of grant use. Run with:
 *
 *   npx esbuild tests/grants/usage-log.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/usage-log.test.cjs && node dist/usage-log.test.cjs
 *
 * Two properties carry this file. A line must contain the decision and nothing
 * about the file's contents, and a failure to write must never reach the caller
 * — a decision already made cannot be undone by its own bookkeeping.
 */

import assert from "assert";
import fs from "fs";
import { resetUserData } from "../stubs/electron";
import {
  MAX_LOG_BYTES,
  recordUse,
  resetUsageLogForTest,
  usageLogPath,
} from "../../electron/grants/usage-log";
import type { Holder } from "../../electron/grants";

let passed = 0;
function check(name: string, fn: () => void): void {
  try {
    resetUserData();
    resetUsageLogForTest();
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    console.error(`       ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

const agent: Holder = { type: "agent", id: "agent-1" };

function lines(): Record<string, unknown>[] {
  return fs
    .readFileSync(usageLogPath(), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

console.log("\ngrant use record");

check("an allowed decision is one line, with the grant and the turn", () => {
  recordUse(
    { holder: agent, verb: "read", target: "/Users/x/docs/a.md", grantId: "g_1", turnId: "t_1", outcome: "allowed" },
    Date.parse("2026-12-01T10:00:00.000Z"),
  );
  const [entry] = lines();
  assert.deepStrictEqual(entry, {
    at: "2026-12-01T10:00:00.000Z",
    holder: "agent:agent-1",
    verb: "read",
    target: "/Users/x/docs/a.md",
    outcome: "allowed",
    grant: "g_1",
    turn: "t_1",
  });
});

check("a refusal carries its reason and no grant", () => {
  recordUse({ holder: agent, verb: "read", target: "/Users/x/other", outcome: "refused", reason: "no grant" });
  const [entry] = lines();
  assert.strictEqual(entry.outcome, "refused");
  assert.strictEqual(entry.reason, "no grant");
  assert.ok(!("grant" in entry));
});

check("both sides of the decision land in one file, in order", () => {
  recordUse({ holder: agent, verb: "read", target: "/a", grantId: "g_1", outcome: "allowed" });
  recordUse({ holder: agent, verb: "read", target: "/b", outcome: "refused", reason: "over cap" });
  assert.deepStrictEqual(lines().map((l) => l.outcome), ["allowed", "refused"]);
});

check("the file is rotated rather than grown without bound", () => {
  const big = "x".repeat(4096);
  // Each line is a little over 4 KB, so this crosses the cap without writing
  // the cap's worth of distinct records.
  for (let i = 0; i < Math.ceil(MAX_LOG_BYTES / 4096) + 2; i += 1) {
    recordUse({ holder: agent, verb: "read", target: `/${big}/${i}`, grantId: "g_1", outcome: "allowed" });
  }
  assert.ok(fs.existsSync(`${usageLogPath()}.1`), "the previous file is kept once");
  assert.ok(fs.statSync(usageLogPath()).size < MAX_LOG_BYTES, "the live file is back under the cap");
});

check("a write that cannot happen does not reach the caller", () => {
  // A directory where the file should be: every append fails.
  fs.mkdirSync(usageLogPath(), { recursive: true });
  assert.doesNotThrow(() => {
    recordUse({ holder: agent, verb: "read", target: "/a", grantId: "g_1", outcome: "allowed" });
  });
  // And it latches off rather than logging a failure per decision.
  assert.doesNotThrow(() => {
    recordUse({ holder: agent, verb: "read", target: "/b", grantId: "g_1", outcome: "allowed" });
  });
});

check("a missing log directory is created", () => {
  fs.rmSync(usageLogPath(), { force: true });
  recordUse({ holder: agent, verb: "read", target: "/a", grantId: "g_1", outcome: "allowed" });
  assert.strictEqual(lines().length, 1);
});

// ── a holder cannot erase the record by being refused ───────────────────────

check("a flood of refusals writes one line and counts the rest", () => {
  // A refusal needs no grant, so anything that can call the mediator can make
  // log lines as fast as it can call. Unthrottled, an add-on could rotate the
  // file twice in under a minute and take the record of every holder's real
  // reads with it — erasing it through a channel that only ever said no.
  const now = 1_000_000;
  for (let i = 0; i < 500; i += 1) {
    recordUse({ holder: agent, verb: "read", target: `/x/${i}`, outcome: "refused" }, now + i);
  }
  assert.strictEqual(lines().length, 1, "one line for the burst, not five hundred");

  // The count travels to the next line that is written, so the number of
  // attempts survives even though the lines do not.
  recordUse({ holder: agent, verb: "read", target: "/x/later", outcome: "refused" }, now + 5000);
  const written = lines();
  assert.strictEqual(written.length, 2);
  assert.strictEqual(written[1].alsoRefused, 499);
});

check("the throttle is per holder, and never applies to an allowed use", () => {
  const now = 2_000_000;
  const other = { type: "addon" as const, id: "loops" };
  recordUse({ holder: agent, verb: "read", target: "/a", outcome: "refused" }, now);
  recordUse({ holder: other, verb: "read", target: "/a", outcome: "refused" }, now);
  assert.strictEqual(lines().length, 2, "one holder's flood does not silence another's first refusal");

  // Allowed uses are bounded by a real grant and are the half of the record
  // that matters most, so they are never held back.
  for (let i = 0; i < 20; i += 1) {
    recordUse({ holder: agent, verb: "read", target: `/b/${i}`, grantId: "g_1", outcome: "allowed" }, now);
  }
  assert.strictEqual(lines().length, 22);
});

console.log(`\n${passed} checks passed`);
