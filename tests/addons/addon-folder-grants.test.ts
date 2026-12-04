/**
 * The `addonAPI.folders` namespace — folder grants as an add-on sees them. Run
 * with:
 *
 *   npx esbuild tests/addons/addon-folder-grants.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/addon-folder-grants.test.cjs && node dist/addon-folder-grants.test.cjs
 *
 * Three properties carry this file. Both halves are required — the manifest
 * permission is the add-on's declaration and the grant is the user's consent,
 * and neither alone reads a byte. The holder is the add-on id the main process
 * resolved from the sender, so nothing an add-on can put in a payload reaches
 * another add-on's folder. And every refusal the mediator makes is the same
 * sentence, because an add-on that could tell them apart could use this
 * namespace to map the disk.
 *
 * WHY THE DISPATCHER IS MIRRORED AND NOT IMPORTED. `electron/addons/api/index.ts`
 * reaches `protocol.ts` and `api/ui.ts` through its imports, which need
 * `net`, `session` and `shell` from `electron` — and `tests/stubs/electron.ts`
 * exports none of the three, so the real dispatcher cannot be bundled into a
 * node test as things stand. `dispatch()` below reproduces the two steps this
 * namespace depends on, in the same order and from the same `methods` table:
 * look the method up with `Object.hasOwn`, then refuse when `spec.permission`
 * is not in the granted set. The first check in this file pins the permission
 * field those steps read, so the mirror cannot drift silently while the real
 * gate is left ungated.
 */

import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { app, userDataDir, resetUserData } from "../stubs/electron";
import { addGrant, loadGrants, resetGrantsForTest } from "../../electron/grants";
import { resetBoundariesForTest } from "../../electron/grants/mediator";
import { resetUsageLogForTest } from "../../electron/grants/usage-log";
import { PERMISSION_VOCABULARY, RESERVED_PERMISSIONS } from "../../electron/addons/manifest";
import { methods as folders } from "../../electron/addons/api/folders";
import { ApiPermissionError, ApiValidationError } from "../../electron/addons/api/types";

const PERMISSION = "folders:read";

let passed = 0;
const pending: { name: string; fn: () => Promise<void> | void }[] = [];
function check(name: string, fn: () => Promise<void> | void): void {
  pending.push({ name, fn });
}

let home = "";
let outside = "";

// ── the dispatcher's two steps, over the real `methods` table ───────────────

interface Response {
  ok: boolean;
  code?: string;
  message?: string;
  data?: unknown;
}

/**
 * As `api/index.ts` would dispatch it: identity is the `addonId` argument —
 * which stands for what the main process resolved from `event.sender.id` — and
 * `granted` stands for `getGrantedPermissions(addonId)`, the permissions the
 * manifest declared and the user accepted.
 */
async function dispatch(
  addonId: string,
  method: string,
  args: unknown[],
  granted: string[] = [PERMISSION],
): Promise<Response> {
  const spec = Object.hasOwn(folders, method) ? folders[method] : undefined;
  if (!spec) return { ok: false, code: "UNKNOWN_METHOD", message: `Unknown method "folders.${method}"` };
  if (spec.permission && !new Set(granted).has(spec.permission)) {
    return { ok: false, code: "PERMISSION_DENIED", message: `Missing permission "${spec.permission}"` };
  }
  try {
    const data = await spec.handler({ addonId, webContentsId: 7 }, ...args);
    return { ok: true, data };
  } catch (error) {
    if (error instanceof ApiValidationError) return { ok: false, code: "BAD_ARGS", message: error.message };
    if (error instanceof ApiPermissionError) {
      return { ok: false, code: "PERMISSION_DENIED", message: error.message };
    }
    return { ok: false, code: "HANDLER_ERROR", message: (error as Error).message };
  }
}

// ── fixtures ────────────────────────────────────────────────────────────────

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

function fileIn(dir: string, name: string, contents: string | Buffer = "x"): string {
  const target = path.join(dir, name);
  fs.writeFileSync(target, contents);
  return target;
}

/** A grant the user made on the Access screen, to an add-on. */
function grant(target: string, addonId = "reader", scope?: Record<string, unknown>): void {
  const result = addGrant({
    holder: { type: "addon", id: addonId },
    verb: "read",
    target: { type: "folder", path: target },
    scope: scope as never,
  });
  assert.strictEqual(result.success, true, `addGrant failed: ${result.success === true ? "" : result.error}`);
}

