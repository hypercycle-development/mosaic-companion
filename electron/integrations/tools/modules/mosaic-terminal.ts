import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExecutionContext, ToolModule, ToolResult } from "../types";
import { readAgentsStored } from "../../../agents";

const DESKTOP = path.join(os.homedir(), "Desktop");
const MAX_PROCESSES = 3;
const MAX_RUNTIME_MS = 10 * 60 * 1000;
const MAX_OUTPUT_CHARS = 64 * 1024;
const MAX_ARGUMENTS = 64;
const MAX_ARGUMENT_LENGTH = 4096;
/** Guard: a read_output poll streak must span at least this long before escalating to a blocking wait. */
const ESCALATE_MIN_SPAN_MS = 3000;

const EXECUTABLES: Record<string, string> = {
  npm: path.join(os.homedir(), ".nvm/versions/node/v20.20.2/bin/npm"),
  node: path.join(os.homedir(), ".nvm/versions/node/v20.20.2/bin/node"),
  git: "/usr/bin/git",
};

type ProcessStatus = "running" | "exited" | "killed" | "error";

interface ProcessRecord {
  id: string;
  agentId: string;
  child: ChildProcess;
  status: ProcessStatus;
  output: string;
  truncated: boolean;
  exitCode: number | null;
  startedAt: number;
  timer: ReturnType<typeof setTimeout>;
  killTimer?: ReturnType<typeof setTimeout>;
  /** Tool-layer guard: consecutive identical read_output calls (same output length) while running. */
  readStreak?: number;
  lastReadOutputLen?: number;
  readStreakStartedAt?: number;
}

const processes = new Map<string, ProcessRecord>();

function signalProcessGroup(record: ProcessRecord, signal: NodeJS.Signals): void {
  const pid = record.child.pid;

  if (process.platform === "win32" || typeof pid !== "number") {
    try { record.child.kill(signal); } catch {}
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      try { record.child.kill(signal); } catch {}
    }
  }
}

function stopProcessGroup(record: ProcessRecord): void {
  signalProcessGroup(record, "SIGTERM");

  if (record.killTimer) clearTimeout(record.killTimer);

  record.killTimer = setTimeout(() => {
    signalProcessGroup(record, "SIGKILL");
    delete record.killTimer;
  }, 1500);

  record.killTimer.unref?.();
}

function failure(code: ToolResult["code"], error: string): ToolResult {
  return { success: false, code, error };
}

function getAgentId(context?: ExecutionContext): string | null {
  const id = context?.agentId;
  return typeof id === "string" && id.trim() ? id : null;
}

/**
 * MosaicTerminal is opt-in per agent: the agent's `terminalAccess` flag
 * (AI settings checkbox) must be true. Re-checked on every tool call so
 * toggling the setting takes effect immediately.
 */
function isTerminalAccessEnabled(agentId: string): boolean {
  try {
    return readAgentsStored().some(
      (agent) => String(agent.id) === agentId && agent.terminalAccess === true,
    );
  } catch {
    return false;
  }
}

async function resolveWorkingDirectory(relativePath: unknown): Promise<string> {
  if (typeof relativePath !== "string" || relativePath.trim() === "") {
    throw new Error("cwd must be a non-empty path relative to Desktop");
  }

  if (path.isAbsolute(relativePath)) {
    throw new Error("Absolute working-directory paths are not allowed");
  }

  const desktopReal = await fs.realpath(DESKTOP);
  const candidate = path.resolve(desktopReal, relativePath);
  const candidateReal = await fs.realpath(candidate);
  const relative = path.relative(desktopReal, candidateReal);

  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("Working directory must remain inside Desktop");
  }

  const stat = await fs.stat(candidateReal);
  if (!stat.isDirectory()) {
    throw new Error("Working directory is not a directory");
  }

  return candidateReal;
}

function appendOutput(record: ProcessRecord, chunk: Buffer | string): void {
  const text = chunk.toString();
  const remaining = MAX_OUTPUT_CHARS - record.output.length;

  if (remaining <= 0) {
    record.truncated = true;
    return;
  }

  record.output += text.slice(0, remaining);
  if (text.length > remaining) record.truncated = true;
}

function finish(record: ProcessRecord, status: ProcessStatus, code: number | null): void {
  if (record.status !== "running") return;
  record.status = status;
  record.exitCode = code;
  clearTimeout(record.timer);
}

