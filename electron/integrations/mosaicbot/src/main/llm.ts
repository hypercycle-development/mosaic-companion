// ─────────────────────────────────────────────────────────────────────────────
// Main-process LLM caller for MosaicBot
//
// Reads the active AI agent via the shared decrypting reader in
// electron/agents.ts (keys are encrypted at rest in ai-agents.json) and
// calls the configured provider. Mirrors AIService (src/services/AIService.ts)
// but runs in the Electron main process where API keys are safe and there is
// no renderer context.
//
// Usage:
//   const reply = await callActiveLLM(prompt, systemPrompt, agentId, signal);
//   if (!reply) // no active agent configured
// ─────────────────────────────────────────────────────────────────────────────

import { readAgents } from "../../../../agents";

// Mirrors AIAgentConfig from src/types/ai.ts
interface AgentConfig {
  id: string;
  name: string;
  provider: "claude" | "openai" | "gemini" | "ollama" | "custom" | "hypercycle";
  apiKey: string;
  baseUrl?: string;
  model: string;
  maxTokens?: number;
  temperature?: number;
  isActive: boolean;
}

type Message = { role: string; content: string };

// ── Agent resolution ──────────────────────────────────────────────────────────

function readAgentConfigs(): AgentConfig[] {
  return readAgents() as unknown as AgentConfig[];
}

function readActiveAgent(): AgentConfig | null {
  return readAgentConfigs().find((a) => a.isActive) ?? null;
}

function readAgentById(id: string): AgentConfig | null {
  return readAgentConfigs().find((a) => a.id === id) ?? null;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Call the first active AI agent with a full message history (multi-turn).
 * Used by the skill turn loop (agentTurn.runSkillTurn) which needs to send
 * system + user + assistant turns, not just a single prompt string.
 */
export async function callActiveLLMMessages(
  messages: Message[],
  systemPrompt?: string,
  agentId?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const agent = agentId ? readAgentById(agentId) : readActiveAgent();
  if (!agent) {
    console.warn(
      agentId
        ? `[MosaicBot/LLM] Agent "${agentId}" not found in ai-agents.json.`
        : `[MosaicBot/LLM] No active AI agent configured. Open Settings → AI Agents and set one as active.`,
    );
    return null;
  }

  console.log(`[MosaicBot/LLM] Using agent "${agent.name}" (${agent.provider}/${agent.model})`);

  try {
    switch (agent.provider) {
      case "claude":
        return await callClaude(agent, messages, systemPrompt, signal);
      case "openai":
      case "custom":
        return await callOpenAI(agent, messages, systemPrompt, signal);
      case "gemini":
        return await callGemini(agent, messages, systemPrompt, signal);
      case "ollama":
        return await callOllama(agent, messages, systemPrompt, signal);
      case "hypercycle":
        console.warn(
          `[MosaicBot/LLM] Hypercycle provider needs token + stream steps; skipping LLM call.`,
        );
        return null;
      default:
        throw new Error(`Unknown provider: ${(agent as AgentConfig).provider}`);
    }
  } catch (e) {
    // An aborted call must propagate: the caller (e.g. TaskRunner's timeout)
    // owns the abort, and swallowing it as `null` would make the caller treat
    // a timeout as "no agent configured" and fall back to HEARTBEAT_OK.
    if (signal?.aborted || (e instanceof Error && e.name === "AbortError")) {
      throw e;
    }
    console.error(`[MosaicBot/LLM] Call failed (${agent.provider}):`, e);
    return null;
  }
}

/**
 * Call the first active AI agent with a single prompt (convenience wrapper).
 * Returns null (and logs a warning) when no active agent is configured.
 * The caller is responsible for falling back to HEARTBEAT_OK.
 */
export async function callActiveLLM(
  prompt: string,
  systemPrompt?: string,
  agentId?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  return callActiveLLMMessages(
    [{ role: "user", content: prompt }],
    systemPrompt,
    agentId,
    signal,
  );
}

// ── Provider implementations ──────────────────────────────────────────────────

async function callClaude(
  agent: AgentConfig,
  messages: Message[],
  systemPrompt?: string,
  signal?: AbortSignal,
): Promise<string> {
  const body: Record<string, unknown> = {
    model: agent.model,
    max_tokens: agent.maxTokens ?? 1024,
    temperature: agent.temperature ?? 0.7,
    messages,
  };
  if (systemPrompt) body.system = systemPrompt;

  const res = await fetch(
    `${agent.baseUrl ?? "https://api.anthropic.com"}/v1/messages`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": agent.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
      signal,
    },
  );

  if (!res.ok) throw new Error(`Claude ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as { content: Array<{ text: string }> };
  return data.content[0].text;
}

async function callOpenAI(
  agent: AgentConfig,
  messages: Message[],
  systemPrompt?: string,
  signal?: AbortSignal,
): Promise<string> {
  const allMessages: Message[] = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...messages]
    : messages;

  const res = await fetch(
    `${agent.baseUrl ?? "https://api.openai.com"}/v1/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${agent.apiKey}`,
      },
      body: JSON.stringify({
        model: agent.model,
        max_tokens: agent.maxTokens ?? 1024,
        temperature: agent.temperature ?? 0.7,
        messages: allMessages,
      }),
      signal,
    },
  );

  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as {
    choices: Array<{ message: { content: string } }>;
  };
  return data.choices[0].message.content;
}

async function callGemini(
  agent: AgentConfig,
  messages: Message[],
  systemPrompt?: string,
  signal?: AbortSignal,
): Promise<string> {
  const baseUrl = agent.baseUrl ?? "https://generativelanguage.googleapis.com";
  const url = `${baseUrl}/v1beta/models/${agent.model}:generateContent?key=${agent.apiKey}`;

  const contents = messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents,
      ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
      generationConfig: {
        maxOutputTokens: agent.maxTokens ?? 1024,
        temperature: agent.temperature ?? 0.7,
      },
    }),
    signal,
  });

  if (!res.ok) throw new Error(`Gemini ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as {
    candidates: Array<{ content: { parts: Array<{ text: string }> } }>;
  };
  return data.candidates[0].content.parts[0].text;
}

async function callOllama(
  agent: AgentConfig,
  messages: Message[],
  systemPrompt?: string,
  signal?: AbortSignal,
): Promise<string> {
  const allMessages: Message[] = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...messages]
    : messages;

  const res = await fetch(
    `${agent.baseUrl ?? "http://localhost:11434"}/api/chat`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: agent.model,
        messages: allMessages,
        stream: false,
      }),
      signal,
    },
  );

  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as { message: { content: string } };
  return data.message.content;
}
