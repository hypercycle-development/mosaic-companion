// ─────────────────────────────────────────────────────────────────────────────
// MosAIc Bot — wires heartbeat, channels, skills, and memory into the Electron
// main process. Call initMosaicBot() after app.whenReady().
// ─────────────────────────────────────────────────────────────────────────────

import { app, ipcMain } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import path from "node:path";
import { mkdir } from "node:fs/promises";

import { startHeartbeatRunner } from "./heartbeat/runner.js";
import type { KnowledgeRetriever } from "./heartbeat/runner.js";
import { requestHeartbeatNow } from "./heartbeat/wake.js";
import { registerChannel } from "./channels/registry.js";
import { deliverMessage } from "./channels/deliver.js";
import { ipcChannelPlugin } from "./channels/adapters/ipc.js";
import { httpChannelPlugin } from "./channels/adapters/http.js";
import { loadSkillEntries, defaultSkillSources } from "./skills/loader.js";
import { buildEligibilityContext, buildSkillSnapshot, resolveSkillCommand } from "./skills/registry.js";
import { getMemoryManager } from "./memory/index.js";
import { callActiveLLM, callActiveLLMMessages } from "./llm.js";
import { startTaskRunner } from "./tasks/wire.js";
import { runSkillTurn, buildHeartbeatSystemPrompt, type ChatMessage } from "./skills/agentTurn.js";
import {
  extractKeywords,
  type CuratorCandidate,
  type CuratorCaller,
} from "./memory/inject.js";

// ── Renderer authorization ────────────────────────────────────────────────────
// Only the app's own top-frame renderer may drive the bot, memory, heartbeat and
// skill IPC surface. Mirrors integrations/ide/terminal.ts. Until
// setMosaicBotAuthorization() has run, every guarded handler fails closed.

const FORBIDDEN = "FORBIDDEN: Untrusted renderer";
let trustedRendererId: number | null = null;

export function setMosaicBotAuthorization(rendererId: number): void {
  trustedRendererId = rendererId;
}

function isTrustedRenderer(event: IpcMainInvokeEvent): boolean {
  return (
    trustedRendererId !== null &&
    event.sender.id === trustedRendererId &&
    event.senderFrame !== null &&
    event.senderFrame === event.sender.mainFrame
  );
}

function deny(): never {
  throw new Error(FORBIDDEN);
}

// ── App config ────────────────────────────────────────────────────────────────

type AppConfig = {
  channels: {
    ipc?: { enabled?: boolean };
    http?: { webhookUrl?: string; enabled?: boolean };
  };
};

const config: AppConfig = {
  channels: {
    ipc: { enabled: true },
    // http: { webhookUrl: "https://your-endpoint/webhook", enabled: true },
  },
};

// ── Handle ────────────────────────────────────────────────────────────────────

export type MosaicBotHandle = {
  stop(): Promise<void>;
};

// ── Memory Curator wiring ────────────────────────────────────────────────────
// Transport for the heartbeat's curated memory injection (memory/inject.ts).
// The host app wires the real transport (WasmLauncher → ext:memory-curator:inject)
// once the sandbox tool is running; until then the heartbeat uses the naive block.

let curatorRef: CuratorCaller | undefined;

/** Wire (or detach) the Memory Curator transport used by the heartbeat runner. */
export function setHeartbeatCuratorCaller(
  caller: CuratorCaller | undefined,
): void {
  curatorRef = caller;
  console.log(`[MosaicBot] Heartbeat curator ${caller ? "wired" : "detached"}`);
}

/** Minimal executor shape (mirrors ToolRegistry.executeTool's ToolResult). */
export type RegistryExecutor = (
  fullName: string,
  args: Record<string, unknown>,
  context?: { agentId?: string },
) => Promise<{
  success: boolean;
  data?: unknown;
  result?: unknown;
  error?: string;
}>;

/**
 * Build a CuratorCaller on top of the ToolRegistry.
 * Unwraps the ToolResult envelope; inject.ts's normaliser handles the rest.
 */
export function makeRegistryCuratorCaller(
  exec: RegistryExecutor,
): CuratorCaller {
  return async (input) => {
    const res = await exec(
      "ext:memory-curator:inject",
      input as unknown as Record<string, unknown>,
    );
    if (!res?.success) {
      throw new Error(res?.error ?? "curator call failed");
    }
    return res.data ?? res.result ?? res;
  };
}

