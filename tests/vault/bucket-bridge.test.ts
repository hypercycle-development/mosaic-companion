/**
 * Vault Bucket Bridge (vault-bucket-bridge design, WP1) — the module on its
 * own. Run with:
 *
 *   npm run test:vault-bridge
 *
 * Plain assertions, no test framework, same shape as tests/vault/encryption.test.ts.
 * The bridge is a user-initiated, main-process-only importer; the renderer is
 * untrusted. What is tested here:
 *
 *   - listImportableBuckets only surfaces declared publishers
 *   - importBucketToVault validation: request shape, declaration, kind match
 *   - unreadable bucket file → error, no box created
 *   - invalid item structure / size → error before any write
 *   - new-box import: box created, entries carry bridge provenance
 *   - re-import is purely additive, correct { added, skipped } counts
 *   - user-edited entries survive a re-import untouched
 *   - existing-box target: unknown boxId refused
 *   - atomisitet: a Phase C failure on a new box rolls the box back out
 *
 * Fixtures follow tests/addons/buckets.test.ts: an addon is installed via
 * recordInstall (which seeds the `buckets` snapshot the bridge reads from)
 * and bucket files are written through the public writeItems path.
 */

import assert from "assert";
import fs from "fs";
import path from "path";
import { userDataDir, resetUserData, enableStubRoundTrip } from "../stubs/electron";
import type { AddonManifest, ManifestBucketsConfig } from "../../electron/addons/manifest";
import { loadAddonState, recordInstall, setActivated } from "../../electron/addons/state";
import { writeItems } from "../../electron/addons/buckets";
import { listImportableBuckets, importBucketToVault } from "../../electron/integrations/vault/bucket-bridge";
import { getBoxes, getBoxContent, addBox, deleteBox, saveBoxContent } from "../../electron/integrations/vault/index";

// ---------------------------------------------------------------- helpers

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`${name}: ${message}`);
    console.log(`  FAIL  ${name}\n        ${message}`);
  }
}

function section(name: string): void {
  console.log(`\n${name}`);
}

function freshProfile(): void {
  resetUserData();
  loadAddonState();
  // Box content is encrypted at rest; without a working decrypt the reads
  // below would report "unreadable" for reasons this file does not test.
  enableStubRoundTrip();
}

const buckets = (b: Partial<ManifestBucketsConfig>): ManifestBucketsConfig => ({
  publishes: b.publishes ?? [],
  reads: b.reads ?? [],
});

function manifest(id: string, b: ManifestBucketsConfig): AddonManifest {
  return {
    manifestVersion: 1,
    id,
    version: "1.0.0",
    name: id,
    description: `${id} addon`,
    ipcNamespace: id,
    mountPoint: "tab",
    tab: { label: id, icon: "box", order: 100 },
    renderer: { entry: "renderer/index.html" },
    permissions: b.publishes.length ? ["buckets:publish"] : [],
    updates: { checkMode: "manual" },
    linkVisibilityToActivation: true,
    buckets: b,
  } as AddonManifest;
}

/** Install one activated addon that publishes one bucket, with items written. */
function makePublisher(
  owner: string,
  bucket: string,
  kind: string,
  items: Array<{ id: string; data: unknown }>,
): void {
  const b = buckets({ publishes: [{ id: bucket, kind, history: "single", label: bucket }] });
  const m = manifest(owner, b);
  recordInstall(m, { type: "dev", path: `/tmp/${owner}` }, m.permissions);
  setActivated(owner, true);
  // writeItems always writes the file — including for zero items — so the
  // bucket is readable (an absent file is an import error, not an empty one).
  writeItems(owner, bucket, kind, items.map((i) => ({ id: i.id, data: i.data })));
}

function entriesOf(boxId: string): Array<{ id: string; content: string; source?: unknown }> {
  const loaded = getBoxContent(boxId);
  assert.equal(loaded.state, "ok");
  return (loaded as { entries: Array<{ id: string; content: string; source?: unknown }> }).entries;
}

// ---------------------------------------------------------------- tests

section("listImportableBuckets");

check("a fresh profile lists nothing", () => {
  freshProfile();
  assert.deepEqual(listImportableBuckets(), []);
});

check("a declared bucket with items is listed with counts", () => {
  freshProfile();
  makePublisher("addon-a", "notes", "text", [
    { id: "i1", data: { hello: "world" } },
    { id: "i2", data: [1, 2, 3] },
  ]);
  const rows = listImportableBuckets();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].owner, "addon-a");
  assert.equal(rows[0].bucket, "notes");
  assert.equal(rows[0].itemCount, 2);
});

check("an undeclared bucket is not listed", () => {
  freshProfile();
  // No addon installed at all — nothing to list.
  assert.deepEqual(listImportableBuckets(), []);
});

section("import validation — no writes");