/**
 * A response as one line, for an assertion message. It asserts nothing itself:
 * an `assert` message argument is evaluated whether or not the assertion
 * fails, so a helper that checked anything here would fire on the happy path.
 */
function describe(response: Response): string {
  return response.ok ? `served: ${JSON.stringify(response.data)}` : `${response.code}: ${response.message}`;
}

/** The single sentence every mediator refusal collapses to, as dispatched. */
function refusal(response: Response): string {
  assert.strictEqual(response.ok, false, `the call was served: ${JSON.stringify(response.data)}`);
  return `${response.code}: ${response.message}`;
}

console.log("\naddon folder grants");

// ── the permission is declared per method, in the vocabulary ────────────────

check("every method in the namespace is gated on folders:read", () => {
  const names = Object.keys(folders);
  assert.deepStrictEqual(names.sort(), ["list", "listGranted", "read"], "the method set changed");
  for (const name of names) {
    assert.strictEqual(folders[name].permission, PERMISSION, `folders.${name} is not gated`);
  }
});

check("folders:read is grantable and not reserved", () => {
  assert.ok(PERMISSION_VOCABULARY.includes(PERMISSION), "a manifest cannot declare it");
  assert.ok(!RESERVED_PERMISSIONS.includes(PERMISSION), "it is refused at install time");
});

check("the namespace offers no way to write and no way to ask for a grant", () => {
  // Both are deliberately out of scope. A method appearing here that is not a
  // read is a widening, and this is where it is noticed.
  for (const name of Object.keys(folders)) {
    assert.ok(
      /^(list|listGranted|read)$/.test(name),
      `folders.${name} is new — a write verb or a grant request is not in this release`,
    );
  }
});

// ── the permission and the grant are both required ─────────────────────────

check("the permission and a grant together read the folder", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "hello");
  dirIn(docs, "sub");
  grant(docs);

  const read = await dispatch("reader", "read", [path.join(docs, "notes.md")]);
  assert.strictEqual(read.ok, true, describe(read));
  assert.strictEqual(read.data, "hello");

  const list = await dispatch("reader", "list", [docs]);
  assert.strictEqual(list.ok, true, describe(list));
  assert.deepStrictEqual(
    (list.data as { name: string; kind: string }[]).map((e) => [e.name, e.kind]).sort(),
    [["notes.md", "file"], ["sub", "folder"]],
  );

  const granted = await dispatch("reader", "listGranted", []);
  assert.strictEqual(granted.ok, true, describe(granted));
  assert.deepStrictEqual(
    (granted.data as { path: string; kind: string }[]).map((g) => [g.path, g.kind]),
    [[docs, "folder"]],
  );
});

check("the permission without a grant reads nothing", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "hello");

  const read = await dispatch("reader", "read", [path.join(docs, "notes.md")]);
  assert.strictEqual(read.ok, false, "an ungranted folder was read");
  const list = await dispatch("reader", "list", [docs]);
  assert.strictEqual(list.ok, false, "an ungranted folder was listed");

  // `listGranted` answers, because it is this add-on's own list — and what it
  // answers is that there is nothing.
  const granted = await dispatch("reader", "listGranted", []);
  assert.strictEqual(granted.ok, true, describe(granted));
  assert.deepStrictEqual(granted.data, []);
});

check("a grant without the declared permission is refused before the handler runs", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "hello");
  grant(docs);

  for (const [method, args] of [
    ["read", [path.join(docs, "notes.md")]],
    ["list", [docs]],
    ["listGranted", []],
  ] as [string, unknown[]][]) {
    const response = await dispatch("reader", method, args, []);
    assert.strictEqual(response.ok, false, `folders.${method} ran without the permission`);
    assert.strictEqual(response.code, "PERMISSION_DENIED");
    // The dispatcher's own refusal, which necessarily differs from the
    // mediator's — an add-on author has to be able to learn that they did not
    // declare the permission. It must still say nothing about the filesystem.
    assert.ok(response.message!.includes(PERMISSION), response.message);
    assert.ok(!response.message!.includes(docs), `the refusal named a path: ${response.message}`);
  }

  // And the other permission set that must not open it: a different one.
  const sideways = await dispatch("reader", "read", [path.join(docs, "notes.md")], ["files:read", "wallet:read"]);
  assert.strictEqual(sideways.ok, false);
  assert.strictEqual(sideways.code, "PERMISSION_DENIED");
});

