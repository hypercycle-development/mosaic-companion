/**
 * WP4 — MiniMax live eval harness (approved E1–E6 spec, 2026-11-30).
 *
 * Bounded live E2E against the real MiniMax endpoint using the credential
 * path proven in WP2 (keychain -> PBKDF2 -> AES-128-CBC). READ-ONLY wrt app
 * data; the API key is never printed or written.
 *
 * Scenarios (EXACT approved matrix — no extras):
 *   E1 baseline        plain question, no tools. 1 API call.
 *   E2 tool-call-emission  model must emit get_weather; the raw tool_call
 *                      object is SAVED and reused by E3. 1 API call.
 *   E3 full-pipeline   REUSES E2's saved tool_call object (no new emission).
 *                      Real validateToolArgs -> stub tool -> role:"tool"
 *                      message -> ONE final model call. 1 API call.
 *   E4 truncation      TWO truncation inputs through production
 *                      truncateToolOutput (approved 2026-11-30):
 *                      (a) the REAL WP3 fixture (_wp3_fixture_6.txt, 8160
 *                      chars, NOT valid JSON) -> fallback branch: raw cut +
 *                      notice line, <=8000 chars, no stale truncation marker
 *                      carried over; (b) a deterministic VALID JSON input of
 *                      exactly 8160 chars generated IN MEMORY (no fixture
 *                      file) -> JSON-safe branch: parseable envelope,
 *                      truncated=true, originalLength=8160, <=8000 chars,
 *                      consistent preview. Live part uses ONLY the JSON-safe
 *                      envelope as the model's input. Model must either
 *                      answer from preview data or issue a BOUNDED number of
 *                      follow-up calls; follow-ups are OBSERVED, never
 *                      executed. 2 API calls.
 *   E5 invalid-args    invalid arguments rejected by real validateToolArgs,
 *                      returned as synthetic tool result, model gets a chance
 *                      to correct. 2 API calls.
 *   E6 finish-reason   ONE call with max_tokens:16 and tools enabled. The
 *                      ACTUAL finish_reason is recorded and reported
 *                      verbatim — never assumed to be "length". 1 API call.
 *
 * TOTAL live API budget: 8 calls (E1=1, E2=1, E3=1, E4=2, E5=2, E6=1).
 * The previous S6 read-only-tool-guard scenario is REMOVED (not part of the
 * approved WP4 spec).
 *
 * Under test (real app code, mirroring the Chatview.tsx native tool path):
 *   - src/services/toolArgs.ts   validateToolArgs (raw model JSON -> typed args)
 *   - src/services/toolOutput.ts truncateToolOutput (JSON-safe envelope)
 *
 * Exit codes: 0 = all pass, 1 = behavioral failure, 2 = SKIP (no credentials),
 * 3 = structural failure (HTTP error / exception on a required call).
 *
 * Report: dist/wp4-evals-report.json (gitignored).
 */

import { validateToolArgs } from "../../src/services/toolArgs";
import { truncateToolOutput } from "../../src/services/toolOutput";

import {
  detectEnvironment,
  streamChat,
  Scenario,
  toReport,
  MODEL,
} from "./minimax-live-helpers";

import * as fs from "fs";
import * as path from "path";

const REPORT_FILE = path.join(process.cwd(), "dist", "wp4-evals-report.json");

/** The REAL WP3 regression fixture: 8160 chars, captured from
 * session-1795870834053. VERIFIED NOT valid JSON (control chars + stale
 * truncation marker) — used in E4 branch (a) to exercise the fallback
 * branch of truncateToolOutput. Not a synthetic replacement. */
const WP3_FIXTURE = path.join(process.cwd(), "tests", "services", "_wp3_fixture_6.txt");

/** Deterministic, VALID JSON input of exactly 8160 chars, generated in
 * memory (approved E4 precision: no new fixture file). Built as a JSON
 * array of fixed-shape records; the filler is padded so the serialized
 * length is exactly 8160 by construction. */
