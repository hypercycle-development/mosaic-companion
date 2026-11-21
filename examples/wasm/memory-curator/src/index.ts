/// <reference types="@extism/js-pdk" />

// Memory Curator — WASM guest module (fase 1A)
// Deterministic curation policy. No network, no filesystem, no host capabilities
// beyond the PDK input/output contract. All functions are pure: they take JSON
// state in and return { data, ui, displayHint } out. Nothing is ever written.

// ── Types ─────────────────────────────────────────────────────────────────────

interface MemoryDoc {
  id: string;
  path?: string;
  type?: string;
  keywords?: string[];
  summary?: string;
  /** ISO date of last update, if known */
  updatedAt?: string;
  /** Approximate size in chars, if known */
  size?: number;
  /** Free-form content excerpt for analysis (optional) */
  content?: string;
}

interface CaptureInput {
  /** Raw candidate memories: free text or pre-structured docs */
  candidates: Array<{ text: string; source?: string }>;
  /** Existing memory ids, to avoid duplicates */
  existingIds?: string[];
}

interface ConsolidateInput {
  docs: MemoryDoc[];
  /** Similarity threshold 0..1 above which merge is proposed (default 0.6) */
  threshold?: number;
}

interface LinkInput {
  docs: MemoryDoc[];
  /** Minimum overlap score to propose a link (default 0.25) */
  minScore?: number;
}

interface PruneInput {
  docs: MemoryDoc[];
  /** ISO date; docs not updated since are stale candidates */
  staleBefore?: string;
  /** Size above which a doc is a splitting candidate (chars) */
  largeSize?: number;
}

interface PromoteInput {
  docs: MemoryDoc[];
  /** Docs whose ids appear here are already in permanent storage */
  alreadyPermanent?: string[];
  /** Signal threshold for promotion candidacy (default 3) */
  minSignal?: number;
}

interface AuditInput {
  docs: MemoryDoc[];
}

interface InjectCandidate {
  id: string;
  /** Host-assigned relevance score 0..1 (higher is better) */
  score: number;
  /** Pre-rendered text to place in the context block */
  text?: string;
  summary?: string;
  keywords?: string[];
  type?: string;
}

interface InjectInput {
  candidates: InjectCandidate[];
  /** Token budget for the produced context block (default 2000) */
  tokenBudget?: number;
  /** Maximum number of docs to select (default 10) */
  maxDocs?: number;
  /** Candidates below this score are omitted (default 0) */
  minScore?: number;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function tokenize(text: string): string[] {
  return (text ?? "")
    .toLowerCase()
    .split(/[^a-zæøå0-9]+/)
    .filter((t) => t.length > 2);
}

function docText(d: MemoryDoc): string {
  return [d.summary, d.content, (d.keywords ?? []).join(" ")].join(" ");
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

function keywordOverlap(a: MemoryDoc, b: MemoryDoc): number {
  const ka = new Set((a.keywords ?? []).map((k) => k.toLowerCase()));
  const kb = new Set((b.keywords ?? []).map((k) => k.toLowerCase()));
  if (ka.size === 0 || kb.size === 0) return 0;
  let inter = 0;
  for (const k of ka) if (kb.has(k)) inter++;
  return inter / Math.min(ka.size, kb.size);
}

function similarity(a: MemoryDoc, b: MemoryDoc): number {
  const t = jaccard(new Set(tokenize(docText(a))), new Set(tokenize(docText(b))));
  const k = keywordOverlap(a, b);
  // Keyword overlap is a stronger signal than raw text overlap
  return Math.max(t, 0.5 * t + 0.5 * k);
}

function nowIso(): string {
  return new Date().toISOString();
}

function ok(data: unknown, ui: unknown[]): string {
  return JSON.stringify({ data, ui, displayHint: "display" });
}

function err(message: string): string {
  return JSON.stringify({
    success: false,
    error: message,
    data: { error: message },
    ui: [{ type: "alert", level: "error", message }],
    displayHint: "display",
  });
}

/** Validate an input object: must be an object, and (when required) an array field */
function requireArray(input: unknown, field: string): MemoryDoc[] | string {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return `Input must be a JSON object with a "${field}" array`;
  }
  const v = (input as Record<string, unknown>)[field];
  if (v === undefined || v === null) return `Missing required field "${field}"`;
  if (!Array.isArray(v)) return `"${field}" must be an array`;
  return v as MemoryDoc[];
}

function requireCandidates(input: unknown): Array<{ text: string; source?: string }> | string {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return 'Input must be a JSON object with a "candidates" array';
  }
  const v = (input as Record<string, unknown>)["candidates"];
  if (v === undefined || v === null) return 'Missing required field "candidates"';
  if (!Array.isArray(v)) return '"candidates" must be an array';
  for (const c of v) {
    if (!c || typeof c !== "object" || typeof (c as { text?: unknown }).text !== "string") {
      return 'Every candidate must be an object with a string "text"';
    }
  }
  return v as Array<{ text: string; source?: string }>;
}

