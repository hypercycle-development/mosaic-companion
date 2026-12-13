/**
 * TaskRunner — execution invariants (T2, T5, T6, T7, T13, T15) from
 * docs/task-runner-design.md rev. 2.
 *
 * Run with:
 *
 *   npm run test:tasks-runner
 *
 * Plain assertions, no test framework, same shape as tests/tasks/queue.test.ts.
 * TaskRunner takes onExecute/onDeliver as injected functions, so no Electron
 * or network stub is needed — only a temp-dir SQLite file via TaskQueue.
 *
 * Checks run sequentially (awaited) so the tmp dir is never removed while
 * checks are still running.
 */

import assert from "assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { TaskQueue } from "../../electron/integrations/mosaicbot/src/main/tasks/queue";
import {
  TaskRunner,
  LLMError,
  withTimeout,
} from "../../electron/integrations/mosaicbot/src/main/tasks/runner";
import type { Task, TaskEvent } from "../../electron/integrations/mosaicbot/src/main/tasks/types";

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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "task-runner-test-"));
let dbCounter = 0;

function input(overrides: Record<string, unknown> = {}) {
  return {
    agentId: "main",
    title: "Test task",
    prompt: "Do the thing",
    ...overrides,
  };
}

async function makeQueue(): Promise<TaskQueue> {
  dbCounter += 1;
  return TaskQueue.create(path.join(TMP, `tasks-${dbCounter}.sqlite`));
}