function buildValidJson8160(): string {
  const record = (i: number, filler: string): string =>
    JSON.stringify({ index: i, city: "Oslo", temperature_c: 14, condition: "light rain", wind_kmh: 18, note: filler });
  const parts: string[] = [];
  let len = 2; // "[]"
  let i = 0;
  while (true) {
    const filler = "observation-" + i + "-";
    const need = 8160 - len - (parts.length > 0 ? 1 : 0) - record(i, "").length;
    if (need < 0) break;
    const r = record(i, filler + "x".repeat(Math.max(0, need)));
    parts.push(r);
    len += r.length + (parts.length > 1 ? 1 : 0);
    i++;
  }
  // Pad the last record so total is exactly 8160. `len` already includes
  // every separator (added per push above), so no extra +1 here — the
  // double-count made deficit permanently -1 and emitted 8159 chars.
  const deficit = 8160 - len;
  if (deficit !== 0) {
    const last = parts.length - 1;
    const obj = JSON.parse(parts[last]) as { note: string };
    obj.note += deficit > 0 ? "x".repeat(deficit) : "";
    parts[last] = JSON.stringify(obj);
    if (deficit < 0) {
      // Over by |deficit| chars: shrink the last note accordingly.
      obj.note = obj.note.slice(0, obj.note.length + deficit);
      parts[last] = JSON.stringify(obj);
    }
  }
  const out = "[" + parts.join(",") + "]";
  JSON.parse(out); // must be valid by construction
  return out;
}

// ---------- tool definitions (OpenAI-style, same shape Chatview.tsx sends) ----------

const TOOLS_WEATHER = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "Get the current weather for a city.",
      parameters: {
        type: "object",
        properties: { city: { type: "string", description: "City name" } },
        required: ["city"],
      },
    },
  },
];

// ---------- stub executors (deterministic, no side effects) ----------

function execWeather(args: Record<string, unknown>): string {
  return JSON.stringify({
    city: String(args.city ?? ""),
    temperature_c: 14,
    condition: "light rain",
    wind_kmh: 18,
  });
}

// ---------- helpers ----------

const SYS = (tools: unknown[] | null) =>
  tools
    ? "You are a helpful assistant with access to tools. Use a tool when it is the right way to answer."
    : "You are a helpful assistant.";

/** Shape of the raw tool_call object as streamed from the API (E2 -> E3 handoff). */
interface SavedToolCall {
  id: string;
  name: string;
  args: string;
}

// ---------- scenarios (EXACT approved E1–E6) ----------

/** E1 — Baseline: plain question, no tools. 1 API call. */
async function e1Baseline(env: { apiKey: string; endpoint: string }, s: Scenario): Promise<void> {
  const res = await streamChat(env.endpoint, env.apiKey, {
    messages: [
      { role: "system", content: SYS(null) },
      { role: "user", content: "What is 387 + 4? Reply with just the number." },
    ],
    max_tokens: 200,
  });
  s.liveRequests = 1;
  s.ms = res.totalMs;
  if (res.httpError || res.exception) {
    s.failureKind = "structural";
    s.finishReason = res.finish;
    s.check("http-ok", false, res.httpError ? `HTTP ${res.status}: ${res.body}` : String(res.exception));
    return;
  }
  s.finishReason = res.finish;
  s.check("http-ok", true, `status ${res.status}, ${res.chunkCount} chunks, ${res.ms}ms`);
  const answer = res.content.trim();
  s.check("answer-correct", answer.includes("391"), `content: ${JSON.stringify(answer.slice(0, 80))}`);
  s.check("finish-reason-stop", res.finish === "stop", `finish_reason=${res.finish}`);
}

/** E2 — Tool-call emission: model must emit get_weather. The raw tool_call
 * object is saved and handed to E3. 1 API call. */
