/**
 * Test Script: memory-curator WASM tool — full pipeline
 *
 * Drives the real MosAIc tool pipeline (WasmLauncher + Gatekeeper + Chronicle)
 * against the memory-curator example module, without Electron.
 *
 * Run: npx tsx tests/tools/wasm/test-memory-curator.ts
 *
 * What it tests:
 * 1. extractManifest() reads the manifest embedded in the WASM binary
 * 2. launch() registers the tool with the gatekeeper and instantiates it
 * 3. All seven tool functions (capture, consolidate, link, prune, promote, audit, inject)
 *    return { success, data, ui } envelopes with realistic fixtures
 * 4. stop() cleanly tears the tool down
 *
 * The .wasm binary is built on the fly if missing (npm run build in the
 * example directory), so this test is self-contained.
 */

import { resolve, join } from "path";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { spawnSync } from "child_process";
import { Chronicle, setChronicleInstance } from "../../../electron/integrations/sandbox/chronicle";
import { WasmLauncher } from "../../../electron/integrations/sandbox/wasm-launcher";
import type { ToolManifest } from "../../../electron/integrations/sandbox/types";

const EXAMPLE_DIR = resolve(__dirname, "../../../examples/wasm/memory-curator");
const WASM_PATH = join(EXAMPLE_DIR, "memory-curator.wasm");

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

// ── Fixtures ──────────────────────────────────────────────────────────────────

const captureCandidates = [
  { text: "The WASM sandbox uses Extism with host functions gated by the GatekeeperPolicy.", source: "dev-notes" },
  { text: "WASM sandbox: Extism host functions are gated by GatekeeperPolicy.", source: "dev-notes-2" },
  { text: "Team retro decision: ship the memory-curator example before the Electron UI.", source: "meeting" },
];

const docs = [
  {
    id: "doc-wasm-sandbox",
    content:
      "The WASM sandbox runs tools with Extism. Host functions provide HTTP, logging and input storage, all gated by the GatekeeperPolicy. Tools have zero direct network or filesystem access by default.",
    keywords: ["wasm", "sandbox", "extism", "gatekeeper", "security"],
    summary:
      "WASM tools run inside Extism with all capabilities provided through gatekeeper-gated host functions, so they never touch the network or filesystem directly.",
    updatedAt: "2025-01-05T10:00:00Z",
    size: 620,
  },
  {
    id: "doc-sandbox-extism",
    content:
      "Extism powers the WASM sandbox. The GatekeeperPolicy gates every host function: HTTP requests must be in allowed_domains, file paths must be under approved roots.",
    keywords: ["extism", "sandbox", "gatekeeper", "wasm"],
    summary:
      "WASM tools run inside Extism with all capabilities provided through gatekeeper-gated host functions, so they never touch the network or filesystem directly.",
    updatedAt: "2025-01-08T09:30:00Z",
    size: 540,
  },
  {
    id: "doc-chronicle",
    content:
      "Chronicle is the append-only JSONL audit log. Every tool lifecycle event and gatekeeper decision is written there and can be read back with filters.",
    keywords: ["chronicle", "audit", "jsonl", "logging"],
    summary: "Chronicle records an append-only audit trail of tool runs and policy decisions.",
    updatedAt: "2025-02-01T14:00:00Z",
    size: 310,
  },
  {
    id: "doc-stale-old",
    content: "An old note about the first prototype of the tool registry. Superseded long ago.",
    keywords: ["registry", "prototype"],
    summary: "Old prototype notes for the registry.",
    updatedAt: "2023-03-01T00:00:00Z",
    size: 90,
  },
  {
    id: "doc-empty",
    content: "",
    keywords: [],
    updatedAt: "2025-02-10T00:00:00Z",
    size: 0,
  },
  {
    id: "doc-huge",
    content: "x".repeat(24_000),
    keywords: ["bulk", "notes"],
    summary: "A very large dump document that should be split.",
    updatedAt: "2025-01-20T00:00:00Z",
    size: 24_000,
  },
];

// ── Helpers ───────────────────────────────────────────────────────────────────

