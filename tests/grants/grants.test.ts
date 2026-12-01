/**
 * The grant layer — who is served, who is refused, and what survives a reload.
 * Run with:
 *
 *   npx esbuild tests/grants/grants.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/grants.test.cjs && node dist/grants.test.cjs
 *
 * Four groups of case carry this file. **The refusals**, because a layer whose
 * happy path works and whose boundary leaks is worse than nothing. **The
 * widenings**, because every scope field narrows something, so a field that is
 * quietly dropped is an authorisation nobody granted. **The revocation**,
 * because being live without a restart is what the single-object design exists
 * for, and a copy-per-holder design fails it while passing every test written
 * against the file. And **the malformed file**, because the damaging failure
 * there is silent: an unusable policy must never load as permission, and must
 * never be overwritten by the save that follows it.
 */

import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { userDataDir, resetUserData } from "../stubs/electron";
import {
  addGrant,
  allows,
  listGrants,
  loadGrants,
  onGrantRevoked,
  resetGrantsForTest,
  revokeGrant,
  verbSatisfies,
  witnessMatches,
  type Grant,
  type Holder,
  type PathTarget,
} from "../../electron/grants";

let passed = 0;
function check(name: string, fn: () => void): void {
  try {
    reset();
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    console.error(`       ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

// ── fixtures ────────────────────────────────────────────────────────────────

const grantsPath = path.join(userDataDir, "grants.json");

/** Granted folders live outside userData, as real ones would. */
let workRoot = "";

const agent: Holder = { type: "agent", id: "agent-1" };
const other: Holder = { type: "agent", id: "agent-2" };

function reset(): void {
  try {
    fs.chmodSync(userDataDir, 0o700);
  } catch {
    // Only needed after a test that made it read-only.
  }
  resetUserData();
  resetGrantsForTest();
  // Every test starts from a loaded policy, because saving before a load is
  // refused — which is itself one of the cases below.
  loadGrants();
  if (workRoot) fs.rmSync(workRoot, { recursive: true, force: true });
  workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mosaic-grants-test-"));
}

function folder(...segments: string[]): string {
  const dir = path.join(workRoot, ...segments);
  fs.mkdirSync(dir, { recursive: true });
  // The temp root is reached through a symlink on macOS (/var -> /private/var),
  // so resolve what we hand out: these helpers return real paths, and the one
  // test that cares passes an unresolved path on purpose.
  return fs.realpathSync.native(dir);
}

function fileAt(dir: string, name: string): string {
  const target = path.join(dir, name);
  fs.writeFileSync(target, "x");
  return target;
}

function req(realPath: string) {
  return { kind: "path" as const, realPath };
}

/** Write a grants.json by hand — for verbs and holders addGrant refuses. */
function writeRaw(grants: unknown[], targets: unknown[] = [], schemaVersion: unknown = 1): void {
  fs.writeFileSync(grantsPath, JSON.stringify({ schemaVersion, grants, targets }));
}

function rawGrant(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "g_raw",
    holder: { type: "agent", id: "agent-1" },
    verb: "read",
    target: { type: "folder", path: workRoot, witness: { dev: 1, ino: 2 } },
    scope: {},
    grantedAt: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

function asideFiles(): string[] {
  return fs.readdirSync(userDataDir).filter((n) => n.includes(".set-aside"));
}

function mustGrant(result: ReturnType<typeof addGrant>): Grant {
  assert.ok(result.success, `addGrant failed: ${result.success ? "" : result.error}`);
  return (result as { success: true; grant: Grant }).grant;
}

function targetPathOf(grant: Grant): string {
  return (grant.target as PathTarget).path;
}

const asRoot = typeof process.getuid === "function" && process.getuid() === 0;

// ── what a grant serves ─────────────────────────────────────────────────────

console.log("\ngrant layer");

check("no grant is null, not an error", () => {
  const dir = folder("docs");
  assert.strictEqual(allows([agent], "read", req(dir)), null);
});

check("a folder grant covers the root and everything under it", () => {
  const dir = folder("docs");
  const nested = folder("docs", "deep", "deeper");
  mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }));
  assert.ok(allows([agent], "read", req(dir)));
  assert.ok(allows([agent], "read", req(nested)));
  assert.ok(allows([agent], "read", req(path.join(nested, "notes.md"))));
});

check("a sibling whose name merely starts with the root is refused", () => {
  // The separator is the whole test: a prefix compare without it would serve
  // `/docs-private` to a grant on `/docs`.
  const dir = folder("docs");
  folder("docs-private");
  mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }));
  assert.strictEqual(allows([agent], "read", req(`${dir}-private`)), null);
});

check("a grant serves its own holder and nobody else", () => {
  const dir = folder("docs");
  mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }));
  assert.ok(allows([agent], "read", req(dir)));
  assert.strictEqual(allows([other], "read", req(dir)), null);
  assert.strictEqual(allows([{ type: "addon", id: agent.id }], "read", req(dir)), null);
});

check("a file grant covers that file and not its directory or its siblings", () => {
  const dir = folder("docs");
  const one = fileAt(dir, "one.md");
  fileAt(dir, "two.md");
  mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "file", path: one } }));
  assert.ok(allows([agent], "read", req(one)));
  assert.strictEqual(allows([agent], "read", req(dir)), null);
  assert.strictEqual(allows([agent], "read", req(path.join(dir, "two.md"))), null);
});

check("no verb implies another, except mutate satisfying append", () => {
  assert.ok(verbSatisfies("read", "read"));
  assert.ok(verbSatisfies("mutate", "append"));
  assert.ok(verbSatisfies("mutate", "mutate"));
  for (const [granted, requested] of [
    ["read", "create"],
    ["read", "delete"],
    ["create", "append"],
    ["append", "mutate"],
    ["delete", "read"],
  ] as const) {
    assert.strictEqual(verbSatisfies(granted, requested), false, `${granted} satisfied ${requested}`);
  }
});

check("a stored grant for a verb nobody can be granted is not served", () => {
  // Gated at the check as well as at addGrant, so a hand-edited file cannot
  // introduce a write grant ahead of the mediator that would honour it.
  writeRaw([rawGrant({ id: "g_mutate", verb: "mutate" })]);
  loadGrants();
  assert.strictEqual(listGrants().length, 1, "it loads as a record");
  assert.strictEqual(allows([agent], "append", req(workRoot)), null, "and is served to nobody");
  assert.strictEqual(allows([agent], "mutate", req(workRoot)), null);
});

check("a verb outside the vocabulary is not a record at all", () => {
  writeRaw([rawGrant({ verb: "sudo" })]);
  loadGrants();
  assert.strictEqual(listGrants().length, 0);
});

check("a chain longer than one link is refused", () => {
  const dir = folder("docs");
  mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }));
  assert.strictEqual(allows([agent, agent], "read", req(dir)), null);
  assert.strictEqual(allows([], "read", req(dir)), null);
});

check("a holder type with no code-bound identity is refused at both ends", () => {
  const dir = folder("docs");
  const result = addGrant({ holder: { type: "mcp-server", id: "weather" }, verb: "read", target: { type: "folder", path: dir } });
  assert.strictEqual(result.success, false);
  writeRaw([rawGrant({ holder: { type: "mcp-server", id: "weather" } })]);
  loadGrants();
  assert.strictEqual(allows([{ type: "mcp-server", id: "weather" }], "read", req(workRoot)), null);
});

check("a malformed request is null, not a thrown error", () => {
  const dir = folder("docs");
  mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }));
  for (const request of [
    undefined,
    null,
    {},
    { kind: "path" },
    { kind: "path", realPath: 42 },
    { kind: "path", realPath: "relative/path" },
    { kind: "box", realPath: dir },
  ]) {
    let result: unknown;
    assert.doesNotThrow(() => {
      result = allows([agent], "read", request as never);
    }, `threw on ${JSON.stringify(request)}`);
    assert.strictEqual(result, null);
  }
});

// ── what cannot be granted ──────────────────────────────────────────────────

check("invoke is reserved and read is the only grantable path verb", () => {
  const dir = folder("docs");
  for (const verb of ["invoke", "create", "append", "mutate", "delete"] as const) {
    const result = addGrant({ holder: agent, verb, target: { type: "folder", path: dir } });
    assert.strictEqual(result.success, false, `${verb} should not be grantable`);
  }
  assert.strictEqual(listGrants().length, 0);
});

check("a relative path, a missing path and a type mismatch are refused", () => {
  const dir = folder("docs");
  const one = fileAt(dir, "one.md");
  assert.strictEqual(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: "docs" } }).success, false);
  assert.strictEqual(
    addGrant({ holder: agent, verb: "read", target: { type: "folder", path: path.join(dir, "absent") } }).success,
    false,
  );
  assert.strictEqual(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: one } }).success, false);
  assert.strictEqual(addGrant({ holder: agent, verb: "read", target: { type: "file", path: dir } }).success, false);
});

check("the same grant twice is refused, naming the one that exists", () => {
  const dir = folder("docs");
  const first = mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }));
  const again = addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } });
  assert.strictEqual(again.success, false);
  assert.ok(!again.success && again.error.includes(first.id));
  assert.strictEqual(listGrants().length, 1);
});

check("the stored path is the one the filesystem returned", () => {
  const real = folder("real");
  const link = path.join(workRoot, "link");
  fs.symlinkSync(real, link);
  const grant = mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: link } }));
  assert.strictEqual(targetPathOf(grant), real);
  assert.ok(allows([agent], "read", req(real)));
});

check("the witness is captured from disk and notices a replaced directory", () => {
  const dir = folder("docs");
  const grant = mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }));
  const stored = (grant.target as PathTarget).witness;
  const live = fs.statSync(dir);
  assert.ok(witnessMatches(stored, { dev: live.dev, ino: live.ino }));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir);
  const replaced = fs.statSync(dir);
  assert.strictEqual(witnessMatches(stored, { dev: replaced.dev, ino: replaced.ino }), false);
});

// ── a narrowing that cannot be read is never dropped ────────────────────────

check("a mistyped cap is refused at the point of granting", () => {
  const dir = folder("docs");
  const result = addGrant({
    holder: agent,
    verb: "read",
    target: { type: "folder", path: dir },
    scope: { maxFileBytes: "1048576" as never },
  });
  assert.strictEqual(result.success, false, "a string cap must not become no cap");
  assert.ok(!result.success && result.error.includes("maxFileBytes"));
  assert.strictEqual(listGrants().length, 0);
});

check("every unreadable scope field is refused, not ignored", () => {
  const dir = folder("docs");
  for (const scope of [
    { maxFileBytes: Number.NaN },
    { maxFileBytes: Infinity },
    { maxFileBytes: -1 },
    { maxBytes: 1.5 },
    { extensions: "md" },
    { extensions: ["md", 5] },
    { extensions: [""] },
    { includeHidden: "yes" },
    { from: "tomorrow" },
    { until: "end of the week" },
    { until: "" },
  ]) {
    const result = addGrant({
      holder: agent,
      verb: "read",
      target: { type: "folder", path: dir },
      scope: scope as never,
    });
    assert.strictEqual(result.success, false, `${JSON.stringify(scope)} was accepted`);
  }
});

check("a stored grant with an unreadable scope is dropped, not widened", () => {
  writeRaw([
    rawGrant({ id: "g_bad_cap", scope: { maxFileBytes: "1000" } }),
    rawGrant({ id: "g_bad_window", scope: { until: "tomorrow" } }),
    rawGrant({ id: "g_good", scope: { maxFileBytes: 1000 } }),
  ]);
  loadGrants();
  assert.deepStrictEqual(listGrants().map((g) => g.id), ["g_good"]);
  assert.strictEqual(allows([agent], "read", req(workRoot))!.scope.maxFileBytes, 1000);
});

check("an extension list is normalised, so forms intersect instead of clashing", () => {
  writeRaw([rawGrant({ scope: { extensions: [".MD", "TXT"] } })], [
    { type: "folder", path: workRoot, scope: { extensions: ["md"] } },
  ]);
  loadGrants();
  assert.deepStrictEqual(allows([agent], "read", req(workRoot))!.scope.extensions, ["md"]);
});

// ── scope ───────────────────────────────────────────────────────────────────

check("a closed window refuses, and both ends are checked", () => {
  const dir = folder("docs");
  mustGrant(
    addGrant({
      holder: agent,
      verb: "read",
      target: { type: "folder", path: dir },
      scope: { from: "2026-12-01T00:00:00.000Z", until: "2026-12-02T00:00:00.000Z" },
    }),
  );
  assert.ok(allows([agent], "read", req(dir), Date.parse("2026-12-01T12:00:00.000Z")));
  assert.strictEqual(allows([agent], "read", req(dir), Date.parse("2026-11-30T12:00:00.000Z")), null);
  assert.strictEqual(allows([agent], "read", req(dir), Date.parse("2026-12-03T12:00:00.000Z")), null);
});

check("a ceiling tightens the grant and never widens it", () => {
  writeRaw(
    [rawGrant({ scope: { maxFileBytes: 5_000_000, extensions: ["md", "txt"], includeHidden: true } })],
    [
      {
        type: "folder",
        path: workRoot,
        scope: { maxFileBytes: 1_000_000, extensions: ["MD"], includeHidden: false },
      },
    ],
  );
  loadGrants();
  const decision = allows([agent], "read", req(workRoot));
  assert.ok(decision);
  assert.strictEqual(decision!.scope.maxFileBytes, 1_000_000, "the smaller cap wins");
  assert.deepStrictEqual(decision!.scope.extensions, ["md"], "intersection, however written");
  assert.strictEqual(decision!.scope.includeHidden, false, "the ceiling vetoes");
});

check("a window ceiling is compared as an instant, not as a string", () => {
  // +09:00 puts this ceiling four hours EARLIER than the grant's, while being
  // lexically larger. A string compare keeps the grant's and serves the call.
  writeRaw(
    [rawGrant({ scope: { until: "2026-12-02T00:00:00.000Z" } })],
    [{ type: "folder", path: workRoot, scope: { until: "2026-12-02T05:00:00.000+09:00" } }],
  );
  loadGrants();
  const at = Date.parse("2026-12-01T22:00:00.000Z");
  assert.strictEqual(allows([agent], "read", req(workRoot), at), null);
});

check("every ceiling on a path applies, not just the first", () => {
  writeRaw(
    [rawGrant({ scope: { maxFileBytes: 9_000_000 } })],
    [
      { type: "folder", path: workRoot, scope: { maxFileBytes: 5_000_000 } },
      { type: "folder", path: workRoot, scope: { maxFileBytes: 1_000 } },
    ],
  );
  loadGrants();
  assert.strictEqual(allows([agent], "read", req(workRoot))!.scope.maxFileBytes, 1_000);
});

check("a ceiling on a parent does not reach a grant on a folder inside it", () => {
  const inner = folder("inner");
  writeRaw(
    [rawGrant({ target: { type: "folder", path: inner, witness: { dev: 1, ino: 2 } }, scope: { maxFileBytes: 9_000 } })],
    [{ type: "folder", path: workRoot, scope: { maxFileBytes: 10 } }],
  );
  loadGrants();
  assert.strictEqual(allows([agent], "read", req(inner))!.scope.maxFileBytes, 9_000);
});

check("allowed credential names are handed to the caller, from every ceiling", () => {
  writeRaw(
    [rawGrant({})],
    [
      { type: "folder", path: workRoot, allowNames: [".env"] },
      { type: "folder", path: workRoot, allowNames: [".env.local", ".env"] },
    ],
  );
  loadGrants();
  const decision = allows([agent], "read", req(workRoot));
  assert.deepStrictEqual([...decision!.allowNames!].sort(), [".env", ".env.local"]);
});

check("the most specific of two nested grants decides the scope", () => {
  const outer = folder("docs");
  const inner = folder("docs", "private");
  writeRaw([
    rawGrant({ id: "g_outer", target: { type: "folder", path: outer, witness: { dev: 1, ino: 2 } }, scope: { maxFileBytes: 9_000_000 } }),
    rawGrant({ id: "g_inner", target: { type: "folder", path: inner, witness: { dev: 1, ino: 3 } }, scope: { maxFileBytes: 1_000 } }),
  ]);
  loadGrants();
  assert.strictEqual(allows([agent], "read", req(inner))!.grant.id, "g_inner");
  assert.strictEqual(allows([agent], "read", req(outer))!.grant.id, "g_outer");
});

check("a decision cannot be edited into a wider one", () => {
  const dir = folder("docs");
  mustGrant(
    addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir }, scope: { maxFileBytes: 10, extensions: ["md"] } }),
  );
  const decision = allows([agent], "read", req(dir))!;
  assert.ok(Object.isFrozen(decision.grant), "the record is frozen");
  try {
    (decision.scope as { maxFileBytes?: number }).maxFileBytes = 9_000_000;
    (decision.scope.extensions as string[]).push("key");
    (decision.grant.target as { path: string }).path = "/";
  } catch {
    // Strict mode throws, sloppy mode ignores; either is fine.
  }
  const again = allows([agent], "read", req(dir))!;
  assert.strictEqual(again.scope.maxFileBytes, 10);
  assert.deepStrictEqual(again.scope.extensions, ["md"]);
  assert.strictEqual(allows([agent], "read", req("/etc")), null);
});

// ── revocation ──────────────────────────────────────────────────────────────

check("a revoke is in force on the next call, with no reload", () => {
  const dir = folder("docs");
  const grant = mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }));
  assert.ok(allows([agent], "read", req(dir)));
  const result = revokeGrant(grant.id);
  assert.deepStrictEqual(result, { revoked: true, persisted: true });
  assert.strictEqual(allows([agent], "read", req(dir)), null, "no restart, no re-read");
});

check("a revoke reaches the file, and an unknown id changes nothing", () => {
  const dir = folder("docs");
  const grant = mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }));
  revokeGrant(grant.id);
  resetGrantsForTest();
  loadGrants();
  assert.strictEqual(listGrants().length, 0);
  assert.strictEqual(revokeGrant("g_nothing").revoked, false);
});

check("listeners are told, and one that throws does not stop the revoke", () => {
  const dir = folder("docs");
  const seen: string[] = [];
  onGrantRevoked(() => {
    throw new Error("listener trouble");
  });
  onGrantRevoked((g) => seen.push(g.id));
  const grant = mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }));
  assert.strictEqual(revokeGrant(grant.id).revoked, true);
  assert.deepStrictEqual(seen, [grant.id]);
});

// ── the file ────────────────────────────────────────────────────────────────

check("a grant survives a reload with its target and scope intact", () => {
  const dir = folder("docs");
  const grant = mustGrant(
    addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir }, scope: { maxFileBytes: 1024 } }),
  );
  resetGrantsForTest();
  loadGrants();
  const [reloaded] = listGrants();
  assert.strictEqual(reloaded.id, grant.id);
  assert.strictEqual(targetPathOf(reloaded), dir);
  assert.strictEqual(reloaded.scope.maxFileBytes, 1024);
  assert.ok(allows([agent], "read", req(dir)));
});

check("granting before the policy is loaded does not overwrite it", () => {
  // The damaging sequence: a forgotten load, then a save that replaces the
  // user's whole policy with one grant.
  const dir = folder("docs");
  writeRaw([rawGrant({ id: "g_from_last_week" })]);
  resetGrantsForTest();
  const result = addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } });
  assert.strictEqual(result.success, false, "a grant made before the load must not save");
  const onDisk = JSON.parse(fs.readFileSync(grantsPath, "utf8"));
  assert.deepStrictEqual(onDisk.grants.map((g: Grant) => g.id), ["g_from_last_week"]);
  assert.strictEqual(revokeGrant("g_from_last_week").revoked, false, "and nothing is in memory to revoke");
});

check("a file that cannot be read stops every save and is left alone", () => {
  const dir = folder("docs");
  // A directory where the file belongs: readFileSync throws EISDIR, which is
  // not ENOENT and not a parse failure.
  fs.mkdirSync(grantsPath, { recursive: true });
  const result = loadGrants();
  assert.strictEqual(result.discarded, true);
  assert.strictEqual(listGrants().length, 0, "unreadable is no grants, never all grants");
  assert.strictEqual(
    addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }).success,
    false,
    "and nothing may be written over it",
  );
  assert.ok(fs.statSync(grantsPath).isDirectory(), "what was there is still there");
  assert.strictEqual(asideFiles().length, 0, "nothing was moved: it may be fine and simply unreadable");
});

check("a file that does not parse loads as no grants and is set aside", () => {
  const dir = folder("docs");
  fs.writeFileSync(grantsPath, "{ not json");
  loadGrants();
  assert.strictEqual(listGrants().length, 0);
  assert.strictEqual(asideFiles().length, 1, "the original is kept");
  // The bad file is out of the way, so the next grant saves rather than being
  // refused forever.
  mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }));
  assert.strictEqual(JSON.parse(fs.readFileSync(grantsPath, "utf8")).grants.length, 1);
});

check("a file with no grants array, or another schema version, is set aside", () => {
  fs.writeFileSync(grantsPath, JSON.stringify({ schemaVersion: 1, permissions: [] }));
  assert.strictEqual(loadGrants().discarded, true);
  assert.strictEqual(asideFiles().length, 1);

  writeRaw([rawGrant({})], [], 2);
  assert.strictEqual(loadGrants().discarded, true);
  assert.strictEqual(listGrants().length, 0, "a future format is not read as this one");
  assert.strictEqual(asideFiles().length, 2);
});

check("unreadable grants are dropped, the readable ones kept, and a copy preserved", () => {
  writeRaw([
    rawGrant({ id: "g_good" }),
    rawGrant({ id: "g_no_witness", target: { type: "folder", path: workRoot } }),
    rawGrant({ id: "g_no_holder", holder: { type: "agent" } }),
    { nonsense: true },
  ]);
  loadGrants();
  assert.deepStrictEqual(listGrants().map((g) => g.id), ["g_good"]);
  assert.strictEqual(asideFiles().length, 1, "a copy, because the next save drops the rest");
  const aside = JSON.parse(fs.readFileSync(path.join(userDataDir, asideFiles()[0]), "utf8"));
  assert.strictEqual(aside.grants.length, 4, "nothing is lost from the set-aside copy");
});

check("an unreadable ceiling discards the whole file, because dropping one widens", () => {
  // The inverse of a grant: a grant is permission, so dropping it is safe; a
  // ceiling is a limit, so dropping it hands the holder more than it had.
  writeRaw([rawGrant({ scope: { maxFileBytes: 9_000_000 } })], [
    { type: "Folder", path: workRoot, scope: { maxFileBytes: 1_000 } },
  ]);
  assert.strictEqual(loadGrants().discarded, true);
  assert.strictEqual(listGrants().length, 0);
  assert.strictEqual(asideFiles().length, 1);

  writeRaw([rawGrant({})], [{ type: "folder", path: workRoot, scope: { maxFileBytes: "1000" } }]);
  assert.strictEqual(loadGrants().discarded, true, "a ceiling with an unreadable field counts too");

  fs.writeFileSync(grantsPath, JSON.stringify({ schemaVersion: 1, grants: [rawGrant({})], targets: {} }));
  assert.strictEqual(loadGrants().discarded, true, "and so does a targets field that is not a list");
});

check("a grant whose witness is missing does not become a grant with a default", () => {
  writeRaw([rawGrant({ target: { type: "folder", path: workRoot, witness: { dev: 1 } } })]);
  loadGrants();
  assert.strictEqual(allows([agent], "read", req(workRoot)), null);
});

check("a save that fails leaves nothing granted that was not written down", () => {
  if (asRoot) {
    console.log("      (skipped: running as root, where a read-only directory is still writable)");
    return;
  }
  const dir = folder("docs");
  const grant = mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }));
  const second = folder("other");
  fs.chmodSync(userDataDir, 0o500);
  try {
    const result = addGrant({ holder: other, verb: "read", target: { type: "folder", path: second } });
    assert.strictEqual(result.success, false, "the add reports the failure");
    assert.strictEqual(allows([other], "read", req(second)), null, "and is not served");

    const revoke = revokeGrant(grant.id);
    assert.strictEqual(revoke.revoked, true, "a revoke still takes effect in memory");
    assert.strictEqual(revoke.persisted, false, "and says it did not reach the file");
    assert.strictEqual(allows([agent], "read", req(dir)), null);
  } finally {
    fs.chmodSync(userDataDir, 0o700);
  }
  // The revoke did not reach the file, so a reload brings the grant back —
  // which is what `persisted: false` was telling the caller.
  resetGrantsForTest();
  loadGrants();
  assert.deepStrictEqual(listGrants().map((g) => g.id), [grant.id]);
});

console.log(`\n${passed} checks passed`);
