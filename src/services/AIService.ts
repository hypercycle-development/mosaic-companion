// AI Service - Handles API calls to different AI providers

import { AIAgentConfig, ChatMessage, AIProvider } from "../types/ai";
import {
  chatMessagesToHypercycleAimMessages,
  consumeHypercycleStream,
  extractTokenFromAimResponse,
  probeHypercycleStream,
  fetchHypercycleNonce,
  getHypercycleTxDriver,
  getHypercycleAimIndex,
  HYPERCYCLE_STREAM_PATH,
  isHypercycleBasechainConfig,
  postHypercycleAimRequest,
  resolveHypercycleAimBaseUrl,
  resolveHypercycleNonceServiceBaseUrlForConfig,
  resolveHypercycleSender,
  resolveHypercycleStreamBaseUrl,
  resolveHypercycleTxSignature,
  resolveHypercycleAimModel,
  txSenderForHypercycleStream,
  type HypercycleStreamCallbacks,
} from "./hypercycleAgent";

export interface OpenAIToolDef {
  type: "function";
  function: { name: string; description?: string; parameters?: Record<string, unknown> };
}

/** Accumulated native tool call from a streamed OpenAI-compatible response */
export interface StreamedToolCall {
  id: string;
  name: string;
  arguments: string;
}

interface StreamCallbacks {
  onToken: (token: string) => void;
  /** WP3 Scope 1: finishReason carries the SSE finish_reason ("stop" | "length" | "tool_calls" | …) when the provider sent one. */
  onComplete: (fullResponse: string, finishReason?: string) => void | Promise<void>;
  onError: (error: Error) => void | Promise<void>;
  /** Native tool calls detected in the stream (OpenAI-compatible providers only) */
  onToolCalls?: (toolCalls: StreamedToolCall[]) => void;
}


/**
 * Remove invalid native tool-call groups before sending OpenAI-compatible
 * requests. Stored conversation history is never modified.
 */
function sanitizeNativeToolHistory(messages: ChatMessage[]): ChatMessage[] {
  const sanitized: ChatMessage[] = [];
  let index = 0;

  while (index < messages.length) {
    const message = messages[index];

    if (message.role === "tool") {
      console.warn(
        "[AIService] Skipping orphan tool result:",
        message.toolCallId || message.id
      );
      index++;
      continue;
    }

    const calls =
      message.role === "assistant" && Array.isArray(message.toolCalls)
        ? message.toolCalls
        : [];

    if (calls.length === 0) {
      sanitized.push(message);
      index++;
      continue;
    }

    const callIds = calls.map((call) => call?.id);
    const validCalls = callIds.every(
      (id) => typeof id === "string" && id.trim().length > 0
    );
    const uniqueCallIds = new Set(callIds);

    // Collect only the consecutive tool results belonging to this group.
    let nextIndex = index + 1;
    const results: ChatMessage[] = [];

    while (
      nextIndex < messages.length &&
      messages[nextIndex].role === "tool"
    ) {
      results.push(messages[nextIndex]);
      nextIndex++;
    }

    const resultIds = results.map((result) => result.toolCallId);
    const validResults =
      validCalls &&
      uniqueCallIds.size === callIds.length &&
      results.length === callIds.length &&
      resultIds.every(
        (id) =>
          typeof id === "string" &&
          uniqueCallIds.has(id)
      ) &&
      new Set(resultIds).size === callIds.length;

    if (validResults) {
      sanitized.push(message, ...results);
    } else {
      console.warn(
        "[AIService] Skipping incomplete native tool-call group:",
        { callIds, resultIds }
      );

      // Preserve any ordinary assistant text, without the invalid tool calls.
      if (message.content?.trim()) {
        sanitized.push({ ...message, toolCalls: undefined });
      }
    }

    index = nextIndex;
  }

  return sanitized;
}