// ── Knowledge Index retrieval wiring ─────────────────────────────────────────

let knowledgeRetrieverRef: KnowledgeRetriever | undefined;

/** Wire (or detach) the Knowledge Index retriever used by heartbeat. */
export function setHeartbeatKnowledgeRetriever(
  retriever: KnowledgeRetriever | undefined,
): void {
  knowledgeRetrieverRef = retriever;
  console.log(
    `[MosaicBot] Heartbeat Knowledge retriever ${retriever ? "wired" : "detached"}`,
  );
}

/**
 * Build a retriever on top of the Knowledge Base ToolRegistry module.
 * Search and read calls both carry agentId so Vault ACLs remain enforced.
 */
export function makeRegistryKnowledgeRetriever(
  exec: RegistryExecutor,
): KnowledgeRetriever {
  return async (query, maxResults, agentId) => {
    const search = await exec(
      "knowledge:search_knowledge",
      { query, k: Math.min(Math.max(maxResults, 1), 20) },
      { agentId },
    );

    if (!search?.success) {
      throw new Error(search?.error ?? "Knowledge search failed");
    }

    const searchData = search.data ?? search.result;
    if (!searchData || typeof searchData !== "object") return [];

    const results = (searchData as { results?: unknown }).results;
    if (!Array.isArray(results) || results.length === 0) return [];

    const valid = results.filter(
      (item): item is {
        id: string;
        path?: string;
        type?: string;
        summary?: string;
        score: number;
      } =>
        !!item &&
        typeof item === "object" &&
        typeof (item as { id?: unknown }).id === "string" &&
        typeof (item as { score?: unknown }).score === "number" &&
        Number.isFinite((item as { score: number }).score),
    );

    const maxScore = Math.max(0, ...valid.map((item) => item.score));
    if (maxScore <= 0) return [];

    const candidates: CuratorCandidate[] = [];

    for (const item of valid) {
      try {
        const read = await exec(
          "knowledge:read_knowledge",
          { id: item.id },
          { agentId },
        );

        if (!read?.success) {
          console.warn(
            `[Heartbeat] Skipping unreadable Knowledge doc ${item.id}:`,
            read?.error ?? "read failed",
          );
          continue;
        }

        const readData = read.data ?? read.result;
        if (!readData || typeof readData !== "object") continue;

        const docText = (readData as { text?: unknown }).text;
        if (typeof docText !== "string" || !docText.trim()) continue;

        const summary =
          typeof item.summary === "string" ? item.summary : "";
        const source =
          typeof item.path === "string" ? item.path : item.id;

        candidates.push({
          id: `knowledge:${item.id}`,
          score: Math.min(1, Math.max(0, item.score / maxScore)),
          text: `Source: ${source}\n${summary}\n\n${docText}`.slice(0, 20000),
          summary,
          keywords: extractKeywords(`${summary}\n${docText}`),
          type: typeof item.type === "string" ? item.type : "knowledge",
        });
      } catch (err) {
        console.warn(
          `[Heartbeat] Could not read Knowledge doc ${item.id}:`,
          err,
        );
      }
    }

    return candidates;
  };
}

// ── Init ──────────────────────────────────────────────────────────────────────