// ── identity comes from the sender, never from the call ────────────────────

check("one add-on cannot read another's granted folder", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "hello");
  grant(docs, "reader");

  const read = await dispatch("other", "read", [path.join(docs, "notes.md")]);
  assert.strictEqual(read.ok, false, "another add-on's grant was honoured");
  const list = await dispatch("other", "list", [docs]);
  assert.strictEqual(list.ok, false, "another add-on's grant was honoured");
  const granted = await dispatch("other", "listGranted", []);
  assert.deepStrictEqual(granted.data, [], "another add-on's grant was listed");
});

check("nothing in the arguments can state which add-on is calling", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "hello");
  grant(docs, "reader");

  // Every shape a renderer could try: a trailing holder, an id object, a
  // holder type. The handlers take the id from `ctx` and ignore all of it.
  for (const extra of [
    ["reader"],
    [{ addonId: "reader" }],
    [{ type: "addon", id: "reader" }],
    ["reader", { type: "agent", id: "reader" }],
  ]) {
    const response = await dispatch("other", "read", [path.join(docs, "notes.md"), ...extra]);
    assert.strictEqual(response.ok, false, `a payload claiming "reader" was served: ${JSON.stringify(extra)}`);
  }
});

check("an agent's grant is not an add-on's, even with the same id", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "hello");
  const result = addGrant({
    holder: { type: "agent", id: "reader" },
    verb: "read",
    target: { type: "folder", path: docs },
  });
  assert.strictEqual(result.success, true);

  const read = await dispatch("reader", "read", [path.join(docs, "notes.md")]);
  assert.strictEqual(read.ok, false, "an agent's grant was served to an add-on of the same id");
});

// ── every refusal is the same sentence ─────────────────────────────────────

check("a path outside the granted folder is refused even though the grant exists", async () => {
  const docs = dirIn(home, "docs");
  const private_ = dirIn(home, "private");
  fileIn(private_, "taxes.md", "secret");
  grant(docs);

  for (const target of [
    path.join(private_, "taxes.md"),
    path.join(docs, "..", "private", "taxes.md"),
    path.join(docs, "..", "private"),
    home,
    path.join(outside, "elsewhere.md"),
  ]) {
    const read = await dispatch("reader", "read", [target]);
    assert.strictEqual(read.ok, false, `${target} was read`);
    const list = await dispatch("reader", "list", [target]);
    assert.strictEqual(list.ok, false, `${target} was listed`);
  }
});

check("no grant, another add-on's folder, a path outside it and a missing file read alike", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, ".hidden", "shh");
  const theirs = dirIn(home, "theirs");
  fileIn(theirs, "notes.md", "hello");
  grant(docs, "reader");
  grant(theirs, "other");
  const ssh = dirIn(home, ".ssh");
  fileIn(ssh, "id_rsa");

  const messages = new Set<string>();
  for (const target of [
    path.join(home, "ungranted", "x.md"), // no grant
    path.join(theirs, "notes.md"), // another add-on's grant
    path.join(docs, "..", "theirs", "notes.md"), // outside this grant
    path.join(docs, "absent.md"), // granted, not there
    path.join(docs, ".hidden"), // granted, hidden
    path.join(ssh, "id_rsa"), // denied whatever is granted
    fileIn(outside, "secret.txt"), // outside home
    userDataDir, // the app's own data
    "docs/notes.md", // not absolute
  ]) {
    messages.add(refusal(await dispatch("reader", "read", [target])));
    messages.add(refusal(await dispatch("reader", "list", [target])));
  }
  assert.strictEqual(messages.size, 1, `refusals differ: ${[...messages].join(" | ")}`);
  assert.ok([...messages][0].includes("not available"), [...messages][0]);
});

