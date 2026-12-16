import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MosaicTerminalModule } from "../../electron/integrations/tools/modules/mosaic-terminal";
import { readAgentsStored, writeAgents } from "../../electron/agents";

/**
 * start_process is gated on the agent's `terminalAccess` flag, which lives in
 * `ai-agents.json` under the electron stub's throwaway userData dir. Seed it so
 * the authorized cases exercise the spawn path instead of FORBIDDEN.
 */
function seedAgents(): void {
  writeAgents([
    { id: "agent-a", name: "Terminal Test A", terminalAccess: true },
    { id: "agent-b", name: "Terminal Test B", terminalAccess: true },
  ]);
  const ids = readAgentsStored().map((agent) => String(agent.id));
  assert.ok(ids.includes("agent-a"), "seed agents must be readable");
}

/**
 * cwd is resolved relative to the real Desktop, so the test needs a scratch
 * directory that actually exists there. Creating one keeps the test independent
 * of whatever happens to live in the developer's Desktop.
 */
const desktop = path.join(os.homedir(), "Desktop");
const scratchName = `.mosaic-terminal-test-${process.pid}`;
const scratchDir = path.join(desktop, scratchName);

async function main(): Promise<void> {
  seedAgents();
  fs.mkdirSync(scratchDir, { recursive: true });

  const module = new MosaicTerminalModule();
  const start = module.tools.find((tool) => tool.name === "start_process")!;
  const read = module.tools.find((tool) => tool.name === "read_output")!;
  const stop = module.tools.find((tool) => tool.name === "stop_process")!;

  const denied = await start.handler({
    executable: "node",
    args: ["-e", "process.exit(0)"],
    cwd: scratchName,
  });
  assert.equal(denied.code, "FORBIDDEN");

  const deniedByFlag = await start.handler({
    executable: "node",
    args: ["-e", "process.exit(0)"],
    cwd: scratchName,
  }, { agentId: "agent-no-terminal" });
  assert.equal(deniedByFlag.code, "FORBIDDEN");

  const badExecutable = await start.handler({
    executable: "sh",
    args: ["-c", "echo unsafe"],
    cwd: scratchName,
  }, { agentId: "agent-a" });
  assert.equal(badExecutable.success, false);

  const badDirectory = await start.handler({
    executable: "node",
    args: ["-e", "process.exit(0)"],
    cwd: "../",
  }, { agentId: "agent-a" });
  assert.equal(badDirectory.success, false);

  const absoluteDirectory = await start.handler({
    executable: "node",
    args: ["-e", "process.exit(0)"],
    cwd: "/tmp",
  }, { agentId: "agent-a" });
  assert.equal(absoluteDirectory.success, false);

  const started = await start.handler({
    executable: "node",
    args: ["-e", "process.stdout.write('terminal-ok')"],
    cwd: scratchName,
  }, { agentId: "agent-a" });

  assert.equal(started.success, true);
  const processId = (started.data as { processId: string }).processId;
  assert.ok(processId);

  let output = "";
  for (let attempt = 0; attempt < 30; attempt++) {
    const result = await read.handler({ processId }, { agentId: "agent-a" });
    assert.equal(result.success, true);
    output = (result.data as { output: string }).output;
    if (output.includes("terminal-ok")) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(output.includes("terminal-ok"), "Expected Node process output");

  const otherRead = await read.handler({ processId }, { agentId: "agent-b" });
  assert.equal(otherRead.code, "FORBIDDEN");

  const otherStop = await stop.handler({ processId }, { agentId: "agent-b" });
  assert.equal(otherStop.code, "FORBIDDEN");

  const ownerStop = await stop.handler({ processId }, { agentId: "agent-a" });
  assert.equal(ownerStop.success, true);

  // Verify that stopping the detached process group also stops its child.
  const groupStart = await start.handler({
    executable: "node",
    args: [
      "-e",
      "const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log('CHILD_PID=' + c.pid); setInterval(() => {}, 1000);",
    ],
    cwd: scratchName,
  }, { agentId: "agent-a" });

  assert.equal(groupStart.success, true);
  const groupProcessId = (groupStart.data as { processId: string }).processId;

  let childPid: number | null = null;
  for (let attempt = 0; attempt < 30; attempt++) {
    const result = await read.handler({ processId: groupProcessId }, { agentId: "agent-a" });
    const match = (result.data as { output: string }).output.match(/CHILD_PID=(\d+)/);
    if (match) {
      childPid = Number(match[1]);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(childPid, "Expected child process PID in output");

  const groupStop = await stop.handler({ processId: groupProcessId }, { agentId: "agent-a" });
  assert.equal(groupStop.success, true);

  await new Promise((resolve) => setTimeout(resolve, 300));

  let childAlive = true;
  try {
    process.kill(childPid!, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") childAlive = false;
    else throw error;
  }
  assert.equal(childAlive, false, "Child process should be stopped with its process group");

  // wait_for_process: ownership, validation and blocking-until-exit behavior.
  const wait = module.tools.find((tool) => tool.name === "wait_for_process")!;

  const waitMissing = await wait.handler({}, { agentId: "agent-a" });
  assert.equal(waitMissing.code, "INVALID_REQUEST");

  const waitOther = await wait.handler({ processId }, { agentId: "agent-b" });
  assert.equal(waitOther.code, "FORBIDDEN");

  const waitStart = await start.handler({
    executable: "node",
    args: ["-e", "setTimeout(() => { console.log('wait-done'); }, 400);"],
    cwd: scratchName,
  }, { agentId: "agent-a" });
  assert.equal(waitStart.success, true);
  const waitProcessId = (waitStart.data as { processId: string }).processId;

  const waited = await wait.handler({ processId: waitProcessId }, { agentId: "agent-a" });
  assert.equal(waited.success, true);
  const waitedData = waited.data as { status: string; output: string; exitCode: number | null };
  assert.equal(waitedData.status, "exited");
  assert.equal(waitedData.exitCode, 0);
  assert.ok(waitedData.output.includes("wait-done"), "wait_for_process should return full output after exit");

  // Waiting on an already-exited process returns immediately with the same payload.
  const waitedAgain = await wait.handler({ processId: waitProcessId }, { agentId: "agent-a" });
  assert.equal(waitedAgain.success, true);
  assert.equal((waitedAgain.data as { status: string }).status, "exited");

  console.log("PASS: MosaicTerminal wait_for_process blocks to exit and enforces ownership");

  await module.cleanup();

  console.log("PASS: MosaicTerminal validation, output, ownership and stop");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });
