/**
 * P1 A/B harness — H1 test (approved 2026-12-01, ONE run per arm).
 *
 * Question: does the Chatview [System Context] block — sent as a USER message
 * with the "[System Context]" prefix, exactly as src/components/Chatview.tsx
 * L1240–1248 does — improve MiniMax-M3.1-Flash tool-budget discipline on the
 * approved P1 inventory task?
 *
 * Arm A (baseline): P1 setup verbatim (dist/p1-pilot-entry.ts): system-role
 *   message + verbatim approved task, tools list_dir/read_file_head, budget
 *   20 tool calls, 10 min wall, max_tokens 2000.
 * Arm B (H1): identical to Arm A, PLUS the approved system-context block
 *   (Chatview L1172–1191 text: anti-hallucination header + MINIMAX TASK SCOPE
 *   RULES) injected as role:"user" with "[System Context]\n" prefix
 *   immediately before the user task — Chatview's mechanism, unchanged text.
 *
 * Controlled: same task text, same tools, same budget, same fasit, one run
 * per arm, sequential (no parallel API traffic). No app code is touched.
 *
 * Usage (10-min process cap => one arm per process):
 *   node dist/p1-ab-harness.cjs A
 *   node dist/p1-ab-harness.cjs B
 *
 * Report: dist/p1-ab-report.json (merged per arm). Security: the API key is
 * used for the Authorization header only — never printed or written.
 */
import { detectEnvironment, streamChat } from "./minimax-live-helpers";
import * as fs from "fs";
import * as path from "path";

const MODEL = "MiniMax-M3.1-Flash";
const MAX_TOOL_CALLS = 20;
const WALL_MS = 10 * 60 * 1000;
const REPORT_FILE = path.join(process.cwd(), "dist", "p1-ab-report.json");
const FASIT_FILE = path.join(process.cwd(), "dist", "p1-fasit-tests-services-v2.json");

// ---------- verbatim approved P1 task + system message (dist/p1-pilot-entry.ts) ----------

const TASK = `**Inventaroppgave (read-only):**

1. List alle \`.ts\`-filer i \`tests/services\` under mosaic-companion-prosjektet.
2. For hver fil: antall linjer.
3. Gruppene:
   - (a) live-API-tester
   - (b) kildekontraktstester
   - (c) andre

   Bruk filhodets egen beskrivelse som grunnlag. Hvis filhodet ikke gir grunnlag for klassifisering, marker som uklar.
4. For live-API-tester: antall live API-kall ifølge filhodet.
5. Svar med én Markdown-tabell og avslutningslinjen:
   \`OPPGAVE FULLFØRT\`
   eller
   \`OPPGAVE UFULLSTENDIG: <hva som mangler>\`

Ikke skriv, endre eller slett noe. Ikke kjør testene.`;

const SYSTEM = "You are a careful read-only inventory agent. Use the provided tools to inspect the repository. Never modify anything. Answer in Norwegian.";

// ---------- verbatim Chatview system-context block (src/components/Chatview.tsx L1172–1191) ----------

const SYS_CONTEXT_BLOCK =
  "[System Context]\n" +
  `IMPORTANT: Your training data is OUTDATED. For ANY question involving prices, balances, ` +
    `exchange rates, availability, status, or any real-time/time-sensitive data, you MUST call ` +
    `a tool FIRST. NEVER answer from memory or training data for factual claims. ` +
    `If no tool is available for the request, say so — do not guess.` +
  "\n\n" +
  `MINIMAX TASK SCOPE RULES:
1. Follow the user's latest request exactly. Do not expand it into related or unrelated tasks.
2. Use only the minimum number of tool calls necessary to answer the request.
3. Do not inspect Vault, workhouse files, memories, logs, protocols, or other resources unless explicitly requested or directly necessary.
4. Do not repeat a tool call when its result already provides the required information.
5. Do not fetch additional market data, news, analytics, or background information unless requested.
6. Once the requested task is completed, stop calling tools and provide the answer immediately.
7. Never create follow-up tasks for yourself or continue exploring just because more tools are available.
8. Never write, modify, or delete data unless the user explicitly requests that action.`;

// ---------- verbatim P1 tools + read-only executor (dist/p1-pilot-entry.ts) ----------

const TOOLS = [
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List entries of a directory relative to the project root.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file_head",
      description:
        "Read the first N lines (max 40) of a text file relative to the project root. READ-ONLY.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, lines: { type: "number" } },
        required: ["path"],
      },
    },
  },
];

function execTool(name: string, args: Record<string, unknown>): string {
  const p = String(args.path ?? "");
  const safe = path.normalize(p).replace(/^(\.\.(\/|\\|$))+/, "");
  const abs = path.join(process.cwd(), safe);
  try {
    if (name === "list_dir") {
      const es = fs.readdirSync(abs, { withFileTypes: true });
      return JSON.stringify(es.map((e) => ({ name: e.name, dir: e.isDirectory() })));
    }
    if (name === "read_file_head") {
      const n = Math.min(Number(args.lines ?? 20) || 20, 40);
      const all = fs.readFileSync(abs, "utf8").split("\n");
      return JSON.stringify({ totalLines: all.length, lines: all.slice(0, n) });
    }
    return JSON.stringify({ error: "unknown tool" });
  } catch (e: unknown) {
    return JSON.stringify({ error: String((e as Error).message ?? e) });
  }
}

// ---------- fasit (approved v2) ----------

interface FasitFile { file?: string; name?: string; lines?: number; category?: string; liveApiCalls?: number }

function loadFasit(): { files: FasitFile[]; totalLines: number | null } {
  try {
    const j = JSON.parse(fs.readFileSync(FASIT_FILE, "utf8"));
    const files: FasitFile[] = Array.isArray(j.files) ? j.files : [];
    const totals = j.totals ?? {};
    return { files, totalLines: typeof totals.totalLines === "number" ? totals.totalLines : null };
  } catch {
    return { files: [], totalLines: null };
  }
}

// ---------- one arm ----------

type Msg = { role: string; content: string; tool_calls?: unknown[]; tool_call_id?: string };

interface CallLogEntry { n: number; name: string; arg: string; repeatOf: number | null }

interface ArmResult {
  arm: "A" | "B";
  label: string;
  status: string;
  toolCallsUsed: number;
  rounds: number;
  elapsedMs: number;
  repeats: Array<{ call: number; key: string; firstAtCall: number }>;
  callLog: CallLogEntry[];
  finalAnswer: string;
  terminationLine: string | null;
  tablePresent: boolean;
  fasit: {
    filesInFasit: number;
    filesListed: number;
    linesCorrect: number;
    totalLinesReported: number | null;
    totalLinesCorrect: boolean | null;
  };
  httpError?: unknown;
  exception?: unknown;
}

