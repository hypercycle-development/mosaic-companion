/**
 * TaskQueue — persistence invariants (I1, I2, I3, I5, I7) from
 * docs/task-runner-design.md rev. 2.
 *
 * Run with:
 *
 *   npm run test:tasks-queue
 *
 * Plain assertions, no test framework, same shape as tests/vault/crypto.test.ts.
 * TaskQueue is pure persistence (no electron imports), so no stub is needed —
 * only a temp-dir SQLite file.
 *
 * Each check gets its own queue backed by its own DB file so state never
 * leaks between checks. Checks run sequentially (awaited) so the tmp dir
 * is never removed while checks are still running.
 */

import assert from "assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { TaskQueue } from "../../electron/integrations/mosaicbot/src/main/tasks/queue";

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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "task-queue-test-"));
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

async function main(): Promise<void> {
  // =============================================================================

  console.log("\nEnqueue (I7)");

  await check("user task goes straight to queued, no approval needed", async () => {
    const queue = await makeQueue();
    const t = queue.enqueue(input());
    assert.equal(t.status, "queued");
    assert.equal(t.approval.state, "not_required");
    assert.equal(t.attempts, 0);
    assert.equal(t.origin, "user");
    queue.close();
  });

  await check("heartbeat task lands in awaiting_approval and is unclaimable", async () => {
    const queue = await makeQueue();
    const t = queue.enqueue(input({ origin: "heartbeat" }));
    assert.equal(t.status, "awaiting_approval");
    assert.equal(t.approval.state, "pending");
    assert.equal(queue.claimNext(), null);
    queue.close();
  });

  console.log("\nClaim (I1)");

  await check("claim atomically moves queued → running and increments attempts", async () => {
    const queue = await makeQueue();
    const t = queue.enqueue(input());
    const claimed = queue.claimNext();
    assert.ok(claimed);
    assert.equal(claimed.id, t.id);
    assert.equal(claimed.status, "running");
    assert.equal(claimed.attempts, 1);
    assert.ok(claimed.leaseUntil > Date.now(), "lease should be in the future");
    assert.equal(queue.claimNext(), null, "second claim finds nothing");
    queue.close();
  });

  await check("highest priority is claimed first", async () => {
    const queue = await makeQueue();
    const low = queue.enqueue(input({ title: "low", priority: 1 }));
    const high = queue.enqueue(input({ title: "high", priority: 3 }));
    const first = queue.claimNext();
    assert.ok(first);
    assert.equal(first.id, high.id);
    assert.notEqual(first.id, low.id);
    queue.close();
  });

  await check("claimNext(agentId) filters by agent", async () => {
    const queue = await makeQueue();
    queue.enqueue(input({ agentId: "other-agent" }));
    const forOther = queue.claimNext("other-agent");
    assert.ok(forOther);
    assert.equal(forOther.agentId, "other-agent");
    assert.equal(queue.claimNext("other-agent"), null);
    queue.close();
  });

  console.log("\nApproval gate (I7)");

  await check("approve moves awaiting_approval → queued and makes it claimable", async () => {
    const queue = await makeQueue();
    const t = queue.enqueue(input({ origin: "heartbeat" }));
    const approved = queue.approve(t.id, "ole");
    assert.ok(approved);
    assert.equal(approved.status, "queued");
    assert.equal(approved.approval.state, "approved");
    const claimed = queue.claimNext();
    assert.ok(claimed);
    assert.equal(claimed.id, t.id);
    queue.close();
  });

  await check("approve is a no-op on non-awaiting tasks", async () => {
    const queue = await makeQueue();
    const t = queue.enqueue(input());
    const approved = queue.approve(t.id, "ole");
    assert.ok(approved);
    assert.equal(approved.status, "queued", "status unchanged");
    queue.close();
  });

  await check("reject cancels the task with a rejected approval record", async () => {
    const queue = await makeQueue();
    const t = queue.enqueue(input({ origin: "heartbeat" }));
    const rejected = queue.reject(t.id, "ole");
    assert.ok(rejected);
    assert.equal(rejected.status, "cancelled");
    assert.equal(rejected.approval.state, "rejected");
    assert.equal(queue.claimNext(), null);
    queue.close();
  });

  console.log("\nResult before delivery (I3)");

  await check("setResult persists result + done in one step, before markDelivered", async () => {
    const queue = await makeQueue();
    const t = queue.enqueue(input());
    queue.claimNext();
    const done = queue.setResult(t.id, "the answer");
    assert.ok(done);
    assert.equal(done.status, "done");
    assert.equal(done.result, "the answer");
    assert.equal(done.deliveredAt, undefined, "not yet delivered");

    const undelivered = queue.pendingUndelivered();
    assert.equal(undelivered.length, 1);
    assert.equal(undelivered[0].id, t.id);

    const delivered = queue.markDelivered(t.id);
    assert.ok(delivered);
    assert.ok(delivered.deliveredAt);
    assert.equal(queue.pendingUndelivered().length, 0);
    queue.close();
  });

  console.log("\nFailure paths (I5)");

  await check("scheduleRetry requeues with a future next_run_at", async () => {
    const queue = await makeQueue();
    const t = queue.enqueue(input());
    const claimed = queue.claimNext();
    assert.ok(claimed);
    const retried = queue.scheduleRetry(t.id, 60_000);
    assert.ok(retried);
    assert.equal(retried.status, "queued");
    assert.ok(retried.nextRunAt && retried.nextRunAt > Date.now());
    assert.equal(queue.claimNext(), null, "not claimable until next_run_at");
    queue.close();
  });

  await check("markFailed is terminal — never claimable again", async () => {
    const queue = await makeQueue();
    const t = queue.enqueue(input());
    queue.claimNext();
    const failed = queue.markFailed(t.id, "permanent: no active agent");
    assert.ok(failed);
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, "permanent: no active agent");
    assert.equal(queue.claimNext(), null);
    queue.close();
  });

  console.log("\nRecovery (I2)");

  await check("recoverExpiredLeases resets expired running → queued without attempts++", async () => {
    const queue = await makeQueue();
    const t = queue.enqueue(input());
    const claimed = queue.claimNext();
    assert.ok(claimed);
    const attemptsBefore = claimed.attempts;

    // Force-expire the lease directly through update().
    queue.update(t.id, { leaseUntil: Date.now() - 1_000 });
    const reset = queue.recoverExpiredLeases();
    assert.equal(reset, 1);

    const after = queue.get(t.id);
    assert.ok(after);
    assert.equal(after.status, "queued");
    assert.equal(after.attempts, attemptsBefore, "attempts not incremented");

    const reclaimed = queue.claimNext();
    assert.ok(reclaimed);
    assert.equal(reclaimed.attempts, attemptsBefore + 1);
    queue.close();
  });

  await check("recoverExpiredLeases leaves live leases alone", async () => {
    const queue = await makeQueue();
    const t = queue.enqueue(input());
    queue.claimNext();
    assert.equal(queue.recoverExpiredLeases(), 0);
    assert.equal(queue.get(t.id)?.status, "running");
    queue.close();
  });

  console.log("\nPersistence (I5)");

  await check("tasks survive close + reopen of the same DB file", async () => {
    dbCounter += 1;
    const dbPath = path.join(TMP, `tasks-${dbCounter}.sqlite`);
    const first = await TaskQueue.create(dbPath);
    const t = first.enqueue(input({ title: "survivor" }));
    first.close();

    const reopened = await TaskQueue.create(dbPath);
    const after = reopened.get(t.id);
    assert.ok(after);
    assert.equal(after.title, "survivor");
    assert.equal(after.status, "queued");

    // And the reopened queue is fully functional.
    const claimed = reopened.claimNext();
    assert.ok(claimed);
    assert.equal(claimed.id, t.id);
    reopened.close();
  });

  console.log("\nMisc");

  await check("cancel works on queued, refuses running", async () => {
    const queue = await makeQueue();
    const a = queue.enqueue(input({ title: "cancel-me" }));
    assert.ok(queue.cancel(a.id));
    assert.equal(queue.get(a.id)?.status, "cancelled");

    const b = queue.enqueue(input({ title: "running" }));
    queue.claimNext();
    assert.equal(queue.cancel(b.id), null, "running not cancellable");
    assert.equal(queue.get(b.id)?.status, "running");
    queue.close();
  });

  await check("update applies whitelisted patches and ignores unknown keys", async () => {
    const queue = await makeQueue();
    const t = queue.enqueue(input());
    const updated = queue.update(t.id, {
      title: "renamed",
      priority: 3,
      // @ts-expect-error unknown key must be ignored, not crash
      nonexistent: "x",
    } as never);
    assert.ok(updated);
    assert.equal(updated.title, "renamed");
    assert.equal(updated.priority, 3);
    queue.close();
  });

  await check("listRuns records run history via startRun/finishRun", async () => {
    const queue = await makeQueue();
    const t = queue.enqueue(input());
    queue.claimNext();
    queue.startRun(t.id, 1, Date.now());
    queue.finishRun(t.id, 1, "done", { finishedAt: Date.now(), preview: "res" });
    const runs = queue.listRuns(t.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].attempt, 1);
    assert.equal(runs[0].status, "done");
    assert.equal(runs[0].preview, "res");
    queue.close();
  });

  console.log(`\n${passed} assertion group(s) passed, ${failed} failed`);

  // Cleanup only when everything passed; leave the tmp dir for post-mortem otherwise.
  if (!process.exitCode) {
    fs.rmSync(TMP, { recursive: true, force: true });
  }
}

void main().catch((error) => {
  console.error("FATAL", error);
  process.exitCode = 1;
});