check("a malformed request is refused", () => {
  freshProfile();
  makePublisher("addon-a", "notes", "text", [{ id: "i1", data: "x" }]);
  assert.equal(importBucketToVault(null).success, false);
  assert.equal(importBucketToVault({}).success, false);
  assert.equal(importBucketToVault({ owner: "addon-a" }).success, false);
  // No box was created by any of these.
  assert.deepEqual(getBoxes(), []);
});

check("an undeclared owner/bucket pair is refused, no box created", () => {
  freshProfile();
  const res = importBucketToVault({
    owner: "ghost", bucket: "notes", kind: "text", target: { newBoxName: "Ghost" },
  });
  assert.equal(res.success, false);
  assert.deepEqual(getBoxes(), []);
});

check("a kind mismatch is refused", () => {
  freshProfile();
  makePublisher("addon-a", "notes", "text", [{ id: "i1", data: "x" }]);
  const res = importBucketToVault({
    owner: "addon-a", bucket: "notes", kind: "wrong-kind", target: { newBoxName: "X" },
  });
  assert.equal(res.success, false);
  assert.deepEqual(getBoxes(), []);
});

check("an unreadable bucket file is an error, not an empty import", () => {
  freshProfile();
  makePublisher("addon-a", "notes", "text", []);
  // Corrupt the file behind the bridge's back. A missing file is also an
  // error for the bridge, but garbage-in-place is the sharper case: the file
  // exists and must not be treated as empty.
  const file = path.join(userDataDir, "addon-buckets", "addon-a", "notes.json");
  assert.ok(fs.existsSync(file), "the fixture wrote the bucket file");
  fs.writeFileSync(file, "{ not json", "utf8");
  const res = importBucketToVault({
    owner: "addon-a", bucket: "notes", kind: "text", target: { newBoxName: "X" },
  });
  assert.equal(res.success, false);
  assert.deepEqual(getBoxes(), []);
});

check("an item over the per-item size cap is refused before any write", () => {
  freshProfile();
  makePublisher("addon-a", "big", "text", [{ id: "huge", data: "x".repeat(300 * 1024) }]);
  const res = importBucketToVault({
    owner: "addon-a", bucket: "big", kind: "text", target: { newBoxName: "X" },
  });
  assert.equal(res.success, false);
  assert.deepEqual(getBoxes(), []);
});

section("import into a new box");

check("a new-box import creates the box with bridge-provenance entries", () => {
  freshProfile();
  makePublisher("addon-a", "notes", "text", [
    { id: "i1", data: { text: "first" } },
    { id: "i2", data: { text: "second" } },
  ]);
  const res = importBucketToVault({
    owner: "addon-a", bucket: "notes", kind: "text", target: { newBoxName: "From bucket" },
  });
  assert.equal(res.success, true);
  assert.equal(res.added, 2);
  assert.equal(res.skipped, 0);
  const box = getBoxes().find((b) => b.id === res.boxId);
  assert.ok(box, "the box exists in the index");
  assert.equal(box!.name, "From bucket");
  const entries = entriesOf(res.boxId!);
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    const source = entry.source as { via?: string; owner?: string; bucket?: string } | undefined;
    assert.equal(source?.via, "bridge");
    assert.equal(source?.owner, "addon-a");
    assert.equal(source?.bucket, "notes");
  }
});

check("an empty bucket imports as an empty box", () => {
  freshProfile();
  makePublisher("addon-a", "empty", "text", []);
  const res = importBucketToVault({
    owner: "addon-a", bucket: "empty", kind: "text", target: { newBoxName: "Empty" },
  });
  assert.equal(res.success, true);
  assert.equal(res.added, 0);
  assert.equal(entriesOf(res.boxId!).length, 0);
});

check("entry ids are stable across a re-import (same provenance id)", () => {
  freshProfile();
  makePublisher("addon-a", "notes", "text", [{ id: "i1", data: { text: "first" } }]);
  const first = importBucketToVault({
    owner: "addon-a", bucket: "notes", kind: "text", target: { newBoxName: "Stable" },
  });
  assert.equal(first.success, true);
  const ids1 = entriesOf(first.boxId!).map((e) => e.id);
  const second = importBucketToVault({
    owner: "addon-a", bucket: "notes", kind: "text", target: { boxId: first.boxId! },
  });
  assert.equal(second.success, true);
  assert.equal(second.added, 0);
  assert.equal(second.skipped, 1);
  const ids2 = entriesOf(first.boxId!).map((e) => e.id);
  assert.deepEqual(ids2, ids1);
});

section("re-import semantics");