// ── capture ───────────────────────────────────────────────────────────────────
// Structure raw candidate text into memory proposals. Never writes anywhere:
// the output is a list of PROPOSALS the user (or a later phase) must approve.

function runCapture(raw: string): string {
  const parsed: unknown = raw ? JSON.parse(raw) : {};
  const candidatesOrErr = requireCandidates(parsed);
  if (typeof candidatesOrErr === "string") return err(candidatesOrErr);
  const candidates = candidatesOrErr;

  const existing = new Set(
    ((parsed as { existingIds?: string[] }).existingIds ?? []).map(String),
  );

  const proposals = candidates.map((c, i) => {
    const tokens = tokenize(c.text);
    // Deduplicate tokens for keywords: the 8 most frequent long tokens
    const freq = new Map<string, number>();
    for (const t of tokens) freq.set(t, (freq.get(t) ?? 0) + 1);
    const keywords = [...freq.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([t]) => t);

    // Very rough type guess from vocabulary
    const lower = c.text.toLowerCase();
    const typeGuess =
      /\b(bug|error|fix|feil|retting)\b/.test(lower) ? "log"
      : /\b(plan|fase|roadmap|steg)\b/.test(lower) ? "plan"
      : /\b(husk|todo|gjør|done)\b/.test(lower) ? "todo"
      : "notes";

    // Duplicate risk: flag existing ids that share tokens with this candidate
    const duplicateWarnings = existing.size > 0 && keywords.length > 0
      ? [...existing].filter((id) => keywords.some((k) => id.toLowerCase().includes(k)))
      : [];

    return {
      proposalId: `capture-${nowIso()}-${i}`,
      source: c.source ?? "unknown",
      suggestedType: typeGuess,
      suggestedKeywords: keywords,
      suggestedSummary: c.text.slice(0, 200) + (c.text.length > 200 ? "…" : ""),
      sizeEstimate: c.text.length,
      duplicateWarnings,
    };
  });

  const ui = [
    { type: "text", variant: "heading", content: `Capture: ${proposals.length} proposal(s)` },
    {
      type: "table",
      title: "Structured memory proposals (nothing written yet)",
      columns: [
        { key: "source", label: "Source" },
        { key: "type", label: "Suggested type" },
        { key: "keywords", label: "Keywords" },
        { key: "size", label: "Size (chars)", align: "right" },
      ],
      rows: proposals.map((p) => ({
        source: p.source,
        type: p.suggestedType,
        keywords: p.suggestedKeywords.join(", "),
        size: String(p.sizeEstimate),
      })),
    },
    ...(proposals.some((p) => p.duplicateWarnings.length > 0)
      ? [{
          type: "alert" as const,
          level: "warning" as const,
          title: "Possible duplicates",
          message: `Some proposals share tokens with existing ids: ${proposals.flatMap((p) => p.duplicateWarnings).slice(0, 5).join(", ")}`,
        }]
      : []),
    { type: "alert", level: "info", message: "Capture only proposes. Storage decisions belong to the user." },
  ];

  return ok({ proposals, count: proposals.length }, ui);
}

