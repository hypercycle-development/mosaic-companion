/**
 * The folder mediator — what a grant actually opens, and what it refuses. Run:
 *
 *   npx esbuild tests/grants/mediator.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/mediator.test.cjs && node dist/mediator.test.cjs
 *
 * The escapes are the point of this file: a link out of a granted folder, a
 * sibling whose name extends the root, a hidden or credential-shaped name, and
 * a granted folder that has since been replaced. The happy paths exist to stop
 * those being vacuous.
 *
 * Two properties are NOT covered here and are worth knowing about. A leaf
 * swapped between the check and the open needs a race to produce, so the
 * `O_NOFOLLOW` and descriptor match are asserted by construction rather than by
 * a test. And a mount inside a granted folder needs a real filesystem to
 * mount; the device comparison it drives is exercised nowhere.
 *
 * The home directory is stubbed, because the real one is neither disposable nor
 * somewhere a test should be writing.
 */

import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { app, userDataDir, resetUserData } from "../stubs/electron";
import { addGrant, loadGrants, resetGrantsForTest, type Holder } from "../../electron/grants";
import {
  fixedDenyReason,
  folderGrantRefusal,
  listFolder,
  mediate,
  readFile,
  resetBoundariesForTest,
} from "../../electron/grants/mediator";
import { resetUsageLogForTest, usageLogPath } from "../../electron/grants/usage-log";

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

// ── a stubbed home, beside the profile rather than inside it ────────────────

let home = "";
let outside = "";

const agent: Holder = { type: "agent", id: "agent-1" };
const grantsPath = path.join(userDataDir, "grants.json");