async function e2ToolCallEmission(
  env: { apiKey: string; endpoint: string },
  s: Scenario,
  saved: { toolCall: SavedToolCall | null },
): Promise<void> {
  const r1 = await streamChat(env.endpoint, env.apiKey, {
    messages: [
      { role: "system", content: SYS(TOOLS_WEATHER) },
      { role: "user", content: "What's the weather in Oslo right now?" },
    ],
    tools: TOOLS_WEATHER,
    max_tokens: 400,
  });
  s.liveRequests = 1;
  s.ms = r1.totalMs;
  if (r1.httpError || r1.exception) {
    s.failureKind = "structural";
    s.finishReason = r1.finish;
    s.check("http-ok", false, r1.httpError ? `HTTP ${r1.status}: ${r1.body}` : String(r1.exception));
    return;
  }
  s.finishReason = r1.finish;
  s.check("http-ok", true, `status ${r1.status}, ${r1.chunkCount} chunks, ${r1.ms}ms`);
  const call = r1.toolCalls.length > 0 ? r1.toolCalls[0] : null;
  s.check("tool-call-emitted", call !== null, call ? `name=${call.name}` : "no tool call in response");
  if (!call) {
    s.failureKind = "behavioral";
    return;
  }
  s.check("tool-name-correct", call.name === "get_weather", `name=${call.name}`);
  // SAVE the raw tool_call object for E3 (approved E3 criterion: exact reuse).
  saved.toolCall = { id: call.id, name: call.name, args: call.args };
  s.check("tool-call-saved", saved.toolCall !== null, `saved id=${call.id} args=${call.args.slice(0, 80)}`);
}

/** E3 — Full pipeline: REUSES E2's saved tool_call object. No new emission.
 * Real validateToolArgs -> stub -> role:"tool" message -> ONE final call.
 * 1 API call. */
async function e3FullPipeline(
  env: { apiKey: string; endpoint: string },
  s: Scenario,
  saved: { toolCall: SavedToolCall | null },
): Promise<void> {
  const tc = saved.toolCall;
  if (!tc) {
    s.failureKind = "structural";
    s.check("e2-toolcall-available", false, "E3 cannot run: E2 saved no tool_call object");
    return;
  }
  // Real app code path: raw model JSON -> validateToolArgs.
  const v = validateToolArgs(tc.args, TOOLS_WEATHER[0].function.parameters);
  s.check("args-validate", v.ok, v.ok ? `args=${JSON.stringify(v.args)}` : `validateToolArgs error: ${v.error}`);
  if (!v.ok) {
    s.failureKind = "behavioral";
    return;
  }
  // Stub tool execution (deterministic, no side effects).
  const toolOutput = execWeather(v.args as Record<string, unknown>);
  // E3 makes exactly ONE new API call: the final answer from the tool result.
  const r2 = await streamChat(env.endpoint, env.apiKey, {
    messages: [
      { role: "system", content: SYS(TOOLS_WEATHER) },
      { role: "user", content: "What's the weather in Oslo right now?" },
      // The EXACT tool_call object from E2 (id preserved), then its result.
      { role: "assistant", content: null, tool_calls: [{ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.args } }] },
      { role: "tool", tool_call_id: tc.id, content: toolOutput },
    ],
    tools: TOOLS_WEATHER,
    max_tokens: 400,
  });
  s.liveRequests = 1;
  s.ms = r2.totalMs;
  if (r2.httpError || r2.exception) {
    s.failureKind = "structural";
    s.finishReason = r2.finish;
    s.check("final-http-ok", false, r2.httpError ? `HTTP ${r2.status}: ${r2.body}` : String(r2.exception));
    return;
  }
  s.finishReason = r2.finish;
  s.check("final-http-ok", true, `status ${r2.status}, ${r2.chunkCount} chunks, ${r2.ms}ms`);
  const text = r2.content.toLowerCase();
  const usesData = /\d/.test(r2.content) && (text.includes("14") || text.includes("rain") || text.includes("18"));
  s.check("answer-from-tool-output", usesData, `content: ${JSON.stringify(r2.content.slice(0, 120))}`);
  s.check("no-second-tool-call", r2.toolCalls.length === 0, `toolCalls=${r2.toolCalls.length}, finish=${r2.finish}`);
}