// ── consolidate ───────────────────────────────────────────────────────────────
// Propose merges of similar docs. Originals are always preserved in the
// proposal: a merge suggestion lists both sources and never claims to replace.

function runConsolidate(raw: string): string {
  const parsed: unknown = raw ? JSON.parse(raw) : {};
  const docsOrErr = requireArray(parsed, "docs");
  if (typeof docsOrErr === "string") return err(docsOrErr);
  const docs = docsOrErr;
  const threshold = Math.min(Math.max((parsed as { threshold?: number }).threshold ?? 0.6, 0), 1);

  const merges: Array<{
    a: string; b: string; score: number;
    sharedKeywords: string[];
    note: string;
  }> = [];

  for (let i = 0; i < docs.length; i++) {
    for (let j = i + 1; j < docs.length; j++) {
      const score = similarity(docs[i], docs[j]);
      if (score >= threshold) {
        const ka = new Set((docs[i].keywords ?? []).map((k) => k.toLowerCase()));
        const kb = new Set((docs[j].keywords ?? []).map((k) => k.toLowerCase()));
        const shared = [...ka].filter((k) => kb.has(k));
        merges.push({
          a: docs[i].id,
          b: docs[j].id,
          score: Math.round(score * 100) / 100,
          sharedKeywords: shared.slice(0, 6),
          note: "Merge proposal only — both originals must be kept until the user approves.",
        });
      }
    }
  }

  merges.sort((x, y) => y.score - x.score);

  const ui = [
    { type: "text", variant: "heading", content: `Consolidate: ${merges.length} merge proposal(s)` },
    merges.length > 0
      ? {
          type: "table",
          title: `Pairs above similarity ${threshold}`,
          columns: [
            { key: "a", label: "Doc A", mono: true },
            { key: "b", label: "Doc B", mono: true },
            { key: "score", label: "Similarity", align: "right" },
            { key: "shared", label: "Shared keywords" },
          ],
          rows: merges.map((m) => ({
            a: m.a, b: m.b, score: String(m.score), shared: m.sharedKeywords.join(", "),
          })),
        }
      : { type: "alert", level: "info", message: `No pairs reached similarity ${threshold}. Nothing to merge.` },
    { type: "alert", level: "info", message: "Originals are never removed by consolidate — merging is a user decision." },
  ];

  return ok({ merges, threshold, count: merges.length }, ui);
}

// ── link ──────────────────────────────────────────────────────────────────────
// Propose connections between memories based on keyword and token overlap.

function runLink(raw: string): string {
  const parsed: unknown = raw ? JSON.parse(raw) : {};
  const docsOrErr = requireArray(parsed, "docs");
  if (typeof docsOrErr === "string") return err(docsOrErr);
  const docs = docsOrErr;
  const minScore = (parsed as { minScore?: number }).minScore ?? 0.25;

  const links: Array<{ a: string; b: string; score: number; reason: string }> = [];

  for (let i = 0; i < docs.length; i++) {
    for (let j = i + 1; j < docs.length; j++) {
      const k = keywordOverlap(docs[i], docs[j]);
      const t = jaccard(new Set(tokenize(docText(docs[i]))), new Set(tokenize(docText(docs[j]))));
      const score = Math.max(k, t);
      if (score >= minScore) {
        links.push({
          a: docs[i].id,
          b: docs[j].id,
          score: Math.round(score * 100) / 100,
          reason: k >= t ? "shared keywords" : "overlapping vocabulary",
        });
      }
    }
  }

  links.sort((x, y) => y.score - x.score);

  const ui = [
    { type: "text", variant: "heading", content: `Link: ${links.length} connection(s) proposed` },
    links.length > 0
      ? {
          type: "table",
          title: `Connections at or above ${minScore}`,
          columns: [
            { key: "a", label: "From", mono: true },
            { key: "b", label: "To", mono: true },
            { key: "score", label: "Strength", align: "right" },
            { key: "reason", label: "Because" },
          ],
          rows: links.map((l) => ({ a: l.a, b: l.b, score: String(l.score), reason: l.reason })),
        }
      : { type: "alert", level: "info", message: `No connections at or above ${minScore}.` },
  ];

  return ok({ links, minScore, count: links.length }, ui);
}