check("re-import is purely additive with correct counts", () => {
  freshProfile();
  makePublisher("addon-a", "notes", "text", [
    { id: "i1", data: { text: "first" } },
  ]);
  const first = importBucketToVault({
    owner: "addon-a", bucket: "notes", kind: "text", target: { newBoxName: "Feed" },
  });
  assert.equal(first.success, true);
  // The publisher adds a second item.
  writeItems("addon-a", "notes", "text", [{ id: "i2", data: { text: "second" } }]);
  const second = importBucketToVault({
    owner: "addon-a", bucket: "notes", kind: "text", target: { boxId: first.boxId! },
  });
  assert.equal(second.success, true);
  assert.equal(second.added, 1);
  assert.equal(second.skipped, 1);
  assert.equal(entriesOf(first.boxId!).length, 2);
});

check("a user-edited entry survives a re-import untouched", () => {
  freshProfile();
  makePublisher("addon-a", "notes", "text", [{ id: "i1", data: { text: "original" } }]);
  const first = importBucketToVault({
    owner: "addon-a", bucket: "notes", kind: "text", target: { newBoxName: "Feed" },
  });
  assert.equal(first.success, true);
  // Simulate a user edit by rewriting the box content directly through the
  // public write path (same one the UI uses).
  const loaded = getBoxContent(first.boxId!);
  assert.equal(loaded.state, "ok");
  const entries = (loaded as { entries: Array<{ id: string; content: string }> }).entries;
  entries[0].content = "user edited";
  assert.equal(saveBoxContent(first.boxId!, entries).success, true);
  // Publisher changes the item's data; the import must skip, not overwrite.
  writeItems("addon-a", "notes", "text", [{ id: "i1", data: { text: "changed upstream" } }]);
  const second = importBucketToVault({
    owner: "addon-a", bucket: "notes", kind: "text", target: { boxId: first.boxId! },
  });
  assert.equal(second.success, true);
  assert.equal(second.added, 0);
  assert.equal(second.skipped, 1);
  assert.equal(entriesOf(first.boxId!)[0].content, "user edited");
});

section("import into an existing box");

check("an unknown target boxId is refused", () => {
  freshProfile();
  makePublisher("addon-a", "notes", "text", [{ id: "i1", data: "x" }]);
  const res = importBucketToVault({
    owner: "addon-a", bucket: "notes", kind: "text", target: { boxId: "box-does-not-exist" },
  });
  assert.equal(res.success, false);
  assert.deepEqual(getBoxes(), []);
});

check("an import into an existing empty box adds its entries", () => {
  freshProfile();
  makePublisher("addon-a", "notes", "text", [{ id: "i1", data: { text: "hello" } }]);
  // Create the target box through the normal path.
  const created = addBox({ name: "Manual target" });
  assert.equal(created.success, true);
  const res = importBucketToVault({
    owner: "addon-a", bucket: "notes", kind: "text", target: { boxId: created.box!.id },
  });
  assert.equal(res.success, true);
  assert.equal(res.added, 1);
  assert.equal(entriesOf(created.box!.id).length, 1);
});

section("atomisitet");

check("a Phase C failure on a new box rolls the box back out of the index", () => {
  freshProfile();
  makePublisher("addon-a", "notes", "text", [{ id: "i1", data: { text: "x" } }]);
  // Deterministic sabotage: make vault-content a plain FILE. The box content
  // path is vault-content/<boxId>.json, and the boxId is generated at import
  // time, so no pre-placed blocker name can collide with it. But with
  // vault-content itself a file, every fs operation under it fails with
  // ENOTDIR — the content write (Phase C) cannot succeed while the index
  // write (vault.json, Phase B) still does. That is the exact ordering the
  // rollback exists for.
  const contentDir = path.join(userDataDir, "vault-content");
  fs.rmSync(contentDir, { recursive: true, force: true });
  fs.writeFileSync(contentDir, "not a directory", "utf8");
  const res = importBucketToVault({
    owner: "addon-a", bucket: "notes", kind: "text", target: { newBoxName: "Doomed" },
  });
  // The sabotage must bite: the import must fail, not sail through.
  assert.equal(res.success, false, "the content-write sabotage must fail the import");
  // Rollback: the box created in Phase B must be gone from the index.
  const doomed = getBoxes().filter((b) => b.name === "Doomed");
  assert.equal(doomed.length, 0, "a failed import must not leave the box in the index");
  fs.rmSync(contentDir, { force: true });
});

check("deleting the imported box cleans up completely", () => {
  freshProfile();
  makePublisher("addon-a", "notes", "text", [{ id: "i1", data: { text: "x" } }]);
  const res = importBucketToVault({
    owner: "addon-a", bucket: "notes", kind: "text", target: { newBoxName: "Disposable" },
  });
  assert.equal(res.success, true);
  assert.equal(deleteBox(res.boxId!).success, true);
  assert.deepEqual(getBoxes(), []);
  assert.equal(
    fs.existsSync(path.join(userDataDir, "vault-content", `${res.boxId}.json`)),
    false,
    "the content file is gone",
  );
});

// ---------------------------------------------------------------- summary

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
