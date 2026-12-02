/**
 * Tool Registry — Type Definitions
 *
 * Base interfaces for the MosAIc tool system.
 * ToolModules wrap built-in features (Gmail, etc.) or external MCP servers
 * into a unified interface that the registry can manage.
 */

// =============================================================================
// Execution Context
// =============================================================================

/**
 * Context about who is executing a tool.
 * Threaded through the ToolRegistry so handlers can enforce access control.
 *
 * Two of the four fields are caller-supplied and two are not:
 *
 * - `agentId` and `turnHandle` arrive from the caller. Any renderer can send
 *   any `agentId`.
 * - `resolvedAgentId` and `turnId` are written only in the main process, by
 *   `resolveExecutionContext` in `registry.ts`, from `resolveTurn`. The
 *   `tools:execute` handler strips both off every incoming message before use,
 *   so a renderer-supplied value never survives.
 *
 * `resolvedAgentId === undefined` means the caller presented no turn, so the
 * call is unattributed.
 */
export interface ExecutionContext {
  /** The agent ID making the call (undefined for user-initiated calls). Caller-supplied: a claim. */
  agentId?: string;
  /**
   * Opaque handle from `turns:open`. Caller-supplied, but unforgeable and
   * bound to the sender. Stripped once resolved, so a tool handler never sees
   * it — the resolved fields below are what a handler reads.
   */
  turnHandle?: string;
  /** The agent `turnHandle` resolved to. Written in the main process only. */
  resolvedAgentId?: string;
  /** Stable non-secret label for the resolved turn, for correlating logs. Written in the main process only. */
  turnId?: string;
}

// =============================================================================
// Tool Definition
// =============================================================================

/** A single tool within a module */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  handler: (args: Record<string, unknown>, context?: ExecutionContext) => Promise<ToolResult>;
}

/**
 * Why a registry call failed, as a field rather than as prose.
 *
 * `no-such-module` means nobody here owns that name, and is the only value
 * that says anything about routing; `no-such-tool` means the module owns the
 * name and the tool inside it does not. A caller reads this field and never
 * the error sentence — reading the sentence is what let a domain refusal
 * containing the words "not found" be taken for a routing answer.
 */
export type ToolFailureReason = "no-such-module" | "no-such-tool";

/** Result returned by any tool handler */
export interface ToolResult {
  success: boolean;
  data?: unknown;
  error?: string;
  /** Set by the registry, never by a tool handler. See ToolFailureReason. */
  reason?: ToolFailureReason;
  /** Optional UI blocks for visual rendering (WASM tools) */
  ui?: unknown[];
  /** How the agent should handle this response: "display" (UI is the answer) or "analyze" (agent comments) */
  displayHint?: "display" | "analyze";
}

// =============================================================================
// Action Patterns (for parsing LLM responses)
// =============================================================================

/**
 * Regex pattern for detecting tool invocations in LLM text responses.
 * Used by the ActionParser to detect when the AI wants to call a tool
 * via action tags like [GMAIL_RECENT:5] instead of the MCP tool-calling protocol.
 */
export interface ActionPattern {
  pattern: RegExp;
  toolName: string;
  extractArgs: (match: RegExpMatchArray) => Record<string, unknown>;
}

// =============================================================================
// Tool Module
// =============================================================================

/**
 * A self-contained feature module.
 *
 * Each module encapsulates:
 * - Its tools (what it can do)
 * - Its system prompt (how the AI knows about it)
 * - Its action patterns (how to detect tool calls in LLM text)
 * - Its lifecycle (initialize/cleanup)
 *
 * Built-in modules (Gmail, etc.) implement this directly.
 * External MCP servers get wrapped into this via MCPBridge.
 */
export interface ToolModule {
  /** Unique identifier, e.g. "gmail", "mcp:trading-agent" */
  name: string;
  /** Human-readable name, e.g. "Gmail", "Trading Agent" */
  displayName: string;
  /** Tools provided by this module */
  tools: ToolDefinition[];
  /** System prompt fragment that teaches the AI about this module's capabilities */
  getSystemPrompt: () => string;
  /** Regex patterns for detecting tool calls in LLM text responses */
  actionPatterns: ActionPattern[];
  /** Called once at startup to initialize resources (OAuth, connections, etc.) */
  initialize?: () => Promise<void>;
  /** Called at shutdown to release resources */
  cleanup?: () => Promise<void>;
  /** Whether this module is currently usable (e.g. user is authenticated) */
  isAvailable?: () => Promise<boolean>;
}

// =============================================================================
// Info types (for renderer/UI)
// =============================================================================

/** Serializable module info for the renderer */
export interface ModuleInfo {
  name: string;
  displayName: string;
  toolCount: number;
  tools: Array<{ name: string; description: string }>;
}

/** Serializable action pattern for IPC transfer (RegExp can't cross IPC) */
export interface SerializedActionPattern {
  moduleName: string;
  toolName: string;
  pattern: string;
  flags: string;
}