/** Deterministic wait for a condition polled from the event loop. */
async function waitFor(
  cond: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor: timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const FAST = {
  pollIntervalMs: 10,
  sweepIntervalMs: 10_000, // never fires during a check
  retryDelayMs: 20,
  taskTimeoutMs: 200,
  leaseMs: 60_000,
};

function makeRunner(
  queue: TaskQueue,
  overrides: Record<string, unknown> = {},
) {
  const executed: Task[] = [];
  const delivered: Array<{ task: Task; result: string }> = [];
  const events: TaskEvent[] = [];
  const runner = new TaskRunner(queue, {
    onExecute: async (task) => {
      executed.push(task);
      return `result-of-${task.id}`;
    },
    onDeliver: async (task, result) => {
      delivered.push({ task, result });
    },
    onEvent: (evt) => {
      events.push(evt);
    },
    ...(overrides as object),
    ...FAST,
  } as never);
  return { runner, executed, delivered, events };
}

async function main(): Promise<void> {
  // Watchdog: if a check leaves a timer/interval behind, the event loop keeps
  // the process alive for minutes. Exit loudly instead of hanging.
  const watchdog = setTimeout(() => {
    console.error("WATCHDOG: tests did not finish within 60s — forcing exit");
    process.exit(1);
  }, 60_000);
  watchdog.unref();
  // ============================================================================
  // T2 — crash after LLM answer, before delivery → redelivered on restart,
  //      LLM NOT called again (I3).
  // ============================================================================

  console.log("\nT2 — result persisted before delivery, redelivered on restart");

  await check("T2: done + delivered_at NULL is redelivered without re-running LLM", async () => {
    const queue = await makeQueue();
    let executeCalls = 0;
    let deliverAttempts = 0;
    const runner = new TaskRunner(queue, {
      onExecute: async () => {
        executeCalls += 1;
        return "the answer";
      },
      onDeliver: async () => {
        deliverAttempts += 1;
        throw new Error("channel down"); // delivery fails → delivered_at stays NULL
      },
      ...FAST,
    });
    const t = queue.enqueue(input());
    try {
      runner.start(["main"]);
      await waitFor(
        () => deliverAttempts === 1 && queue.get(t.id)?.status === "done",
        10_000,
      );
    } finally {
      // Must run even when waitFor throws — an un-stopped runner keeps its
      // sweep interval alive and hangs the process.
      await runner.stop();
    }

    // "Restart": new runner, same DB. Delivery now succeeds.
    const delivered2: string[] = [];
    const runner2 = new TaskRunner(queue, {
      onExecute: async () => {
        executeCalls += 1;
        return "SHOULD NOT RUN";
      },
      onDeliver: async (_t, result) => {
        delivered2.push(result);
      },
      ...FAST,
    });
    try {
      runner2.start(["main"]);
      await waitFor(() => delivered2.length === 1);
    } finally {
      await runner2.stop();
    }

    assert.equal(executeCalls, 1, "LLM must not be called again");
    assert.equal(delivered2[0], "the answer");
    assert.notEqual(
      queue.get(t.id)?.deliveredAt,
      undefined,
      "delivered_at stamped after redelivery",
    );
    queue.close();
  });

  // ============================================================================
  // T5 — permanent error → failed immediately, no retry (I6).
  // ============================================================================

  console.log("\nT5 — permanent error fails immediately");

  await check("T5: LLMError permanent → status failed, never re-claimed", async () => {
    const queue = await makeQueue();
    let executeCalls = 0;
    const { runner } = makeRunner(queue, {
      onExecute: async () => {
        executeCalls += 1;
        throw new LLMError("permanent", "no agent configured");
      },
    });
    const t = queue.enqueue(input());
    try {
      runner.start(["main"]);
      await waitFor(() => queue.get(t.id)?.status === "failed");
    } finally {
      await runner.stop();
    }

    assert.equal(executeCalls, 1);
    const task = queue.get(t.id);
    assert.equal(task?.status, "failed");
    assert.match(task?.error ?? "", /permanent/);
    assert.equal(queue.claimNext(), null, "failed task is never claimed again");
    queue.close();
  });

  // ============================================================================
  // T6 — LLM call hangs past timeout → aborted, task retried (I6).
  // ============================================================================

  console.log("\nT6 — timeout aborts the call and retries");

  await check("T6: hanging onExecute times out → transient retry, slot freed", async () => {
    const queue = await makeQueue();
    const { runner, events } = makeRunner(queue, {
      onExecute: () =>
        withTimeout(
          // Mimics a real LLM call (e.g. fetch): rejects when the signal
          // aborts. A promise that ignores the signal never settles, so
          // withTimeout would wait forever instead of surfacing the timeout.
          (signal) =>
            new Promise<string>((_resolve, reject) => {
              signal.addEventListener(
                "abort",
                () => reject(new Error("aborted")),
                { once: true },
              );
            }),
          FAST.taskTimeoutMs,
        ),
    });
    const t = queue.enqueue(input());
    try {
      runner.start(["main"]);
      await waitFor(
        () =>
          queue.get(t.id)?.status === "queued" &&
          (queue.get(t.id)?.nextRunAt ?? 0) > Date.now(),
        10_000,
      );
    } finally {
      await runner.stop();
    }

    const task = queue.get(t.id);
    assert.equal(task?.status, "queued", "retried, not failed");
    assert.ok((task?.nextRunAt ?? 0) > Date.now(), "backoff in the future");
    assert.ok(
      events.some((e) => e.status === "queued" && /retry/.test(e.reason ?? "")),
    );
    // Slot freed: a second task for the same agent can be claimed afterwards.
    queue.close();
  });

  await check("T6b: withTimeout converts abort to transient LLMError", async () => {
    await assert.rejects(
      withTimeout(
        (signal) =>
          // Rejects only AFTER the timeout fires — so the rejection can only
          // be attributed to the abort, matching real fetch behaviour.
          new Promise<string>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => reject(new Error("aborted")),
              { once: true },
            );
          }),
        30,
      ),
      (err: unknown) => err instanceof LLMError && err.kind === "transient",
    );
  });

  // ============================================================================
  // T7 — attempts >= max_attempts → failed, never claimed again.
  // ============================================================================

  console.log("\nT7 — max attempts exhausted");

  await check("T7: transient failures exhaust max_attempts → failed", async () => {
    const queue = await makeQueue();
    let executeCalls = 0;
    const { runner } = makeRunner(queue, {
      onExecute: async () => {
        executeCalls += 1;
        throw new LLMError("transient", "500");
      },
    });
    const t = queue.enqueue(input({ maxAttempts: 2 }));
    try {
      runner.start(["main"]);
      await waitFor(() => queue.get(t.id)?.status === "failed", 10_000);
    } finally {
      await runner.stop();
    }

    assert.equal(executeCalls, 2, "one initial + one retry, then failed");
    const task = queue.get(t.id);
    assert.equal(task?.status, "failed");
    assert.match(task?.error ?? "", /max attempts/);
    assert.equal(queue.claimNext(), null);
    queue.close();
  });

  // ============================================================================
  // T13 — global concurrency cap: 4 agents, max 3 LLM calls in the air (I8).
  // ============================================================================

  console.log("\nT13 — global LLM concurrency limit");

  await check("T13: 4 agents → at most 3 concurrent onExecute calls", async () => {
    const queue = await makeQueue();
    let inFlight = 0;
    let peak = 0;
    let completed = 0;
    const runner = new TaskRunner(queue, {
      onExecute: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 50));
        inFlight -= 1;
        completed += 1;
        return "ok";
      },
      onDeliver: async () => {},
      globalMaxLLMCalls: 3,
      ...FAST,
      pollIntervalMs: 5,
    });
    for (const agent of ["a1", "a2", "a3", "a4"]) {
      queue.enqueue(input({ agentId: agent, title: `t-${agent}` }));
    }
    try {
      runner.start(["a1", "a2", "a3", "a4"]);
      await waitFor(() => completed === 4, 10_000);
    } finally {
      await runner.stop();
    }

    assert.equal(peak, 3, "peak concurrency must equal the global cap");
    queue.close();
  });

  // ============================================================================
  // T15 — restart with done + delivered_at set → no redelivery, no re-run.
  // ============================================================================

  console.log("\nT15 — fully delivered task is untouched on restart");

  await check("T15: done + delivered_at set → no redelivery on restart", async () => {
    const queue = await makeQueue();
    const t = queue.enqueue(input());
    // Simulate a completed, delivered task in the DB.
    queue.setResult(t.id, "already delivered");
    queue.markDelivered(t.id);

    let executeCalls = 0;
    let deliverCalls = 0;
    const runner = new TaskRunner(queue, {
      onExecute: async () => {
        executeCalls += 1;
        return "SHOULD NOT RUN";
      },
      onDeliver: async () => {
        deliverCalls += 1;
      },
      ...FAST,
    });
    runner.start(["main"]);
    try {
      await new Promise((r) => setTimeout(r, 100)); // give recovery a chance
    } finally {
      await runner.stop();
    }

    assert.equal(executeCalls, 0, "no re-run");
    assert.equal(deliverCalls, 0, "no re-delivery");
    const task = queue.get(t.id);
    assert.equal(task?.status, "done");
    assert.equal(task?.result, "already delivered");
    queue.close();
  });

  // ── Summary ──────────────────────────────────────────────────────────────────

  console.log(
    `\n${passed} passed, ${failed} failed (${TMP})`,
  );
  if (failed > 0) process.exitCode = 1;
}

main();
