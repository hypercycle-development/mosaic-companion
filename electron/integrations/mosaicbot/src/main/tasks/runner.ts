// ─────────────────────────────────────────────────────────────────────────────
// Task Runner — execution loop (step 2 of docs/task-runner-design.md rev. 2)
//
// Owns the claim → execute → deliver cycle on top of TaskQueue. Persistence
// concerns (I1, I2, I3, I5) live in queue.ts; this file adds:
//   - per-agent scheduler loops with inflight caps (I8)
//   - global LLM-call concurrency limit (I8)
//   - typed error classification → retry vs. failed (I5/I6)
//   - startup recovery: lease sweep + redelivery of undelivered results (I2/I3)
//
// No electron imports. onExecute/onDeliver are injected so this stays unit-
// testable without Electron or network.
// ─────────────────────────────────────────────────────────────────────────────

import type {
  Task,
  TaskEvent,
} from "./types.js";
import { DEFAULT_RETRY_POLICY } from "./types.js";
import type { TaskQueue } from "./queue.js";

/** Typed LLM errors (I6) — thrown by onExecute wrappers. */
export type LLMErrorKind = "permanent" | "transient";
export class LLMError extends Error {
  constructor(
    public kind: LLMErrorKind,
    message: string,
    public cause?: unknown,
  ) {
    super(message);
    this.name = "LLMError";
  }
}

export type TaskRunnerOptions = {
  /** Run the task prompt (callActiveLLM + timeout). Throws LLMError on failure. */
  onExecute: (task: Task) => Promise<string | null>;
  /** Deliver a finished result via the channel layer. */
  onDeliver: (task: Task, result: string) => Promise<void>;
  /** Optional event sink for UI/monitoring. */
  onEvent?: (evt: TaskEvent) => void;
  /** Base delay for exponential backoff (I5). Default 30_000. */
  retryDelayMs?: number;
  /** Per-call LLM timeout in ms. Default 120_000. */
  taskTimeoutMs?: number;
  /** Lease duration passed to claimNext (I2). Default 600_000. */
  leaseMs?: number;
  /** Max concurrent LLM calls across all agents (I8). Default 3. */
  globalMaxLLMCalls?: number;
  /** Recovery sweep interval. Default 60_000. */
  sweepIntervalMs?: number;
  /** Poll interval for each per-agent scheduler loop. Default 500 ms. */
  pollIntervalMs?: number;
};

const DEFAULTS = {
  retryDelayMs: DEFAULT_RETRY_POLICY.baseDelayMs,
  taskTimeoutMs: 120_000,
  leaseMs: 600_000,
  globalMaxLLMCalls: 3,
  sweepIntervalMs: 60_000,
  pollIntervalMs: 500,
};

export class TaskRunner {
  private readonly opts: Required<
    Pick<
      TaskRunnerOptions,
      | "retryDelayMs"
      | "taskTimeoutMs"
      | "leaseMs"
      | "globalMaxLLMCalls"
      | "sweepIntervalMs"
      | "pollIntervalMs"
    >
  > &
    Pick<TaskRunnerOptions, "onExecute" | "onDeliver" | "onEvent">;
  private readonly inflight = new Map<string, number>();
  private totalInflight = 0;
  private globalWaiters = 0;
  private running = false;
  private schedulers = new Set<string>();
  private timers: NodeJS.Timeout[] = [];
  private wakeResolvers: Array<() => void> = [];