export async function initMosaicBot(): Promise<MosaicBotHandle> {
  const APP_DIR = path.join(app.getPath("userData"), "mosaicbot");
  const WORKSPACE_DIR = process.cwd();
  const MEMORY_DIR = path.join(app.getPath("desktop"), "mosaicbot-memory");
  await mkdir(MEMORY_DIR, { recursive: true });

  // 1. Channels
  registerChannel(ipcChannelPlugin);
  registerChannel(httpChannelPlugin);

  // 2. Skills
  const skillEntries = await loadSkillEntries(defaultSkillSources(APP_DIR, WORKSPACE_DIR));
  const eligibilityCtx = await buildEligibilityContext();
  const skillSnapshot = buildSkillSnapshot(skillEntries, eligibilityCtx);
  console.log(
    `[MosaicBot] ${skillSnapshot.skills.length} skills loaded:`,
    skillSnapshot.commandSpecs.map((s) => `/${s.name}`).join(", "),
  );

  // 3. Memory
  //
  // Option A — builtin SQLite (no external tools required):
  const memory = await getMemoryManager({
    backend: "builtin",
    config: {
      workspaceDir: MEMORY_DIR,
      dbPath: path.join(APP_DIR, "memory", "main.sqlite"),
      // Vector search via local Ollama embeddings (no external API key).
      // If Ollama isn't reachable the manager degrades to FTS-only instead of
      // failing, so memory search keeps working on machines without a model.
      embedding: {
        provider: "ollama",
        model: process.env.MOSAIC_EMBED_MODEL ?? "nomic-embed-text",
        baseUrl: process.env.OLLAMA_BASE_URL ?? "http://localhost:11434",
      },
      search: {
        vectorWeight: 0.7,
        textWeight: 0.3,
        temporalDecay: { enabled: true, halfLifeDays: 30 },
        mmr: { enabled: true, lambda: 0.7 },
      },
    },
  });
  //
  // Option B — QMD backend with SQLite fallback:
  // const memory = await getMemoryManager({
  //   backend: "qmd",
  //   config: {
  //     workspaceDir: WORKSPACE_DIR,
  //     agentId: "main",
  //     stateDir: APP_DIR,
  //     command: "qmd",
  //     update: { onBoot: true, intervalMs: 5 * 60_000 },
  //   },
  //   fallback: {
  //     workspaceDir: WORKSPACE_DIR,
  //     dbPath: path.join(APP_DIR, "memory", "main.sqlite"),
  //     embedding: { provider: "none" },
  //   },
  // });

  // 4. Heartbeat
  const heartbeat = startHeartbeatRunner({
    agents: [
      {
        agentId: "main",
        heartbeat: {
          enabled: true,
          intervalMs: 30 * 60_000,
          channel: "ipc",
          to: "renderer",
          ackMaxChars: 300,
          activeHours: { start: "09:00", end: "22:00" },
          // Search memory before each heartbeat tick and prepend relevant context
          memorySearch: {
            query: "pending tasks actions reminders",
            maxResults: 5,
            maxInjectedChars: 2000,
          },
        },
      },
    ],

    onReply: async ({ agentId, now, prompt }) => {
      console.log(`[Heartbeat] ${agentId} @ ${now.toISOString()}`);
      const system = await buildHeartbeatSystemPrompt(skillSnapshot);
      const reply = await callActiveLLM(
        prompt,
        system,
      );
      return reply ?? "HEARTBEAT_OK";
    },

    onDeliver: async (_agentId, channel, to, text) => {
      await deliverMessage({ cfg: config, channel, to, text });
    },

    onEvent: (evt) => {
      console.log(`[Heartbeat] ${evt.agentId} → ${evt.status}`, evt.preview ?? "");
    },

    memory,
    // Curated injection: delegates to the late-wired transport (see
    // setHeartbeatCuratorCaller). Unwired → null → runner falls back to the
    // naive "## Recalled Memory" block (fail-soft, no error noise).
    curator: (input) => {
      const c = curatorRef;
      return c ? c(input) : Promise.resolve(null);
    },
    knowledgeRetriever: (query, maxResults, agentId) => {
      const r = knowledgeRetrieverRef;
      return r ? r(query, maxResults, agentId) : Promise.resolve([]);
    },
  });

  // 5. Task Runner (Etappe 1 — docs/task-runner-integration-plan.md)
  // Persistent queue + scheduler loops for "main". Execution goes through
  // callActiveLLM (wire.ts adds the I6 hard timeout); results are delivered
  // over the same ipc channel the heartbeat uses. The queue starts empty —
  // tasks enter via the heartbeat TASK-parser (next milestone) and the
  // tasks:* IPC surface (Etappe 2).
  const tasks = await startTaskRunner({
    dbPath: path.join(APP_DIR, "tasks.sqlite"),
    agentIds: ["main"],
    execute: async (task, signal) =>
      callActiveLLM(task.prompt, undefined, task.agentId, signal),
    deliver: async (task, result) => {
      await deliverMessage({
        cfg: config,
        channel: "ipc",
        to: "renderer",
        text: `[Task] ${task.title}\n\n${result}`,
      });
    },
    onEvent: (evt) => {
      console.log(
        `[TaskRunner] ${evt.taskId} → ${evt.status}`,
        evt.reason ?? "",
        evt.preview ?? "",
      );
    },
  });

  // 6. IPC handlers

  // Renderer sends a user message
  ipcMain.handle("agent:send", async (event: IpcMainInvokeEvent, text: string) => {
    if (!isTrustedRenderer(event)) deny();
    const match = resolveSkillCommand(text, skillSnapshot.commandSpecs);
    if (match) console.log(`[Skill] ${match.spec.skillName}`, match.args);

    const callLLM = async (messages: ChatMessage[]): Promise<string> => {
      const reply = await callActiveLLMMessages(messages);
      if (reply === null) throw new Error("NO_ACTIVE_AGENT");
      return reply;
    };

    try {
      const result = await runSkillTurn({
        snapshot: skillSnapshot,
        userTask: text,
        callLLM,
        explicitInvocation: match
          ? { skill: match.spec.skillName, args: match.args ?? "" }
          : null,
      });
      return { type: "reply", text: result.reply, activation: result.activation };
    } catch (e) {
      if ((e as Error).message === "NO_ACTIVE_AGENT") {
        return { type: "error", text: "No active AI agent configured. Open Settings → AI Agents." };
      }
      throw e;
    }
  });

  // Memory search — called by renderer or agent pipeline
  ipcMain.handle("memory:search", async (event: IpcMainInvokeEvent, query: string, opts?: { maxResults?: number }) => {
    if (!isTrustedRenderer(event)) deny();
    return memory.search(query, opts);
  });

  // Memory file read — for agent tool use
  ipcMain.handle("memory:read", async (event: IpcMainInvokeEvent, relPath: string, from?: number, lines?: number) => {
    if (!isTrustedRenderer(event)) deny();
    return memory.readFile({ relPath, from, lines });
  });

  // Force memory re-index
  ipcMain.handle("memory:sync", async (event: IpcMainInvokeEvent) => {
    if (!isTrustedRenderer(event)) deny();
    await memory.sync({ reason: "manual", force: true });
    return memory.status();
  });

  // Memory status
  ipcMain.handle("memory:status", (event: IpcMainInvokeEvent) => {
    if (!isTrustedRenderer(event)) deny();
    return memory.status();
  });

  // Trigger heartbeat from renderer
  ipcMain.handle("heartbeat:trigger", (event: IpcMainInvokeEvent, agentId?: string) => {
    if (!isTrustedRenderer(event)) deny();
    requestHeartbeatNow({ agentId, reason: "action", priority: 3 });
    return { ok: true };
  });

  // Skill list for renderer UI
  ipcMain.handle("skills:list", (event: IpcMainInvokeEvent) => {
    if (!isTrustedRenderer(event)) deny();
    return skillSnapshot.commandSpecs.map((s) => ({ name: s.name, description: s.description }));
  });

  // Enqueue a task (Etappe 1 — docs/task-runner-integration-plan.md).
  // Renderer-originated → origin "user" → queued immediately (I7 only gates
  // heartbeat-originated tasks). agentId is fixed to "main": the only agent
  // with a scheduler loop in this stage. Fail-closed input validation.
  ipcMain.handle(
    "tasks:enqueue",
    async (
      event: IpcMainInvokeEvent,
      input: { title?: unknown; prompt?: unknown; priority?: unknown },
    ) => {
      if (!isTrustedRenderer(event)) deny();
      if (
        typeof input?.title !== "string" ||
        !input.title.trim() ||
        typeof input?.prompt !== "string" ||
        !input.prompt.trim()
      ) {
        throw new Error("tasks:enqueue requires non-empty title and prompt");
      }
      const priority =
        input.priority === 0 ||
        input.priority === 1 ||
        input.priority === 2 ||
        input.priority === 3
          ? input.priority
          : undefined;
      return tasks.queue.enqueue({
        agentId: "main",
        title: input.title.trim(),
        prompt: input.prompt.trim(),
        ...(priority !== undefined ? { priority } : {}),
        origin: "user",
      });
    },
  );

  return {
    async stop() {
      heartbeat.stop();
      await tasks.stop();
      await memory.close();
    },
  };
}
