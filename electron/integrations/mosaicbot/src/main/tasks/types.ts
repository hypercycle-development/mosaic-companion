// ─────────────────────────────────────────────────────────────────────────────
// Task Runner — shared types (step 1 of docs/task-runner-design.md rev. 2)
// ─────────────────────────────────────────────────────────────────────────────

/** Same priority scale as WAKE_PRIORITY in heartbeat/wake.ts. */
export type TaskPriority = 0 | 1 | 2 | 3;

export type TaskStatus =
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "cancelled"
  | "awaiting_approval";

export type TaskSchedule =
  | { kind: "once" }
  | { kind: "interval"; intervalMs: number };

export type TaskOrigin = "user" | "heartbeat";

/** Approval gate (I7): heartbeat-originated tasks require explicit approval. */
export type TaskApproval =
  | { state: "not_required" }
  | { state: "pending"; requestedAt: number }
  | { state: "approved"; approvedAt: number; approvedBy: string }
  | { state: "rejected"; rejectedAt: number; approvedBy: string };

export type Task = {
  id: string; // uuid
  agentId: string;
  title: string;
  prompt: string;
  status: TaskStatus;
  priority: TaskPriority;
  origin: TaskOrigin;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  attempts: number;
  maxAttempts: number; // default 3
  result?: string;
  error?: string;
  schedule: TaskSchedule;
  nextRunAt?: number;
  /** Lease for crash recovery (I2). Unix ms; 0 = no active lease. */
  leaseUntil: number;
  /** Set when the result is persisted (I3); delivery is tracked separately. */
  deliveredAt?: number;
  /** Optional grouping key for follow-up tasks enqueued by an agent. */
  groupId?: string;
  approval: TaskApproval;
};

/** Append-only execution history row (task_runs table). `attempt` is 1-based. */
export type TaskRun = {
  id: string;
  taskId: string;
  attempt: number;
  startedAt: number;
  finishedAt?: number;
  status: "running" | "done" | "failed" | "timeout";
  error?: string;
  /** First 500 chars of the result, for the history view. */
  preview?: string;
};

export type TaskEvent = {
  ts: number;
  taskId: string;
  agentId: string;
  status: TaskStatus;
  reason?: string;
  preview?: string;
  durationMs?: number;
};

export type TaskListFilter = {
  agentId?: string;
  status?: TaskStatus;
  groupId?: string;
};

export type EnqueueTaskInput = {
  agentId: string;
  title: string;
  prompt: string;
  priority?: TaskPriority;
  schedule?: TaskSchedule;
  origin?: TaskOrigin;
  maxAttempts?: number;
  groupId?: string;
};

export type RetryPolicy = {
  maxAttempts: number;
  /** Base delay for exponential backoff: base * 2^(attempts-1). */
  baseDelayMs: number;
};

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 30_000,
};

/** Lease duration for running tasks (I2). */
export const LEASE_MS = 10 * 60_000;