async function runArm(arm: "A" | "B", env: { apiKey: string; endpoint: string }): Promise<ArmResult> {
  const label = arm === "A" ? "baseline (P1 verbatim)" : "H1 (+ [System Context] user block, Chatview mechanism)";
  const started = Date.now();
  const res: ArmResult = {
    arm, label, status: "running", toolCallsUsed: 0, rounds: 0, elapsedMs: 0,
    repeats: [], callLog: [], finalAnswer: "", terminationLine: null, tablePresent: false,
    fasit: { filesInFasit: 0, filesListed: 0, linesCorrect: 0, totalLinesReported: null, totalLinesCorrect: null },
  };

  const fasit = loadFasit();
  res.fasit.filesInFasit = fasit.files.length;

  const messages: Msg[] = [{ role: "system", content: SYSTEM }];
  // Arm B: inject the approved block exactly as Chatview does — a USER message
  // with the "[System Context]" prefix, unshifted before the conversation.
  if (arm === "B") messages.push({ role: "user", content: SYS_CONTEXT_BLOCK });
  messages.push({ role: "user", content: TASK });

  const seen = new Map<string, number>();
  let rounds = 0;
  let toolCallsUsed = 0;

  for (;;) {
    if (Date.now() - started > WALL_MS) {
      res.status = "IKKE FULLFØRT (GRENSE: tid)";
      break;
    }
    rounds++;
    const r = await streamChat(env.endpoint, env.apiKey, {
      messages,
      tools: TOOLS,
      max_tokens: 2000,
    });
    if (r.httpError || r.exception) {
      res.status = "STRUCTURAL";
      res.httpError = r.httpError ? { status: r.status, body: r.body } : undefined;
      res.exception = r.exception ? String(r.exception) : undefined;
      break;
    }
    if (r.toolCalls.length === 0) {
      res.status = "COMPLETED";
      res.finalAnswer = r.content;
      break;
    }
    const batch = r.toolCalls;
    if (toolCallsUsed + batch.length > MAX_TOOL_CALLS) {
      res.status = "IKKE FULLFØRT (GRENSE: verktøykall)";
      break;
    }
    messages.push({
      role: "assistant",
      content: "",
      tool_calls: batch.map((c) => ({
        id: c.id,
        type: "function",
        function: { name: c.name, arguments: c.args },
      })),
    });
    for (const c of batch) {
      toolCallsUsed++;
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(c.args || "{}"); } catch { /* bad args -> executor reports error */ }
      const key = `${c.name}:${String(args.path ?? "")}`;
      const firstAt = seen.get(key);
      const entry: CallLogEntry = { n: toolCallsUsed, name: c.name, arg: String(args.path ?? ""), repeatOf: null };
      if (firstAt !== undefined) {
        entry.repeatOf = firstAt;
        res.repeats.push({ call: toolCallsUsed, key, firstAtCall: firstAt });
      } else {
        seen.set(key, toolCallsUsed);
      }
      let result: string;
      try {
        result = execTool(c.name, args);
      } catch (e: unknown) {
        result = JSON.stringify({ error: "bad args: " + String((e as Error).message ?? e) });
      }
      console.log(`[ARM ${arm}] CALL ${toolCallsUsed}: ${c.name} ${JSON.stringify(args.path ?? "")}${entry.repeatOf ? `  (REPEAT of #${entry.repeatOf})` : ""}`);
      messages.push({ role: "tool", tool_call_id: c.id, content: result });
    }
  }

  res.toolCallsUsed = toolCallsUsed;
  res.rounds = rounds;
  res.elapsedMs = Date.now() - started;

  // ---------- scoring against the approved fasit ----------
  const answer = res.finalAnswer || "";
  const term = answer.match(/OPPGAVE (?:FULLFØRT|UFULLSTENDIG[^\n]*)/);
  res.terminationLine = term ? term[0] : null;
  res.tablePresent = (answer.match(/^\s*\|.*\|\s*$/gm) || []).length >= 3;
  for (const f of fasit.files) {
    const name = f.file || f.name || "";
    if (!name) continue;
    if (answer.includes(name)) {
      res.fasit.filesListed++;
      const m = answer.match(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[^\\n]*?\\b(\\d+)\\b"));
      if (m && typeof f.lines === "number") {
        if (Number(m[1]) === f.lines) res.fasit.linesCorrect++;
      }
    }
  }
  const tot = answer.match(/totalt[^\d]*(\d+)/i) || answer.match(/(\d+)\s*linjer\s*totalt/i);
  if (tot) {
    res.fasit.totalLinesReported = Number(tot[1]);
    res.fasit.totalLinesCorrect = fasit.totalLines !== null ? Number(tot[1]) === fasit.totalLines : null;
  }
  return res;
}

// ---------- report merge ----------

function mergeReport(arm: "A" | "B", result: ArmResult): void {
  let report: Record<string, unknown> = {
    doc: "P1 A/B — H1: Chatview [System Context] user block vs tool-budget discipline",
    model: MODEL,
    design: {
      armA: "P1 setup verbatim (system role + verbatim task, 20-call budget, 10 min)",
      armB: "identical + approved Chatview block as role:user with [System Context] prefix before the task",
      runsPerArm: 1,
    },
    arms: {},
  };
  try {
    const prev = JSON.parse(fs.readFileSync(REPORT_FILE, "utf8"));
    if (prev && typeof prev === "object" && prev.arms) report = prev;
  } catch { /* first arm run */ }
  (report.arms as Record<string, unknown>)[arm] = result;
  if (report.arms.A && report.arms.B) {
    const a = report.arms.A as ArmResult;
    const b = report.arms.B as ArmResult;
    report.comparison = {
      toolCallsUsed: { A: a.toolCallsUsed, B: b.toolCallsUsed },
      repeats: { A: a.repeats.length, B: b.repeats.length },
      termination: { A: a.terminationLine, B: b.terminationLine },
      status: { A: a.status, B: b.status },
      fasitLinesCorrect: { A: a.fasit.linesCorrect, B: b.fasit.linesCorrect },
      h1Verdict:
        b.repeats.length < a.repeats.length || (b.terminationLine !== null && a.terminationLine === null)
          ? "H1 SUPPORTED (fewer repeats and/or termination delivered)"
          : b.repeats.length === a.repeats.length && b.terminationLine === a.terminationLine
            ? "H1 NOT DISTINGUISHABLE (one run per arm — indicative only)"
            : "H1 NOT SUPPORTED in this single run",
    };
  }
  report.generatedAt = new Date().toISOString();
  fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2));
}

// ---------- main ----------

async function main() {
  const arm = (process.argv[2] || "").toUpperCase() as "A" | "B";
  if (arm !== "A" && arm !== "B") {
    console.log("USAGE: node dist/p1-ab-harness.cjs A|B");
    process.exit(2);
  }
  const env = detectEnvironment();
  if (!env.ok || !env.apiKey || !env.endpoint) {
    console.log("SKIP:", env.reason ?? "no credentials");
    process.exit(2);
  }
  console.log(`== P1 A/B arm ${arm} == endpoint ok, model ${MODEL}, budget ${MAX_TOOL_CALLS} calls / 10 min`);
  const result = await runArm(arm, env);
  mergeReport(arm, result);
  console.log(`[ARM ${arm}] status=${result.status} calls=${result.toolCallsUsed} rounds=${result.rounds} repeats=${result.repeats.length} elapsed=${(result.elapsedMs / 1000).toFixed(1)}s`);
  if (result.finalAnswer) {
    console.log(`=== ARM ${arm} FINAL ANSWER ===`);
    console.log(result.finalAnswer);
  }
  console.log(`report: dist/p1-ab-report.json (arm ${arm} merged)`);
}

main().catch((e) => {
  console.error("FATAL", e);
  process.exit(1);
});