async function startProcess(args: Record<string, unknown>, context?: ExecutionContext): Promise<ToolResult> {
  const agentId = getAgentId(context);
  if (!agentId) return failure("FORBIDDEN", "An authorized agent is required");
  if (!isTerminalAccessEnabled(agentId)) {
    return failure("FORBIDDEN", "Terminal access is disabled for this agent (enable it in AI settings)");
  }

  const executable = args.executable;
  const argv = args.args;
  if (typeof executable !== "string" || !Object.hasOwn(EXECUTABLES, executable)) {
    return failure("INVALID_REQUEST", "Allowed executables: npm, node, git");
  }
  if (
    !Array.isArray(argv) ||
    argv.length > MAX_ARGUMENTS ||
    !argv.every((value) =>
      typeof value === "string" &&
      value.length <= MAX_ARGUMENT_LENGTH &&
      !value.includes("\0")
    )
  ) {
    return failure("INVALID_REQUEST", "args must be an array of at most 64 strings");
  }

  let cwd: string;
  try {
    cwd = await resolveWorkingDirectory(args.cwd);
  } catch (error) {
    return failure("INVALID_REQUEST", (error as Error).message);
  }

  const runningForAgent = [...processes.values()].filter(
    (record) => record.agentId === agentId && record.status === "running",
  ).length;

  if (runningForAgent >= MAX_PROCESSES) {
    return failure("INVALID_REQUEST", `Maximum ${MAX_PROCESSES} running processes per agent`);
  }

  const id = randomUUID();
  const child = spawn(EXECUTABLES[executable], argv as string[], {
    cwd,
    detached: true,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: `${path.dirname(EXECUTABLES.npm)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: os.homedir(),
      USER: os.userInfo().username,
      LANG: process.env.LANG ?? "en_US.UTF-8",
    },
  });

  const record: ProcessRecord = {
    id,
    agentId,
    child,
    status: "running",
    output: "",
    truncated: false,
    exitCode: null,
    startedAt: Date.now(),
    timer: setTimeout(() => {
      if (record.status === "running") {
        stopProcessGroup(record);
        finish(record, "killed", null);
      }
    }, MAX_RUNTIME_MS),
  };

  processes.set(id, record);

  child.stdout?.on("data", (chunk: Buffer) => appendOutput(record, chunk));
  child.stderr?.on("data", (chunk: Buffer) => appendOutput(record, chunk));
  child.on("error", (error) => {
    appendOutput(record, `\nProcess error: ${error.message}`);
    finish(record, "error", null);
  });
  child.on("close", (code) => {
    if (record.status === "running") finish(record, "exited", code);
  });

  return {
    success: true,
    data: {
      processId: id,
      executable,
      cwd,
      status: record.status,
      maxRuntimeMs: MAX_RUNTIME_MS,
    },
  };
}

async function readOutput(args: Record<string, unknown>, context?: ExecutionContext): Promise<ToolResult> {
  const agentId = getAgentId(context);
  if (!agentId) return failure("FORBIDDEN", "An authorized agent is required");
  if (!isTerminalAccessEnabled(agentId)) {
    return failure("FORBIDDEN", "Terminal access is disabled for this agent (enable it in AI settings)");
  }

  const id = args.processId;
  if (typeof id !== "string") return failure("INVALID_REQUEST", "processId is required");

  const record = processes.get(id);
  if (!record || record.agentId !== agentId) {
    return failure("FORBIDDEN", "Process not found or not owned by this agent");
  }

  // Tool-layer guard: an agent that polls read_output on a still-running
  // process whose output is unchanged is often stuck in a loop. Escalate to
  // the existing wait_for_process blocking logic once the poll is both
  // repeated (3+ identical reads) and sustained (the streak spans >= 3s).
  // The sustained span keeps slow-starting processes safe: the existing test
  // suite polls at 100ms intervals and breaks as soon as expected output
  // appears, so its reads can repeat but never span 3s on a healthy process.
  // The streak resets whenever new output arrives, so polling a process that
  // is actively producing output never escalates. Exited processes never wait.
  if (record.status === "running") {
    const now = Date.now();
    const outputLen = record.output.length;
    if (record.lastReadOutputLen === outputLen) {
      record.readStreak = (record.readStreak ?? 0) + 1;
    } else {
      record.readStreak = 1;
      record.lastReadOutputLen = outputLen;
      record.readStreakStartedAt = now;
    }
    if (
      (record.readStreak ?? 0) >= 3 &&
      now - (record.readStreakStartedAt ?? now) >= ESCALATE_MIN_SPAN_MS
    ) {
      record.readStreak = 0;
      record.lastReadOutputLen = undefined;
      record.readStreakStartedAt = undefined;
      return await awaitExit(record);
    }
  } else {
    record.readStreak = 0;
    record.lastReadOutputLen = undefined;
    record.readStreakStartedAt = undefined;
  }

  return {
    success: true,
    data: {
      processId: record.id,
      status: record.status,
      output: record.output,
      truncated: record.truncated,
      exitCode: record.exitCode,
      elapsedMs: Date.now() - record.startedAt,
    },
  };
}

const WAIT_POLL_INTERVAL_MS = 250;
const WAIT_CALL_TIMEOUT_MS = 9 * 60 * 1000;

/**
 * Blocks until the process exits or the per-call cap is reached. Shared by
 * wait_for_process and the read_output escalation guard. Safe because tool
 * calls have no host-level timeout; the caller can simply invoke this again
 * to keep waiting for long-running processes.
 */
async function awaitExit(record: ProcessRecord): Promise<ToolResult> {
  const deadline = Date.now() + WAIT_CALL_TIMEOUT_MS;
  while (record.status === "running" && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, WAIT_POLL_INTERVAL_MS));
  }

  return {
    success: true,
    data: {
      processId: record.id,
      status: record.status,
      output: record.output,
      truncated: record.truncated,
      exitCode: record.exitCode,
      elapsedMs: Date.now() - record.startedAt,
    },
  };
}

async function waitForProcess(args: Record<string, unknown>, context?: ExecutionContext): Promise<ToolResult> {
  const agentId = getAgentId(context);
  if (!agentId) return failure("FORBIDDEN", "An authorized agent is required");
  if (!isTerminalAccessEnabled(agentId)) {
    return failure("FORBIDDEN", "Terminal access is disabled for this agent (enable it in AI settings)");
  }

  const id = args.processId;
  if (typeof id !== "string") return failure("INVALID_REQUEST", "processId is required");

  const record = processes.get(id);
  if (!record || record.agentId !== agentId) {
    return failure("FORBIDDEN", "Process not found or not owned by this agent");
  }

  return awaitExit(record);
}

async function stopProcess(args: Record<string, unknown>, context?: ExecutionContext): Promise<ToolResult> {
  const agentId = getAgentId(context);
  if (!agentId) return failure("FORBIDDEN", "An authorized agent is required");
  if (!isTerminalAccessEnabled(agentId)) {
    return failure("FORBIDDEN", "Terminal access is disabled for this agent (enable it in AI settings)");
  }

  const id = args.processId;
  if (typeof id !== "string") return failure("INVALID_REQUEST", "processId is required");

  const record = processes.get(id);
  if (!record || record.agentId !== agentId) {
    return failure("FORBIDDEN", "Process not found or not owned by this agent");
  }

  if (record.status === "running") {
    stopProcessGroup(record);
    finish(record, "killed", null);
  }

  return { success: true, data: { processId: id, status: record.status } };
}

export class MosaicTerminalModule implements ToolModule {
  name = "MosaicTerminal";
  displayName = "Mosaic Terminal";

  tools = [
    {
      name: "start_process",
      description: "Start npm, node, or git with an argument array. cwd must be relative to Desktop, for example mosaic-filer/mosaic-companion. No shell commands, pipes, chaining, or redirection.",
      inputSchema: {
        type: "object",
        properties: {
          executable: { type: "string", enum: ["npm", "node", "git"] },
          args: { type: "array", items: { type: "string" }, maxItems: MAX_ARGUMENTS },
          cwd: { type: "string", description: "Existing directory relative to Desktop" },
        },
        required: ["executable", "args", "cwd"],
      },
      handler: startProcess,
    },
    {
      name: "read_output",
      description: "Read captured output and status for a process started by this agent.",
      inputSchema: {
        type: "object",
        properties: { processId: { type: "string" } },
        required: ["processId"],
      },
      handler: readOutput,
    },
    {
      name: "wait_for_process",
      description: "Block until a process started by this agent exits, or up to 9 minutes; returns the same payload as read_output. Call again to keep waiting.",
      inputSchema: {
        type: "object",
        properties: { processId: { type: "string" } },
        required: ["processId"],
      },
      handler: waitForProcess,
    },
    {
      name: "stop_process",
      description: "Stop a process started by this agent.",
      inputSchema: {
        type: "object",
        properties: { processId: { type: "string" } },
        required: ["processId"],
      },
      handler: stopProcess,
    },
  ];

  getSystemPrompt(): string {
    return [
      "MosaicTerminal is an explicitly authorized development process tool.",
      "Use only npm, node, or git with structured argument arrays.",
      "The working directory must be an existing path relative to Desktop.",
      "Never use shell syntax, command chaining, pipes, redirection, or shell interpreters.",
      "Keep process IDs private to the agent that started them.",
      "Use wait_for_process to block until a process exits (9-minute cap per call; call again to keep waiting).",
      "Use read_output to peek at current output and stop_process to stop a running process.",
      "Processes have a 10-minute runtime limit and output is capped at 64 KiB.",
      "Desktop path validation is not an operating-system sandbox; child processes run with the user's macOS account permissions.",
    ].join("\n");
  }

  actionPatterns = [];

  async cleanup(): Promise<void> {
    for (const record of processes.values()) {
      if (record.status === "running") {
        stopProcessGroup(record);
        finish(record, "killed", null);
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1600));
    processes.clear();
  }
}
