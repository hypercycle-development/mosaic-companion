/**
 * Test Script: memory-curator WASM tool — fixture-driven matrix
 *
 * Runs every case in examples/wasm/memory-curator/test-inputs.json
 * (7 functions × valid/edge = 14 cases) through the real MosAIc tool
 * pipeline (WasmLauncher + Gatekeeper + Chronicle), without Electron.
 *
 * Run:
 *   npx esbuild tests/tools/wasm/test-memory-curator-fixtures.ts --bundle \
 *     --platform=node --outfile=dist/test-memory-curator-fixtures.cjs \
 *     && node dist/test-memory-curator-fixtures.cjs
 *
 * Differences from test-memory-curator.ts:
 *  - Inputs come from the fixture file, not inline constants.
 *  - ALL cases run; failures are collected, not fatal. A summary prints
 *    at the end and the process exits non-zero if anything failed.
 *  - Assertions check the fixture `expect` fields exactly (ids, scores,
 *    counts, error messages) — not just structure.
 *
 * If an actual result diverges from `expect`, do NOT edit the fixture
 * blindly: first determine whether the expectation or the guest logic
 * is wrong, and report the finding separately.
 */

import { resolve, join } from "path";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { spawnSync } from "child_process";
import { Chronicle, setChronicleInstance } from "../../../electron/integrations/sandbox/chronicle";
import { WasmLauncher } from "../../../electron/integrations/sandbox/wasm-launcher";
import type { ToolManifest } from "../../../electron/integrations/sandbox/types";

// The bundle can live either next to the source (tests/tools/wasm) or in dist/,
// so resolve the repo root by walking up instead of counting `../` from __dirname.
function findRepoRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 10; i++) {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        const meta = JSON.parse(readFileSync(pkg, "utf-8")) as { name?: string };
        if (meta.name === "mosaic-companion") return dir;
      } catch {
        // unreadable/invalid package.json — keep walking up
      }
    }
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`Could not locate mosaic-companion repo root from ${start}`);
}

const REPO_ROOT = findRepoRoot(__dirname);
const EXAMPLE_DIR = join(REPO_ROOT, "examples/wasm/memory-curator");
const WASM_PATH = join(EXAMPLE_DIR, "memory-curator.wasm");
const FIXTURES_PATH = join(EXAMPLE_DIR, "test-inputs.json");

// ── Build the WASM module if missing ─────────────────────────────────────────

