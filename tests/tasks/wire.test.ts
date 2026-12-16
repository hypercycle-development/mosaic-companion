/**
 * Task wire — integration glue checks (Etappe 1).
 *
 * Run with:
 *
 *   npm run test:tasks-wire
 *
 * Plain assertions, no test framework, same shape as tests/tasks/runner.test.ts.
 * wire.ts injects execute/deliver, so no Electron or network is needed — only
 * a temp-dir SQLite file (better-sqlite3 stays external, run under electron).
 */

import assert from "assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { startTaskRunner } from "../../electron/integrations/mosaicbot/src/main/tasks/wire";

let passed = 0;
let failed = 0;
async function check(
  name: string,
  fn: () => void | Promise<void>,
): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error: unknown) {
    failed += 1;
    console.error(`  FAIL ${name}`);
    console.error(
      `       ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}

// ── Fixture ───────────────────────────────────────────────────────────────────

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "task-wire-test-"));
let dbCounter = 0;

async function waitFor(
  cond: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function main(): Promise<void> {
  // =============================================================================

  console.log("\nWire — end-to-end glue");

  await check("W1: user task flows enqueue → execute → deliver → done", async () => {
    dbCounter += 1;
    const dbPath = path.join(TMP, `tasks-${dbCounter}.sqlite`);
    const executed: string[] = [];
    const delivered: Array<{ title: string; result: string }> = [];

    const wire = await startTaskRunner({
      dbPath,
      agentIds: ["main"],
      execute: async (task) => {
        executed.push(task.prompt);
        return `result:${task.title}`;
      },
      deliver: async (task, result) => {
        delivered.push({ title: task.title, result });
      },
    });

    try {
      const t = wire.queue.enqueue({
        agentId: "main",
        title: "w1",
        prompt: "do w1",
      });
      wire.runner.wake();

      await waitFor(() => wire.queue.get(t.id)?.status === "done");
      await waitFor(
        () => wire.queue.get(t.id)?.deliveredAt !== undefined,
      );

      assert.deepEqual(executed, ["do w1"]);
      assert.deepEqual(delivered, [{ title: "w1", result: "result:w1" }]);
      assert.equal(wire.queue.get(t.id)?.status, "done");
    } finally {
      await wire.stop();
    }
  });

  await check("W2: execute timeout becomes a transient retry (I6/I5)", async () => {
    dbCounter += 1;
    const dbPath = path.join(TMP, `tasks-${dbCounter}.sqlite`);

    const wire = await startTaskRunner({
      dbPath,
      agentIds: ["main"],
      taskTimeoutMs: 60,
      execute: () => new Promise<string | null>(() => {/* hangs */}),
      deliver: async () => {},
    });

    try {
      const t = wire.queue.enqueue({
        agentId: "main",
        title: "w2",
        prompt: "hang",
      });
      wire.runner.wake();

      // Timeout → LLMError("transient", "timeout") → scheduleRetry puts the
      // task back to queued with a future next_run_at (I5).
      await waitFor(() => {
        const task = wire.queue.get(t.id);
        return task?.status === "queued" && (task?.nextRunAt ?? 0) > Date.now();
      });

      const task = wire.queue.get(t.id);
      assert.equal(task?.attempts, 1);

      const runs = wire.queue.listRuns(t.id);
      assert.equal(runs.length, 1);
      assert.equal(runs[0].status, "timeout");
    } finally {
      await wire.stop();
    }
  });

  // =============================================================================

  console.log(`\nwire.test: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
  fs.rmSync(TMP, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
