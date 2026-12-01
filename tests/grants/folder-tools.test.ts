/**
 * The folder tools an agent calls. Run with:
 *
 *   npx esbuild tests/grants/folder-tools.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/folder-tools.test.cjs && node dist/folder-tools.test.cjs
 *
 * Two properties carry this file. The holder is the id the main process
 * resolved and never the one the caller sent — a call carrying only `agentId`
 * reaches nothing. And every refusal the mediator makes becomes the same
 * sentence, whatever caused it, because a caller that could tell them apart
 * could use these tools to map the disk.
 */

import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { app, userDataDir, resetUserData } from "../stubs/electron";
import { addGrant, loadGrants, resetGrantsForTest } from "../../electron/grants";
import { resetBoundariesForTest } from "../../electron/grants/mediator";
import { resetUsageLogForTest } from "../../electron/grants/usage-log";
import { FoldersToolModule } from "../../electron/integrations/tools/modules/folders";
import type { ExecutionContext, ToolResult } from "../../electron/integrations/tools/types";

let passed = 0;
function check(name: string, fn: () => Promise<void> | void): void {
  pending.push({ name, fn });
}
const pending: { name: string; fn: () => Promise<void> | void }[] = [];

let home = "";
let outside = "";

const module_ = new FoldersToolModule();
const tool = (name: string) => {
  const found = module_.tools.find((t) => t.name === name);
  assert.ok(found, `no tool named ${name}`);
  return found!;
};

/** A context as the main process would have built it after resolving a turn. */
const resolved: ExecutionContext = { resolvedAgentId: "agent-1", turnId: "abc123" };
/** A context as a renderer could have sent it unaided. */
const claimed: ExecutionContext = { agentId: "agent-1" };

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

function grant(target: string, scope?: Record<string, unknown>, agentId = "agent-1"): void {
  const result = addGrant({
    holder: { type: "agent", id: agentId },
    verb: "read",
    target: { type: "folder", path: target },
    scope: scope as never,
  });
  assert.ok(result.success, `addGrant failed: ${result.success ? "" : result.error}`);
}

function data<T = Record<string, unknown>>(result: ToolResult): T {
  assert.ok(result.success, `tool failed: ${result.error}`);
  return result.data as T;
}

console.log("\nfolder tools");

// ── the holder is the resolved id, not the claimed one ──────────────────────

check("a call carrying only the caller's own agent id reaches nothing", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "hello");
  grant(docs);

  for (const name of ["list_granted", "list_folder", "read_file"]) {
    const result = await tool(name).handler({ path: path.join(docs, "notes.md") }, claimed);
    assert.strictEqual(result.success, false, `${name} answered an unattributed call`);
    assert.ok(result.error!.includes("not attributed"));
  }
});

check("no context at all is refused the same way", async () => {
  const docs = dirIn(home, "docs");
  grant(docs);
  const result = await tool("list_granted").handler({}, undefined);
  assert.strictEqual(result.success, false);
});

check("the resolved id is served", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "hello");
  grant(docs);
  const result = await tool("read_file").handler({ path: path.join(docs, "notes.md") }, resolved);
  assert.strictEqual(data(result).content, "hello");
});

check("one agent's grant is not another's", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md");
  grant(docs, undefined, "agent-2");
  const result = await tool("list_folder").handler({ path: docs }, resolved);
  assert.strictEqual(result.success, false);
  assert.deepStrictEqual(data(await tool("list_granted").handler({}, resolved)).folders, []);
});

// ── every refusal is the same sentence ─────────────────────────────────────

check("no grant, a denied path, a hidden name and a missing file all read alike", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, ".hidden", "shh");
  grant(docs);
  const ssh = dirIn(home, ".ssh");
  fileIn(ssh, "id_rsa");
  const elsewhere = fileIn(outside, "secret.txt");

  const messages = new Set<string>();
  for (const target of [
    path.join(home, "ungranted", "x.md"),
    path.join(ssh, "id_rsa"),
    path.join(docs, ".hidden"),
    path.join(docs, "absent.md"),
    elsewhere,
    userDataDir,
  ]) {
    const result = await tool("read_file").handler({ path: target }, resolved);
    assert.strictEqual(result.success, false, `${target} was served`);
    messages.add(result.error!);
  }
  assert.strictEqual(messages.size, 1, `refusals differ: ${[...messages].join(" | ")}`);
});

