import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MosaicTerminalModule } from "../../electron/integrations/tools/modules/mosaic-terminal";
import { readAgentsStored, writeAgents } from "../../electron/agents";

/**
 * Targeted tests for the read_output poll-escalation guard in MosaicTerminal.
 * Companion to tests/tools/mosaic-terminal.test.ts, which stays untouched.
 *
 * The guard escalates a read_output call on a still-running process to the
 * blocking wait path only when the poll streak is BOTH repeated (3+ identical
 * output lengths) AND sustained (span >= 3s). These tests pin each half of
 * that conjunction, the reset-on-new-output rule, and the never-wait-on-exited
 * guarantee. The 3s/3-read constants are not exported, so the cases use
 * behavioral margins around them (sub-3s polling windows for the negative
 * cases, a 5s-lived process for the positive case) and will need adjusting if
 * the guard constants ever change.
 */

const AGENT = "esc-agent";
const desktop = path.join(os.homedir(), "Desktop");
const scratchName = `.mosaic-terminal-esc-test-${process.pid}`;
const scratchDir = path.join(desktop, scratchName);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Rejects if the wrapped promise has not settled within `ms` — turns a
 * would-be hang (unexpected escalation) into a visible failure.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${label}: timed out after ${ms}ms (unexpected blocking?)`)),
        ms,
      );
      timer.unref?.();
    }),
  ]);
}

async function startNode(module: MosaicTerminalModule, code: string): Promise<string> {
  const start = module.tools.find((tool) => tool.name === "start_process")!;
  const result = await start.handler(
    { executable: "node", args: ["-e", code], cwd: scratchName },
    { agentId: AGENT },
  );
  assert.equal(result.success, true, `start_process failed: ${result.error ?? "unknown error"}`);
  return (result.data as { processId: string }).processId;
}

interface ReadData {
  status: string;
  output: string;
  exitCode: number | null;
  elapsedMs: number;
}

async function readOnce(
  module: MosaicTerminalModule,
  processId: string,
  timeoutMs: number,
  label: string,
): Promise<ReadData> {
  const read = module.tools.find((tool) => tool.name === "read_output")!;
  const result = await withTimeout(read.handler({ processId }, { agentId: AGENT }), timeoutMs, label);
  assert.equal(result.success, true, `${label}: read_output failed: ${result.error ?? ""}`);
  return result.data as ReadData;
}

async function stopProcess(module: MosaicTerminalModule, processId: string): Promise<void> {
  const stop = module.tools.find((tool) => tool.name === "stop_process")!;
  const result = await stop.handler({ processId }, { agentId: AGENT });
  assert.equal(result.success, true);
}

async function main(): Promise<void> {
  writeAgents([{ id: AGENT, name: "Escalation Test Agent", terminalAccess: true }]);
  const ids = readAgentsStored().map((agent) => String(agent.id));
  assert.ok(ids.includes(AGENT), "seed agent must be readable");

  fs.mkdirSync(scratchDir, { recursive: true });

  const module = new MosaicTerminalModule();

  // Case 1: a fast identical-read streak (span well under 3s) must NOT
  // escalate — the sustained-span half of the guard is required.
  {
    const processId = await startNode(module, "setTimeout(() => {}, 3000);");
    const t0 = Date.now();
    let reads = 0;
    while (Date.now() - t0 < 1200) {
      const data = await readOnce(module, processId, 2000, "case 1 read_output");
      reads += 1;
      assert.equal(data.status, "running", "no escalation may occur before the 3s span");
      await sleep(100);
    }
    assert.ok(reads >= 4, `expected several identical polls, got ${reads}`);
    await stopProcess(module, processId);
    console.log("PASS: fast identical streak (span < 3s) does not escalate");
  }

  // Case 2: new output resets the streak — an actively producing process
  // never escalates, even when polled well past the 3s span.
  {
    const processId = await startNode(
      module,
      "setInterval(() => console.log('tick'), 300); setTimeout(() => process.exit(0), 6000);",
    );
    const t0 = Date.now();
    let reads = 0;
    while (Date.now() - t0 < 4500) {
      const data = await readOnce(module, processId, 2000, "case 2 read_output");
      reads += 1;
      assert.equal(data.status, "running", "active output must prevent escalation");
      await sleep(120);
    }
    assert.ok(reads >= 4, `expected sustained polling, got ${reads}`);
    await stopProcess(module, processId);
    console.log("PASS: new output resets the streak (no escalation while producing)");
  }

  // Case 3: a repeated AND sustained identical streak escalates to the
  // blocking wait and returns the exited payload.
  {
    const processId = await startNode(
      module,
      "console.log('esc-sleeper-start'); setTimeout(() => {}, 5000);",
    );
    const durations: number[] = [];
    let escalatedIndex = -1;
    let last: ReadData | undefined;

    for (let i = 0; i < 40; i += 1) {
      const callStart = Date.now();
      const data = await readOnce(module, processId, 12000, "case 3 read_output");
      const duration = Date.now() - callStart;
      durations.push(duration);
      if (duration > 300 && escalatedIndex === -1) escalatedIndex = i;
      if (data.status === "exited") {
        last = data;
        break;
      }
      assert.equal(data.status, "running");
      await sleep(250);
    }

    assert.ok(last, "process must reach exited state via the poll loop");
    assert.ok(
      escalatedIndex >= 4,
      `escalation must not happen immediately (index ${escalatedIndex})`,
    );
    const escalatedDuration = durations[escalatedIndex];
    assert.ok(
      escalatedDuration !== undefined && escalatedDuration > 300,
      "the escalated read must have blocked until exit",
    );
    durations.slice(0, escalatedIndex).forEach((duration, i) => {
      assert.ok(duration < 300, `read ${i} must not block before escalation`);
    });
    assert.equal(last.exitCode, 0);
    assert.ok(last.output.includes("esc-sleeper-start"));
    assert.ok(
      last.elapsedMs >= 4000,
      "escalated payload must reflect the full process lifetime",
    );

    // Post-escalation: the streak was reset, and an exited process never waits.
    const after = await readOnce(module, processId, 2000, "case 3 post-escalation read");
    assert.equal(after.status, "exited");
    console.log("PASS: sustained identical streak escalates to a blocking wait");
  }

  // Case 4: exited processes never wait, no matter how often they are re-read.
  {
    const processId = await startNode(module, "console.log('esc-fast-done');");
    const wait = module.tools.find((tool) => tool.name === "wait_for_process")!;
    const waited = await wait.handler({ processId }, { agentId: AGENT });
    assert.equal(waited.success, true);
    assert.equal((waited.data as { status: string }).status, "exited");

    const t0 = Date.now();
    for (let i = 0; i < 6; i += 1) {
      const data = await readOnce(module, processId, 2000, "case 4 read_output");
      assert.equal(data.status, "exited", "exited processes must never block");
      assert.ok(data.output.includes("esc-fast-done"));
    }
    assert.ok(Date.now() - t0 < 2000, "repeated reads of an exited process must be fast");
    console.log("PASS: exited processes never wait");
  }

  await module.cleanup();
  console.log("PASS: MosaicTerminal read_output escalation guard");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });
