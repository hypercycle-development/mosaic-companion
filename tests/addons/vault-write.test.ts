/**
 * Narrow `vault:write` add-on permission and `addonAPI.vault.createBox` tests.
 * Run with:
 *
 *   npx esbuild tests/addons/vault-write.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts --outfile=dist/vault-write.test.cjs \
 *     --log-level=error && node dist/vault-write.test.cjs
 */

import assert from "assert";
import fs from "fs";
import path from "path";
import { BrowserWindow, resetUserData, userDataDir } from "../stubs/electron";
import { getBoxes, getBoxContent } from "../../electron/integrations/vault";
import { methods as vaultApi } from "../../electron/addons/api/vault";
import {
  validateManifest,
  PERMISSION_VOCABULARY,
  RESERVED_PERMISSIONS,
} from "../../electron/addons/manifest";

const ctx = { addonId: "midskills-library", webContentsId: 1 };

function captureWindowSends(run: () => void): Array<{ channel: string; payload?: unknown }> {
  const sent: Array<{ channel: string; payload?: unknown }> = [];
  const previous = BrowserWindow.getAllWindows;
  BrowserWindow.getAllWindows = (() => [{
    webContents: { send: (channel: string, payload?: unknown) => { sent.push({ channel, payload }); } },
  }]) as unknown as typeof BrowserWindow.getAllWindows;
  try {
    run();
  } finally {
    BrowserWindow.getAllWindows = previous;
  }
  return sent;
}

function create(input: unknown) {
  return vaultApi.createBox.handler(ctx, input) as {
    id: string;
    name: string;
    entryCount: number;
  };
}

function entriesOf(boxId: string) {
  const loaded = getBoxContent(boxId);
  assert.equal(loaded.state, "ok");
  return loaded.state === "ok" ? loaded.entries : [];
}

let passed = 0;
function check(name: string, fn: () => void): void {
  resetUserData();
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

console.log("\nvault:write add-on permission\n");

check("vault:write is grantable; vault:read remains reserved", () => {
  assert.ok(PERMISSION_VOCABULARY.includes("vault:write"));
  assert.ok(!RESERVED_PERMISSIONS.includes("vault:write"));
  assert.ok(RESERVED_PERMISSIONS.includes("vault:read"));
});

check("manifest with vault:write validates; vault:read is refused", () => {
  const base = {
    manifestVersion: 1,
    id: "midskills-library",
    version: "0.1.0",
    name: "Midskills Library",
    description: "Build Vault Boxes",
    ipcNamespace: "midskills",
    mountPoint: "tab",
    tab: { label: "Midskills", icon: "box" },
    renderer: { entry: "renderer/index.html" },
  };
  const good = validateManifest({ ...base, permissions: ["vault:write"] }, "midskills-library");
  assert.equal(good.valid, true, good.errors?.join("; "));
  const bad = validateManifest({ ...base, permissions: ["vault:read"] }, "midskills-library");
  assert.equal(bad.valid, false);
});

console.log("\naddonAPI.vault surface\n");

check("only createBox and openBox are exposed, and both require vault:write", () => {
  assert.deepEqual(Object.keys(vaultApi).sort(), ["createBox", "openBox"]);
  assert.equal(vaultApi.createBox.permission, "vault:write");
  assert.equal(vaultApi.openBox.permission, "vault:write");
});

check("openBox validates box ids and never touches Vault storage", () => {
  const sent = captureWindowSends(() => {
    assert.equal(vaultApi.openBox.handler(ctx, "box-1798133180853"), null);
    assert.throws(() => vaultApi.openBox.handler(ctx, ""));
    assert.throws(() => vaultApi.openBox.handler(ctx, "../../etc"));
    assert.throws(() => vaultApi.openBox.handler(ctx, 123 as unknown as string));
  });
  assert.deepEqual(sent, [{ channel: "vault:open", payload: { boxId: "box-1798133180853", tab: "access" } }]);
  assert.equal(getBoxes().length, 0);
});

check("createBox writes the Box and every entry with labels", () => {
  const created = create({
    name: "  Midskills · Pack 1  ",
    description: "  Pack description  ",
    entries: [
      { label: "index@v1", content: "  # Index\n- skill\n" },
      { label: "midskill:compact@v1", content: "# Compact\n\nSkill body" },
      { content: "No label body" },
    ],
  });
  assert.equal(created.name, "Midskills · Pack 1");
  assert.equal(created.entryCount, 3);
  const boxes = getBoxes();
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].sourceType, "import");
  assert.equal(boxes[0].description, "Pack description");
  const entries = entriesOf(created.id);
  assert.equal(entries.length, 3);
  assert.equal(new Set(entries.map((e) => e.id)).size, 3);
  assert.equal(entries[0].content, "# Index\n- skill");
  assert.equal(entries[0].label, "index@v1");
  assert.equal(entries[2].label, undefined);
});

check("createBox notifies mounted Vault windows to refresh", () => {
  let createdId = "";
  const sent = captureWindowSends(() => {
    createdId = create({ name: "Notify Box" }).id;
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, "vault:changed");
  assert.deepEqual(sent[0].payload, { boxId: createdId });
});

check("creation-only API returns only id, name and entryCount (no entry content)", () => {
  const created = create({ name: "Summary only", entries: [{ content: "secret body" }] });
  assert.deepEqual(Object.keys(created).sort(), ["entryCount", "id", "name"]);
});

check("duplicate names are refused without touching the existing Box", () => {
  const first = create({ name: "Same Name", entries: [{ content: "original" }] });
  assert.throws(() => create({ name: "same name", entries: [{ content: "replacement" }] }));
  assert.equal(getBoxes().length, 1);
  assert.equal(entriesOf(first.id).length, 1);
  assert.equal(entriesOf(first.id)[0].content, "original");
});

check("an empty box is allowed", () => {
  const created = create({ name: "Empty Box" });
  assert.equal(created.entryCount, 0);
  assert.deepEqual(entriesOf(created.id), []);
});

check("malformed input is rejected before touching disk", () => {
  assert.throws(() => create({ name: "   " }));
  assert.throws(() => create({ name: "Bad", entries: [{ content: "   " }] }));
  assert.throws(() => create({ name: "Bad", entries: "not-array" }));
  assert.throws(() => create(null));
  assert.equal(getBoxes().length, 0);
  assert.equal(fs.existsSync(path.join(userDataDir, "vault.json")), false);
});

check("an unreadable vault index refuses writes and leaves no orphan content file", () => {
  fs.writeFileSync(path.join(userDataDir, "vault.json"), "{ broken json");
  assert.throws(() => create({ name: "Should fail", entries: [{ content: "body" }] }));
  const contentDir = path.join(userDataDir, "vault-content");
  assert.ok(!fs.existsSync(contentDir) || fs.readdirSync(contentDir).length === 0);
});

console.log(`\n${passed} checks passed\n`);
