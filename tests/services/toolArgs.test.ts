/**
 * validateToolArgs — WP2 contract tests. Run with:
 *
 *   npm run test:toolargs
 *
 * Pure module, no Electron, no I/O: what is under test is the validation
 * contract itself — the executor trusts its verdict before any tool runs, so
 * a false "ok" here would mean tools executing with silently broken args.
 */

import assert from "assert";
import { validateToolArgs } from "../../src/services/toolArgs";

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

const boxSchema = {
  type: "object",
  properties: {
    boxId: { type: "string" },
    content: { type: "string" },
    count: { type: "integer" },
    ratio: { type: "number" },
    tags: { type: "array", items: { type: "string" } },
    meta: {
      type: "object",
      properties: { source: { type: "string" } },
      required: ["source"],
    },
  },
  required: ["boxId", "content"],
};

check("valid args pass and are returned parsed", () => {
  const r = validateToolArgs(
    JSON.stringify({ boxId: "box-1", content: "hello", count: 3, tags: ["a", "b"] }),
    boxSchema,
  );
  assert.deepEqual(r, {
    ok: true,
    args: { boxId: "box-1", content: "hello", count: 3, tags: ["a", "b"] },
  });
});

check("empty raw with no required properties defaults to {}", () => {
  const r = validateToolArgs("", { type: "object", properties: { x: { type: "string" } } });
  assert.deepEqual(r, { ok: true, args: {} });
});

check("empty raw with required properties is rejected", () => {
  const r = validateToolArgs("", boxSchema);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(r.error.includes("boxId"));
  assert.ok(r.error.includes("content"));
});

check("undefined raw with no schema is valid empty args", () => {
  const r = validateToolArgs(undefined, undefined);
  assert.deepEqual(r, { ok: true, args: {} });
});

check("invalid JSON is rejected, never throws", () => {
  const r = validateToolArgs("{boxId: 'nope'", boxSchema);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(r.error.includes("Invalid JSON"));
});

check("non-object roots are rejected (array, string, number, null, bool)", () => {
  for (const raw of ['["a"]', '"str"', "42", "null", "true"]) {
    const r = validateToolArgs(raw, boxSchema);
    assert.equal(r.ok, false, `raw ${raw} must be rejected`);
    if (r.ok) continue;
    assert.ok(r.error.includes("JSON object"), `raw ${raw}: ${r.error}`);
  }
});

check("missing required property is named in the error", () => {
  const r = validateToolArgs(JSON.stringify({ boxId: "box-1" }), boxSchema);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(r.error.includes("content"), r.error);
});

check("wrong primitive type is rejected", () => {
  const r = validateToolArgs(JSON.stringify({ boxId: 7, content: "x" }), boxSchema);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(r.error.includes("boxId") && r.error.includes("string"), r.error);
});

check("integer vs number distinction is enforced", () => {
  const bad = validateToolArgs(
    JSON.stringify({ boxId: "b", content: "c", count: 1.5 }),
    boxSchema,
  );
  assert.equal(bad.ok, false);

  const good = validateToolArgs(
    JSON.stringify({ boxId: "b", content: "c", count: 2 }),
    boxSchema,
  );
  assert.equal(good.ok, true);
});

check("number field accepts floats", () => {
  const r = validateToolArgs(
    JSON.stringify({ boxId: "b", content: "c", ratio: 0.5 }),
    boxSchema,
  );
  assert.equal(r.ok, true);
});

check("enum violation is rejected", () => {
  const schema = {
    type: "object",
    properties: { kind: { type: "string", enum: ["create", "update"] } },
    required: ["kind"],
  };
  const bad = validateToolArgs(JSON.stringify({ kind: "delete" }), schema);
  assert.equal(bad.ok, false);

  const good = validateToolArgs(JSON.stringify({ kind: "create" }), schema);
  assert.equal(good.ok, true);
});

check("nested object properties and required are validated", () => {
  const bad = validateToolArgs(
    JSON.stringify({ boxId: "b", content: "c", meta: {} }),
    boxSchema,
  );
  assert.equal(bad.ok, false);
  if (bad.ok) return;
  assert.ok(bad.error.includes("source"), bad.error);

  const good = validateToolArgs(
    JSON.stringify({ boxId: "b", content: "c", meta: { source: "agent" } }),
    boxSchema,
  );
  assert.equal(good.ok, true);
});

check("array item types are validated with index in the error path", () => {
  const r = validateToolArgs(
    JSON.stringify({ boxId: "b", content: "c", tags: ["a", 5] }),
    boxSchema,
  );
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(r.error.includes("tags[1]"), r.error);
});

check("null value for a typed property is rejected", () => {
  const r = validateToolArgs(
    JSON.stringify({ boxId: null, content: "c" }),
    boxSchema,
  );
  assert.equal(r.ok, false);
});

check("unknown properties are allowed (not rejected)", () => {
  const r = validateToolArgs(
    JSON.stringify({ boxId: "b", content: "c", extra: "fine" }),
    boxSchema,
  );
  assert.equal(r.ok, true);
});

check("no schema means JSON-parse-only validation", () => {
  const r = validateToolArgs(JSON.stringify({ anything: [1, 2, 3] }), undefined);
  assert.deepEqual(r, { ok: true, args: { anything: [1, 2, 3] } });
});

check("whitespace-only raw behaves like empty", () => {
  const r = validateToolArgs("   \n\t ", undefined);
  assert.deepEqual(r, { ok: true, args: {} });
});

check("malformed schema is ignored, not a crash", () => {
  const r = validateToolArgs(JSON.stringify({ a: 1 }), "not-a-schema" as unknown);
  assert.deepEqual(r, { ok: true, args: { a: 1 } });
});

console.log(`\ntoolArgs.test.ts: ${passed} checks passed`);