function ensureWasmBuilt(): void {
  if (existsSync(WASM_PATH)) return;
  console.log(`⚙️  No .wasm found — building memory-curator...\n`);
  const res = spawnSync("npm", ["run", "build"], {
    cwd: EXAMPLE_DIR,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (res.status !== 0 || !existsSync(WASM_PATH)) {
    throw new Error(`Failed to build memory-curator.wasm (exit ${res.status})`);
  }
  console.log(`\n✅ Built: ${WASM_PATH}`);
}

// ── Fixture loading ───────────────────────────────────────────────────────────

interface FixtureCase {
  input: Record<string, unknown>;
  expect: {
    count?: number;
    types?: string[];
    score?: number;
    sharedKeywords?: string[];
    reason?: string;
    stale?: string[];
    large?: string[];
    candidates?: string[];
    findings?: string[];
    error?: boolean;
    selectedIds?: string[];
    omittedIds?: string[];
    omittedReasons?: string[];
    estimatedTokens?: number;
    contextBlockContains?: string[];
    notes?: string;
  };
}

interface FixtureFile {
  _readme?: string;
  [fn: string]: { valid: FixtureCase; edge: FixtureCase } | string | undefined;
}

const TOOLS = ["capture", "consolidate", "link", "prune", "promote", "audit", "inject"] as const;

function loadFixtures(): Record<string, { valid: FixtureCase; edge: FixtureCase }> {
  const raw = JSON.parse(readFileSync(FIXTURES_PATH, "utf-8")) as FixtureFile;
  const missing: string[] = [];
  for (const fn of TOOLS) {
    const entry = raw[fn];
    if (!entry || typeof entry !== "object" || !("valid" in entry) || !("edge" in entry)) {
      missing.push(fn);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Fixture file is missing valid/edge cases for: ${missing.join(", ")}`);
  }
  const out: Record<string, { valid: FixtureCase; edge: FixtureCase }> = {};
  for (const fn of TOOLS) out[fn] = raw[fn] as { valid: FixtureCase; edge: FixtureCase };
  return out;
}

// ── Result collection (never stop at first failure) ──────────────────────────

let passed = 0;
const failures: string[] = [];

function check(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    passed++;
    console.log(`  ✅ ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function expectEqual(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, `expected ${e}, got ${a}`);
}

// ── Per-tool assertions against the fixture `expect` fields ──────────────────

function assertCapture(data: Record<string, unknown>, exp: FixtureCase["expect"]): void {
  const proposals = (data.proposals ?? []) as Array<Record<string, unknown>>;
  if (exp.count !== undefined) {
    check("count matches", proposals.length === exp.count, `expected ${exp.count}, got ${proposals.length}`);
  }
  if (exp.types !== undefined) {
    expectEqual(
      "suggested types match",
      proposals.map((p) => p.suggestedType),
      exp.types,
    );
  }
}

function assertConsolidate(data: Record<string, unknown>, exp: FixtureCase["expect"]): void {
  const merges = (data.merges ?? []) as Array<Record<string, unknown>>;
  if (exp.count !== undefined) {
    check("count matches", merges.length === exp.count, `expected ${exp.count}, got ${merges.length}`);
  }
  if (exp.score !== undefined && merges.length > 0) {
    check(
      "merge score matches",
      Number(merges[0].score) === exp.score,
      `expected ${exp.score}, got ${merges[0].score}`,
    );
  }
  if (exp.sharedKeywords !== undefined && merges.length > 0) {
    expectEqual("shared keywords match", merges[0].sharedKeywords, exp.sharedKeywords);
  }
}

function assertLink(data: Record<string, unknown>, exp: FixtureCase["expect"]): void {
  const links = (data.links ?? []) as Array<Record<string, unknown>>;
  if (exp.count !== undefined) {
    check("count matches", links.length === exp.count, `expected ${exp.count}, got ${links.length}`);
  }
  if (exp.score !== undefined && links.length > 0) {
    check(
      "link score matches",
      Number(links[0].score) === exp.score,
      `expected ${exp.score}, got ${links[0].score}`,
    );
  }
  if (exp.reason !== undefined && links.length > 0) {
    check(
      "link reason matches",
      links[0].reason === exp.reason,
      `expected "${exp.reason}", got ${JSON.stringify(links[0].reason)}`,
    );
  }
}

function assertPrune(data: Record<string, unknown>, exp: FixtureCase["expect"]): void {
  if (exp.stale !== undefined) {
    expectEqual("stale ids match", (data.stale ?? []).map((s: Record<string, unknown>) => s.id), exp.stale);
  }
  if (exp.large !== undefined) {
    expectEqual("oversized ids match", (data.large ?? []).map((s: Record<string, unknown>) => s.id), exp.large);
  }
}

function assertPromote(data: Record<string, unknown>, exp: FixtureCase["expect"]): void {
  if (exp.candidates !== undefined) {
    expectEqual(
      "candidate ids match",
      (data.candidates ?? []).map((c: Record<string, unknown>) => c.id),
      exp.candidates,
    );
  }
}

function assertAudit(data: Record<string, unknown>, exp: FixtureCase["expect"]): void {
  const findings = (data.findings ?? []) as Array<Record<string, unknown>>;
  if (exp.findings !== undefined) {
    // Match on check-type + severity + involved doc ids, in order.
    const actual = findings.map((f) => {
      const detail = String(f.detail ?? "");
      const ids = detail.match(/doc-[a-z0-9-]+/g) ?? [];
      return `${f.check} (${f.severity})${ids.length > 0 ? `: ${ids.join(", ")}` : ""}`;
    });
    const expected = exp.findings.map((line) => {
      const m = line.match(/^([a-z-]+) \((warning|info|error)\)(.*)$/);
      if (!m) return line;
      const ids = m[3].match(/doc-[a-z0-9-]+/g) ?? [];
      return `${m[1]} (${m[2]})${ids.length > 0 ? `: ${ids.join(", ")}` : ""}`;
    });
    expectEqual("findings match", actual, expected);
  }
}

function assertInject(data: Record<string, unknown>, exp: FixtureCase["expect"]): void {
  const selected = (data.selected ?? []) as Array<Record<string, unknown>>;
  const omitted = (data.omitted ?? []) as Array<Record<string, unknown>>;
  if (exp.count !== undefined) {
    check("selected count matches", selected.length === exp.count, `expected ${exp.count}, got ${selected.length}`);
  }
  if (exp.selectedIds !== undefined) {
    expectEqual("selected ids match", selected.map((c) => c.id), exp.selectedIds);
  }
  if (exp.omittedIds !== undefined) {
    expectEqual("omitted ids match", omitted.map((o) => o.id), exp.omittedIds);
  }
  if (exp.omittedReasons !== undefined) {
    expectEqual("omitted reasons match", omitted.map((o) => o.reason), exp.omittedReasons);
  }
  if (exp.estimatedTokens !== undefined) {
    check(
      "estimated tokens match",
      Number(data.estimatedTokens) === exp.estimatedTokens,
      `expected ${exp.estimatedTokens}, got ${data.estimatedTokens}`,
    );
  }
  if (exp.contextBlockContains !== undefined && exp.contextBlockContains.length > 0) {
    const block = String(data.contextBlock ?? "");
    for (const fragment of exp.contextBlockContains) {
      check(`context block contains "${fragment}"`, block.includes(fragment), `missing in: ${block.slice(0, 120)}`);
    }
  }
}

const ASSERTERS: Record<string, (data: Record<string, unknown>, exp: FixtureCase["expect"]) => void> = {
  capture: assertCapture,
  consolidate: assertConsolidate,
  link: assertLink,
  prune: assertPrune,
  promote: assertPromote,
  audit: assertAudit,
  inject: assertInject,
};

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  ensureWasmBuilt();
  const fixtures = loadFixtures();
  console.log(`\nLoaded fixtures for: ${TOOLS.join(", ")}\n`);

  // Chronicle in a temp dir so host-function audit writes have somewhere to go
  const chronicleDir = mkdtempSync(join(tmpdir(), "mosaic-curator-fixtures-"));
  setChronicleInstance(new Chronicle(chronicleDir));

  const launcher = new WasmLauncher();

  try {
    const manifest: ToolManifest = await launcher.extractManifest(WASM_PATH);
    check("manifest id is memory-curator", manifest.id === "memory-curator", manifest.id);
    await launcher.launch(manifest);
    check("tool launched", launcher.listRunning().some((t) => t.toolId === manifest.id));

    const toolId = manifest.id;

    for (const fn of TOOLS) {
      for (const variant of ["valid", "edge"] as const) {
        const fixture = fixtures[fn][variant];
        console.log(`\n=== ${fn} / ${variant} ===`);
        if (fixture.expect.notes) {
          console.log(`  📝 ${fixture.expect.notes.slice(0, 160)}${fixture.expect.notes.length > 160 ? "…" : ""}`);
        }

        const result = await launcher.callFunction(toolId, fn, fixture.input);

        if (fixture.expect.error === true) {
          check("call failed as expected", result.success === false, result.error ?? "no error message");
          if (fixture.expect.notes?.includes('"staleBefore" is not a valid ISO date')) {
            check(
              "error message matches",
              typeof result.error === "string" && result.error.includes('"staleBefore" is not a valid ISO date'),
              `got: ${JSON.stringify(result.error)}`,
            );
          }
        } else {
          check("call succeeded", result.success === true, result.error);
          check("returned data", result.data !== undefined && result.data !== null);
          check("produced ui blocks", Array.isArray(result.ui) && result.ui.length > 0);
          if (result.success && result.data) {
            ASSERTERS[fn](result.data as Record<string, unknown>, fixture.expect);
          }
        }
      }
    }

    // ── Targeted coverage: audit's stale-90d branch ────────────────────────────
    // Both audit cases in test-inputs.json deliberately omit `updatedAt`, so the
    // 90-day comparison itself has never been exercised (their own notes say the
    // stale check "skips everything"). The boundary needs dates relative to now,
    // which a static fixture cannot express, so it lives here instead.
    console.log(`\n=== audit / stale-90d (targeted) ===`);

    const plainDoc = (id: string) => ({
      id,
      keywords: [id],
      summary: `Dokument ${id}.`,
      size: 100,
    });
    const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 3600 * 1000).toISOString();
    const auditFindings = (data: Record<string, unknown>) =>
      ((data.findings ?? []) as Array<Record<string, unknown>>).map(
        (f) => `${f.check} (${f.severity}): ${f.detail}`,
      );
    const runAudit = async (docs: Array<Record<string, unknown>>) => {
      const r = await launcher.callFunction(toolId, "audit", { docs });
      check("audit call succeeded", r.success === true, r.error);
      return (r.data ?? {}) as Record<string, unknown>;
    };

    // (a) A doc older than 90 days is reported, and nothing else fires.
    {
      const data = await runAudit([
        plainDoc("doc-fersk-1"),
        plainDoc("doc-fersk-2"),
        plainDoc("doc-fersk-3"),
        { ...plainDoc("doc-gammel"), updatedAt: "2020-01-01T00:00:00.000Z" },
      ]);
      expectEqual(
        "stale-90d fires for a doc older than 90 days",
        auditFindings(data).map((s) => s.split(":")[0]),
        ["stale-90d (info)"],
      );
      expectEqual("stale-90d adds no error", data.errorCount, 0);
      expectEqual("stale-90d adds no warning", data.warnCount, 0);
    }

    // (b) The boundary itself: 91 days old is stale, 89 days old is not.
    {
      const data = await runAudit([
        plainDoc("doc-fersk-1"),
        plainDoc("doc-fersk-2"),
        { ...plainDoc("doc-91d"), updatedAt: daysAgo(91) },
        { ...plainDoc("doc-89d"), updatedAt: daysAgo(89) },
      ]);
      const findings = auditFindings(data);
      expectEqual("boundary: exactly one finding", findings.length, 1);
      check(
        "boundary: 91d flagged, 89d not",
        String(findings[0]).startsWith("stale-90d (info): 1 doc(s)"),
        String(findings[0]),
      );
    }

    // (c) An unparseable updatedAt is skipped — not treated as epoch (stale) and
    //     not allowed to crash the check.
    {
      const data = await runAudit([
        plainDoc("doc-fersk-1"),
        plainDoc("doc-fersk-2"),
        plainDoc("doc-fersk-3"),
        { ...plainDoc("doc-udaterbar"), updatedAt: "ikke-en-dato" },
      ]);
      expectEqual("invalid updatedAt yields no findings", auditFindings(data), []);
    }

    // (d) Ordering when stale-90d fires alongside the other checks.
    {
      const data = await runAudit([
        plainDoc("doc-fersk-1"),
        plainDoc("doc-fersk-2"),
        {
          id: "doc-gammel-uten-nokkel",
          keywords: [],
          summary: "Gammel.",
          size: 100,
          updatedAt: "2020-01-01T00:00:00.000Z",
        },
        { id: "doc-tom", keywords: [], summary: "", content: "" },
      ]);
      expectEqual(
        "ordering: findings follow a fixed check order",
        auditFindings(data).map((s) => String(s).split(" (")[0]),
        ["missing-summary", "missing-keywords", "stale-90d", "empty-doc"],
      );
      expectEqual("ordering: errorCount", data.errorCount, 1);
      expectEqual("ordering: warnCount", data.warnCount, 1);
    }
  } finally {
    try {
      await launcher.stopAll();
    } catch { /* best effort */ }
    try {
      rmSync(chronicleDir, { recursive: true, force: true });
    } catch { /* best effort */ }
  }

  // ── Summary ────────────────────────────────────────────────────────────────
  console.log(`\n${"=".repeat(60)}`);
  console.log(`Summary: ${passed} assertion(s) passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.log("\nFailed assertions:");
    for (const f of failures) console.log(`  - ${f}`);
    console.log(
      "\n⚠️  Before editing any `expect` in test-inputs.json, determine whether" +
      "\n   the expectation or the guest logic is wrong — report the finding first.",
    );
    process.exit(1);
  } else {
    console.log(
      `\n🎉 All ${TOOLS.length * 2} fixture cases passed, plus 4 targeted stale-90d cases.`,
    );
  }
}

main().catch((err) => {
  console.error("\n💥 Fatal error:", err);
  process.exit(1);
});
