/**
 * WP4 helpers for the MiniMax live eval harness (WP4 proposal §3.1).
 *
 * Extracted, verbatim-pattern copies of the mechanisms proven in WP2
 * (tests/services/wp2-live-pipeline.test.ts):
 *   - key path: macOS keychain -> PBKDF2 -> AES-128-CBC (os_crypt v10/v11)
 *   - streamChat: SSE streaming client for the real MiniMax endpoint
 *   - check(): assertion framework with structured per-scenario results
 *   - environment detection: clear SKIP signal when credentials are absent
 *
 * KNOWN DUPLICATION (accepted, WP4 proposal §3): WP2 keeps inline copies of
 * the key path, streamChat and check(). WP2 is a frozen, approved file and
 * refactoring it is deliberately out of scope; this module is the shared home
 * for WP4+ going forward. Consolidation can happen in a later cleanup WP.
 *
 * Security contract (WP4 §4.2): the API key is never printed or written.
 * All reads against app data are read-only.
 */

import { execFileSync } from "child_process";
import * as crypto from "crypto";
import * as os from "os";
import * as fs from "fs";
import * as path from "path";

// ---------- environment: key path (keychain -> PBKDF2 -> AES-128-CBC) ----------

export const AGENTS_FILE = path.join(
  os.homedir(),
  "Library/Application Support/Mosaic/Companion/v1/ai-agents.json",
);
export const ENC_PREFIX = "enc:v1:";
export const KEYCHAIN_SERVICE = "mosaic-companion Safe Storage";
export const MODEL = "MiniMax-M3.1-Flash";

/** Read the Electron safe-storage passphrase from the macOS keychain (read-only). */
export function getKeychainPassphrase(): string | null {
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

/** Decrypt an os_crypt v10/v11 blob (AES-128-CBC, PBKDF2-SHA1 1003 rounds, "saltysalt"). */
export function decryptBlob(blobB64: string, passphrase: string): string {
  const buf = Buffer.from(blobB64, "base64");
  const version = buf.slice(0, 3).toString("utf8");
  if (!/^v1[01]$/.test(version)) throw new Error("unexpected os_crypt version: " + JSON.stringify(version));
  const key = crypto.pbkdf2Sync(passphrase, "saltysalt", 1003, 16, "sha1");
  const iv = Buffer.alloc(16, 0x20);
  const d = crypto.createDecipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([d.update(buf.slice(3)), d.final()]).toString("utf8");
}

/**
 * Load MiniMax credentials from the encrypted agent store. Throws with a
 * human-readable reason when the environment is unavailable — the caller
 * turns that into the WP4 SKIP path (exit 2, never a silent pass).
 */
export function loadMiniMaxCredentials(): { apiKey: string; endpoint: string } {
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

export interface EnvironmentStatus {
  ok: boolean;
  reason?: string;
  apiKey?: string;
  endpoint?: string;
}

/** Non-throwing environment detection for the harness SKIP path (§5.5, §4.7). */
export function detectEnvironment(): EnvironmentStatus {
  try {
    const { apiKey, endpoint } = loadMiniMaxCredentials();
    return { ok: true, apiKey, endpoint };
  } catch (e) {
    return { ok: false, reason: String((e as Error)?.message || e).slice(0, 300) };
  }
}

// ---------- streamChat: SSE client against the real endpoint ----------

export interface ToolCall {
  id: string;
  name: string;
  args: string;
}

export interface StreamResult {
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

/**
 * Stream one chat completion. WP4 default timeout is 60 s per request (§4.3);
 * every request is also max_tokens-bounded by the caller.
 * The apiKey is used for the Authorization header only — never logged.
 */
export async function streamChat(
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
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 60000);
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
    // Abort (timeout) lands here too — surfaced as an exception, never a crash.
    return { httpError: false, exception: e as Error, content: "", finish: null, chunkCount: 0, totalMs: 0, toolCalls: [] };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- check() framework with structured per-scenario results ----------

export interface CheckResult {
  id: string;
  ok: boolean;
  detail: string;
}

/** Failure classification for the report (WP4 §7): structural vs behavioral. */
export type FailureKind = "none" | "structural" | "behavioral";

/**
 * One eval scenario. check() logs each assertion live (WP2 pattern) and
 * records it for the machine-readable report (§4.8). The harness sets
 * finishReason/ms/liveRequests/failureKind as the scenario runs.
 */
export class Scenario {
  readonly id: string;
  readonly checks: CheckResult[] = [];
  finishReason: string | null = null;
  ms = 0;
  liveRequests = 0;
  failureKind: FailureKind = "none";

  constructor(id: string) {
    this.id = id;
  }

  check(id: string, ok: boolean, detail: string): void {
    this.checks.push({ id, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"}  ${this.id}.${id} — ${detail}`);
  }

  get pass(): boolean {
    return this.checks.length > 0 && this.checks.every((c) => c.ok);
  }

  get failed(): boolean {
    return !this.pass;
  }
}

export interface ScenarioReport {
  scenario: string;
  pass: boolean;
  finishReason: string | null;
  ms: number;
  liveRequests: number;
  failureKind: FailureKind;
  checks: CheckResult[];
}

/** Project a Scenario into its report entry (JSON-serializable, §4.8). */
export function toReport(s: Scenario): ScenarioReport {
  return {
    scenario: s.id,
    pass: s.pass,
    finishReason: s.finishReason,
    ms: s.ms,
    liveRequests: s.liveRequests,
    failureKind: s.failureKind,
    checks: s.checks,
  };
}
