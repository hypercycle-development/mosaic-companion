/**
 * WP2 live pipeline test — model → validateToolArgs → execute → tool result → model.
 *
 * Bounded live E2E (approved scope): ONE pipeline round-trip against the real
 * MiniMax endpoint using the same key path proven in minimax-live-e2e.cjs
 * (keychain -> PBKDF2 -> AES-128-CBC). READ-ONLY wrt app data; the API key is
 * never printed or written.
 *
 * Under test (mirrors Chatview.tsx native tool path):
 *  1. Model emits a tool call for get_weather.
 *  2. Raw JSON args validated by the REAL src/services/toolArgs.ts
 *     validateToolArgs against the tool's function.parameters schema.
 *  3. On ok, the tool executes (stub service); result becomes a role:"tool"
 *     message with tool_call_id, truncated via the Chatview contract
 *     (JSON-safe envelope for JSON outputs, raw cut + notice otherwise).
 *  4. Conversation sent back; model must answer using ONLY the tool output.
 *
 * Exit 0 = all checks passed.
 */

import { validateToolArgs } from "../../src/services/toolArgs";
import { truncateToolOutput } from "../../src/services/toolOutput";

import { execFileSync } from "child_process";
import * as crypto from "crypto";
import * as os from "os";
import * as fs from "fs";
import * as path from "path";

const AGENTS_FILE = path.join(os.homedir(), "Library/Application Support/mosaic-companion/ai-agents.json");
const ENC_PREFIX = "enc:v1:";
const KEYCHAIN_SERVICE = "mosaic-companion Safe Storage";
const MODEL = "MiniMax-M3.1-Flash";

function getKeychainPassphrase(): string | null {
  const attempts = [
    ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"],
    ["find-generic-password", "-a", "mosaic-companion", "-s", KEYCHAIN_SERVICE, "-w"],
    ["find-generic-password", "-a", "Electron", "-s", KEYCHAIN_SERVICE, "-w"],
  ];
  for (const args of attempts) {
    try {
      const out = execFileSync("security", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const pass = out.trim();
      if (pass) return pass;
    } catch {
      // next attempt
    }
  }
  return null;
}

function decryptBlob(blobB64: string, passphrase: string): string {
  const buf = Buffer.from(blobB64, "base64");
  const version = buf.slice(0, 3).toString("utf8");
  if (!/^v1[01]$/.test(version)) throw new Error("unexpected os_crypt version: " + JSON.stringify(version));
  const key = crypto.pbkdf2Sync(passphrase, "saltysalt", 1003, 16, "sha1");
  const iv = Buffer.alloc(16, 0x20);
  const d = crypto.createDecipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([d.update(buf.slice(3)), d.final()]).toString("utf8");
}

function loadMiniMaxCredentials(): { apiKey: string; endpoint: string } {
  const agents = JSON.parse(fs.readFileSync(AGENTS_FILE, "utf8"));
  const agent = agents.find(
    (a: { name?: string; apiKey?: string }) =>
      (a.name || "").toLowerCase().includes("minimax") && typeof a.apiKey === "string",
  );
  if (!agent) throw new Error("no minimax agent with apiKey found in ai-agents.json");
  if (!agent.apiKey.startsWith(ENC_PREFIX)) throw new Error("agent key is not encrypted");
  const passphrase = getKeychainPassphrase();
  if (!passphrase) throw new Error("keychain unavailable (run via Electron main-env.js path)");
  const apiKey = decryptBlob(agent.apiKey.slice(ENC_PREFIX.length), passphrase);
  let endpoint: string = agent.baseUrl || agent.endpoint || "https://api.minimax.io";
  if (!/\/chat\/completions$/.test(endpoint)) endpoint = endpoint.replace(/\/$/, "") + "/v1/chat/completions";
  return { apiKey, endpoint };
}

interface ToolCall {
  id: string;
  name: string;
  args: string;
}

interface StreamResult {
  httpError: boolean;
  status?: number;
  body?: string;
  exception?: Error;
  content: string;
  finish: string | null;
  chunkCount: number;
  totalMs: number;
  toolCalls: ToolCall[];
}

async function streamChat(
  endpoint: string,
  apiKey: string,
  opts: {
    messages: Array<{ role: string; content: string; tool_calls?: unknown[]; tool_call_id?: string }>;
    tools?: unknown[];
    max_tokens?: number;
    timeoutMs?: number;
  },
): Promise<StreamResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 90000);
  const started = Date.now();
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
      body: JSON.stringify({
        model: MODEL,
        messages: opts.messages,
        ...(opts.tools ? { tools: opts.tools } : {}),
        max_tokens: opts.max_tokens ?? 1024,
        stream: true,
      }),
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      return { httpError: true, status: res.status, body: text.slice(0, 300), content: "", finish: null, chunkCount: 0, totalMs: 0, toolCalls: [] };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let finish: string | null = null;
    let chunkCount = 0;
    const toolCalls: ToolCall[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line || !line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;
        let json: any;
        try {
          json = JSON.parse(payload);
        } catch {
          continue;
        }
        chunkCount++;
        const choice = json.choices && json.choices[0];
        const delta = choice && choice.delta;
        if (delta) {
          if (typeof delta.content === "string" && delta.content.length > 0) content += delta.content;
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const i = typeof tc.index === "number" ? tc.index : toolCalls.length;
              if (!toolCalls[i]) toolCalls[i] = { id: "", name: "", args: "" };
              if (tc.id) toolCalls[i].id = tc.id;
              if (tc.function) {
                if (tc.function.name) toolCalls[i].name += tc.function.name;
                if (tc.function.arguments) toolCalls[i].args += tc.function.arguments;
              }
            }
          }
        }
        if (choice && choice.finish_reason) finish = choice.finish_reason;
      }
    }
    return { httpError: false, status: res.status, content, finish, chunkCount, totalMs: Date.now() - started, toolCalls: toolCalls.filter(Boolean) };
  } catch (e) {
    return { httpError: false, exception: e as Error, content: "", finish: null, chunkCount: 0, totalMs: 0, toolCalls: [] };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- tool under test ----------

const TOOLS_WEATHER = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "Get current weather for a city",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    },
  },
];

