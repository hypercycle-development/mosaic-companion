import assert from "assert";
import { isValidToolSchema } from "../../src/services/toolSchema";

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

check("valid empty object schema is accepted", () => {
  assert.equal(isValidToolSchema({ type: "object", properties: {} }), true);
});

check("valid schema with properties is accepted", () => {
  assert.equal(
    isValidToolSchema({
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
    }),
    true,
  );
});

check("missing schema is rejected", () => {
  assert.equal(isValidToolSchema(undefined), false);
});

check("null schema is rejected", () => {
  assert.equal(isValidToolSchema(null), false);
});

check("array schema is rejected", () => {
  assert.equal(isValidToolSchema([]), false);
});

check("non-object root type is rejected", () => {
  assert.equal(isValidToolSchema({ type: "string", properties: {} }), false);
});

check("missing properties is rejected", () => {
  assert.equal(isValidToolSchema({ type: "object" }), false);
});

check("array properties is rejected", () => {
  assert.equal(isValidToolSchema({ type: "object", properties: [] }), false);
});

check("invalid required field is rejected", () => {
  assert.equal(
    isValidToolSchema({ type: "object", properties: {}, required: "message" }),
    false,
  );
});

// Two-layer design note:
// - isValidToolSchema checks schema FORM only (shape checks; it never
//   serializes). A circular reference therefore PASSES this validator.
// - Serialization/normalization is sanitizeJsonSchema's job
//   (ActionParser.ts: JSON.parse(JSON.stringify(...))), which is where a
//   circular reference would actually throw. This test pins that boundary:
//   do not extend isValidToolSchema to detect cycles.
check("circular reference passes the form validator (serialization is sanitizeJsonSchema's job)", () => {
  const circular: Record<string, unknown> = { type: "object", properties: {} };
  circular["self"] = circular;
  assert.equal(isValidToolSchema(circular), true);
});

console.log(`\n${passed}/10 schema tests passed`);
if (passed !== 10) process.exitCode = 1;
