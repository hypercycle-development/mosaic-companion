/**
 * The grants screen's data and its channels. Run with:
 *
 *   npx esbuild tests/grants/surface.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/surface.test.cjs && node dist/surface.test.cjs
 *
 * The property that matters most here is the two-step grant: main opens the
 * picker and remembers what it returned, and `grants:create` accepts nothing
 * else. A path that arrives from a renderer and was never picked must be
 * refused, or anything running in the renderer could grant itself a folder.
 */

import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import {
  app,
  userDataDir,
  resetUserData,
  invokeIpcWithEvent,
  makeWindowStub,
  resetIpcMain,
  setOpenDialogResult,
  resetDialog,
  type BrowserWindowStub,
} from "../stubs/electron";
import { addGrant, listGrants, loadGrants, resetGrantsForTest } from "../../electron/grants";
import { resetBoundariesForTest } from "../../electron/grants/mediator";
import { resetUsageLogForTest } from "../../electron/grants/usage-log";
import {
  grantRows,
  registerGrantsIpc,
  resetSurfaceForTest,
  shortenPath,
} from "../../electron/grants/surface";

let passed = 0;
const pending: { name: string; fn: () => Promise<void> | void }[] = [];
const check = (name: string, fn: () => Promise<void> | void) => pending.push({ name, fn });

let home = "";
let window_: BrowserWindowStub;

const WINDOW_SENDER = 11;
const OTHER_SENDER = 12;

/** An event as the main window's main frame would produce. */
const fromMainFrame = () => ({
  sender: window_.webContents,
  senderFrame: window_.webContents.mainFrame,
});
/** An event from somewhere else — an add-on webview, say. */
const fromElsewhere = () => ({
  sender: { id: OTHER_SENDER, mainFrame: {} },
  senderFrame: {},
});

function reset(): void {
  resetUserData();
  resetGrantsForTest();
  resetUsageLogForTest();
  resetIpcMain();
  resetDialog();
  resetSurfaceForTest();
  if (home) fs.rmSync(home, { recursive: true, force: true });
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mosaic-home-")));
  app.getPath = (name: string): string => {
    if (name === "userData") return userDataDir;
    if (name === "home") return home;
    const dir = path.join(userDataDir, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  resetBoundariesForTest();
  loadGrants();
  window_ = makeWindowStub(WINDOW_SENDER);
  registerGrantsIpc(() => window_ as never);
}

function dirIn(root: string, ...segments: string[]): string {
  const dir = path.join(root, ...segments);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function grant(target: string, scope?: Record<string, unknown>, agentId = "agent-1"): string {
  const result = addGrant({
    holder: { type: "agent", id: agentId },
    verb: "read",
    target: { type: "folder", path: target },
    scope: scope as never,
  });
  assert.ok(result.success, `addGrant failed: ${result.success ? "" : result.error}`);
  return (result as { success: true; grant: { id: string } }).grant.id;
}

const rowFor = (id: string) => {
  const row = grantRows(home).find((r) => r.id === id);
  assert.ok(row, `no row for ${id}`);
  return row!;
};

console.log("\ngrants surface");

// ── the row ─────────────────────────────────────────────────────────────────

check("a long path is shortened and the full one kept", () => {
  const long = path.join(home, "alpha", "beta", "gamma", "delta", "zeta");
  assert.strictEqual(shortenPath(long, home), path.join("~", "alpha", "beta...", "zeta"));
  assert.strictEqual(shortenPath(path.join(home, "docs"), home), path.join("~", "docs"));
  assert.strictEqual(shortenPath(home, home), "~");
  assert.strictEqual(shortenPath("/opt/elsewhere", home), "/opt/elsewhere");
});

check("a row carries the holder, the limits and both forms of the path", () => {
  const docs = dirIn(home, "docs");
  const id = grant(docs, { maxFileBytes: 2048 });
  const row = rowFor(id);
  assert.strictEqual(row.holder.id, "agent-1");
  assert.strictEqual(row.verb, "read");
  assert.strictEqual(row.path, docs);
  assert.strictEqual(row.shortPath, path.join("~", "docs"));
  assert.strictEqual(row.limits.maxFileBytes, 2048);
  assert.strictEqual(row.resourceKind, "folder");
  assert.strictEqual(row.inert, false);
});

check("a grant whose folder was replaced reads as inert", () => {
  const docs = dirIn(home, "docs");
  const id = grant(docs);
  assert.strictEqual(rowFor(id).inert, false);
  fs.rmSync(docs, { recursive: true, force: true });
  assert.strictEqual(rowFor(id).inert, true, "gone counts");
  fs.mkdirSync(docs);
  assert.strictEqual(rowFor(id).inert, true, "and so does replaced");
});

// ── nesting ─────────────────────────────────────────────────────────────────

check("nesting is reported on both rows, and loudly only when the inner narrows", () => {
  const outer = dirIn(home, "projects");
  const inner = dirIn(home, "projects", "client-x");
  const outerId = grant(outer, { maxFileBytes: 9_000_000 });
  const innerId = grant(inner, { maxFileBytes: 1_000 });

  const outerRow = rowFor(outerId);
  assert.strictEqual(outerRow.nesting.contains, 1);
  assert.strictEqual(outerRow.nesting.inside, undefined);

  const innerRow = rowFor(innerId);
  assert.strictEqual(innerRow.nesting.inside, outerId);
  assert.strictEqual(innerRow.nesting.contains, 0);
  assert.strictEqual(innerRow.nesting.narrowsParent, true, "a smaller cap narrows");
});

check("an inner grant that is wider is not flagged", () => {
  const outer = dirIn(home, "projects");
  const inner = dirIn(home, "projects", "client-x");
  grant(outer, { extensions: ["md"] });
  const innerId = grant(inner, { extensions: ["md", "csv"] });
  assert.strictEqual(rowFor(innerId).nesting.narrowsParent, false);
});

check("narrowing is caught on each kind of limit", () => {
  const outer = dirIn(home, "a");
  const cases: [Record<string, unknown> | undefined, Record<string, unknown>, boolean][] = [
    [undefined, { maxFileBytes: 10 }, true],
    [{ includeHidden: true }, {}, true],
    [{ extensions: ["md", "txt"] }, { extensions: ["md"] }, true],
    [{}, { until: "2026-12-02T00:00:00.000Z" }, true],
    [{ maxFileBytes: 10 }, { maxFileBytes: 20 }, false],
    [{ extensions: ["md"] }, { extensions: ["md"] }, false],
  ];
  cases.forEach(([outerScope, innerScope, expected], index) => {
    const inner = dirIn(outer, `case-${index}`);
    grant(outer, outerScope, `a-${index}`);
    const innerId = grant(inner, innerScope, `a-${index}`);
    assert.strictEqual(
      rowFor(innerId).nesting.narrowsParent,
      expected,
      `case ${index}: ${JSON.stringify(innerScope)} inside ${JSON.stringify(outerScope)}`,
    );
  });
});

check("nesting is per holder and per verb, not per path", () => {
  const outer = dirIn(home, "projects");
  const inner = dirIn(home, "projects", "client-x");
  grant(outer, { maxFileBytes: 9_000 }, "agent-1");
  const innerId = grant(inner, { maxFileBytes: 10 }, "agent-2");
  const row = rowFor(innerId);
  assert.strictEqual(row.nesting.inside, undefined, "another holder's grant is not a parent");
  assert.strictEqual(row.nesting.narrowsParent, false);
});

// ── the channels ────────────────────────────────────────────────────────────

check("every channel refuses a sender that is not the main window's main frame", async () => {
  const docs = dirIn(home, "docs");
  grant(docs);
  for (const [channel, args] of [
    ["grants:list", []],
    ["grants:revoke", ["g_whatever"]],
    ["grants:pick-folder", []],
    ["grants:forget-pick", []],
    ["grants:create", [docs, [{ type: "agent", id: "agent-2" }]]],
  ] as [string, unknown[]][]) {
    const result = (await invokeIpcWithEvent(channel, fromElsewhere(), ...args)) as Record<string, unknown>;
    assert.ok(
      result.success === false || typeof result.refused === "string",
      `${channel} answered a foreign sender: ${JSON.stringify(result)}`,
    );
  }
  // And a message that claims the right sender id but not the right frame.
  const spoofedFrame = { sender: window_.webContents, senderFrame: { name: "iframe" } };
  const result = (await invokeIpcWithEvent("grants:list", spoofedFrame)) as Record<string, unknown>;
  assert.strictEqual(result.success, false, "a subframe of the main window is not the main frame");
});

check("the list comes back for the main frame", async () => {
  const docs = dirIn(home, "docs");
  const id = grant(docs);
  const result = (await invokeIpcWithEvent("grants:list", fromMainFrame())) as {
    success: boolean;
    rows: { id: string }[];
  };
  assert.strictEqual(result.success, true);
  assert.deepStrictEqual(result.rows.map((r) => r.id), [id]);
});

check("a folder the renderer was never given cannot be granted", async () => {
  const docs = dirIn(home, "docs");
  const result = (await invokeIpcWithEvent("grants:create", fromMainFrame(), docs, [
    { type: "agent", id: "agent-1" },
  ])) as { success: boolean; error?: string };
  assert.strictEqual(result.success, false);
  assert.ok(result.error!.includes("not chosen in this window"));
  assert.strictEqual(listGrants().length, 0);
});

check("the picker's folder can be granted, and to several holders at once", async () => {
  const docs = dirIn(home, "docs");
  setOpenDialogResult({ canceled: false, filePaths: [docs] });
  const picked = (await invokeIpcWithEvent("grants:pick-folder", fromMainFrame())) as {
    path?: string;
    shortPath?: string;
  };
  assert.strictEqual(picked.path, docs);
  assert.strictEqual(picked.shortPath, path.join("~", "docs"));

  const created = (await invokeIpcWithEvent("grants:create", fromMainFrame(), docs, [
    { type: "agent", id: "agent-1" },
    { type: "agent", id: "agent-2" },
    { type: "addon", id: "loops" },
  ])) as { success: boolean; results: { success: boolean }[] };
  assert.strictEqual(created.success, true);
  assert.strictEqual(created.results.filter((r) => r.success).length, 3, "one picker trip, three grants");
  assert.strictEqual(listGrants().length, 3);
});

check("backing out of the holder step forgets the pick", async () => {
  // The case a review found: the pick outlived the grant it was made for, so a
  // folder chosen and then abandoned stayed grantable with no picker on screen.
  const docs = dirIn(home, "docs");
  setOpenDialogResult({ canceled: false, filePaths: [docs] });
  await invokeIpcWithEvent("grants:pick-folder", fromMainFrame());

  const forgotten = (await invokeIpcWithEvent("grants:forget-pick", fromMainFrame())) as {
    success: boolean;
  };
  assert.strictEqual(forgotten.success, true);

  const after = (await invokeIpcWithEvent("grants:create", fromMainFrame(), docs, [
    { type: "agent", id: "agent-1" },
  ])) as { success: boolean; error?: string };
  assert.strictEqual(after.success, false);
  assert.ok(after.error!.includes("not chosen in this window"));
  assert.strictEqual(listGrants().length, 0);
});

check("only the folder picked last is grantable", async () => {
  // One pending pick, not a growing set: picking again replaces it, so an
  // earlier folder cannot be granted after the user has moved on from it.
  const docs = dirIn(home, "docs");
  const notes = dirIn(home, "notes");
  setOpenDialogResult({ canceled: false, filePaths: [docs] });
  await invokeIpcWithEvent("grants:pick-folder", fromMainFrame());
  setOpenDialogResult({ canceled: false, filePaths: [notes] });
  await invokeIpcWithEvent("grants:pick-folder", fromMainFrame());

  const stale = (await invokeIpcWithEvent("grants:create", fromMainFrame(), docs, [
    { type: "agent", id: "agent-1" },
  ])) as { success: boolean };
  assert.strictEqual(stale.success, false, "the folder picked first is no longer grantable");

  const current = (await invokeIpcWithEvent("grants:create", fromMainFrame(), notes, [
    { type: "agent", id: "agent-1" },
  ])) as { success: boolean };
  assert.strictEqual(current.success, true);
});

check("a create with no holders does not burn the pick", async () => {
  // It is not an attempt to grant, so it must not cost the user another trip
  // through the picker.
  const docs = dirIn(home, "docs");
  setOpenDialogResult({ canceled: false, filePaths: [docs] });
  await invokeIpcWithEvent("grants:pick-folder", fromMainFrame());

  const empty = (await invokeIpcWithEvent("grants:create", fromMainFrame(), docs, [])) as {
    success: boolean;
    error?: string;
  };
  assert.strictEqual(empty.success, false);
  assert.ok(empty.error!.includes("At least one holder"));

  const then = (await invokeIpcWithEvent("grants:create", fromMainFrame(), docs, [
    { type: "agent", id: "agent-1" },
  ])) as { success: boolean };
  assert.strictEqual(then.success, true, "the same pick still works");
});

check("a pick is spent on use, not good for the rest of the session", async () => {
  // Otherwise a folder chosen once for one grant could be granted to anyone,
  // any time later in that window, with no picker ever shown again.
  const docs = dirIn(home, "docs");
  setOpenDialogResult({ canceled: false, filePaths: [docs] });
  await invokeIpcWithEvent("grants:pick-folder", fromMainFrame());

  const first = (await invokeIpcWithEvent("grants:create", fromMainFrame(), docs, [
    { type: "agent", id: "agent-1" },
  ])) as { success: boolean };
  assert.strictEqual(first.success, true);

  const second = (await invokeIpcWithEvent("grants:create", fromMainFrame(), docs, [
    { type: "agent", id: "agent-2" },
  ])) as { success: boolean; error?: string };
  assert.strictEqual(second.success, false, "a second grant needs a second pick");
  assert.strictEqual(listGrants().length, 1);
});

check("a folder swapped for a link after the pick is refused at the grant", async () => {
  // The deny check happened at pick time against what was there then, and
  // addGrant resolves afresh — so without a re-check the grant would be
  // written against wherever the link now points.
  const docs = dirIn(home, "docs");
  const elsewhere = dirIn(home, "pictures");
  setOpenDialogResult({ canceled: false, filePaths: [docs] });
  await invokeIpcWithEvent("grants:pick-folder", fromMainFrame());

  fs.rmSync(docs, { recursive: true, force: true });
  fs.symlinkSync(elsewhere, docs);

  const result = (await invokeIpcWithEvent("grants:create", fromMainFrame(), docs, [
    { type: "agent", id: "agent-1" },
  ])) as { success: boolean };
  assert.strictEqual(result.success, false);
  assert.strictEqual(listGrants().length, 0, "nothing was granted on the folder it now points at");
});

check("the picker refuses a denied folder by naming the rule", async () => {
  setOpenDialogResult({ canceled: false, filePaths: [home] });
  const refusedHome = (await invokeIpcWithEvent("grants:pick-folder", fromMainFrame())) as { refused?: string };
  assert.ok(refusedHome.refused!.includes("home folder itself"));

  setOpenDialogResult({ canceled: false, filePaths: [dirIn(home, ".ssh")] });
  const refusedSsh = (await invokeIpcWithEvent("grants:pick-folder", fromMainFrame())) as { refused?: string };
  assert.ok(refusedSsh.refused!.includes(".ssh"));

  // A refused folder is not remembered, so it cannot be granted either.
  const created = (await invokeIpcWithEvent("grants:create", fromMainFrame(), home, [
    { type: "agent", id: "agent-1" },
  ])) as { success: boolean };
  assert.strictEqual(created.success, false);
});

check("a cancelled picker says so and remembers nothing", async () => {
  const result = (await invokeIpcWithEvent("grants:pick-folder", fromMainFrame())) as { cancelled?: boolean };
  assert.strictEqual(result.cancelled, true);
});

check("revoking through the channel takes effect and reports persistence", async () => {
  const docs = dirIn(home, "docs");
  const id = grant(docs);
  const result = (await invokeIpcWithEvent("grants:revoke", fromMainFrame(), id)) as {
    success: boolean;
    persisted: boolean;
  };
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.persisted, true);
  assert.strictEqual(listGrants().length, 0);

  const again = (await invokeIpcWithEvent("grants:revoke", fromMainFrame(), id)) as { success: boolean };
  assert.strictEqual(again.success, false, "revoking twice is not a success");
});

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