/** Stub tool execution — deterministic, no network. */
function executeGetWeather(args: Record<string, unknown>): string {
  const city = String(args.city);
  return JSON.stringify({
    city,
    temperature_c: 4,
    condition: "light snow",
    wind_kph: 14,
    humidity_pct: 87,
    observed_at: "2026-02-13T09:00:00Z",
  });
}

// ---------- assertions ----------

const FAILURES: string[] = [];
function check(id: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${id} — ${detail}`);
  if (!ok) FAILURES.push(`${id}: ${detail}`);
}

(async () => {
  console.log("== WP2 live pipeline: model → validateToolArgs → execute → tool result → model ==");
  let apiKey: string;
  let endpoint: string;
  try {
    ({ apiKey, endpoint } = loadMiniMaxCredentials());
  } catch (e) {
    console.log("SETUP FAILED —", String((e as Error).message).slice(0, 200));
    process.exit(2);
  }
  console.log("endpoint:", endpoint, "| model:", MODEL);
  console.log("");

  // Step 1: model emits a tool call
  const r1 = await streamChat(endpoint, apiKey, {
    messages: [
      {
        role: "system",
        content:
          "You have a get_weather tool. To answer weather questions you MUST call the tool with a city argument. Do not invent weather data.",
      },
      { role: "user", content: "What's the weather in Oslo right now?" },
    ],
    tools: TOOLS_WEATHER,
    max_tokens: 512,
  });

  check(
    "L1-http",
    !r1.httpError && !r1.exception,
    r1.httpError
      ? `HTTP ${r1.status}: ${r1.body}`
      : r1.exception
        ? `exception: ${String(r1.exception.message).slice(0, 120)}`
        : `status ${r1.status}, chunks=${r1.chunkCount}, ${r1.totalMs}ms`,
  );
  if (r1.httpError || r1.exception) process.exit(3);

  const tc = r1.toolCalls[0];
  check(
    "L2-tool-call",
    !!tc && tc.name === "get_weather",
    tc
      ? `tool call: ${tc.name}(${tc.args.slice(0, 120)})`
      : `no tool call; finish=${r1.finish}; content=${JSON.stringify((r1.content || "").slice(0, 80))}`,
  );
  if (!tc) process.exit(3);

  // Step 2: validate raw args with the REAL validateToolArgs (Chatview call site)
  const argSchema = TOOLS_WEATHER.find((t) => t.function.name === tc.name)?.function?.parameters;
  const validated = validateToolArgs(tc.args, argSchema);

  check(
    "L3-validate-ok",
    validated.ok,
    validated.ok
      ? `args valid: ${JSON.stringify(validated.args).slice(0, 120)}`
      : `rejected: ${(validated as { error: string }).error}`,
  );

  if (!validated.ok) {
    // Negative control of the same gate: garbage must be rejected by the REAL validator.
    const bad = validateToolArgs("{not json", argSchema);
    check(
      "L3b-validate-rejects-bad-json",
      !bad.ok,
      bad.ok ? "BUG: invalid JSON passed validation" : `correctly rejected: ${bad.error}`,
    );
    process.exit(3);
  }

  // Step 3: execute the tool and build the tool-result message (Chatview contract)
  const args = validated.args as Record<string, unknown>;
  const rawOutput = executeGetWeather(args);
  const toolResultMessage = {
    role: "tool",
    tool_call_id: tc.id,
    content: truncateToolOutput(rawOutput, tc.name),
  };

  check(
    "L4-tool-result-message",
    toolResultMessage.role === "tool" &&
      toolResultMessage.tool_call_id === tc.id &&
      toolResultMessage.content.length > 0,
    `role=tool, tool_call_id=${tc.id}, ${toolResultMessage.content.length} chars`,
  );

  // Step 4: send the conversation back; the model must answer from the tool output
  const r2 = await streamChat(endpoint, apiKey, {
    messages: [
      {
        role: "system",
        content:
          "You have a get_weather tool. To answer weather questions you MUST call the tool with a city argument. Do not invent weather data.",
      },
      { role: "user", content: "What's the weather in Oslo right now?" },
      {
        role: "assistant",
        content: r1.content || "",
        tool_calls: [
          {
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.args },
          },
        ],
      },
      toolResultMessage,
    ],
    max_tokens: 512,
  });

  check(
    "L5-followup-http",
    !r2.httpError && !r2.exception,
    r2.httpError
      ? `HTTP ${r2.status}: ${r2.body}`
      : r2.exception
        ? `exception: ${String(r2.exception.message).slice(0, 120)}`
        : `status ${r2.status}, chunks=${r2.chunkCount}, ${r2.totalMs}ms`,
  );

  const answer = (r2.content || "").trim();
  // The tool output is the only source of numbers in this conversation, so any
  // digit in the answer proves the model consumed the tool result.
  check(
    "L6-model-uses-tool-output",
    !r2.httpError && !r2.exception && answer.length > 0 && /\d/.test(answer),
    `answer=${JSON.stringify(answer.slice(0, 160))}`,
  );

  console.log("");
  if (FAILURES.length > 0) {
    console.log(`RESULT: FAIL (${FAILURES.length} failing)`);
    process.exit(1);
  }
  console.log("RESULT: PASS — full pipeline round-trip OK");
  process.exit(0);
})();
