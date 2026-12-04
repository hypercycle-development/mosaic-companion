/**
 * Turn handles — what resolves, what does not, and what a leaking caller costs.
 * Run with:
 *
 *   npx esbuild tests/grants/turns.test.ts --bundle --platform=node \
 *     --outfile=dist/turns.test.cjs && node dist/turns.test.cjs
 *
 * The sender binding and the expiry are the cases that matter: a handle that
 * resolved for a sender that did not open it would make attribution worthless,
 * and a handle that never expires makes a caller's leak permanent.
 */

import assert from "assert";
import {
  MAX_OPEN_TURNS_PER_SENDER,
  TURN_MAX_AGE_MS,
  closeTurn,
  closeTurnsForSender,
  openTurn,
  openTurnCount,
  resetTurnsForTest,
  resolveTurn,
} from "../../electron/turns";

let passed = 0;
function check(name: string, fn: () => void): void {
  try {
    resetTurnsForTest();
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    console.error(`       ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

const SENDER = 7;
const OTHER_SENDER = 8;

console.log("\nturn handles");

check("a turn resolves to the agent it was opened for", () => {
  const handle = openTurn("agent-1", SENDER);
  const turn = resolveTurn(handle, SENDER);
  assert.ok(turn);
  assert.strictEqual(turn!.agentId, "agent-1");
  assert.strictEqual(turn!.senderId, SENDER);
});

check("a handle resolves for nobody but the sender that opened it", () => {
  const handle = openTurn("agent-1", SENDER);
  assert.strictEqual(resolveTurn(handle, OTHER_SENDER), null);
  assert.ok(resolveTurn(handle, SENDER), "and still works for its own sender");
});

check("an unknown handle is null, whatever shape it arrives in", () => {
  openTurn("agent-1", SENDER);
  for (const value of ["t_nope", "", null, undefined, 42, {}, []]) {
    assert.strictEqual(resolveTurn(value, SENDER), null, `${JSON.stringify(value)} resolved`);
  }
});

check("a handle carries no agent id and no two are alike", () => {
  const first = openTurn("agent-1", SENDER);
  const second = openTurn("agent-1", SENDER);
  assert.notStrictEqual(first, second);
  assert.ok(!first.includes("agent-1"));
});

check("an expired turn stops resolving and is dropped", () => {
  const opened = 1_000_000;
  const handle = openTurn("agent-1", SENDER, opened);
  assert.ok(resolveTurn(handle, SENDER, opened + TURN_MAX_AGE_MS));
  assert.strictEqual(resolveTurn(handle, SENDER, opened + TURN_MAX_AGE_MS + 1), null);
  assert.strictEqual(openTurnCount(), 0, "the expired entry is deleted, not just refused");
});

check("close ends the turn, and only its own sender may close it", () => {
  const handle = openTurn("agent-1", SENDER);
  assert.strictEqual(closeTurn(handle, OTHER_SENDER), false);
  assert.ok(resolveTurn(handle, SENDER), "a failed close leaves the turn open");
  assert.strictEqual(closeTurn(handle, SENDER), true);
  assert.strictEqual(resolveTurn(handle, SENDER), null);
  assert.strictEqual(closeTurn(handle, SENDER), false, "closing twice is not an error");
});

check("a destroyed sender's turns go, and nobody else's do", () => {
  const mine = openTurn("agent-1", SENDER);
  const theirs = openTurn("agent-2", OTHER_SENDER);
  assert.strictEqual(closeTurnsForSender(SENDER), 1);
  assert.strictEqual(resolveTurn(mine, SENDER), null);
  assert.ok(resolveTurn(theirs, OTHER_SENDER));
});

check("a caller that never closes is bounded, and the newest survives", () => {
  const handles: string[] = [];
  for (let i = 0; i < MAX_OPEN_TURNS_PER_SENDER + 6; i += 1) {
    handles.push(openTurn(`agent-${i}`, SENDER, 1_000_000 + i));
  }
  assert.strictEqual(openTurnCount(), MAX_OPEN_TURNS_PER_SENDER);
  assert.strictEqual(resolveTurn(handles[0], SENDER, 1_000_100), null, "the oldest went");
  assert.ok(resolveTurn(handles[handles.length - 1], SENDER, 1_000_100), "the newest stayed");
});

check("the cap is per sender, not global", () => {
  for (let i = 0; i < MAX_OPEN_TURNS_PER_SENDER; i += 1) openTurn(`a-${i}`, SENDER, 1_000_000 + i);
  const theirs = openTurn("b-1", OTHER_SENDER, 1_000_500);
  assert.ok(resolveTurn(theirs, OTHER_SENDER, 1_000_600));
  assert.strictEqual(openTurnCount(), MAX_OPEN_TURNS_PER_SENDER + 1);
});

check("opening needs an agent id and a real sender id", () => {
  assert.throws(() => openTurn("", SENDER), TypeError);
  assert.throws(() => openTurn("   ", SENDER), TypeError);
  assert.throws(() => openTurn("agent-1", 1.5), TypeError);
  assert.throws(() => openTurn("agent-1", NaN), TypeError);
  assert.strictEqual(openTurnCount(), 0);
});

console.log(`\n${passed} checks passed`);
