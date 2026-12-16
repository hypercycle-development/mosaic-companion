/**
 * truncateToolOutput — WP3 contract tests. Run with:
 *
 *   npm run test:tooloutput
 *
 * Pure module, no Electron, no I/O (fixtures are read only as size probes;
 * their content is asserted structurally, not executed). What is under test
 * is the truncation contract itself — the Chatview trusts its output before
 * the message reaches the model, so an oversized or malformed tool result
 * here would silently blow up the context window.
 *
 * Fixtures _wp3_fixture_6.txt / _wp3_fixture_8.txt are real captured tool
 * outputs (8160 bytes each): 8000 chars of JSON followed by an old plain-text
 * truncation notice. As a whole they are NOT valid JSON, so they exercise the
 * re-truncation path: plain-text branch, old notice dropped.
 */

import assert from "assert";
import * as fs from "fs";
import * as path from "path";
import {
  truncateToolOutput,
  TOOL_OUTPUT_LIMIT,
} from "../../src/services/toolOutput";

let passed = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    console.error(`       ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

const FIXTURES = path.join(process.cwd(), "tests", "services");
const fixture6 = fs.readFileSync(path.join(FIXTURES, "_wp3_fixture_6.txt"), "utf8");
const fixture8 = fs.readFileSync(path.join(FIXTURES, "_wp3_fixture_8.txt"), "utf8");

// ---------- pass-through ----------

check("short text returned unchanged", () => {
  const text = "ok: 42";
  assert.strictEqual(truncateToolOutput(text, "get_weather"), text);
});

check("empty string returned unchanged", () => {
  assert.strictEqual(truncateToolOutput("", "get_weather"), "");
});

check("text exactly at limit returned unchanged", () => {
  const text = "x".repeat(TOOL_OUTPUT_LIMIT);
  assert.strictEqual(truncateToolOutput(text, "get_weather"), text);
});

// ---------- plain-text branch ----------

check("plain text over limit: raw cut + notice line", () => {
  const text = "y".repeat(TOOL_OUTPUT_LIMIT + 500);
  const out = truncateToolOutput(text, "get_weather");
  assert.ok(out.length <= TOOL_OUTPUT_LIMIT, `total must fit, got ${out.length}`);
  assert.ok(out.startsWith("y".repeat(100)), "must start with raw cut");
  const m = out.match(
    /\[Tool output from get_weather truncated: showing first (\d+) of 8500 chars/,
  );
  assert.ok(m, "notice line must carry marker, limit and original length");
  const shown = Number(m[1]);
  assert.strictEqual(
    out.slice(0, shown),
    text.slice(0, shown),
    "notice count matches the actual prefix shown",
  );
  assert.match(out, /\[Tool output from get_weather truncated/);
  assert.ok(out.endsWith("]"), "notice is the final line");
});

check("plain text branch: tool name sanitized in notice", () => {
  const text = "y".repeat(TOOL_OUTPUT_LIMIT + 10);
  const out = truncateToolOutput(text, "bad name!!/x");
  assert.match(out, /Tool output from bad_name___x truncated/);
});

// ---------- JSON branch ----------

check("JSON over limit: envelope is valid JSON under the limit", () => {
  const text = JSON.stringify({ results: new Array(400).fill("payload-".repeat(8)) });
  assert.ok(text.length > TOOL_OUTPUT_LIMIT, "precondition");
  const out = truncateToolOutput(text, "search");
  assert.ok(out.length <= TOOL_OUTPUT_LIMIT, `envelope must fit, got ${out.length}`);
  const parsed = JSON.parse(out);
  assert.strictEqual(parsed.truncated, true);
  assert.strictEqual(parsed.tool, "search");
  assert.strictEqual(parsed.originalLength, text.length);
  assert.ok(parsed.truncatedAt < text.length);
  assert.strictEqual(text.startsWith(parsed.preview), true, "preview is a prefix");
  assert.match(parsed.note, /truncated: showing first \d+ of \d+ chars/);
});

check("JSON branch: serialize-check-shrink survives heavy escaping", () => {
  // Quotes, backslashes and newlines expand under JSON.stringify; a naive
  // fixed preview would blow the limit. The shrink loop must converge.
  const nasty = String.fromCharCode(34, 39, 92, 10, 9).repeat(2000) + "tail-marker";
  const text = JSON.stringify({ blob: nasty });
  assert.ok(text.length > TOOL_OUTPUT_LIMIT, "precondition");
  const out = truncateToolOutput(text, "escape_test");
  assert.ok(out.length <= TOOL_OUTPUT_LIMIT, `envelope must fit, got ${out.length}`);
  const parsed = JSON.parse(out);
  assert.strictEqual(parsed.truncated, true);
  assert.strictEqual(parsed.originalLength, text.length);
});

check("JSON branch: pathological single-char shrink converges to empty preview", () => {
  // Worst case: every preview length overflows the limit when serialized.
  const text = JSON.stringify({ blob: '"'.repeat(TOOL_OUTPUT_LIMIT) });
  const out = truncateToolOutput(text, "worst_case");
  assert.ok(out.length <= TOOL_OUTPUT_LIMIT, `envelope must fit, got ${out.length}`);
  const parsed = JSON.parse(out);
  assert.strictEqual(parsed.truncated, true);
  assert.ok("preview" in parsed, "envelope shape preserved even at previewLen 0");
});

// ---------- real fixtures ----------

check("fixture 6 (already-truncated output, 8160 B): re-truncation, old notice dropped", () => {
  assert.strictEqual(fixture6.length, 8160, "fixture precondition");
  assert.throws(() => JSON.parse(fixture6), "fixture is JSON + old notice, not valid JSON");
  const out = truncateToolOutput(fixture6, "COMPOSIO_SEARCH_TOOLS");
  // Plain-text branch: raw cut of the JSON prefix + one fresh notice line.
  assert.ok(out.length <= TOOL_OUTPUT_LIMIT, `total must fit, got ${out.length}`);
  assert.ok(out.startsWith(fixture6.slice(0, 100)), "must start with the JSON prefix");
  assert.match(
    out,
    /\[Tool output from COMPOSIO_SEARCH_TOOLS truncated: showing first \d+ of 8160 chars/,
    "fresh notice carries marker, limit and original length",
  );
  // The old embedded notice (chars 8000..8160) must not survive the cut.
  assert.strictEqual(out.includes("[Tool output from Composio_C"), false, "old notice dropped");
});

check("fixture 8 (already-truncated output, 8160 B): re-truncation, old notice dropped", () => {
  assert.strictEqual(fixture8.length, 8160, "fixture precondition");
  const out = truncateToolOutput(fixture8, "COMPOSIO_SEARCH_TOOLS");
  assert.ok(out.length <= TOOL_OUTPUT_LIMIT, `total must fit, got ${out.length}`);
  assert.ok(out.startsWith(fixture8.slice(0, 100)), "must start with the JSON prefix");
  assert.match(out, /showing first \d+ of 8160 chars/);
  assert.strictEqual(out.includes("[Tool output from Composio_C"), false, "old notice dropped");
});

console.log(`\nWP3 toolOutput: ${passed} checks passed${process.exitCode ? " (with failures)" : ""}`);