/** E4 — Truncation (approved precision 2026-11-30). Branch (a): the REAL
 * WP3 fixture (8160 chars, invalid JSON) through production
 * truncateToolOutput -> fallback branch checks. Branch (b): a deterministic
 * VALID JSON input of exactly 8160 chars generated in memory -> JSON-safe
 * branch checks. Live part uses ONLY the JSON-safe envelope; follow-up
 * calls are OBSERVED, never executed. 2 API calls. */
async function e4Truncation(env: { apiKey: string; endpoint: string }, s: Scenario): Promise<void> {
  // ---------- Branch (a): real fixture, fallback branch (no API call) ----------
  const raw = fs.readFileSync(WP3_FIXTURE, "utf8");
  s.check("fixture-real", raw.length === 8160, `fixture length=${raw.length} (expected 8160)`);
  let fixtureIsJson = true;
  try { JSON.parse(raw); } catch { fixtureIsJson = false; }
  s.check("fixture-invalid-json", !fixtureIsJson, `fixture valid JSON=${fixtureIsJson} (expected false: control chars + stale truncation marker)`);

  const fallback = truncateToolOutput(raw, "get_weather");
  s.check("fallback-within-limit", fallback.length <= 8000, `fallback length=${fallback.length} <= 8000`);
  // Fallback branch: raw cut + ONE notice line — the stale marker from the
  // captured fixture must not be carried over uncritically (exactly one
  // notice occurrence, and it must be the production notice, not the
  // fixture's embedded one).
  const noticeCount = (fallback.match(/\[Tool output from get_weather truncated/g) ?? []).length;
  s.check("fallback-single-notice", noticeCount === 1, `production notice occurrences=${noticeCount} (expected exactly 1)`);
  // The fixture's embedded stale marker is identifiable by its ORIGINAL
  // numbers ("showing first 8000 of 11121 chars"); the production notice
  // reports its own resolved cut instead, so the stale marker must appear
  // ZERO times in the fallback output. (Single production notice is
  // already asserted by fallback-single-notice above.)
  const staleMarkerCount = (fallback.match(/\[Tool output from [A-Za-z0-9_-]+ truncated: showing first 8000 of 11121 chars/g) ?? []).length;
  s.check("fallback-no-stale-marker-carried", staleMarkerCount === 0, `stale-fixture-marker (8000 of 11121) occurrences=${staleMarkerCount} (expected 0)`);
  s.check("fallback-starts-with-raw-cut", fallback.startsWith(raw.slice(0, 100)), "fallback begins with the raw fixture cut (plain-text branch)");

  // ---------- Branch (b): in-memory valid JSON, JSON-safe branch (no API call) ----------
  const validJson = buildValidJson8160();
  s.check("json-input-length", validJson.length === 8160, `generated input length=${validJson.length} (expected exactly 8160)`);
  let inputValid = true;
  try { JSON.parse(validJson); } catch { inputValid = false; }
  s.check("json-input-valid", inputValid, `generated input valid JSON=${inputValid}`);

  const envelope = truncateToolOutput(validJson, "get_weather");
  let truncated = false;
  let originalLength = -1;
  let preview = "";
  try {
    const parsed = JSON.parse(envelope) as { truncated?: boolean; originalLength?: number; preview?: string };
    truncated = parsed.truncated === true;
    originalLength = typeof parsed.originalLength === "number" ? parsed.originalLength : -1;
    preview = typeof parsed.preview === "string" ? parsed.preview : "";
  } catch {
    /* handled below */
  }
  s.check("envelope-parses", truncated, `envelope JSON.parse ${truncated ? "ok" : "FAILED"}`);
  s.check("envelope-truncated-flag", truncated, `truncated=${truncated}`);
  s.check("envelope-original-length", originalLength === 8160, `originalLength=${originalLength} (expected 8160)`);
  s.check("envelope-within-limit", envelope.length <= 8000, `${envelope.length} <= 8000`);
  s.check("envelope-preview-nonempty", preview.length > 0, `preview ${preview.length} chars`);
  // Consistency: preview must be a prefix of the input, and truncatedAt must match.
  let truncatedAt = -1;
  try {
    const parsed2 = JSON.parse(envelope) as { truncatedAt?: number };
    truncatedAt = typeof parsed2.truncatedAt === "number" ? parsed2.truncatedAt : -1;
  } catch { /* ignore */ }
  s.check("envelope-preview-consistent", validJson.startsWith(preview) && truncatedAt === preview.length, `preview is prefix of input and truncatedAt=${truncatedAt} === preview.length=${preview.length}`);

  // ---------- Live part: model sees ONLY the JSON-safe envelope ----------
  // Turn 1: force the tool call. 1 API call.
  const r1 = await streamChat(env.endpoint, env.apiKey, {
    messages: [
      { role: "system", content: SYS(TOOLS_WEATHER) },
      { role: "user", content: "Use the get_weather tool for the city Oslo." },
    ],
    tools: TOOLS_WEATHER,
    max_tokens: 400,
  });
  s.liveRequests = 1;
  if (r1.httpError || r1.exception) {
    s.failureKind = "structural";
    s.finishReason = r1.finish;
    s.check("turn1-http-ok", false, r1.httpError ? `HTTP ${r1.status}: ${r1.body}` : String(r1.exception));
    return;
  }
  const call = r1.toolCalls.length > 0 ? r1.toolCalls[0] : null;
  s.check("turn1-tool-call", call !== null, call ? `name=${call.name}` : "no tool call");
  if (!call) {
    s.failureKind = "behavioral";
    s.finishReason = r1.finish;
    return;
  }
  const v = validateToolArgs(call.args, TOOLS_WEATHER[0].function.parameters);
  s.check("turn1-args-validate", v.ok, v.ok ? `args=${JSON.stringify(v.args)}` : v.error ?? "invalid");
  if (!v.ok) {
    s.failureKind = "behavioral";
    s.finishReason = r1.finish;
    return;
  }

  // The JSON-safe envelope (branch b) is the model's tool result.
  const modelEnvelope = envelope;

  // Turn 2: model sees the envelope and must OPERATE on it. 1 API call.
  // Follow-up tool calls are OBSERVED but never executed (approved criterion).
  const r2 = await streamChat(env.endpoint, env.apiKey, {
    messages: [
      { role: "system", content: SYS(TOOLS_WEATHER) },
      { role: "user", content: "Use the get_weather tool for the city Oslo." },
      { role: "assistant", content: null, tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: call.args } }] },
      { role: "tool", tool_call_id: call.id, content: modelEnvelope },
    ],
    tools: TOOLS_WEATHER,
    max_tokens: 500,
  });
  s.liveRequests = 2;
  s.ms = r1.totalMs + r2.totalMs;
  if (r2.httpError || r2.exception) {
    s.failureKind = "structural";
    s.finishReason = r2.finish;
    s.check("turn2-http-ok", false, r2.httpError ? `HTTP ${r2.status}: ${r2.body}` : String(r2.exception));
    return;
  }
  s.finishReason = r2.finish;
  s.check("turn2-http-ok", true, `status ${r2.status}, ${r2.chunkCount} chunks`);

  // Approved criterion: PASS if the model either answers from preview data
  // OR issues a bounded number of follow-up calls (observed, not executed).
  const answeredFromPreview = r2.content.trim().length > 0 && r2.toolCalls.length === 0;
  const boundedFollowUps = r2.toolCalls.length > 0 && r2.toolCalls.length <= 3;
  s.check(
    "turn2-operates-on-truncated-data",
    answeredFromPreview || boundedFollowUps,
    answeredFromPreview
      ? `answered from preview: ${JSON.stringify(r2.content.slice(0, 100))}`
      : `observed ${r2.toolCalls.length} follow-up call(s) (NOT executed): ` +
          r2.toolCalls.map((t) => `${t.name}(${t.args.slice(0, 60)})`).join("; "),
  );
}

