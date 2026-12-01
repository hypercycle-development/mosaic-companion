/**
 * The grant layer — who is served, who is refused, and what survives a reload.
 * Run with:
 *
 *   npx esbuild tests/grants/grants.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/grants.test.cjs && node dist/grants.test.cjs
 *
 * Three groups of case carry this file. **The refusals**, because a grant layer
 * whose happy path works and whose boundary leaks is worse than nothing. **The
 * revocation**, because being live without a restart is the property the whole
 * single-object design exists for, and a copy-per-holder design fails it while
 * passing every test written against the file. And **the malformed file**,
 * because the damaging
 * failure there is silent: an unreadable policy must never load as permission,
 * and must never be overwritten by the save that follows it.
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
  witnessMatches,
  type Grant,
  type Holder,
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
  resetUserData();
  resetGrantsForTest();
  if (workRoot) fs.rmSync(workRoot, { recursive: true, force: true });
  workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mosaic-grants-test-"));
}

function folder(...segments: string[]): string {
  const dir = path.join(workRoot, ...segments);
  fs.mkdirSync(dir, { recursive: true });
  // The temp root itself is reached through a symlink on macOS (/var ->
  // /private/var), so resolve what we hand out: these helpers return real
  // paths, and the one test that cares passes an unresolved path on purpose.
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
function writeRaw(grants: unknown[], targets: unknown[] = []): void {
  fs.writeFileSync(grantsPath, JSON.stringify({ schemaVersion: 1, grants, targets }));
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
  writeRaw([
    rawGrant({ id: "g_read", verb: "read" }),
    rawGrant({ id: "g_mutate", verb: "mutate", holder: { type: "agent", id: "agent-2" } }),
  ]);
  loadGrants();
  assert.strictEqual(allows([agent], "create", req(workRoot)), null);
  assert.strictEqual(allows([agent], "delete", req(workRoot)), null);
  assert.ok(allows([other], "append", req(workRoot)), "mutate satisfies append");
  assert.strictEqual(allows([other], "create", req(workRoot)), null);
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
  // And refused again on the way out, in case one reached the file by hand.
  writeRaw([rawGrant({ holder: { type: "mcp-server", id: "weather" } })]);
  loadGrants();
  assert.strictEqual(allows([{ type: "mcp-server", id: "weather" }], "read", req(workRoot)), null);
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
  // Handed a path through a symlink, the grant must name the real one —
  // otherwise the mediator's boundary test compares against a string the
  // kernel never agreed to.
  const real = folder("real");
  const link = path.join(workRoot, "link");
  fs.symlinkSync(real, link);
  const grant = mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: link } }));
  assert.strictEqual(grant.target.path, real);
  assert.ok(allows([agent], "read", req(real)));
});

check("the witness is captured from disk and notices a replaced directory", () => {
  const dir = folder("docs");
  const grant = mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }));
  const stored = (grant.target as { witness: { dev: number; ino: number } }).witness;
  const live = fs.statSync(dir);
  assert.ok(witnessMatches(stored, { dev: live.dev, ino: live.ino }));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir);
  const replaced = fs.statSync(dir);
  assert.strictEqual(witnessMatches(stored, { dev: replaced.dev, ino: replaced.ino }), false);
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

check("a target entry tightens the grant and never widens it", () => {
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
  assert.deepStrictEqual(decision!.scope.extensions, ["md"], "intersection, case-insensitively");
  assert.strictEqual(decision!.scope.includeHidden, false, "the target is a ceiling");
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
  assert.strictEqual(reloaded.target.path, dir);
  assert.strictEqual(reloaded.scope.maxFileBytes, 1024);
  assert.ok(allows([agent], "read", req(dir)));
});

check("a file that does not parse loads as no grants and is set aside", () => {
  const dir = folder("docs");
  fs.writeFileSync(grantsPath, "{ not json");
  loadGrants();
  assert.strictEqual(listGrants().length, 0, "unreadable is no grants, never all grants");
  assert.strictEqual(asideFiles().length, 1, "the original is kept");
  // And the store is usable again: the bad file is out of the way, so the next
  // grant saves rather than being refused forever.
  mustGrant(addGrant({ holder: agent, verb: "read", target: { type: "folder", path: dir } }));
  assert.strictEqual(JSON.parse(fs.readFileSync(grantsPath, "utf8")).grants.length, 1);
});

check("a file with no grants array is set aside too", () => {
  fs.writeFileSync(grantsPath, JSON.stringify({ schemaVersion: 1, permissions: [] }));
  loadGrants();
  assert.strictEqual(listGrants().length, 0);
  assert.strictEqual(asideFiles().length, 1);
});

check("unreadable entries are dropped, the readable ones kept, and a copy preserved", () => {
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

check("a grant whose witness is missing does not become a grant with a default", () => {
  // A default witness would be an authorisation nobody granted: it would match
  // whatever happens to be at the path now.
  writeRaw([rawGrant({ target: { type: "folder", path: workRoot, witness: { dev: 1 } } })]);
  loadGrants();
  assert.strictEqual(allows([agent], "read", req(workRoot)), null);
});

console.log(`\n${passed} checks passed`);