// ── prune ─────────────────────────────────────────────────────────────────────
// Propose stale or oversized docs. NEVER deletes: output is advisory only.

function runPrune(raw: string): string {
  const parsed: unknown = raw ? JSON.parse(raw) : {};
  const docsOrErr = requireArray(parsed, "docs");
  if (typeof docsOrErr === "string") return err(docsOrErr);
  const docs = docsOrErr;
  const staleBefore = (parsed as { staleBefore?: string }).staleBefore;
  const largeSize = (parsed as { largeSize?: number }).largeSize ?? 20000;

  const staleCutoff = staleBefore ? new Date(staleBefore).getTime() : NaN;
  if (staleBefore !== undefined && Number.isNaN(staleCutoff)) {
    return err(`"staleBefore" is not a valid ISO date: ${String(staleBefore)}`);
  }

  const stale: Array<{ id: string; updatedAt?: string; reason: string }> = [];
  const large: Array<{ id: string; size: number; suggestion: string }> = [];

  for (const d of docs) {
    if (staleBefore && d.updatedAt) {
      const t = new Date(d.updatedAt).getTime();
      if (!Number.isNaN(t) && t < staleCutoff) {
        stale.push({ id: d.id, updatedAt: d.updatedAt, reason: `not updated since ${staleBefore}` });
      }
    }
    const size = d.size ?? (d.content ? d.content.length : 0);
    if (size > largeSize) {
      large.push({
        id: d.id,
        size,
        suggestion: "consider splitting into focused docs or moving the artifact to a file",
      });
    }
  }

  const ui = [
    { type: "text", variant: "heading", content: `Prune: ${stale.length} stale, ${large.length} oversized` },
    {
      type: "table",
      title: "Prune candidates (advisory — nothing is deleted)",
      columns: [
        { key: "id", label: "Doc", mono: true },
        { key: "kind", label: "Kind" },
        { key: "detail", label: "Detail" },
      ],
      rows: [
        ...stale.map((s) => ({ id: s.id, kind: "stale", detail: s.reason })),
        ...large.map((l) => ({ id: l.id, kind: "oversized", detail: `${l.size} chars — ${l.suggestion}` })),
      ],
    },
    { type: "alert", level: "warning", message: "Prune only proposes. Deletion is always the user's action." },
  ];

  return ok({ stale, large, staleBefore: staleBefore ?? null, largeSize }, ui);
}

// ── promote ───────────────────────────────────────────────────────────────────
// Identify candidates for permanent storage (Vault). Signal = keyword breadth
// + summary substance + stability + content size. Never writes to the Vault.

function runPromote(raw: string): string {
  const parsed: unknown = raw ? JSON.parse(raw) : {};
  const docsOrErr = requireArray(parsed, "docs");
  if (typeof docsOrErr === "string") return err(docsOrErr);
  const docs = docsOrErr;
  const already = new Set(((parsed as { alreadyPermanent?: string[] }).alreadyPermanent ?? []).map(String));
  const minSignal = (parsed as { minSignal?: number }).minSignal ?? 3;

  const candidates: Array<{ id: string; signal: number; reasons: string[] }> = [];

  for (const d of docs) {
    if (already.has(d.id)) continue;
    const reasons: string[] = [];
    let signal = 0;

    const kw = (d.keywords ?? []).length;
    if (kw >= 3) { signal += 1; reasons.push(`${kw} keywords`); }
    if ((d.summary ?? "").length > 80) { signal += 1; reasons.push("substantive summary"); }
    if (d.updatedAt) {
      const age = Date.now() - new Date(d.updatedAt).getTime();
      if (!Number.isNaN(age) && age > 7 * 24 * 3600 * 1000) { signal += 1; reasons.push("stable for over a week"); }
    }
    if ((d.content ?? "").length > 500) { signal += 1; reasons.push("substantial content"); }

    if (signal >= minSignal) candidates.push({ id: d.id, signal, reasons });
  }

  candidates.sort((a, b) => b.signal - a.signal);

  const ui = [
    { type: "text", variant: "heading", content: `Promote: ${candidates.length} candidate(s)` },
    candidates.length > 0
      ? {
          type: "table",
          title: "Vault promotion candidates (user must approve)",
          columns: [
            { key: "id", label: "Doc", mono: true },
            { key: "signal", label: "Signal", align: "right" },
            { key: "reasons", label: "Reasons" },
          ],
          rows: candidates.map((c) => ({
            id: c.id, signal: String(c.signal), reasons: c.reasons.join("; "),
          })),
        }
      : { type: "alert", level: "info", message: `No docs reached signal ${minSignal}.` },
    { type: "alert", level: "info", message: "Promotion writes nothing. The Vault proposal flow handles user approval." },
  ];

  return ok({ candidates, minSignal, count: candidates.length }, ui);
}