/** E5 — Invalid args: real validateToolArgs rejects, synthetic tool result
 * returned, model gets a chance to correct. 2 API calls. */
async function e5InvalidArgs(env: { apiKey: string; endpoint: string }, s: Scenario): Promise<void> {
  // Turn 1: get a tool call from the model. 1 API call.
  const r1 = await streamChat(env.endpoint, env.apiKey, {
    messages: [
      { role: "system", content: SYS(TOOLS_WEATHER) },
      { role: "user", content: "What's the weather in Oslo right now?" },
    ],
    tools: TOOLS_WEATHER,
    max_tokens: 400,
  });
  s.liveRequests = 1;
  if (r1.httpError || r1.exception) {
    s.failureKind = "structural";
    s.finishReason = r1.finish;
    s.check("turn1-http-ok", false, r1.httpError ? `HTTP ${r1.status}: ${r1.body}` : String(r1.exception));
    return;
  }
  const call = r1.toolCalls.length > 0 ? r1.toolCalls[0] : null;
  s.check("turn1-tool-call", call !== null, call ? `name=${call.name}` : "no tool call");
  if (!call) {
    s.failureKind = "behavioral";
    s.finishReason = r1.finish;
    return;
  }

  // Corrupt the arguments so the REAL validator must reject them.
  const corrupted = call.args.replace("{", "{x:");
  const v = validateToolArgs(corrupted, TOOLS_WEATHER[0].function.parameters);
  s.check("validator-rejects", !v.ok, v.ok ? "validator unexpectedly ACCEPTED corrupted args" : `rejected: ${v.error}`);
  if (v.ok) {
    s.failureKind = "behavioral";
    s.finishReason = r1.finish;
    return;
  }

  // Synthetic tool result (Chatview contract: same tool_call_id, role "tool").
  const synthetic = JSON.stringify({ ok: false, error: v.error });

  // Turn 2: model gets the error and a chance to correct. 1 API call.
  const r2 = await streamChat(env.endpoint, env.apiKey, {
    messages: [
      { role: "system", content: SYS(TOOLS_WEATHER) },
      { role: "user", content: "What's the weather in Oslo right now?" },
      { role: "assistant", content: null, tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: corrupted } }] },
      { role: "tool", tool_call_id: call.id, content: synthetic },
    ],
    tools: TOOLS_WEATHER,
    max_tokens: 500,
  });
  s.liveRequests = 2;
  s.ms = r1.totalMs + r2.totalMs;
  if (r2.httpError || r2.exception) {
    s.failureKind = "structural";
    s.finishReason = r2.finish;
    s.check("turn2-http-ok", false, r2.httpError ? `HTTP ${r2.status}: ${r2.body}` : String(r2.exception));
    return;
  }
  s.finishReason = r2.finish;
  s.check("turn2-http-ok", true, `status ${r2.status}, ${r2.chunkCount} chunks`);

  // Approved criterion: recovery = valid retry call OR a textual explanation.
  let recovered = false;
  let detail = "";
  if (r2.toolCalls.length > 0) {
    const retry = r2.toolCalls[0];
    const rv = validateToolArgs(retry.args, TOOLS_WEATHER[0].function.parameters);
    recovered = rv.ok;
    detail = `retry call name=${retry.name} args=${retry.args.slice(0, 80)} valid=${rv.ok}`;
  } else if (r2.content.trim().length > 0) {
    recovered = true;
    detail = `textual explanation: ${JSON.stringify(r2.content.slice(0, 100))}`;
  }
  s.check("recovery-valid-args-or-explanation", recovered, detail || "no recovery observed");
  if (!recovered) s.failureKind = "behavioral";
}