export class AIService {
  // Send message to Claude API
  static async sendToClaude(
    config: AIAgentConfig,
    messages: ChatMessage[],
    callbacks?: StreamCallbacks
  ): Promise<string> {
    const response = await fetch(
      `${config.baseUrl || "https://api.anthropic.com"}/v1/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": config.apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify({
          model: config.model,
          max_tokens: config.maxTokens || 4096,
          messages: messages.map((m) => ({
            role: m.role === "assistant" ? "assistant" : "user",
            content: m.content,
          })),
          stream: !!callbacks,
        }),
      }
    );

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error?.message || "Claude API error");
    }

    if (callbacks && response.body) {
      return this.handleStream(response.body, callbacks, "claude");
    }

    const data = await response.json();
    return data.content[0].text;
  }

  // Send message to OpenAI API (supports native tool calling)
  static async sendToOpenAI(
    config: AIAgentConfig,
    messages: ChatMessage[],
    callbacks?: StreamCallbacks,
    tools?: OpenAIToolDef[]
  ): Promise<string> {
        const sanitizedMessages = sanitizeNativeToolHistory(messages);

    console.log(
      "[AIService] OpenAI message structure:",
      sanitizedMessages.map((m, i) => ({
        index: i,
        role: m.role,
        toolCallIds:
          m.role === "assistant" ? m.toolCalls?.map((tc) => tc.id) : undefined,
        toolCallId: m.role === "tool" ? m.toolCallId : undefined,
      }))
    );

    const response = await fetch(
      `${config.baseUrl || "https://api.openai.com"}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: config.model,
          max_tokens: config.maxTokens || 4096,
          temperature: config.temperature || 0.7,
          messages: sanitizedMessages.map((m) => {
            // Native tool-calling protocol messages
            if (m.role === "tool") {
              return { role: "tool", content: m.content, tool_call_id: m.toolCallId };
            }
            if (m.role === "assistant" && m.toolCalls?.length) {
              return {
                role: "assistant",
                content: m.content || null,
                tool_calls: m.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: "function",
                  function: { name: tc.name, arguments: tc.arguments },
                })),
              };
            }
            return { role: m.role, content: m.content };
          }),
          ...(tools && tools.length > 0 ? { tools, tool_choice: "auto" } : {}),
          stream: !!callbacks,
        }),
      }
    );

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error?.message || "OpenAI API error");
    }

    if (callbacks && response.body) {
      return this.handleStream(response.body, callbacks, "openai");
    }

    const data = await response.json();
    const msg = data.choices?.[0]?.message;
    if (msg?.tool_calls?.length && callbacks?.onToolCalls) {
      callbacks.onToolCalls(
        msg.tool_calls.map((tc: any) => ({
          id: tc.id,
          name: tc.function?.name,
          arguments: tc.function?.arguments || "{}",
        }))
      );
    }
    return msg?.content ?? "";
  }

  // Send message to Gemini API
  static async sendToGemini(
    config: AIAgentConfig,
    messages: ChatMessage[],
    callbacks?: StreamCallbacks
  ): Promise<string> {
    const contents = messages.map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));
    console.log("CALLBACK", callbacks);
    const baseUrl =
      config.baseUrl || "https://generativelanguage.googleapis.com";
    const endpoint = callbacks
      ? `${baseUrl}/v1beta/models/${config.model}:streamGenerateContent?alt=sse`
      : `${baseUrl}/v1beta/models/${config.model}:generateContent?key=${config.apiKey}`;
    // const endpoint = `${baseUrl}/v1beta/models/${config.model}:generateContent?key=${config.apiKey}`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: callbacks
        ? {
            "x-goog-api-key": config.apiKey,
            "Content-Type": "application/json",
          }
        : {
            "Content-Type": "application/json",
          },
      body: JSON.stringify({
        contents,
        generationConfig: {
          maxOutputTokens: config.maxTokens || 4096,
          temperature: config.temperature || 0.7,
        },
      }),
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error?.message || "Gemini API error");
    }

    if (callbacks && response.body) {
      return this.handleStream(response.body, callbacks, "gemini");
    }

    const data = await response.json();
    return data.candidates[0].content.parts[0].text;
  }

  // Send message to Ollama
  static async sendToOllama(
    config: AIAgentConfig,
    messages: ChatMessage[],
    callbacks?: StreamCallbacks
  ): Promise<string> {
    const response = await fetch(
      `${config.baseUrl || "http://localhost:11434"}/api/chat`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: config.model,
          messages: messages.map((m) => ({
            role: m.role,
            content: m.content,
          })),
          stream: !!callbacks,
        }),
      }
    );

    if (!response.ok) {
      throw new Error("Ollama connection error - is Ollama running?");
    }

    if (callbacks && response.body) {
      return this.handleOllamaStream(response.body, callbacks);
    }

    const data = await response.json();
    return data.message.content;
  }

  // Handle SSE streams
  private static async handleStream(
    body: ReadableStream<Uint8Array>,
    callbacks: StreamCallbacks,
    provider: AIProvider
  ): Promise<string> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let fullResponse = "";
    let lineBuffer = "";
    const pendingToolCalls: StreamedToolCall[] = [];

    // WP3 Scope 1: SSE finish_reason captured during streaming and carried
    // through onComplete via the optional second argument.
    let finishReason: string | null = null;

    const processSseLine = (rawLine: string) => {
      const line = rawLine.trim();

      if (!line.startsWith("data:")) return;

      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") return;

      try {
        const parsed = JSON.parse(data);
        let token = "";

        if (provider === "claude") {
          if (parsed.type === "content_block_delta") {
            token = parsed.delta?.text || "";
          }
        } else if (provider === "openai") {
          // WP3 Scope 3: reasoning_content must never leak into user-visible
          // text or tool parsing. Only `delta.content` is treated as text;
          // `delta.reasoning_content` is explicitly ignored.
          const delta = parsed.choices?.[0]?.delta;
          token = delta?.content || "";

          // WP3 Scope 1: capture finish_reason from any chunk that carries it.
          const chunkFinish = parsed.choices?.[0]?.finish_reason;
          if (typeof chunkFinish === "string" && chunkFinish) {
            finishReason = chunkFinish;
          }

          // Accumulate native tool-call fragments across SSE events.
          const tcDeltas = parsed.choices?.[0]?.delta?.tool_calls;

          if (Array.isArray(tcDeltas)) {
            for (const tc of tcDeltas) {
              const idx = tc.index ?? 0;

              if (!pendingToolCalls[idx]) {
                pendingToolCalls[idx] = {
                  id: "",
                  name: "",
                  arguments: "",
                };
              }

              if (tc.id) pendingToolCalls[idx].id = tc.id;
              if (tc.function?.name) {
                pendingToolCalls[idx].name += tc.function.name;
              }
              if (tc.function?.arguments) {
                pendingToolCalls[idx].arguments += tc.function.arguments;
              }
            }
          }
        } else if (provider === "gemini") {
          token = parsed.candidates?.[0]?.content?.parts?.[0]?.text || "";
        }

        if (token) {
          fullResponse += token;
          callbacks.onToken(token);
        }
      } catch {
        // Ignore non-JSON SSE data lines.
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        lineBuffer += decoder.decode(value, { stream: true });

        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() ?? "";

        for (const line of lines) {
          processSseLine(line);
        }
      }

      // Flush any remaining UTF-8 decoder data and final unterminated line.
      lineBuffer += decoder.decode();

      if (lineBuffer.length > 0) {
        processSseLine(lineBuffer);
      }

      const completedToolCalls = pendingToolCalls.filter(Boolean);

      if (completedToolCalls.some((tc) => !tc.id || !tc.name)) {
        throw new Error(
          "Incomplete native tool call received: missing tool-call ID or function name."
        );
      }

      if (completedToolCalls.length > 0 && callbacks.onToolCalls) {
        // WP3 Scope 2: block tool execution when the stream was truncated by
        // the token limit — tool calls assembled from a cut-off stream are
        // incomplete and must not run.
        if (finishReason === "length") {
          console.warn(
            "[AIService] finish_reason=\"length\": suppressing " +
              completedToolCalls.length +
              " potentially truncated tool call(s)."
          );
        } else {
          callbacks.onToolCalls(completedToolCalls);
        }
      }

      await callbacks.onComplete(fullResponse, finishReason ?? undefined);
      return fullResponse;
    } catch (error) {
      await callbacks.onError(error as Error);
      throw error;
    }
  }

  // Handle Ollama's NDJSON stream format
  private static async handleOllamaStream(
    body: ReadableStream<Uint8Array>,
    callbacks: StreamCallbacks
  ): Promise<string> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let fullResponse = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value);
        const lines = chunk.split("\n").filter((l) => l.trim());

        for (const line of lines) {
          try {
            const parsed = JSON.parse(line);
            const token = parsed.message?.content || "";
            if (token) {
              fullResponse += token;
              callbacks.onToken(token);
            }
          } catch {
            // Skip invalid JSON
          }
        }
      }

      await callbacks.onComplete(fullResponse);
      return fullResponse;
    } catch (error) {
      await callbacks.onError(error as Error);
      throw error;
    }
  }

  /** Hypercycle: GET /nonce → POST /api/aim/{index}/request → POST /stream with `{ token }`. */
  static async sendToHypercycle(
    config: AIAgentConfig,
    messages: ChatMessage[],
    callbacks?: StreamCallbacks,
  ): Promise<string> {
    const baseUrl = config.baseUrl?.trim();
    if (!baseUrl) {
      throw new Error(
        isHypercycleBasechainConfig(config)
          ? "Hypercycle Basechain node base URL is required (e.g. http://207.53.252.108 — scheme and host only)."
          : "Hypercycle node base URL is required (e.g. http://host — port 8000 is used for /nonce).",
      );
    }

    const sender = await resolveHypercycleSender(config);
    const nonceServiceBase = resolveHypercycleNonceServiceBaseUrlForConfig(config);
    const { nonce } = await fetchHypercycleNonce({
      nonceServiceBaseUrl: nonceServiceBase,
      sender,
      currencyType: "TDN",
      sendCurrencyType: !isHypercycleBasechainConfig(config),
    });

    const txDriver = getHypercycleTxDriver(config);
    const txSignature = await resolveHypercycleTxSignature(config, nonce);

    const aimBase = resolveHypercycleAimBaseUrl(config);
    const aimMessages = chatMessagesToHypercycleAimMessages(messages);
    if (aimMessages.length === 0) {
      throw new Error("Hypercycle requires at least one user or assistant message.");
    }

    const aim = await postHypercycleAimRequest({
      aimBaseUrl: aimBase,
      aimIndex: getHypercycleAimIndex(config),
      sender,
      nonce,
      messages: aimMessages,
      model: resolveHypercycleAimModel(config),
      txSignature,
      txDriver,
    });

    if (!aim.ok) {
      throw new Error(
        `Hypercycle AIM failed (${aim.status}): ${aim.rawText || "request error"}`,
      );
    }

    const token = extractTokenFromAimResponse(aim.body);
    if (!token) {
      const preview =
        aim.rawText.length > 280 ? `${aim.rawText.slice(0, 280)}…` : aim.rawText;
      throw new Error(
        `Hypercycle AIM did not return a stream token. Response: ${preview}`,
      );
    }

    const streamBase = resolveHypercycleStreamBaseUrl(config);
    const streamSender = txSenderForHypercycleStream(config, sender);

    const streamCallbacks: HypercycleStreamCallbacks = callbacks
      ? {
          onToken: callbacks.onToken,
          onComplete: callbacks.onComplete,
          onError: callbacks.onError,
        }
      : {
          onToken: () => {},
          onComplete: () => {},
          onError: (e) => {
            throw e;
          },
        };

    return consumeHypercycleStream({
      streamBaseUrl: streamBase,
      sender: streamSender,
      nonce,
      token,
      txSignature,
      txDriver,
      callbacks: streamCallbacks,
    });
  }

  // Main send method - routes to appropriate provider
  static async sendMessage(
    config: AIAgentConfig,
    messages: ChatMessage[],
    callbacks?: StreamCallbacks,
    tools?: OpenAIToolDef[]
  ): Promise<string> {
    switch (config.provider) {
      case "claude":
        return this.sendToClaude(config, messages, callbacks);
      case "openai":
        return this.sendToOpenAI(config, messages, callbacks, tools);
      case "gemini":
        return this.sendToGemini(config, messages, callbacks);
      case "ollama":
        return this.sendToOllama(config, messages, callbacks);
      case "custom":
        // Custom endpoints assume OpenAI-compatible API
        return this.sendToOpenAI(config, messages, callbacks, tools);
      case "hypercycle":
        return this.sendToHypercycle(config, messages, callbacks);
      default:
        throw new Error(`Unknown provider: ${config.provider}`);
    }
  }

  // Test connection to an AI agent
  static async testConnection(
    config: AIAgentConfig
  ): Promise<{ success: boolean; message: string }> {
    try {
      if (config.provider === "hypercycle") {
        const baseUrl = config.baseUrl?.trim();
        if (!baseUrl) {
          return {
            success: false,
            message: isHypercycleBasechainConfig(config)
              ? "Set Basechain node base URL (scheme and host, e.g. http://207.53.252.108)."
              : "Set node base URL (e.g. http://207.53.252.108 — port 8000 is added for /nonce).",
          };
        }
        const sender = await resolveHypercycleSender(config);
        const nonceServiceBase =
          resolveHypercycleNonceServiceBaseUrlForConfig(config);
        const { nonce } = await fetchHypercycleNonce({
          nonceServiceBaseUrl: nonceServiceBase,
          sender,
          currencyType: "TDN",
          sendCurrencyType: !isHypercycleBasechainConfig(config),
        });

        const txDriver = getHypercycleTxDriver(config);
        let txSignature: string;
        try {
          txSignature = await resolveHypercycleTxSignature(config, nonce);
        } catch (e) {
          return {
            success: false,
            message: e instanceof Error ? e.message : String(e),
          };
        }

        const aimBase = resolveHypercycleAimBaseUrl(config);
        const testUserMsg: ChatMessage = {
          id: "hypercycle-test",
          role: "user",
          content: "Connection test from MosAIc.",
          timestamp: Date.now(),
          agentId: config.id,
        };
        const aimMessages = chatMessagesToHypercycleAimMessages([testUserMsg]);
        const aim = await postHypercycleAimRequest({
          aimBaseUrl: aimBase,
          aimIndex: getHypercycleAimIndex(config),
          sender,
          nonce,
          messages: aimMessages,
          model: resolveHypercycleAimModel(config),
          txSignature,
          txDriver,
        });

        if (!aim.ok) {
          const bit =
            aim.rawText.length > 180 ? `${aim.rawText.slice(0, 180)}…` : aim.rawText;
          return {
            success: false,
            message: `Nonce OK, but AIM request failed (${aim.status}): ${bit}`,
          };
        }

        const token = extractTokenFromAimResponse(aim.body);
        if (!token) {
          const bit =
            aim.rawText.length > 160 ? `${aim.rawText.slice(0, 160)}…` : aim.rawText;
          return {
            success: false,
            message: `Nonce + AIM OK, but no stream token in response (POST ${HYPERCYCLE_STREAM_PATH} needs it). Body: ${bit}`,
          };
        }

        const streamBase = resolveHypercycleStreamBaseUrl(config);
        const streamSender = txSenderForHypercycleStream(config, sender);
        try {
          await probeHypercycleStream({
            streamBaseUrl: streamBase,
            sender: streamSender,
            nonce,
            token,
            txSignature,
            txDriver,
          });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          return {
            success: false,
            message: `Nonce + AIM OK, stream token parsed, but POST ${streamBase}${HYPERCYCLE_STREAM_PATH} failed: ${msg}`,
          };
        }

        const noncePreview =
          nonce.length > 20 ? `${nonce.slice(0, 20)}…` : nonce;
        return {
          success: true,
          message: `Hypercycle OK: nonce + AIM + stream (${streamBase}${HYPERCYCLE_STREAM_PATH}). Nonce: ${noncePreview}`,
        };
      }

      const testMessages: ChatMessage[] = [
        {
          id: "test",
          role: "user",
          content: 'Say "Connection successful" in exactly those words.',
          timestamp: Date.now(),
          agentId: config.id,
        },
      ];

      await this.sendMessage(config, testMessages);
      return { success: true, message: "Connection established successfully!" };
    } catch (error) {
      return { success: false, message: (error as Error).message };
    }
  }
}
