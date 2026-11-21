// ─────────────────────────────────────────────────────────────────────────────
// Heartbeat runner — schedules periodic LLM calls per agent
// Mirrors src/infra/heartbeat-runner.ts from OpenMosaic
//
// Flow per tick:
//   1. Check active hours → skip if outside window
//   2. Call onReply(ctx) → get LLM response
//   3. Strip HEARTBEAT_OK token variants
//   4. If remaining text > ackMaxChars → deliver as alert via onDeliver()
//   5. Emit event for monitoring
// ─────────────────────────────────────────────────────────────────────────────

import type {
  HeartbeatAgentConfig,
  HeartbeatConfig,
  HeartbeatEvent,
  ActiveHours,
  WakeRequest,
} from "./types.js";
import type { MemorySearchManager } from "../memory/types.js";
import {
  curateCandidates,
  formatMemoryContext,
  resultsToCuratorCandidates,
  type CuratorCandidate,
  type CuratorCaller,
  type InjectParams,
} from "../memory/inject.js";
import { requestHeartbeatNow, setHeartbeatWakeHandler } from "./wake.js";

// All surface forms of the HEARTBEAT_OK acknowledgement token
const TOKEN_RE = /(\*\*HEARTBEAT_OK\*\*|<b>HEARTBEAT_OK<\/b>|HEARTBEAT_OK)/g;

export type HeartbeatContext = {
  agentId: string;
  prompt: string;
  now: Date;
};

export type HeartbeatReplyFn = (
  ctx: HeartbeatContext,
) => Promise<string | null>;
export type HeartbeatDeliverFn = (
  agentId: string,
  channel: string,
  to: string,
  text: string,
) => Promise<void>;
export type HeartbeatEventListener = (evt: HeartbeatEvent) => void;

export type KnowledgeRetriever = (
  query: string,
  maxResults: number,
  agentId: string,
) => Promise<CuratorCandidate[]>;

export type HeartbeatRunnerOptions = {
  agents: HeartbeatAgentConfig[];
  onReply: HeartbeatReplyFn;
  onDeliver: HeartbeatDeliverFn;
  onEvent?: HeartbeatEventListener;
  memory?: MemorySearchManager;
  /** Retrieves Knowledge Index candidates; results are curated before injection. */
  knowledgeRetriever?: KnowledgeRetriever;
  /**
   * Optional Memory Curator transport (memory/inject.ts contract).
   * When set, retrieved chunks are curated by the memory-curator WASM tool
   * before injection. Any failure degrades to the naive block below.
   */
  curator?: CuratorCaller;
  /** Tuning for the curator call (defaults come from INJECT_DEFAULTS). */
  curatorParams?: InjectParams;
};

export type HeartbeatRunner = {
  stop(): void;
  triggerNow(agentId?: string): void;
};

type AgentState = {
  agentId: string;
  cfg: HeartbeatConfig;
  lastRunAt: number;
  nextDueAt: number;
  timer: ReturnType<typeof setTimeout> | null;
};