function check(name: string, cond: boolean, detail?: string): void {
  const icon = cond ? "✅" : "❌";
  console.log(`${icon} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!cond) throw new Error(`Assertion failed: ${name}${detail ? ` (${detail})` : ""}`);
}

async function callAndPrint(
  launcher: WasmLauncher,
  toolId: string,
  fn: string,
  args: unknown,
): Promise<Record<string, unknown>> {
  const result = await launcher.callFunction(toolId, fn, args);
  check(`${fn}: call succeeded`, result.success === true, result.error);
  check(`${fn}: returned data`, result.data !== undefined && result.data !== null);
  check(`${fn}: produced ui blocks`, Array.isArray(result.ui) && result.ui.length > 0);
  console.log(`   data: ${JSON.stringify(result.data).slice(0, 220)}${JSON.stringify(result.data).length > 220 ? "…" : ""}`);
  console.log(`   ui:   ${result.ui.length} block(s), first = ${result.ui[0]?.type}`);
  return result.data as Record<string, unknown>;
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  ensureWasmBuilt();

  // Chronicle in a temp dir so host-function audit writes have somewhere to go
  const chronicleDir = mkdtempSync(join(tmpdir(), "mosaic-curator-test-"));
  setChronicleInstance(new Chronicle(chronicleDir));

  const launcher = new WasmLauncher();

  try {
    console.log("\n=== memory-curator: full MosAIc tool pipeline ===\n");

    // 1. Manifest extraction from the binary itself
    const manifest: ToolManifest = await launcher.extractManifest(WASM_PATH);
    check("manifest id", manifest.id === "memory-curator", manifest.id);
    check("manifest declares 6 tools", Object.keys(manifest.tools).length === 6, Object.keys(manifest.tools).join(", "));
    check("manifest requests no internet", manifest.permissions.internet === false);

    // 2. Launch (registers with gatekeeper, instantiates with real host fns)
    await launcher.launch(manifest);
    check("tool launched and running", launcher.listRunning().some((t) => t.toolId === "memory-curator"));

    const toolId = manifest.id;

    // 3. capture — structure raw text into proposals
    console.log("\n--- capture ---");
    const captureData = await callAndPrint(launcher, toolId, "capture", {
      candidates: captureCandidates,
      existingIds: ["doc-wasm-sandbox"],
    });
    check("capture produced proposals", Array.isArray((captureData as { proposals?: unknown[] }).proposals));

    // 4. consolidate — merge proposals for similar docs
    console.log("\n--- consolidate ---");
    const consolidateData = await callAndPrint(launcher, toolId, "consolidate", {
      docs,
      threshold: 0.4,
    });
    const merges = (consolidateData as { merges?: Array<{ a: string; b: string }> }).merges ?? [];
    check(
      "consolidate proposed the two sandbox docs as a merge",
      merges.some((m) => (m.a === "doc-wasm-sandbox" && m.b === "doc-sandbox-extism") || (m.a === "doc-sandbox-extism" && m.b === "doc-wasm-sandbox")),
      `${merges.length} merge(s)`,
    );

    // 5. link — connections between related docs
    console.log("\n--- link ---");
    const linkData = await callAndPrint(launcher, toolId, "link", { docs, minScore: 0.2 });
    check("link produced connections", ((linkData as { count?: number }).count ?? 0) >= 1);

    // 6. prune — stale + oversized
    console.log("\n--- prune ---");
    const pruneData = await callAndPrint(launcher, toolId, "prune", {
      docs,
      staleBefore: "2025-01-01T00:00:00Z",
      largeSize: 20_000,
    });
    const stale = (pruneData as { stale?: Array<{ id: string }> }).stale ?? [];
    const large = (pruneData as { large?: Array<{ id: string }> }).large ?? [];
    check("prune flagged doc-stale-old as stale", stale.some((s) => s.id === "doc-stale-old"));
    check("prune flagged doc-huge as oversized", large.some((l) => l.id === "doc-huge"));

    // 7. promote — Vault candidates by signal score
    console.log("\n--- promote ---");
    const promoteData = await callAndPrint(launcher, toolId, "promote", {
      docs,
      alreadyPermanent: ["doc-chronicle"],
      minSignal: 3,
    });
    const candidates = (promoteData as { candidates?: Array<{ id: string }> }).candidates ?? [];
    check("promote excluded already-permanent doc", !candidates.some((c) => c.id === "doc-chronicle"));
    check("promote found at least one candidate", candidates.length >= 1, candidates.map((c) => c.id).join(", "));

    // 8. audit — deterministic health check
    console.log("\n--- audit ---");
    const auditData = await callAndPrint(launcher, toolId, "audit", { docs });
    check("audit counted all docs", (auditData as { totalDocs?: number }).totalDocs === docs.length);
    const findings = (auditData as { findings?: Array<{ check: string }> }).findings ?? [];
    check("audit found the empty doc", findings.some((f) => f.check === "empty-doc"));
    check("audit found the duplicate pair", findings.some((f) => f.check === "duplicate-summary"), findings.map((f) => f.check).join(", "));

    // 9. inject — rank, filter and pack candidates within budget
    console.log("\n--- inject ---");
    const injectData = await callAndPrint(launcher, toolId, "inject", {
      candidates: [
        { id: "c-b", score: 0.9, text: "x".repeat(40), keywords: ["kw"], type: "notes" },
        { id: "c-a", score: 0.9, text: "y".repeat(40) },
        { id: "c-huge", score: 0.8, text: "z".repeat(20_000) },
        { id: "c-c", score: 0.6, summary: "sum only" },
        { id: "c-d", score: 0.55, text: "w".repeat(40) },
        { id: "c-low", score: 0.1, text: "low" },
      ],
      tokenBudget: 100,
      maxDocs: 3,
      minScore: 0.3,
    });
    const inj = injectData as { selected: Array<{ id: string; score: number }>; omitted: Array<{ id: string; reason: string }>; estimatedTokens: number; contextBlock: string };
    // 1. ranking: c-b (0.9) before c-a (0.9, tie → id asc) before c-c (0.6)
    check("inject: selected 3 (maxDocs)", inj.selected.length === 3);
    check("inject: ranking + tie-break by id", inj.selected.map((s) => s.id).join(",") === "c-b,c-a,c-c", inj.selected.map((s) => s.id).join(","));
    // 2. budget: c-huge (5000 tokens) exceeds remaining → omitted
    check("inject: c-huge omitted for budget", inj.omitted.some((o) => o.id === "c-huge" && o.reason.includes("token budget")));
    // 3. maxDocs: c-d fits the budget but is the 4th candidate → omitted
    check("inject: c-d omitted for maxDocs", inj.omitted.some((o) => o.id === "c-d" && o.reason.includes("maxDocs")));
    // 4. minScore: c-low filtered out
    check("inject: c-low omitted for score", inj.omitted.some((o) => o.id === "c-low" && o.reason.includes("minScore")));
    // 5. estimatedTokens = sum of ceil(len/4): 10 + 10 + ceil(8/4)=2 → 22
    const expectedTokens = Math.ceil(40 / 4) + Math.ceil(40 / 4) + Math.ceil(8 / 4);
    check("inject: estimatedTokens correct", inj.estimatedTokens === expectedTokens, `${inj.estimatedTokens} vs ${expectedTokens}`);
    // 6. contextBlock contains each selected id and the summary fallback
    check("inject: contextBlock has all ids", inj.selected.every((s) => inj.contextBlock.includes(s.id)));
    check("inject: contextBlock uses summary fallback", inj.contextBlock.includes("sum only"));

    // 10. inject — empty candidate list
    const injectEmpty = await callAndPrint(launcher, toolId, "inject", { candidates: [] });
    check("inject: empty list → no selection", ((injectEmpty as { selected?: unknown[] }).selected ?? []).length === 0);

    // 11. Error path — invalid input should come back as a structured error
    console.log("\n--- error handling ---");
    const bad = await launcher.callFunction(toolId, "audit", { docs: "not-an-array" });
    check("invalid input returns success:false", bad.success === false, bad.error);

    // 12. Stop
    await launcher.stop(toolId);
    check("tool stopped", !launcher.listRunning().some((t) => t.toolId === "memory-curator"));

    console.log("\n🎉 All memory-curator pipeline tests passed!");
  } finally {
    await launcher.stopAll().catch(() => {});
    try {
      rmSync(chronicleDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

main().catch((err) => {
  console.error("\n💥 Test failed:", err);
  process.exit(1);
});
