/**
 * toolArgs.ts — Validate raw JSON tool-call arguments against an OpenAI-style
 * JSON Schema before a native tool call is executed.
 *
 * Contract (WP1 rev. 3):
 * - validateToolArgs(raw, schema) returns { ok: true, args } or
 *   { ok: false, error } — it never throws.
 * - An empty/blank `raw` is only valid when the schema has no required
 *   properties (defaults to `{}`).
 * - Invalid JSON, non-object roots, missing required properties, wrong
 *   primitive types (including integer vs number) and enum violations are
 *   rejected.
 */

export interface ValidToolArgs {
  ok: true;
  args: Record<string, unknown>;
}

export interface InvalidToolArgs {
  ok: false;
  error: string;
}

export type ToolArgsResult = ValidToolArgs | InvalidToolArgs;

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function jsonTypeMatches(value: unknown, expected: string): boolean {
  const actual = typeOf(value);
  if (expected === "number") return actual === "number";
  if (expected === "integer") return actual === "number" && Number.isInteger(value);
  if (expected === "object") return actual === "object";
  return actual === expected;
}

function validateValue(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  errors: string[],
): void {
  const type = schema.type as string | undefined;
  if (type && !jsonTypeMatches(value, type)) {
    errors.push(`${path || "root"}: expected ${type}, got ${typeOf(value)}`);
    return;
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path || "root"}: value not in enum`);
    return;
  }

  if (type === "object" && value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const required = (schema.required ?? []) as string[];
    for (const key of required) {
      if (!(key in obj)) errors.push(`${path || "root"}: missing required property "${key}"`);
    }
    for (const [key, val] of Object.entries(obj)) {
      const sub = props[key];
      if (sub) validateValue(val, sub, path ? `${path}.${key}` : key, errors);
    }
  }

  if (type === "array" && Array.isArray(value)) {
    const items = schema.items as Record<string, unknown> | undefined;
    if (items) {
      value.forEach((item, i) => validateValue(item, items, `${path}[${i}]`, errors));
    }
  }
}

export function validateToolArgs(
  raw: string | undefined | null,
  schema: unknown,
): ToolArgsResult {
  let parsed: unknown;
  const trimmed = (raw ?? "").trim();

  if (trimmed === "") {
    parsed = {};
  } else {
    try {
      parsed = JSON.parse(trimmed);
    } catch (e) {
      return { ok: false, error: `Invalid JSON in tool arguments: ${(e as Error).message}` };
    }
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Tool arguments must be a JSON object" };
  }

  const errors: string[] = [];
  if (schema && typeof schema === "object") {
    validateValue(parsed, schema as Record<string, unknown>, "", errors);
  }

  if (errors.length > 0) {
    return { ok: false, error: errors.join("; ") };
  }
  return { ok: true, args: parsed as Record<string, unknown> };
}