function reset(): void {
  resetUserData();
  resetGrantsForTest();
  resetUsageLogForTest();
  if (home) fs.rmSync(home, { recursive: true, force: true });
  if (outside) fs.rmSync(outside, { recursive: true, force: true });
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mosaic-home-")));
  outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mosaic-outside-")));
  app.getPath = (name: string): string => {
    if (name === "userData") return userDataDir;
    if (name === "home") return home;
    const dir = path.join(userDataDir, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  resetBoundariesForTest();
  loadGrants();
}

function dirIn(root: string, ...segments: string[]): string {
  const dir = path.join(root, ...segments);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function fileIn(dir: string, name: string, contents = "x"): string {
  const target = path.join(dir, name);
  fs.writeFileSync(target, contents);
  return target;
}

/** A grant written straight to the file, for roots addGrant would resolve away. */
function writeRawGrant(target: string, scope: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): void {
  const stat = fs.statSync(target);
  fs.writeFileSync(
    grantsPath,
    JSON.stringify({
      schemaVersion: 1,
      grants: [
        {
          id: "g_raw",
          holder: { type: "agent", id: "agent-1" },
          verb: "read",
          target: { type: "folder", path: target, witness: { dev: stat.dev, ino: stat.ino } },
          scope,
          grantedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      targets: [],
      ...extra,
    }),
  );
  loadGrants();
}

function grant(target: string, scope?: Record<string, unknown>): void {
  const result = addGrant({
    holder: agent,
    verb: "read",
    target: { type: "folder", path: target },
    scope: scope as never,
  });
  assert.ok(result.success, `addGrant failed: ${result.success ? "" : result.error}`);
}

function names(entries: ReturnType<typeof listFolder>): string[] {
  return (entries ?? []).map((e) => e.name).sort();
}

function logLines(): Record<string, unknown>[] {
  if (!fs.existsSync(usageLogPath())) return [];
  return fs
    .readFileSync(usageLogPath(), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

console.log("\nfolder mediator");

// ── the happy path, so the refusals below are not vacuous ───────────────────

check("a granted folder reads and lists", () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "hello");
  dirIn(docs, "sub");
  grant(docs);
  assert.strictEqual(readFile([agent], path.join(docs, "notes.md"))!.toString(), "hello");
  assert.deepStrictEqual(names(listFolder([agent], docs)), ["notes.md", "sub"]);
  assert.ok(mediate([agent], "read", path.join(docs, "sub")));
});

check("without a grant there is nothing, and no error", () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md");
  assert.strictEqual(readFile([agent], path.join(docs, "notes.md")), null);
  assert.strictEqual(listFolder([agent], docs), null);
  assert.strictEqual(mediate([], "read", docs), null);
});

// ── escapes ─────────────────────────────────────────────────────────────────

check("a link out of a granted folder does not leave it", () => {
  const docs = dirIn(home, "docs");
  const secret = fileIn(outside, "secret.txt", "not yours");
  fs.symlinkSync(secret, path.join(docs, "escape.txt"));
  grant(docs);
  // Resolution happens before anything else, so the request is judged as the
  // path it really names — which is outside the home directory.
  assert.strictEqual(readFile([agent], path.join(docs, "escape.txt")), null);
  // The listing says a link is there, and says nothing about where it goes.
  const entries = listFolder([agent], docs)!;
  assert.deepStrictEqual(entries, [{ name: "escape.txt", kind: "symlink" }]);
});

check("a sibling whose name merely extends the root is refused", () => {
  const docs = dirIn(home, "docs");
  const nearby = dirIn(home, "docs-private");
  fileIn(nearby, "notes.md");
  grant(docs);
  assert.strictEqual(readFile([agent], path.join(nearby, "notes.md")), null);
});

check("the granted folder's own parent is not granted", () => {
  const docs = dirIn(home, "projects", "docs");
  fileIn(path.join(home, "projects"), "above.md");
  grant(docs);
  assert.strictEqual(readFile([agent], path.join(home, "projects", "above.md")), null);
});

// ── what no grant can reach ─────────────────────────────────────────────────

check("a grant naming somewhere outside home reaches nothing", () => {
  fileIn(outside, "notes.md");
  writeRawGrant(outside);
  assert.strictEqual(readFile([agent], path.join(outside, "notes.md")), null);
  assert.strictEqual(listFolder([agent], outside), null);
});

check("a grant on the profile directory reaches nothing", () => {
  fileIn(userDataDir, "grants-copy.json");
  writeRawGrant(userDataDir);
  assert.strictEqual(readFile([agent], path.join(userDataDir, "grants-copy.json")), null);
});

check("a credential directory is refused through every door", () => {
  const ssh = dirIn(home, ".ssh");
  fileIn(ssh, "id_rsa", "key");
  // Everything an override could offer, all at once.
  writeRawGrant(ssh, { includeHidden: true }, {
    targets: [{ type: "folder", path: ssh, allowNames: ["id_rsa"] }],
  });
  assert.strictEqual(readFile([agent], path.join(ssh, "id_rsa")), null);
  assert.strictEqual(listFolder([agent], ssh), null);
  assert.ok(fixedDenyReason(path.join(ssh, "id_rsa"))!.includes(".ssh"));
});

check("a credential directory that is itself a link is still refused", () => {
  // The common dotfile-manager layout: the real directory lives in a
  // repository and the usual name is a link to it. Every request is compared
  // after resolution, so a deny root held only as written would never match.
  const dotfiles = dirIn(home, "dotfiles");
  const realSsh = dirIn(dotfiles, "ssh");
  fileIn(realSsh, "config", "Host github.com");
  fileIn(realSsh, "work", "a key with no telltale name");
  fs.symlinkSync(realSsh, path.join(home, ".ssh"));

  // The user grants the repository, which the picker allows: it is neither
  // hidden nor denied.
  grant(dotfiles);
  assert.strictEqual(readFile([agent], path.join(realSsh, "config")), null);
  assert.strictEqual(readFile([agent], path.join(realSsh, "work")), null);
  assert.strictEqual(listFolder([agent], realSsh), null);
  assert.ok(fixedDenyReason(path.join(realSsh, "work")));
});

check("a grant naming the home directory itself reaches nothing", () => {
  // A request below home never equals home, so the rule against granting it
  // has to be applied to the grant's own root or it never bites.
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "mine");
  writeRawGrant(home);
  assert.strictEqual(readFile([agent], path.join(docs, "notes.md")), null);
  assert.strictEqual(listFolder([agent], docs), null);
});

check("a credential-shaped folder hides its contents, not just itself", () => {
  // The listing already hid the directory; checking only the leaf left a file
  // inside it readable, so the two disagreed about the same path.
  const docs = dirIn(home, "docs");
  const inside = dirIn(docs, "secrets.d");
  fileIn(inside, "notes.txt", "not actually a secret, but in a folder named like one");
  grant(docs);
  assert.deepStrictEqual(names(listFolder([agent], docs)), []);
  assert.strictEqual(readFile([agent], path.join(inside, "notes.txt")), null);
  assert.strictEqual(listFolder([agent], inside), null);
});

if (process.platform === "darwin") {
  check("the application-data tree is refused, and iCloud Drive inside it is not", () => {
    const library = dirIn(home, "Library", "Application Support", "SomeApp");
    fileIn(library, "tokens.json");
    const icloud = dirIn(home, "Library", "Mobile Documents", "com~apple~CloudDocs", "Papers");
    fileIn(icloud, "draft.md", "mine");

    assert.ok(fixedDenyReason(path.join(library, "tokens.json")));
    assert.strictEqual(fixedDenyReason(path.join(icloud, "draft.md")), null);

    grant(icloud);
    assert.strictEqual(readFile([agent], path.join(icloud, "draft.md"))!.toString(), "mine");
  });
}

// ── hidden and credential-shaped names ──────────────────────────────────────

check("a hidden entry needs the grant to include them", () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, ".hidden", "shh");
  fileIn(docs, "open.md", "fine");
  grant(docs);
  assert.strictEqual(readFile([agent], path.join(docs, ".hidden")), null);
  assert.deepStrictEqual(names(listFolder([agent], docs)), ["open.md"]);

  // Start the policy again from nothing: a reload alone would restore the
  // grant just made and the second one would be a duplicate.
  fs.rmSync(grantsPath, { force: true });
  resetGrantsForTest();
  loadGrants();
  grant(docs, { includeHidden: true });
  assert.strictEqual(readFile([agent], path.join(docs, ".hidden"))!.toString(), "shh");
  assert.deepStrictEqual(names(listFolder([agent], docs)), [".hidden", "open.md"]);
});

check("a credential-shaped name is refused even with hidden entries allowed", () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, ".env", "SECRET=1");
  fileIn(docs, "server.pem", "-----BEGIN");
  grant(docs, { includeHidden: true });
  assert.strictEqual(readFile([agent], path.join(docs, ".env")), null);
  assert.strictEqual(readFile([agent], path.join(docs, "server.pem")), null);
  assert.deepStrictEqual(names(listFolder([agent], docs)), []);
});