check("no refusal says 'not found'", async () => {
  // Kept from the agent side: the renderer no longer routes on the substring,
  // but a refusal that names a reason is the thing this namespace must not do.
  const docs = dirIn(home, "docs");
  grant(docs);
  for (const response of [
    await dispatch("reader", "read", [path.join(docs, "absent.md")]),
    await dispatch("reader", "list", [path.join(home, "nope")]),
    await dispatch("reader", "read", [""]),
  ]) {
    assert.strictEqual(response.ok, false);
    assert.ok(!response.message!.toLowerCase().includes("not found"), response.message);
  }
});

// ── the mediator's limits are the only limits ──────────────────────────────

check("the user's per-file limit refuses as an access refusal, not in its own words", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "abcdefghij");
  grant(docs, "reader", { maxFileBytes: 4 });

  const read = await dispatch("reader", "read", [path.join(docs, "notes.md")]);
  assert.strictEqual(read.ok, false, "a file over the user's limit was read");
  assert.ok(read.message!.includes("not available"), read.message);
  // And the listing agrees with the read rather than advertising the file.
  const list = await dispatch("reader", "list", [docs]);
  assert.deepStrictEqual(list.data, []);
});

check("a file too big to read refuses like everything else, and is never read at all", async () => {
  // Found by review 2026-12-02. A grant made on the Access screen carries no
  // per-file limit, so without a ceiling of our own this was a synchronous
  // read of the whole file into the main process — an add-on with a grant on a
  // folder holding a large video could stall every window in the app, at IPC
  // rate, repeatedly. The size band that could not become a string also threw
  // out of the handler with its own distinguishable message, which told the
  // caller the file was there and readable when nothing else here says
  // anything at all.
  const docs = dirIn(home, "docs");
  fileIn(docs, "big.txt", Buffer.alloc(300 * 1024, 0x61));
  fileIn(docs, "small.txt", "fine");
  grant(docs, "reader");

  const big = await dispatch("reader", "read", [path.join(docs, "big.txt")]);
  assert.strictEqual(big.ok, false, "a file over the ceiling was read");
  const absent = await dispatch("reader", "read", [path.join(docs, "nothing-here.txt")]);
  assert.strictEqual(big.message, absent.message, "the size refusal is distinguishable");

  const small = await dispatch("reader", "read", [path.join(docs, "small.txt")]);
  assert.strictEqual(small.data, "fine", "and an ordinary file still reads");
});

check("an extension list narrows both the listing and the read", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "hello");
  fileIn(docs, "sheet.csv", "a,b");
  grant(docs, "reader", { extensions: ["md"] });

  const list = await dispatch("reader", "list", [docs]);
  assert.deepStrictEqual((list.data as { name: string }[]).map((e) => e.name), ["notes.md"]);
  const refused = await dispatch("reader", "read", [path.join(docs, "sheet.csv")]);
  assert.strictEqual(refused.ok, false, "a file outside the granted types was read");
});

check("the granted list carries the limits in force", async () => {
  const docs = dirIn(home, "docs");
  grant(docs, "reader", { maxFileBytes: 2048, extensions: ["md"], includeHidden: true });
  const granted = await dispatch("reader", "listGranted", []);
  const entries = granted.data as { limits: Record<string, unknown> }[];
  assert.strictEqual(entries.length, 1);
  assert.deepStrictEqual(entries[0].limits, {
    fileTypes: ["md"],
    maxFileBytes: 2048,
    hiddenEntries: true,
  });
});

check("a revoked grant stops the next call", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "hello");
  grant(docs);
  const first = await dispatch("reader", "read", [path.join(docs, "notes.md")]);
  assert.strictEqual(first.ok, true, describe(first));

  const { revokeGrant, listGrants } = await import("../../electron/grants");
  const id = listGrants({ type: "addon", id: "reader" })[0].id;
  assert.strictEqual(revokeGrant(id).revoked, true);

  const second = await dispatch("reader", "read", [path.join(docs, "notes.md")]);
  assert.strictEqual(second.ok, false, "a revoked grant still served a read");
  assert.ok(second.message!.includes("not available"), second.message);
});

// ── run ─────────────────────────────────────────────────────────────────────

(async () => {
  for (const { name, fn } of pending) {
    try {
      reset();
      await fn();
      passed += 1;
      console.log(`  ok  ${name}`);
    } catch (error) {
      console.error(`  FAIL ${name}`);
      console.error(`       ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n${passed} checks passed`);
})();