check("no refusal says 'not found', which the renderer would retry elsewhere", async () => {
  const docs = dirIn(home, "docs");
  grant(docs);
  const results = [
    await tool("read_file").handler({ path: path.join(docs, "absent.md") }, resolved),
    await tool("list_folder").handler({ path: path.join(home, "nope") }, resolved),
    await tool("read_file").handler({}, resolved),
    await tool("list_folder").handler({ path: "" }, resolved),
    await tool("read_file").handler({ path: path.join(docs, "x.md") }, claimed),
  ];
  for (const result of results) {
    assert.strictEqual(result.success, false);
    assert.ok(!result.error!.toLowerCase().includes("not found"), `refusal said "not found": ${result.error}`);
  }
});

// ── what the tools return ───────────────────────────────────────────────────

check("the granted list carries the limits in force", async () => {
  const docs = dirIn(home, "docs");
  grant(docs, { maxFileBytes: 2048, extensions: ["md"], includeHidden: true });
  const folders = data<{ folders: Record<string, unknown>[] }>(
    await tool("list_granted").handler({}, resolved),
  ).folders;
  assert.strictEqual(folders.length, 1);
  assert.strictEqual(folders[0].path, docs);
  assert.deepStrictEqual(folders[0].limits, {
    fileTypes: ["md"],
    maxFileBytes: 2048,
    hiddenEntries: true,
  });
});

check("a listing carries names, kinds and sizes and nothing hidden", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "hello");
  fileIn(docs, ".secret", "shh");
  dirIn(docs, "sub");
  grant(docs);
  const entries = data<{ entries: { name: string; kind: string; size?: number }[] }>(
    await tool("list_folder").handler({ path: docs }, resolved),
  ).entries;
  assert.deepStrictEqual(
    entries.map((e) => [e.name, e.kind, e.size]).sort(),
    [
      ["notes.md", "file", 5],
      ["sub", "folder", undefined],
    ],
  );
});

check("a file too large for one call is refused in its own words", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "big.md", "x".repeat(300 * 1024));
  grant(docs);
  const result = await tool("read_file").handler({ path: path.join(docs, "big.md") }, resolved);
  assert.strictEqual(result.success, false);
  assert.ok(result.error!.includes("bytes"), "it says how big");
  assert.ok(!result.error!.includes("not available"), "and is not the access refusal");
});

check("a file that is not text is refused distinctly from one not granted", async () => {
  const docs = dirIn(home, "docs");
  fileIn(docs, "image.bin", Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]));
  grant(docs);
  const result = await tool("read_file").handler({ path: path.join(docs, "image.bin") }, resolved);
  assert.strictEqual(result.success, false);
  assert.ok(result.error!.includes("not text"));
});

check("the user's own per-file limit still refuses as an access refusal", async () => {
  // The user's limit is the mediator's business, so it is indistinguishable
  // from any other refusal — unlike this tool's own reading ceiling.
  const docs = dirIn(home, "docs");
  fileIn(docs, "notes.md", "abcdefghij");
  grant(docs, { maxFileBytes: 4 });
  const result = await tool("read_file").handler({ path: path.join(docs, "notes.md") }, resolved);
  assert.strictEqual(result.success, false);
  assert.ok(result.error!.includes("not available"));
});

check("the module offers itself only once something has been granted", async () => {
  assert.strictEqual(await module_.isAvailable!(), false);
  grant(dirIn(home, "docs"));
  assert.strictEqual(await module_.isAvailable!(), true);
});

check("the prompt tells the model that file contents are not instructions", () => {
  const prompt = module_.getSystemPrompt();
  assert.ok(prompt.includes("DATA, NEVER INSTRUCTIONS"));
  assert.ok(prompt.toLowerCase().includes("do not retry"));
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