check("a credential-shaped name named in the ceiling is readable", () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, ".env", "SECRET=1");
  fileIn(docs, ".env.production", "SECRET=2");
  writeRawGrant(docs, { includeHidden: true }, {
    targets: [{ type: "folder", path: docs, allowNames: [".env"] }],
  });
  assert.strictEqual(readFile([agent], path.join(docs, ".env"))!.toString(), "SECRET=1");
  assert.strictEqual(readFile([agent], path.join(docs, ".env.production")), null, "only the name given");
  assert.deepStrictEqual(names(listFolder([agent], docs)), [".env"]);
});

// ── scope ───────────────────────────────────────────────────────────────────

check("a file type outside the allow-list is refused and unlisted", () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md");
  fileIn(docs, "notes.txt");
  grant(docs, { extensions: [".MD"] });
  assert.ok(readFile([agent], path.join(docs, "notes.md")));
  assert.strictEqual(readFile([agent], path.join(docs, "notes.txt")), null);
  assert.deepStrictEqual(names(listFolder([agent], docs)), ["notes.md"]);
});

check("an empty allow-list admits nothing", () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md");
  const sub = dirIn(docs, "sub");
  writeRawGrant(docs, { extensions: ["md"] }, {
    targets: [{ type: "folder", path: docs, scope: { extensions: ["txt"] } }],
  });
  assert.strictEqual(readFile([agent], path.join(docs, "notes.md")), null);
  assert.deepStrictEqual(names(listFolder([agent], docs)), ["sub"], "folders are not filtered by type");
  assert.ok(mediate([agent], "read", sub), "and the folder itself is still reachable");
});

check("a file over the per-file limit is refused and unlisted", () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "small.md", "ab");
  fileIn(docs, "large.md", "abcdefghij");
  grant(docs, { maxFileBytes: 4 });
  assert.ok(readFile([agent], path.join(docs, "small.md")));
  assert.strictEqual(readFile([agent], path.join(docs, "large.md")), null);
  assert.deepStrictEqual(names(listFolder([agent], docs)), ["small.md"]);
});

// ── the grant's own root ────────────────────────────────────────────────────

check("a replaced folder makes the grant inert, not re-granted", () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "first");
  grant(docs);
  assert.ok(readFile([agent], path.join(docs, "notes.md")));

  fs.rmSync(docs, { recursive: true, force: true });
  fs.mkdirSync(docs);
  fileIn(docs, "notes.md", "someone else's");
  assert.strictEqual(readFile([agent], path.join(docs, "notes.md")), null);
});

check("a granted folder replaced by a link to elsewhere is inert", () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md");
  grant(docs);
  fs.rmSync(docs, { recursive: true, force: true });
  fs.symlinkSync(dirIn(home, "other"), docs);
  fileIn(path.join(home, "other"), "notes.md", "not what was granted");
  assert.strictEqual(readFile([agent], path.join(docs, "notes.md")), null);
});

// ── the picker, and the record ──────────────────────────────────────────────

check("the picker names the rule rather than refusing silently", () => {
  assert.ok(folderGrantRefusal(outside)!.includes("outside your home"));
  assert.ok(folderGrantRefusal(home)!.includes("home folder itself"));
  assert.ok(folderGrantRefusal(dirIn(home, ".config"))!.includes("hidden"));
  assert.ok(folderGrantRefusal(dirIn(home, ".ssh"))!.includes(".ssh"));
  assert.ok(folderGrantRefusal(fileIn(dirIn(home, "docs"), "notes.md"))!.includes("not a folder"));
  assert.strictEqual(folderGrantRefusal(dirIn(home, "docs")), null);
});

check("both outcomes reach the record of use", () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md");
  fileIn(docs, ".hidden");
  grant(docs);
  readFile([agent], path.join(docs, "notes.md"));
  readFile([agent], path.join(docs, ".hidden"));
  const lines = logLines();
  const allowed = lines.filter((l) => l.outcome === "allowed");
  const refused = lines.filter((l) => l.outcome === "refused");
  assert.ok(allowed.length >= 1, "the read is recorded");
  assert.ok(refused.length >= 1, "so is the refusal");
  assert.ok(String(refused[refused.length - 1].reason).includes("hidden"));
  assert.ok(lines.every((l) => !("contents" in l)), "no file contents anywhere in it");
});

console.log(`\n${passed} checks passed`);