export function startHeartbeatRunner(
  opts: HeartbeatRunnerOptions,
): HeartbeatRunner {
  const states = new Map<string, AgentState>();
  let stopped = false;

  for (const agentCfg of opts.agents) {
    if (!agentCfg.heartbeat.enabled) continue;
    const state: AgentState = {
      agentId: agentCfg.agentId,
      cfg: agentCfg.heartbeat,
      lastRunAt: 0,
      nextDueAt: Date.now() + agentCfg.heartbeat.intervalMs,
      timer: null,
    };
    states.set(agentCfg.agentId, state);
    scheduleAgent(state);
  }

  // Allow external events (exec complete, cron, hooks) to fire heartbeats immediately
  const removeWake = setHeartbeatWakeHandler(
    async (requests: WakeRequest[]) => {
      if (stopped) return;
      const ids = new Set(
        requests.map((r) => r.agentId).filter(Boolean) as string[],
      );
      const targets = ids.size > 0 ? ids : new Set(states.keys());
      for (const id of targets) {
        const state = states.get(id);
        if (state) await runHeartbeat(state);
      }
    },
  );

  function scheduleAgent(state: AgentState): void {
    if (stopped || state.timer) return;
    const delay = Math.max(0, state.nextDueAt - Date.now());
    state.timer = setTimeout(async () => {
      state.timer = null;
      if (!stopped) {
        await runHeartbeat(state);
        state.lastRunAt = Date.now();
        state.nextDueAt = state.lastRunAt + state.cfg.intervalMs;
        scheduleAgent(state);
      }
    }, delay);
  }

  async function runHeartbeat(state: AgentState): Promise<void> {
    const { agentId, cfg } = state;
    const startedAt = Date.now();

    if (cfg.activeHours && !isWithinActiveHours(cfg.activeHours)) {
      emit({
        ts: startedAt,
        agentId,
        status: "skipped",
        reason: "quiet-hours",
      });
      return;
    }

    const basePrompt =
      cfg.prompt ??
      "Check HEARTBEAT.md for pending tasks. If nothing needs attention, reply HEARTBEAT_OK.";

    const prompt = await buildPromptWithMemory(
      basePrompt,
      cfg,
      opts.memory,
      opts.curator,
      opts.curatorParams,
      opts.knowledgeRetriever,
      agentId,
    );

    let rawReply: string | null = null;
    try {
      rawReply = await opts.onReply({
        agentId,
        prompt,
        now: new Date(startedAt),
      });
    } catch (err) {
      emit({
        ts: startedAt,
        agentId,
        status: "failed",
        reason: String(err),
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const durationMs = Date.now() - startedAt;

    if (!rawReply?.trim()) {
      emit({ ts: startedAt, agentId, status: "ok-empty", durationMs });
      return;
    }

    const alert = stripHeartbeatToken(rawReply, cfg.ackMaxChars ?? 300);
    if (alert === null) {
      emit({ ts: startedAt, agentId, status: "ok-token", durationMs });
      return;
    }

    const channel = cfg.channel ?? "ipc";
    const to = cfg.to ?? agentId;
    try {
      await opts.onDeliver(agentId, channel, to, alert);
      emit({
        ts: startedAt,
        agentId,
        status: "sent",
        channel,
        preview: alert.slice(0, 120),
        durationMs,
      });
    } catch (err) {
      emit({
        ts: startedAt,
        agentId,
        status: "failed",
        reason: String(err),
        durationMs,
      });
    }
  }

  function emit(evt: HeartbeatEvent): void {
    opts.onEvent?.(evt);
  }

  return {
    stop() {
      stopped = true;
      removeWake();
      for (const s of states.values()) {
        if (s.timer) clearTimeout(s.timer);
      }
      states.clear();
    },
    triggerNow(agentId?: string) {
      requestHeartbeatNow({ agentId, reason: "action", priority: 3 });
    },
  };
}

/**
 * Retrieve SQLite and Knowledge Index candidates independently.
 * All Knowledge content must pass through the Memory Curator before injection.
 */
async function buildPromptWithMemory(
  base: string,
  cfg: HeartbeatConfig,
  memory: MemorySearchManager | undefined,
  curator?: CuratorCaller,
  curatorParams?: InjectParams,
  knowledgeRetriever?: KnowledgeRetriever,
  agentId = "main",
): Promise<string> {
  if (!cfg.memorySearch) return base;

  const ms = cfg.memorySearch;
  const query = ms.query ?? "pending tasks actions reminders";
  const maxResults = ms.maxResults ?? 5;
  const maxChars = ms.maxInjectedChars ?? 2000;

  let chunks: Awaited<ReturnType<MemorySearchManager["search"]>> = [];
  if (memory) {
    try {
      // FTS5 uses AND semantics, so search each query term independently.
      const sqliteQueries = [...new Set(
        query.split(/\s+/).map((q) => q.trim()).filter(Boolean),
      )];

      const results = await Promise.all(
        sqliteQueries.map((q) => memory.search(q, { maxResults })),
      );

      // Deduplicate identical chunks and retain their highest score.
      const unique = new Map<string, (typeof chunks)[number]>();
      for (const result of results.flat()) {
        const key = `${result.path}:${result.startLine}:${result.endLine}`;
        const existing = unique.get(key);
        if (!existing || result.score > existing.score) {
          unique.set(key, result);
        }
      }

      chunks = [...unique.values()]
        .sort((a, b) => b.score - a.score)
        .slice(0, maxResults);
    } catch (err) {
      console.warn("[Heartbeat] SQLite memory search failed:", err);
    }
  }

  let knowledgeCandidates: CuratorCandidate[] = [];
  if (knowledgeRetriever) {
    try {
      knowledgeCandidates = await knowledgeRetriever(query, maxResults, agentId);
    } catch (err) {
      console.warn("[Heartbeat] Knowledge retrieval failed:", err);
    }
  }

  const sqliteCandidates = resultsToCuratorCandidates(chunks);
  const allCandidates = [...sqliteCandidates, ...knowledgeCandidates];
  console.info(
    `[Heartbeat] Memory candidates: sqlite=${sqliteCandidates.length}, knowledge=${knowledgeCandidates.length}, total=${allCandidates.length}`,
  );

  if (allCandidates.length === 0) return base;

  // Curator is the only path for Knowledge content injection.
  if (curator) {
    const curated = await curateCandidates(allCandidates, curator, {
      ...curatorParams,
      tokenBudget: curatorParams?.tokenBudget ?? maxChars,
    });
    if (curated.ok) {
      const selectedKnowledge = curated.output.selected.filter(
        (item) => item.id.startsWith("knowledge:"),
      ).length;
      console.info(
        `[Heartbeat] Curator inject: selected=${curated.output.selected.length}, selectedKnowledge=${selectedKnowledge}, omitted=${curated.output.omitted.length}, estimatedTokens=${curated.output.estimatedTokens}`,
      );
      const block = formatMemoryContext(curated.contextBlock);
      return block ? `${block}\\n\\n---\\n\\n${base}` : base;
    }
  }

  // Fail-soft fallback: preserve the existing SQLite-only behavior.
  // Never inject Knowledge content without successful curation.
  const lines: string[] = [];
  let chars = 0;
  for (const c of chunks) {
    const block = `### ${c.source} (score ${c.score.toFixed(2)})\\n${c.snippet}`;
    if (chars + block.length > maxChars) break;
    lines.push(block);
    chars += block.length + 1;
  }

  if (!lines.length) return base;

  const memoryBlock = `## Recalled Memory\\n\\n${lines.join("\\n\\n")}`;
  return `${memoryBlock}\\n\\n---\\n\\n${base}`;
}

/**
 * Strip all HEARTBEAT_OK token variants from a response.
 * Returns null  → remaining text ≤ ackMaxChars (suppress delivery).
 * Returns string → actual alert text worth delivering.
 */
function stripHeartbeatToken(raw: string, ackMaxChars: number): string | null {
  const stripped = raw.replace(TOKEN_RE, "").trim();
  return !stripped || stripped.length <= ackMaxChars ? null : stripped;
}

function isWithinActiveHours(hours: ActiveHours): boolean {
  const now = new Date();
  const toMin = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    return h * 60 + m;
  };
  const startMin = toMin(hours.start);
  const endMin = toMin(hours.end);
  const cur = now.getHours() * 60 + now.getMinutes();
  // Handle wrap-around (e.g. 22:00–06:00)
  return endMin > startMin
    ? cur >= startMin && cur < endMin
    : cur >= startMin || cur < endMin;
}