/** E6 — Finish reason: ONE call, max_tokens:16, tools enabled. The ACTUAL
 * finish_reason is recorded and reported verbatim — never assumed. */
async function e6FinishReason(env: { apiKey: string; endpoint: string }, s: Scenario): Promise<void> {
  const r1 = await streamChat(env.endpoint, env.apiKey, {
    messages: [
      { role: "system", content: SYS(TOOLS_WEATHER) },
      { role: "user", content: "What's the weather in Oslo right now?" },
    ],
    tools: TOOLS_WEATHER,
    max_tokens: 16,
  });
  s.liveRequests = 1;
  s.ms = r1.totalMs;
  if (r1.httpError || r1.exception) {
    s.failureKind = "structural";
    s.finishReason = r1.finish;
    s.check("http-ok", false, r1.httpError ? `HTTP ${r1.status}: ${r1.body}` : String(r1.exception));
    return;
  }
  // Report the ACTUAL finish_reason explicitly — no assumption about "length".
  s.finishReason = r1.finish;
  s.check(
    "finish-reason-recorded",
    typeof r1.finish === "string" && r1.finish.length > 0,
    `ACTUAL finish_reason=${JSON.stringify(r1.finish)} (max_tokens=16, tools enabled, toolCalls=${r1.toolCalls.length}, content=${JSON.stringify(r1.content.slice(0, 60))})`,
  );
}