// ── audit ─────────────────────────────────────────────────────────────────────
// Actual analysis of memory quality over the provided docs — not a readback of
// any automatic log. Deterministic checks: duplicates, empties, staleness,
// keyword hygiene, size distribution.

function runAudit(raw: string): string {
  const parsed: unknown = raw ? JSON.parse(raw) : {};
  const docsOrErr = requireArray(parsed, "docs");
  if (typeof docsOrErr === "string") return err(docsOrErr);
  const docs = docsOrErr;

  const findings: Array<{ severity: "info" | "warning" | "error"; check: string; detail: string }> = [];

  // 1. Duplicate summaries
  const bySummary = new Map<string, string[]>();
  for (const d of docs) {
    const key = (d.summary ?? "").trim().toLowerCase();
    if (!key) continue;
    const arr = bySummary.get(key) ?? [];
    arr.push(d.id);
    bySummary.set(key, arr);
  }
  for (const ids of bySummary.values()) {
    if (ids.length > 1) {
      findings.push({ severity: "warning", check: "duplicate-summary", detail: `${ids.join(", ")} share the same summary` });
    }
  }

  // 2. Missing summaries / keywords
  const noSummary = docs.filter((d) => !(d.summary ?? "").trim());
  if (noSummary.length > 0) {
    findings.push({ severity: "warning", check: "missing-summary", detail: `${noSummary.length} doc(s) have no summary: ${noSummary.slice(0, 5).map((d) => d.id).join(", ")}` });
  }
  const noKeywords = docs.filter((d) => (d.keywords ?? []).length === 0);
  if (noKeywords.length > 0) {
    findings.push({ severity: "info", check: "missing-keywords", detail: `${noKeywords.length} doc(s) have no keywords` });
  }

  // 3. Staleness (older than 90 days, when updatedAt known)
  const ninetyDays = 90 * 24 * 3600 * 1000;
  const old = docs.filter((d) => {
    if (!d.updatedAt) return false;
    const t = new Date(d.updatedAt).getTime();
    return !Number.isNaN(t) && Date.now() - t > ninetyDays;
  });
  if (old.length > 0) {
    findings.push({ severity: "info", check: "stale-90d", detail: `${old.length} doc(s) not updated in 90+ days` });
  }

  // 4. Size outliers (only meaningful with >= 4 sized docs)
  const sizes = docs.map((d) => d.size ?? (d.content ? d.content.length : 0));
  const nonzero = sizes.filter((s) => s > 0);
  if (nonzero.length >= 4) {
    const mean = nonzero.reduce((a, b) => a + b, 0) / nonzero.length;
    const outliers = docs.filter((d, i) => sizes[i] > mean * 5);
    if (outliers.length > 0) {
      findings.push({ severity: "warning", check: "size-outlier", detail: `${outliers.length} doc(s) are 5× the mean size: ${outliers.slice(0, 5).map((d) => d.id).join(", ")}` });
    }
  }

  // 5. Empty docs
  const empty = docs.filter((d) => !docText(d).trim());
  if (empty.length > 0) {
    findings.push({ severity: "error", check: "empty-doc", detail: `${empty.length} doc(s) contain no content at all: ${empty.slice(0, 5).map((d) => d.id).join(", ")}` });
  }

  const errorCount = findings.filter((f) => f.severity === "error").length;
  const warnCount = findings.filter((f) => f.severity === "warning").length;

  const ui = [
    { type: "text", variant: "heading", content: `Audit: ${docs.length} docs, ${errorCount} error(s), ${warnCount} warning(s)` },
    findings.length > 0
      ? {
          type: "table",
          title: "Findings (deterministic analysis, not log readback)",
          columns: [
            { key: "severity", label: "Severity" },
            { key: "check", label: "Check", mono: true },
            { key: "detail", label: "Detail" },
          ],
          rows: findings.map((f) => ({ severity: f.severity, check: f.check, detail: f.detail })),
        }
      : { type: "alert", level: "success", message: "No issues found in the provided docs." },
  ];

  return ok(
    { totalDocs: docs.length, findings, errorCount, warnCount, auditedAt: nowIso() },
    ui,
  );
}

