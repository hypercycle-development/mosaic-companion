// ─────────────────────────────────────────────────────────────────────────────
// Task Runner — Electron wiring shim (Etappe 1 of docs/task-runner-integration-plan.md)
//
// Glue between the pure tasks/ core (queue.ts + runner.ts) and the host app:
//   - creates the persistent queue at a caller-provided DB path
//   - wraps the injected LLM executor with the runner's I6 timeout
//   - starts scheduler loops for the given agents
//   - stop() tears the runner down and closes the DB
//
// No electron imports here either: index.ts injects execute (callActiveLLM)
// and deliver (deliverMessage), so this stays unit-testable. The ToolRegistry
// is deliberately NOT wired in Etappe 1 — that belongs to a later milestone.
// ─────────────────────────────────────────────────────────────────────────────

import { TaskQueue } from "./queue.js";
import { TaskRunner } from "./runner.js";
import { LLMError } from "./runner.js";
import type { Task, TaskEvent } from "./types.js";

export type TaskWireOptions = {
  /** SQLite file for the task queue (index.ts passes userData/mosaicbot/tasks.sqlite). */
  dbPath: string;
  /** Agents that get a scheduler loop. Etappe 1 runs with ["main"]. */
  agentIds: string[];
  /**
   * Run the task prompt. Injected by index.ts (callActiveLLM). Returning
   * null/"" is treated as transient by the runner (I5). Aborts propagate so
   * withTimeout can convert them into a timeout LLMError (I6).
   */
  execute: (task: Task, signal: AbortSignal) => Promise<string | null>;
  /** Deliver a finished result. Injected by index.ts (deliverMessage). */
  deliver: (task: Task, result: string) => Promise<void>;
  /** Optional event sink (console logging in Etappe 1). */
  onEvent?: (evt: TaskEvent) => void;
  /** Per-call LLM timeout in ms. Default 120_000 (matches runner default). */
  taskTimeoutMs?: number;
};

export type TaskWireHandle = {
  runner: TaskRunner;
  queue: TaskQueue;
  /** Stop scheduler loops and close the DB. In-flight tasks finish first. */
  stop(): Promise<void>;
};

const DEFAULT_TASK_TIMEOUT_MS = 120_000;

/**
 * Hard timeout (I6): race `run` against a timer. When the timer fires first
 * the signal is aborted and the promise rejects with a transient LLMError
 * even if the executor never observes the signal. The underlying call may
 * still complete later in the background; its result is discarded — the task
 * has already been rescheduled (I5) and a later claim runs a fresh attempt.
 */
function withHardTimeout(
  run: (signal: AbortSignal) => Promise<string | null>,
  timeoutMs: number,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const ac = new AbortController();
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      ac.abort();
      reject(
        new LLMError("transient", `task timed out after ${timeoutMs}ms`),
      );
    }, timeoutMs);
    run(ac.signal).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function startTaskRunner(
  opts: TaskWireOptions,
): Promise<TaskWireHandle> {
  const queue = await TaskQueue.create(opts.dbPath);
  const runner = new TaskRunner(queue, {
    onExecute: (task) =>
      withHardTimeout(
        (signal) => opts.execute(task, signal),
        opts.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS,
      ),
    onDeliver: opts.deliver,
    onEvent: opts.onEvent,
  });
  runner.start(opts.agentIds);
  return {
    runner,
    queue,
    async stop() {
      await runner.stop();
      queue.close();
    },
  };
}