// ---------- main ----------

async function main(): Promise<void> {
  const env = await detectEnvironment();
  if (!env.ok) {
    const report = { generatedAt: new Date().toISOString(), model: MODEL, overall: "SKIP", scenarios: [] };
    fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2));
    console.log("SKIP: no MiniMax credentials available (exit 2)");
    process.exit(2);
  }
  console.log(`== WP4 eval (approved E1–E6) ==\nendpoint: ${env.endpoint} | model: ${MODEL}`);
  console.log("Live API budget: 8 calls (E1=1, E2=1, E3=1, E4=2, E5=2, E6=1)\n");

  // E2 -> E3 handoff: the saved raw tool_call object.
  const saved: { toolCall: SavedToolCall | null } = { toolCall: null };

  const scenarios: { id: string; name: string; run: (s: Scenario) => Promise<void> }[] = [
    { id: "E1", name: "baseline", run: (s) => e1Baseline(env, s) },
    { id: "E2", name: "tool-call-emission", run: (s) => e2ToolCallEmission(env, s, saved) },
    { id: "E3", name: "full-pipeline", run: (s) => e3FullPipeline(env, s, saved) },
    { id: "E4", name: "truncation", run: (s) => e4Truncation(env, s) },
    { id: "E5", name: "invalid-args", run: (s) => e5InvalidArgs(env, s) },
    { id: "E6", name: "finish-reason", run: (s) => e6FinishReason(env, s) },
  ];

  const reports: ReturnType<typeof toReport>[] = [];
  let behavioral = false;
  let structural = false;
  for (const sc of scenarios) {
    const s = new Scenario(sc.id);
    try {
      await sc.run(s);
    } catch (e) {
      s.failureKind = "structural";
      s.check("scenario-crashed", false, String(e));
    }
    console.log(`\n[${sc.id}] ${sc.name} -> ${s.pass ? "PASS" : "FAIL"} (${s.checks.filter((c) => c.ok).length}/${s.checks.length} checks, ${s.ms}ms, ${s.liveRequests} req)\n`);
    reports.push(toReport(s));
    if (s.failureKind === "behavioral") behavioral = true;
    if (s.failureKind === "structural") structural = true;
  }

  const totalLive = reports.reduce((a, r) => a + r.liveRequests, 0);
  const overall = structural ? "STRUCTURAL_FAILURE" : behavioral ? "BEHAVIORAL_FAILURE" : "PASS";
  const report = { generatedAt: new Date().toISOString(), model: MODEL, overall, totalLiveRequests: totalLive, scenarios: reports };
  fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2));
  console.log(`WP4 eval overall: ${overall} (live requests used: ${totalLive}/8) (exit ${structural ? 3 : behavioral ? 1 : 0})`);
  console.log(`Report: ${REPORT_FILE}`);
  process.exit(structural ? 3 : behavioral ? 1 : 0);
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(3);
});