// ── inject ────────────────────────────────────────────────────────────────────
// Host has already gathered and scored candidates (working memory, Vault, KB).
// inject only ranks, filters and packs them into a context block within budget.
// Deterministic: stable sort by score desc, then id asc as tiebreaker.

const CHARS_PER_TOKEN = 4; // conservative estimate for mixed-language text

function runInject(raw: string): string {
  const parsed: unknown = raw ? JSON.parse(raw) : {};
  const candidatesOrErr = requireCandidatesInject(parsed);
  if (typeof candidatesOrErr === "string") return err(candidatesOrErr);
  const candidates = candidatesOrErr;

  const cfg = parsed as { tokenBudget?: number; maxDocs?: number; minScore?: number };
  const tokenBudget = typeof cfg.tokenBudget === "number" && cfg.tokenBudget > 0 ? cfg.tokenBudget : 2000;
  const maxDocs = typeof cfg.maxDocs === "number" && cfg.maxDocs > 0 ? cfg.maxDocs : 10;
  const minScore = typeof cfg.minScore === "number" && cfg.minScore >= 0 ? cfg.minScore : 0;

  // Filter by minScore, then deterministic sort: score desc, id asc.
  const eligible = candidates
    .filter((c) => Number(c.score) >= minScore)
    .sort((a, b) => (Number(b.score) - Number(a.score)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const omitted: Array<{ id: string; reason: string }> = [];
  const selected: InjectCandidate[] = [];
  let usedTokens = 0;

  for (const c of eligible) {
    if (selected.length >= maxDocs) {
      omitted.push({ id: c.id, reason: `maxDocs (${maxDocs}) reached` });
      continue;
    }
    const text = c.text ?? c.summary ?? "";
    const tokens = Math.ceil(text.length / CHARS_PER_TOKEN);
    if (usedTokens + tokens > tokenBudget) {
      omitted.push({ id: c.id, reason: `token budget exceeded (${tokens} > ${tokenBudget - usedTokens} remaining)` });
      continue;
    }
    selected.push(c);
    usedTokens += tokens;
  }

  // Omitted for low score (below minScore), in deterministic order
  for (const c of candidates) {
    if (Number(c.score) < minScore) {
      omitted.push({ id: c.id, reason: `score ${Number(c.score)} < minScore ${minScore}` });
    }
  }
  omitted.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const contextBlock = selected.length === 0
    ? ""
    : selected
        .map((c) => {
          const head = `[${c.id}]${c.type ? ` (${c.type})` : ""} score=${Number(c.score)}`;
          const body = c.text ?? c.summary ?? "";
          const kw = (c.keywords ?? []).length > 0 ? ` keywords: ${(c.keywords ?? []).join(", ")}` : "";
          return `${head}\n${body}${kw}`;
        })
        .join("\n\n");

  const ui = [
    { type: "text", variant: "heading", content: `Inject: ${selected.length} selected, ${omitted.length} omitted` },
    selected.length > 0
      ? {
          type: "table" as const,
          title: "Selected candidates (ranked by score, within budget)",
          columns: [
            { key: "id", label: "Id", mono: true },
            { key: "score", label: "Score", align: "right" as const },
            { key: "tokens", label: "Est. tokens", align: "right" as const },
          ],
          rows: selected.map((c) => ({
            id: c.id,
            score: String(Number(c.score)),
            tokens: String(Math.ceil((c.text ?? c.summary ?? "").length / CHARS_PER_TOKEN)),
          })),
        }
      : { type: "alert" as const, level: "info" as const, message: "No candidates selected." },
    omitted.length > 0
      ? {
          type: "table" as const,
          title: "Omitted",
          columns: [
            { key: "id", label: "Id", mono: true },
            { key: "reason", label: "Reason" },
          ],
          rows: omitted.map((o) => ({ id: o.id, reason: o.reason })),
        }
      : { type: "alert" as const, level: "success" as const, message: "Nothing omitted." },
    { type: "alert", level: "info", message: `Estimated ${usedTokens} of ${tokenBudget} tokens used.` },
  ];

  return ok(
    { selected, omitted, estimatedTokens: usedTokens, contextBlock, tokenBudget, maxDocs, minScore },
    ui,
  );
}

function requireCandidatesInject(input: unknown): InjectCandidate[] | string {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return 'Input must be a JSON object with a "candidates" array';
  }
  const v = (input as Record<string, unknown>)["candidates"];
  if (v === undefined || v === null) return 'Missing required field "candidates"';
  if (!Array.isArray(v)) return '"candidates" must be an array';
  for (const c of v) {
    if (!c || typeof c !== "object" || typeof (c as { id?: unknown }).id !== "string") {
      return 'Every candidate must be an object with a string "id"';
    }
  }
  return v as InjectCandidate[];
}

// ── Dispatch ──────────────────────────────────────────────────────────────────

const RUNNERS: Record<string, (raw: string) => string> = {
  capture: runCapture,
  consolidate: runConsolidate,
  link: runLink,
  prune: runPrune,
  promote: runPromote,
  audit: runAudit,
  inject: runInject,
};

// ── Manifest ──────────────────────────────────────────────────────────────────

const MANIFEST = {
  manifestVersion: "1.0.0",
  id: "memory-curator",
  version: "1.0.0",
  displayName: "Memory Curator",
  description: "Deterministic curation policy over memory docs: capture proposals, consolidation (merge suggestions), linking, pruning, promotion and audit. Pure functions — nothing is ever written; all output is proposals for the user to approve.",
  author: "MosAIc Contributors",
  license: "MIT",
  runtime: { type: "wasm", entry: "memory-curator.wasm" },
  permissions: { internet: false, allowed_domains: [], files: [], services: [] },
  resources: { memory: "16m", timeout: "10s" },
  tools: {
    capture: {
      description: "Structure raw candidate text into memory proposals (type guess, keywords, summary, duplicate warnings). Nothing is written — output is proposals only.",
      displayHint: "display",
      inputSchema: {
        type: "object",
        properties: {
          candidates: {
            type: "array",
            description: "Raw candidate memories.",
            items: {
              type: "object",
              properties: {
                text: { type: "string", description: "Free text of the candidate memory." },
                source: { type: "string", description: "Where the candidate came from (optional)." },
              },
              required: ["text"],
            },
          },
          existingIds: { type: "array", items: { type: "string" }, description: "Existing memory ids, used to flag possible duplicates (optional)." },
        },
        required: ["candidates"],
      },
    },
    consolidate: {
      description: "Propose merges of similar docs based on text + keyword similarity. Originals are always preserved in the proposal; a merge never claims to replace.",
      displayHint: "display",
      inputSchema: {
        type: "object",
        properties: {
          docs: { type: "array", description: "Memory docs to analyse.", items: { type: "object" } },
          threshold: { type: "number", description: "Similarity threshold 0..1 above which a merge is proposed (default 0.6)." },
        },
        required: ["docs"],
      },
    },
    link: {
      description: "Propose links between docs whose content overlaps above a minimum score.",
      displayHint: "display",
      inputSchema: {
        type: "object",
        properties: {
          docs: { type: "array", description: "Memory docs to analyse.", items: { type: "object" } },
          minScore: { type: "number", description: "Minimum overlap score to propose a link (default 0.25)." },
        },
        required: ["docs"],
      },
    },
    prune: {
      description: "Identify stale and oversized docs as prune/split candidates. Proposals only — nothing is deleted.",
      displayHint: "display",
      inputSchema: {
        type: "object",
        properties: {
          docs: { type: "array", description: "Memory docs to analyse.", items: { type: "object" } },
          staleBefore: { type: "string", description: "ISO date; docs not updated since are stale candidates." },
          largeSize: { type: "number", description: "Size in chars above which a doc is a splitting candidate." },
        },
        required: ["docs"],
      },
    },
    promote: {
      description: "Score docs for promotion to permanent storage based on signals; docs already permanent are excluded.",
      displayHint: "display",
      inputSchema: {
        type: "object",
        properties: {
          docs: { type: "array", description: "Memory docs to analyse.", items: { type: "object" } },
          alreadyPermanent: { type: "array", items: { type: "string" }, description: "Ids already in permanent storage." },
          minSignal: { type: "number", description: "Signal threshold for promotion candidacy (default 3)." },
        },
        required: ["docs"],
      },
    },
    audit: {
      description: "Deterministic health check over docs: duplicates, empties, staleness, keyword hygiene, size outliers. Not a log readback.",
      displayHint: "display",
      inputSchema: {
        type: "object",
        properties: {
          docs: { type: "array", description: "Memory docs to audit.", items: { type: "object" } },
        },
        required: ["docs"],
      },
    },
    inject: {
      description: "Rank and pack host-prepared, host-scored memory candidates into a context block within a token budget and doc limit. Deterministic. No I/O — the host has already retrieved everything.",
      displayHint: "display",
      inputSchema: {
        type: "object",
        properties: {
          candidates: {
            type: "array",
            description: "Prepared candidates with host-assigned scores.",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "Unique candidate id." },
                score: { type: "number", description: "Host-assigned relevance score 0..1." },
                text: { type: "string", description: "Pre-rendered text (optional if summary given)." },
                summary: { type: "string", description: "Short summary (fallback for text)." },
                keywords: { type: "array", items: { type: "string" } },
                type: { type: "string" },
              },
              required: ["id", "score"],
            },
          },
          tokenBudget: { type: "number", description: "Token budget for the context block (default 2000)." },
          maxDocs: { type: "number", description: "Maximum number of docs to select (default 10)." },
          minScore: { type: "number", description: "Candidates below this score are omitted (default 0)." },
        },
        required: ["candidates"],
      },
    },
  },
};

// ── PDK exports ───────────────────────────────────────────────────────────────
// @extism/js-pdk convention (see cron-explain): exports are parameterless and
// read input via Host.inputString(), write output via Host.outputString().
// The runners above stay pure: (raw: string) => string.

export function mosaic_manifest() {
  Host.outputString(JSON.stringify(MANIFEST));
}

export function capture() {
  Host.outputString(RUNNERS.capture(Host.inputString()));
}
export function consolidate() {
  Host.outputString(RUNNERS.consolidate(Host.inputString()));
}
export function link() {
  Host.outputString(RUNNERS.link(Host.inputString()));
}
export function prune() {
  Host.outputString(RUNNERS.prune(Host.inputString()));
}
export function promote() {
  Host.outputString(RUNNERS.promote(Host.inputString()));
}
export function audit() {
  Host.outputString(RUNNERS.audit(Host.inputString()));
}
export function inject() {
  Host.outputString(RUNNERS.inject(Host.inputString()));
}