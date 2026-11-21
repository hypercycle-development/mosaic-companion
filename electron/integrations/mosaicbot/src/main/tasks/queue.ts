// ─────────────────────────────────────────────────────────────────────────────
// Task Runner — persistent queue (step 1 of docs/task-runner-design.md rev. 2)
//
// Pure persistence: no electron imports. The DB path is resolved by the caller
// (index.ts passes `path.join(app.getPath("userData"), "mosaicbot",
// "tasks.sqlite")`), which keeps this module bundleable in unit tests with the
// electron stub unused.
//
// Invariants implemented here (see design doc):
//   I1  claimNext() is a single UPDATE...RETURNING — no select-then-update,
//       attempts incremented atomically in the same statement.
//   I2  recoverExpiredLeases() resets running tasks whose lease expired back
//       to queued WITHOUT incrementing attempts (the next claim does).
//   I3  setResult() writes result + status='done' in one transaction, before
//       any delivery; markDelivered() stamps delivered_at afterwards.
//   I5  attempts + next_run_at live in the DB and survive restarts.
//   I7  claimNext() only sees status='queued' — awaiting_approval tasks are
//       unclaimable until approve().
//
// Single-process assumption: only the runner writes to tasks.sqlite from one
// process. WAL + busy_timeout are set so a future second reader degrades
// gracefully instead of corrupting (design doc, I8).
// ─────────────────────────────────────────────────────────────────────────────

import path from "node:path";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Database as BetterDatabase } from "better-sqlite3";
import BetterSqlite3 from "better-sqlite3";

import {
  DEFAULT_RETRY_POLICY,
  LEASE_MS,
  type EnqueueTaskInput,
  type Task,
  type TaskListFilter,
  type TaskRun,
  type TaskStatus,
} from "./types.js";