  constructor(
    private readonly queue: TaskQueue,
    options: TaskRunnerOptions,
  ) {
    this.opts = { ...DEFAULTS, ...options } as typeof this.opts;
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────────

  /** Start the runner: startup recovery (I2/I3) + scheduler loops + sweep. */
  start(agentIds: string[]): void {
    if (this.running) return;
    this.running = true;

    // Startup recovery (I2/I3): expired leases → queued; undelivered results
    // are redelivered WITHOUT re-running the LLM.
    this.recover();

    for (const agentId of agentIds) this.startAgent(agentId);

    // Periodic recovery sweep (I2).
    const sweep = setInterval(() => {
      try {
        this.recover();
      } catch (err) {
        this.emitError("sweep", err);
      }
    }, this.opts.sweepIntervalMs);
    this.timers.push(sweep);
  }

  /** Add a scheduler loop for an agent discovered after start(). */
  startAgent(agentId: string): void {
    if (!this.running || this.schedulers.has(agentId)) return;
    this.schedulers.add(agentId);
    const loop = async () => {
      while (this.running && this.schedulers.has(agentId)) {
        let claimed = false;
        try {
          claimed = await this.tryRunOne(agentId);
        } catch (err) {
          this.emitError(agentId, err);
        }
        if (!claimed) await this.sleep(this.opts.pollIntervalMs);
      }
      this.schedulers.delete(agentId);
    };
    void loop();
  }

  stopAgent(agentId: string): void {
    this.schedulers.delete(agentId);
  }

  /** Stop all loops and clear timers. In-flight tasks finish naturally. */
  async stop(): Promise<void> {
    this.running = false;
    this.schedulers.clear();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    // Wake all sleepers so their loops exit promptly.
    for (const r of this.wakeResolvers) r();
    this.wakeResolvers = [];
  }

  /** Manually request an immediate pickup pass (e.g. after enqueue). */
  wake(): void {
    for (const r of this.wakeResolvers) r();
    this.wakeResolvers = [];
  }

  // ── Core cycle ───────────────────────────────────────────────────────────────

  /**
   * Try to claim and execute one task for the agent. Returns true when a task
   * was claimed (caller may immediately try again), false when idle.
   */
  private async tryRunOne(agentId: string): Promise<boolean> {
    // Global concurrency gate (I8): wait while the cap is reached.
    if (this.totalInflight >= this.opts.globalMaxLLMCalls) {
      await this.waitForGlobalSlot();
      if (!this.running) return false;
    }

    // Per-agent cap: max 1 active task per agent in v1 (I8).
    if ((this.inflight.get(agentId) ?? 0) >= 1) return false;

    const task = this.queue.claimNext(agentId, this.opts.leaseMs);
    if (!task) return false;

    this.inflight.set(agentId, (this.inflight.get(agentId) ?? 0) + 1);
    this.totalInflight++;

    // Fire-and-forget: the scheduler loop returns immediately so it can keep
    // polling for other agents' work; per-agent cap prevents pile-up.
    void this.execute(task).finally(() => {
      this.inflight.set(agentId, Math.max(0, (this.inflight.get(agentId) ?? 1) - 1));
      this.totalInflight = Math.max(0, this.totalInflight - 1);
      // A freed slot may unblock a waiting scheduler.
      for (const r of this.wakeResolvers) r();
      this.wakeResolvers = [];
    });

    return true;
  }

  /** Execute a claimed task: run → persist result (I3) → deliver → stamp. */
  private async execute(task: Task): Promise<void> {
    const startedAt = Date.now();
    this.queue.startRun(task.id, task.attempts, startedAt);
    this.emit(task, "running");

    try {
      const result = await this.opts.onExecute(task);

      if (result === null || result === undefined || result === "") {
        // Empty reply treated as transient — the LLM may succeed on retry.
        throw new LLMError("transient", "empty LLM reply");
      }

      // I3: persist result BEFORE delivery.
      const done = this.queue.setResult(task.id, result);
      this.queue.finishRun(task.id, task.attempts, "done", {
        finishedAt: Date.now(),
        preview: result.slice(0, 500),
      });
      this.emit(done ?? task, "done", { preview: result.slice(0, 500) });

      // Deliver, then stamp delivered_at. Crash between the two (I4) means
      // redelivery on restart — accepted at-least-once semantics.
      try {
        await this.opts.onDeliver(done ?? task, result);
      } catch (deliverErr) {
        this.emitError(task.id, deliverErr);
        // Result is safely persisted; leave delivered_at NULL so startup
        // redelivery (I3) gets another chance.
        return;
      }
      this.queue.markDelivered(task.id);
    } catch (err) {
      this.handleFailure(task, err, startedAt);
    }
  }

  /** Classify the failure (I5/I6) and either retry with backoff or fail. */
  private handleFailure(task: Task, err: unknown, startedAt: number): void {
    const message = err instanceof Error ? err.message : String(err);
    const kind =
      err instanceof LLMError ? err.kind : ("transient" as LLMErrorKind);
    const isTimeout = message === "timeout" || /timed?\s?out/i.test(message);

    this.queue.finishRun(task.id, task.attempts, isTimeout ? "timeout" : "failed", {
      finishedAt: Date.now(),
      error: message,
    });

    const exhausted = task.attempts >= task.maxAttempts;
    if (kind === "permanent" || exhausted) {
      const failed = this.queue.markFailed(
        task.id,
        kind === "permanent" ? `permanent: ${message}` : `max attempts: ${message}`,
      );
      this.emit(failed ?? task, "failed", { reason: message });
      this.emitError(task.id, err);
    } else {
      const delay = this.opts.retryDelayMs * 2 ** (task.attempts - 1);
      const retried = this.queue.scheduleRetry(task.id, delay);
      this.emit(retried ?? task, "queued", {
        reason: `retry in ${delay}ms: ${message}`,
      });
    }
  }

  // ── Recovery (I2/I3) ─────────────────────────────────────────────────────────

  /** Expired leases → queued; undelivered results → redeliver without LLM. */
  private recover(): void {
    const reset = this.queue.recoverExpiredLeases();
    if (reset > 0) {
      console.log(`[TaskRunner] recovered ${reset} expired lease(s)`);
    }

    const undelivered = this.queue.pendingUndelivered();
    for (const task of undelivered) {
      if (!task.result) {
        // Defensive: done without result should not happen (I3 transaction).
        this.queue.markFailed(task.id, "done without persisted result");
        continue;
      }
      void (async () => {
        try {
          await this.opts.onDeliver(task, task.result as string);
          this.queue.markDelivered(task.id);
          this.emit(task, "done", { reason: "redelivered on startup" });
        } catch (err) {
          // Leave delivered_at NULL; next sweep retries redelivery.
          this.emitError(task.id, err);
        }
      })();
    }
  }

  // ── Helpers ──────────────────────────────────────────────────────────────────

  private emit(
    task: Task,
    status: TaskEvent["status"],
    extra: { reason?: string; preview?: string } = {},
  ): void {
    if (!this.opts.onEvent) return;
    try {
      this.opts.onEvent({
        ts: Date.now(),
        taskId: task.id,
        agentId: task.agentId,
        status,
        reason: extra.reason,
        preview: extra.preview,
      });
    } catch {
      /* event sinks must never break the runner */
    }
  }

  private emitError(context: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[TaskRunner] ${context}: ${message}`);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.wakeResolvers = this.wakeResolvers.filter((r) => r !== resolve);
        resolve();
      }, ms);
      this.wakeResolvers.push(resolve);
      // Keep the timer unref'd so it never holds the process open.
      t.unref?.();
    });
  }

  private waitForGlobalSlot(): Promise<void> {
    return new Promise((resolve) => {
      this.wakeResolvers.push(resolve);
    });
  }
}

/**
 * Wrap an LLM call with an AbortController timeout (I6). Returns null on
 * abort-as-timeout converted to a transient LLMError; callers pass the raw
 * callActiveLLM promise factory.
 */
export async function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await run(ac.signal);
  } catch (err) {
    if (ac.signal.aborted) {
      throw new LLMError("transient", "timeout", err);
    }
    throw err;
  } finally {
    clearTimeout(timer); // I6: timer always cleared so capacity is freed.
  }
}
