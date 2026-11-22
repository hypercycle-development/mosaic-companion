/**
 * Canonical serialization and logical digests — §11.6. Run with:
 *
 *   npm run test:vault-canonical
 *
 * Pure module, no Electron, no I/O: what is under test is the byte contract
 * itself, because recovery (R2) and journal read-back will trust it before
 * anything on disk is touched.
 */

import assert from "assert";
import {
  canonicalDigest,
  canonicalize,
  digestMatches,
  digestOfCanonical,
} from "../../electron/integrations/vault/canonical";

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

check("primitive scalars match JSON.stringify", () => {
  assert.equal(canonicalize("hello"), '"hello"');
  assert.equal(canonicalize(42), "42");
  assert.equal(canonicalize(true), "true");
  assert.equal(canonicalize(null), "null");
  assert.equal(canonicalize(undefined), "null");
});

check("no whitespace, compact form", () => {
  assert.equal(canonicalize({ a: 1, b: [1, 2] }), '{"a":1,"b":[1,2]}');
});

check("object keys are sorted regardless of insertion order", () => {
  const a = canonicalize({ zeta: 1, alpha: 2, mid: 3 });
  const b = canonicalize({ mid: 3, zeta: 1, alpha: 2 });
  assert.equal(a, '{"alpha":2,"mid":3,"zeta":1}');
  assert.equal(a, b, "same logical value must give the same bytes");
});

check("sorting is recursive into nested objects", () => {
  assert.equal(
    canonicalize({ outer: { zz: 1, aa: { mm: 2, bb: 3 } } }),
    '{"outer":{"aa":{"bb":3,"mm":2},"zz":1}}',
  );
});

check("array order is preserved (significant), object order is not", () => {
  assert.equal(canonicalize([2, 1]), "[2,1]");
  assert.notEqual(canonicalize([1, 2]), canonicalize([2, 1]));
});

check("undefined and function values in objects drop their key", () => {
  assert.equal(canonicalize({ a: undefined, b: 1 }), '{"b":1}');
  assert.equal(
    canonicalize({ a: () => 1, b: 2 } as unknown as Record<string, unknown>),
    '{"b":2}',
  );
});

check("holes and undefined inside arrays become null", () => {
  const holed: unknown[] = [1, , 3];
  assert.equal(canonicalize(holed), "[1,null,3]");
  assert.equal(canonicalize([1, undefined, 3]), "[1,null,3]");
});

check("NaN and Infinity become null, like JSON.stringify", () => {
  assert.equal(canonicalize([NaN, Infinity, -Infinity]), "[null,null,null]");
});

check("JSON-safe values round-trip through parse(canonicalize)", () => {
  const value = {
    boxId: "box-1",
    seq: 7,
    payload: { entryId: "e1", label: null, tags: ["a", "b"], nested: { k: 1 } },
    flags: [true, false, null],
  };
  assert.deepEqual(JSON.parse(canonicalize(value)), value);
});

check("digest is stable across key order and runs", () => {
  const d1 = canonicalDigest({ kind: "create", boxId: "box-1", content: "x" });
  const d2 = canonicalDigest({ content: "x", boxId: "box-1", kind: "create" });
  assert.equal(d1, d2);
  assert.equal(d1, canonicalDigest({ kind: "create", boxId: "box-1", content: "x" }));
});

check("digest is SHA-256, lowercase hex, 64 chars", () => {
  const d = canonicalDigest({ a: 1 });
  assert.match(d, /^[0-9a-f]{64}$/);
  // Independent reference value, verified with node crypto directly:
  // sha256('{"a":1}') = 015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862
  assert.equal(
    d,
    "015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862",
  );
});

check("digest distinguishes content that JSON display might not", () => {
  assert.notEqual(canonicalDigest({ a: 1 }), canonicalDigest({ a: 2 }));
  assert.notEqual(canonicalDigest({ a: 1 }), canonicalDigest({ a: "1" }));
  assert.notEqual(canonicalDigest({ ab: 1 }), canonicalDigest({ a: { b: 1 } }));
  // Key order does NOT change the digest — that is the point of canonical form.
  assert.equal(
    canonicalDigest({ a: 1, b: 2 }),
    canonicalDigest({ b: 2, a: 1 }),
  );
});

check("digestMatches accepts the exact digest and rejects tampering", () => {
  const canonical = canonicalize({ seq: 3, payload: { entryId: "e1" } });
  const digest = digestOfCanonical(canonical);
  assert.equal(digestMatches(canonical, digest), true);
  assert.equal(digestMatches(canonical + " ", digest), false, "byte change must fail");
  assert.equal(
    digestMatches(canonical, digest.slice(0, 63) + "0"),
    false,
    "wrong digest must fail",
  );
  assert.equal(digestMatches(canonical, "short"), false, "length mismatch must fail");
});

check("digestMatches is safe against malformed digest input", () => {
  const canonical = canonicalize({ a: 1 });
  // Must not throw on odd-length or non-hex strings — returns false instead.
  assert.doesNotThrow(() => digestMatches(canonical, "zz"));
  assert.equal(digestMatches(canonical, "zz"), false);
  assert.equal(digestMatches(canonical, ""), false);
});

check("journal-shaped record: canonical form is byte-stable end to end", () => {
  // A realistic §11.1 journal payload, built in a scrambled key order,
  // compared against the same record re-read (parsed) and re-canonicalized.
  const record = {
    payload: { baseRevision: 4, kind: "update", entryId: "entry-9", content: "c" },
    proposalId: "prop-1700000000000-ab12",
    digest: "unused-here",
    seq: 12,
    kind: "write",
  };
  const first = canonicalize(record);
  const reread = JSON.parse(first) as unknown;
  assert.equal(canonicalize(reread), first);
  assert.equal(canonicalDigest(reread), canonicalDigest(record));
});

console.log(`\ncanonical: ${passed} checks passed`);
if (process.exitCode) {
  console.error("canonical: FAILURES");
}