// ── Schema ────────────────────────────────────────────────────────────────────

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS tasks (
  id              TEXT PRIMARY KEY,
  agent_id        TEXT NOT NULL,
  group_id        TEXT,
  title           TEXT NOT NULL,
  prompt          TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'queued',
  priority        INTEGER NOT NULL DEFAULT 2,
  origin          TEXT NOT NULL DEFAULT 'user',
  created_at      INTEGER NOT NULL,
  started_at      INTEGER,
  finished_at     INTEGER,
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 3,
  next_run_at     INTEGER,
  lease_until     INTEGER,
  result          TEXT,
  error           TEXT,
  delivered_at    INTEGER,
  schedule        TEXT NOT NULL,
  approval        TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_claim
  ON tasks(status, priority DESC, next_run_at);
CREATE INDEX IF NOT EXISTS idx_tasks_group ON tasks(group_id);

CREATE TABLE IF NOT EXISTS task_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id       TEXT NOT NULL,
  attempt       INTEGER NOT NULL,
  started_at    INTEGER NOT NULL,
  finished_at   INTEGER,
  status        TEXT NOT NULL,
  error         TEXT,
  result_preview TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_task ON task_runs(task_id, attempt);
`;

// ── Row mapping ───────────────────────────────────────────────────────────────

interface TaskRow {
  id: string;
  agent_id: string;
  group_id: string | null;
  title: string;
  prompt: string;
  status: string;
  priority: number;
  origin: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  attempts: number;
  max_attempts: number;
  next_run_at: number | null;
  lease_until: number | null;
  result: string | null;
  error: string | null;
  delivered_at: number | null;
  schedule: string;
  approval: string | null;
}

function rowToTask(row: TaskRow): Task {
  let schedule: Task["schedule"] = { kind: "once" };
  try {
    const parsed = JSON.parse(row.schedule) as Task["schedule"];
    if (parsed && (parsed.kind === "once" || parsed.kind === "interval")) {
      schedule = parsed;
    }
  } catch {
    // Corrupt JSON — treat as once rather than throwing out of a read path.
  }

  let approval: Task["approval"] = { state: "not_required" };
  if (row.approval) {
    try {
      const parsed = JSON.parse(row.approval) as Task["approval"];
      if (parsed && typeof parsed.state === "string") approval = parsed;
    } catch {
      // Same philosophy: a read path must not throw on a corrupt column.
    }
  }

  return {
    id: row.id,
    agentId: row.agent_id,
    groupId: row.group_id ?? undefined,
    title: row.title,
    prompt: row.prompt,
    status: row.status as TaskStatus,
    priority: row.priority as Task["priority"],
    origin: row.origin as Task["origin"],
    createdAt: row.created_at,
    startedAt: row.started_at ?? undefined,
    finishedAt: row.finished_at ?? undefined,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    nextRunAt: row.next_run_at ?? undefined,
    leaseUntil: row.lease_until ?? 0,
    result: row.result ?? undefined,
    error: row.error ?? undefined,
    deliveredAt: row.delivered_at ?? undefined,
    schedule,
    approval,
  };
}

interface RunRow {
  id: number;
  task_id: string;
  attempt: number;
  started_at: number;
  finished_at: number | null;
  status: string;
  error: string | null;
  result_preview: string | null;
}

function rowToRun(row: RunRow): TaskRun {
  return {
    id: String(row.id),
    taskId: row.task_id,
    attempt: row.attempt,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? undefined,
    status: row.status as TaskRun["status"],
    error: row.error ?? undefined,
    preview: row.result_preview ?? undefined,
  };
}

// ── Queue ─────────────────────────────────────────────────────────────────────

export class TaskQueue {
  private readonly db: BetterDatabase;

  private constructor(db: BetterDatabase) {
    this.db = db;
  }

  static async create(dbPath: string): Promise<TaskQueue> {
    await fs.mkdir(path.dirname(dbPath), { recursive: true });

    const db = new BetterSqlite3(dbPath);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    db.pragma("busy_timeout = 5000");
    db.exec(SCHEMA_SQL);

    return new TaskQueue(db);
  }

  // ── Enqueue ─────────────────────────────────────────────────────────────────

  /**
   * Insert a new task. Heartbeat-originated tasks land in `awaiting_approval`
   * (I7) and are unclaimable until approve(); user tasks go straight to
   * `queued`.
   */
  enqueue(input: EnqueueTaskInput): Task {
    const now = Date.now();
    const origin = input.origin ?? "user";
    const status: TaskStatus =
      origin === "heartbeat" ? "awaiting_approval" : "queued";
    const approval: Task["approval"] =
      origin === "heartbeat"
        ? { state: "pending", requestedAt: now }
        : { state: "not_required" };

    const task: Task = {
      id: randomUUID(),
      agentId: input.agentId,
      groupId: input.groupId,
      title: input.title,
      prompt: input.prompt,
      status,
      priority: input.priority ?? 2,
      origin,
      createdAt: now,
      attempts: 0,
      maxAttempts: input.maxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts,
      schedule: input.schedule ?? { kind: "once" },
      leaseUntil: 0,
      approval,
    };

    this.db
      .prepare(
        `INSERT INTO tasks
           (id, agent_id, group_id, title, prompt, status, priority, origin,
            created_at, attempts, max_attempts, schedule, approval)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.agentId,
        task.groupId ?? null,
        task.title,
        task.prompt,
        task.status,
        task.priority,
        task.origin,
        task.createdAt,
        task.attempts,
        task.maxAttempts,
        JSON.stringify(task.schedule),
        JSON.stringify(task.approval),
      );

    return task;
  }

  // ── Claim (I1) ──────────────────────────────────────────────────────────────

  /**
   * Atomically claim the next runnable task: one UPDATE ... RETURNING, so two
   * concurrent callers can never get the same row and `attempts` increments
   * exactly once per claim. Only `queued` tasks are visible — an
   * `awaiting_approval` task can never be claimed (I7).
   *
   * `leaseMs` should exceed the LLM call timeout (design doc I2).
   */
  claimNext(agentId?: string, leaseMs: number = LEASE_MS): Task | null {
    const now = Date.now();
    const row = this.db
      .prepare(
        `UPDATE tasks
            SET status = 'running',
                started_at = ?,
                attempts = attempts + 1,
                lease_until = ?
          WHERE id = (
            SELECT id FROM tasks
             WHERE status = 'queued'
               AND (next_run_at IS NULL OR next_run_at <= ?)
               AND (? IS NULL OR agent_id = ?)
             ORDER BY priority DESC, COALESCE(next_run_at, created_at) ASC
             LIMIT 1
          )
          RETURNING *`,
      )
      .get(now, now + leaseMs, now, agentId ?? null, agentId ?? null) as
      | TaskRow
      | undefined;

    return row ? rowToTask(row) : null;
  }

  // ── Result + delivery (I3) ──────────────────────────────────────────────────

  /**
   * Persist a successful result BEFORE delivery (I3). One transaction sets
   * result, status='done', finished_at and clears any stale error. If the
   * process dies right after this returns, startup redelivery finds the
   * result in the DB and never re-runs the LLM.
   */
  setResult(id: string, result: string): Task | null {
    const now = Date.now();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE tasks
              SET result = ?, status = 'done', finished_at = ?, error = NULL
            WHERE id = ?`,
        )
        .run(result, now, id);
    });
    tx();
    return this.get(id);
  }

  /**
   * Stamp delivered_at. For interval tasks this same transaction requeues the
   * task (status='queued', next_run_at=now+intervalMs, attempts=0,
   * delivered_at=NULL) — doing it here rather than as a runner follow-up call
   * closes the crash window where a delivered interval task would never be
   * scheduled again (T12).
   */
  markDelivered(id: string): Task | null {
    const now = Date.now();
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare(`SELECT schedule FROM tasks WHERE id = ?`)
        .get(id) as { schedule: string } | undefined;
      if (!row) return;

      let intervalMs: number | null = null;
      try {
        const parsed = JSON.parse(row.schedule) as Task["schedule"];
        if (parsed.kind === "interval" && parsed.intervalMs > 0) {
          intervalMs = parsed.intervalMs;
        }
      } catch {
        // Non-parsing schedule: deliver only, never reschedule.
      }

      if (intervalMs === null) {
        this.db
          .prepare(`UPDATE tasks SET delivered_at = ? WHERE id = ?`)
          .run(now, id);
      } else {
        this.db
          .prepare(
            `UPDATE tasks
                SET delivered_at = NULL, status = 'queued',
                    next_run_at = ?, attempts = 0,
                    started_at = NULL, finished_at = NULL, lease_until = NULL
              WHERE id = ?`,
          )
          .run(now + intervalMs, id);
      }
    });
    tx();
    return this.get(id);
  }

  // ── Failure paths (I5) ──────────────────────────────────────────────────────

  /** Schedule a retry: back to `queued` with a persisted next_run_at (I5). */
  scheduleRetry(id: string, delayMs: number): Task | null {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE tasks
            SET status = 'queued', next_run_at = ?, lease_until = NULL,
                started_at = NULL, finished_at = NULL
          WHERE id = ?`,
      )
      .run(now + delayMs, id);
    return this.get(id);
  }

  /** Terminal failure: no further claims will pick this task up (I5/T7). */
  markFailed(id: string, error: string): Task | null {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE tasks
            SET status = 'failed', error = ?, finished_at = ?, lease_until = NULL
          WHERE id = ?`,
      )
      .run(error, now, id);
    return this.get(id);
  }

  // ── Recovery (I2) ───────────────────────────────────────────────────────────

  /**
   * Reset `running` tasks whose lease expired back to `queued`, WITHOUT
   * incrementing attempts (the next claim does that). Run at startup and
   * every 60 s; bounds the damage of a hung call even if the AbortController
   * timeout failed.
   */
  recoverExpiredLeases(): number {
    const now = Date.now();
    const info = this.db
      .prepare(
        `UPDATE tasks
            SET status = 'queued', lease_until = NULL
          WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until < ?`,
      )
      .run(now);
    return info.changes;
  }

  /** Tasks with a persisted result that was never delivered (I3 startup). */
  pendingUndelivered(): Task[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks
          WHERE status = 'done' AND delivered_at IS NULL
          ORDER BY finished_at ASC`,
      )
      .all() as TaskRow[];
    return rows.map(rowToTask);
  }

  // ── Approval gate (I7) ──────────────────────────────────────────────────────

  approve(id: string, approvedBy: string): Task | null {
    const now = Date.now();
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare(`SELECT status, approval FROM tasks WHERE id = ?`)
        .get(id) as { status: string; approval: string | null } | undefined;
      if (!row || row.status !== "awaiting_approval") return;

      let requestedAt = now;
      try {
        const prev = row.approval
          ? (JSON.parse(row.approval) as Task["approval"])
          : null;
        if (prev?.state === "pending") requestedAt = prev.requestedAt;
      } catch {
        // Fall through with requestedAt = now.
      }

      this.db
        .prepare(
          `UPDATE tasks SET status = 'queued', approval = ? WHERE id = ?`,
        )
        .run(
          JSON.stringify({
            state: "approved",
            approvedAt: now,
            approvedBy,
          } satisfies Task["approval"]),
          id,
        );
    });
    tx();
    return this.get(id);
  }

  reject(id: string, rejectedBy: string): Task | null {
    const now = Date.now();
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare(`SELECT status FROM tasks WHERE id = ?`)
        .get(id) as { status: string } | undefined;
      if (!row || row.status !== "awaiting_approval") return;

      this.db
        .prepare(
          `UPDATE tasks
              SET status = 'cancelled', approval = ?, finished_at = ?
            WHERE id = ?`,
        )
        .run(
          JSON.stringify({
            state: "rejected",
            rejectedAt: now,
            approvedBy: rejectedBy,
          } satisfies Task["approval"]),
          now,
          id,
        );
    });
    tx();
    return this.get(id);
  }

  // ── Misc mutations ──────────────────────────────────────────────────────────

  /**
   * Generic partial update over a fixed column whitelist (no dynamic column
   * names reach SQL). Returns the updated task, or null if the id is unknown.
   */
  update(
    id: string,
    patch: Partial<
      Pick<
        Task,
        | "status"
        | "priority"
        | "title"
        | "prompt"
        | "error"
        | "result"
        | "startedAt"
        | "finishedAt"
        | "nextRunAt"
        | "attempts"
        | "maxAttempts"
        | "leaseUntil"
        | "deliveredAt"
        | "approval"
        | "groupId"
      >
    >,
  ): Task | null {
    const columnOf: Partial<Record<keyof Task, string>> = {
      status: "status",
      priority: "priority",
      title: "title",
      prompt: "prompt",
      error: "error",
      result: "result",
      startedAt: "started_at",
      finishedAt: "finished_at",
      nextRunAt: "next_run_at",
      attempts: "attempts",
      maxAttempts: "max_attempts",
      leaseUntil: "lease_until",
      deliveredAt: "delivered_at",
      approval: "approval",
      groupId: "group_id",
    };

    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const column = columnOf[key as keyof Task];
      if (!column) continue;
      sets.push(`${column} = ?`);
      if (key === "approval") {
        params.push(value === undefined ? null : JSON.stringify(value));
      } else if (key === "leaseUntil") {
        params.push(value === 0 ? null : value);
      } else {
        params.push(value ?? null);
      }
    }
    if (sets.length === 0) return this.get(id);

    this.db
      .prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`)
      .run(...params, id);
    return this.get(id);
  }

  /** Cancel a queued or awaiting_approval task. Running tasks are not
   *  cancellable from here — the runner owns their terminal transition. */
  cancel(id: string): Task | null {
    const now = Date.now();
    const info = this.db
      .prepare(
        `UPDATE tasks
            SET status = 'cancelled', finished_at = ?, lease_until = NULL
          WHERE id = ? AND status IN ('queued', 'awaiting_approval')`,
      )
      .run(now, id);
    if (info.changes === 0) return null; // not found, or running/done/failed
    return this.get(id);
  }

  // ── Reads ───────────────────────────────────────────────────────────────────

  get(id: string): Task | null {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(
      id,
    ) as TaskRow | undefined;
    return row ? rowToTask(row) : null;
  }

  list(filter: TaskListFilter = {}): Task[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.agentId) {
      clauses.push("agent_id = ?");
      params.push(filter.agentId);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter.groupId) {
      clauses.push("group_id = ?");
      params.push(filter.groupId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks ${where}
          ORDER BY priority DESC, created_at DESC`,
      )
      .all(...params) as TaskRow[];
    return rows.map(rowToTask);
  }

  /** Append-only execution history for one task (task_runs). */
  listRuns(taskId: string): TaskRun[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM task_runs WHERE task_id = ? ORDER BY attempt ASC`,
      )
      .all(taskId) as RunRow[];
    return rows.map(rowToRun);
  }

  /** Start a run-history row when a claim turns into an execution. */
  startRun(taskId: string, attempt: number, startedAt: number): void {
    this.db
      .prepare(
        `INSERT INTO task_runs (task_id, attempt, started_at, status)
         VALUES (?, ?, ?, 'running')`,
      )
      .run(taskId, attempt, startedAt);
  }

  /** Close out a run-history row. */
  finishRun(
    taskId: string,
    attempt: number,
    status: TaskRun["status"],
    opts: { finishedAt: number; error?: string; preview?: string },
  ): void {
    this.db
      .prepare(
        `UPDATE task_runs
            SET finished_at = ?, status = ?, error = ?, result_preview = ?
          WHERE task_id = ? AND attempt = ? AND status = 'running'`,
      )
      .run(
        opts.finishedAt,
        status,
        opts.error ?? null,
        opts.preview ?? null,
        taskId,
        attempt,
      );
  }

  /**
   * Audit post for a TASK line the parser rejected (I9): a loose task_runs row
   * with task_id='' and the reason in `error`, so rejected parse output is
   * inspectable alongside real run history.
   */
  recordRejectedTask(title: string, reason: string): void {
    this.db
      .prepare(
        `INSERT INTO task_runs (task_id, attempt, started_at, status, error)
         VALUES ('', 0, ?, 'failed', ?)`,
      )
      .run(Date.now(), `rejected: ${reason} — title: ${title}`);
  }

  close(): void {
    this.db.close();
  }
}
