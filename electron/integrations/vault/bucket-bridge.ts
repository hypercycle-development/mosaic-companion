/**
 * Vault Bucket Bridge (vault-bucket-bridge design, WP1).
 *
 * One-way import: addon bucket → Vault, user-initiated from VaultPage.
 * Runs entirely in the main process; the renderer is untrusted and only ever
 * supplies an ImportRequest that is re-validated here before anything is read
 * or written.
 *
 * Phases (design §4, all-or-nothing):
 *   A — read + validate (no writes)
 *   B — create target box (if newBoxName) or resolve existing boxId
 *   C — write entries via the existing saveBoxContent write path
 *         (sealEntries → writeFileAtomic), so imported boxes are encrypted
 *         from the first write and a failed write leaves the old file intact.
 *
 * A phase-C failure on a NEW box removes the box again; on an EXISTING box the
 * content file was never touched (the failure is before the write), so nothing
 * to roll back. Existing entries and user-edited entries are never modified —
 * re-import is purely additive.
 */

import { readBucketFileForBridge, ownBucketSpec } from "../../addons/buckets";
import { listAddonEntries } from "../../addons/state";
import { addBox, getBox, deleteBox, saveBoxContent, getBoxContent } from "./index";
import type { VaultEntrySource, VaultEntryWithSource } from "./types";
import { createHash } from "node:crypto";

// =============================================================================
// Shapes
// =============================================================================

export interface ImportableBucket {
  owner: string;
  /** Addon display name, for the UI. */
  ownerName: string;
  bucket: string;
  kind: string;
  /** Bucket's declared display label. */
  label: string;
  itemCount: number;
  bytes: number;
  updatedAt: string;
}

export interface ImportRequest {
  owner: string;
  bucket: string;
  kind: string;
  target: { newBoxName: string } | { boxId: string };
}

export interface ImportResult {
  success: boolean;
  boxId?: string;
  added?: number;
  skipped?: number;
  error?: string;
}

/** Per-item serialised size cap (design §7): one giant item must not dominate
 * a box. */
const MAX_ITEM_BYTES = 256 * 1024;

/** Stable, collision-safe entry id derived from provenance (design §5/§6):
 *  bb-<sha256(owner|bucket|itemId)>-<n>. Hashing the provenance triple removes
 *  the delimiter ambiguity a raw concatenation has; the disambiguator n keeps
 *  duplicate item ids within one file from colliding. */
function importedEntryId(owner: string, bucket: string, itemId: string, n: number): string {
  const hash = createHash("sha256").update(`${owner}|${bucket}|${itemId}`).digest("hex");
  return `bb-${hash}-${n}`;
}

// =============================================================================
// Validation — main-process only, never renderer trust
// =============================================================================

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function validateRequest(req: unknown): req is ImportRequest {
  if (!req || typeof req !== "object") return false;
  const r = req as Partial<ImportRequest>;
  if (!isNonEmptyString(r.owner) || !isNonEmptyString(r.bucket) || !isNonEmptyString(r.kind)) {
    return false;
  }
  if (!r.target || typeof r.target !== "object") return false;
  const t = r.target as Record<string, unknown>;
  const hasNewBox = isNonEmptyString(t.newBoxName);
  const hasBoxId = isNonEmptyString(t.boxId);
  // Exactly one target form — both or neither is malformed.
  if (hasNewBox === hasBoxId) return false;
  return true;
}

/**
 * Validate the whole `items` array before any write (design §7): structure,
 * per-item size, and the total must fit one content file. Throws RangeError /
 * TypeError with a caller-presentable message; nothing has been written yet.
 */
function validateItems(items: Array<{ id: string; writtenAt: string; data: unknown }>): void {
  let total = 0;
  for (const item of items) {
    if (!isNonEmptyString(item.id)) {
      throw new TypeError("Bucket item has an invalid id");
    }
    if (typeof item.writtenAt !== "string" || Number.isNaN(Date.parse(item.writtenAt))) {
      throw new TypeError(`Bucket item "${item.id}" has an invalid writtenAt timestamp`);
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(item.data);
    } catch {
      throw new TypeError(`Bucket item "${item.id}" contains data that cannot be serialised`);
    }
    if (serialized === undefined) {
      throw new TypeError(`Bucket item "${item.id}" contains data that cannot be serialised`);
    }
    // Measure the representation the write will actually persist: a pretty-
    // printed VaultEntry with id and provenance metadata, not the compact
    // bucket item. Keeps "fails before any write" airtight at the boundary.
    const probe: VaultEntryWithSource = {
      id: importedEntryId("", "", item.id, 1),
      content: JSON.stringify(item.data, null, 2),
      createdAt: 0,
      updatedAt: 0,
      source: { via: "bridge", owner: "x".repeat(64), bucket: "x".repeat(64), kind: "x".repeat(64), itemId: item.id },
    };
    const bytes = Buffer.byteLength(JSON.stringify(probe, null, 2), "utf8");
    if (bytes > MAX_ITEM_BYTES) {
      throw new RangeError(`Bucket item "${item.id}" exceeds the ${MAX_ITEM_BYTES}-byte per-item limit`);
    }
    total += bytes;
    if (total > 10 * 1024 * 1024) {
      throw new RangeError("Import exceeds the 10 MB per-content-file limit");
    }
  }
}

// =============================================================================
// Listing
// =============================================================================

/**
 * Every declared, currently-readable bucket an addon publishes, for the
 * VaultPage picker. Reads go through readBucketFileForBridge (design §10) —
 * the only route to bucket data, which validates owner/bucket/kind before any
 * filesystem access. A bucket whose file is unreadable is reported with zero
 * items rather than hidden: it exists, it is just not importable right now.
 */
export function listImportableBuckets(): ImportableBucket[] {
  const rows: ImportableBucket[] = [];

  for (const [ownerId, entry] of Object.entries(listAddonEntries())) {
    for (const spec of entry.buckets?.publishes ?? []) {
      const file = readBucketFileForBridge(ownerId, spec.id, spec.kind);
      rows.push({
        owner: ownerId,
        ownerName: entry.name ?? ownerId,
        bucket: spec.id,
        kind: spec.kind,
        label: spec.label,
        itemCount: file?.items.length ?? 0,
        bytes: file ? JSON.stringify(file).length : 0,
        updatedAt: file?.updatedAt ?? "",
      });
    }
  }

  return rows.sort((a, b) =>
    a.owner === b.owner ? a.bucket.localeCompare(b.bucket) : a.owner.localeCompare(b.owner),
  );
}

// =============================================================================
// Import
// =============================================================================

/**
 * Import a bucket's items into a Vault box. All-or-nothing; see the header.
 * `req` comes from the renderer and is re-validated here — never trusted.
 */
export function importBucketToVault(req: unknown): ImportResult {
  if (!validateRequest(req)) {
    return { success: false, error: "Malformed import request" };
  }

  // ---- Phase A: read + validate (no writes) --------------------------------

  // The pair must actually be declared in the owner's manifest — no free
  // path construction ever happens; kind comes from the declaration.
  const spec = ownBucketSpec(req.owner, req.bucket);
  if (!spec) {
    return { success: false, error: `Bucket "${req.bucket}" is not declared by addon "${req.owner}"` };
  }
  if (spec.kind !== req.kind) {
    return { success: false, error: `Bucket "${req.bucket}" is of kind "${spec.kind}", not "${req.kind}"` };
  }

  const file = readBucketFileForBridge(req.owner, req.bucket, req.kind);
  if (!file) {
    return { success: false, error: "The bucket file could not be read" };
  }

  try {
    validateItems(file.items);
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }

  // Resolve the target box.
  let boxId: string;
  let createdNewBox = false;

  if ("newBoxName" in req.target) {
    const created = addBox({
      name: req.target.newBoxName.trim(),
      sourceType: "manual",
      description: `Imported from addon bucket ${req.owner}/${req.bucket}`,
    });
    if (!created.success || !created.box) {
      return { success: false, error: created.error ?? "Could not create the target box" };
    }
    boxId = created.box.id;
    createdNewBox = true;
  } else {
    const existing = getBox(req.target.boxId);
    if (!existing) {
      return { success: false, error: "Target box not found" };
    }
    boxId = existing.id;
  }

  // ---- Phase B/C: additive merge, then one write ---------------------------

  // getBoxContent is the public wrapper around loadBoxContent (same
  // BoxContentResult, including the "unreadable" state the rollback below
  // keys off).
  const loaded = getBoxContent(boxId);
  if (loaded.state === "unreadable") {
    if (createdNewBox) removeBox(boxId);
    return { success: false, error: `The target box could not be read (${loaded.reason})` };
  }

  // Dedup key (design §5): owner + bucket + itemId, expressed in the entry id.
  // Existing entries are preserved untouched; a user-edited imported entry
  // survives re-import because its id is stable — it is skipped, not rewritten.
  const existingIds = new Set(loaded.entries.map((e) => e.id));
  const newEntries: VaultEntryWithSource[] = [];
  let skipped = 0;
  // Disambiguator (design §5/§6): duplicate item ids within one file get
  // n = 1, 2, ... — deterministic, so re-import of the same file yields the
  // same ids and the dedup below still skips them.
  const seenCounts = new Map<string, number>();

  for (const item of file.items) {
    const n = (seenCounts.get(item.id) ?? 0) + 1;
    seenCounts.set(item.id, n);
    const id = importedEntryId(req.owner, req.bucket, item.id, n);
    if (existingIds.has(id)) {
      skipped += 1;
      continue;
    }
    // validateItems guarantees writtenAt parses, so Date.parse cannot be NaN here.
    const createdAt = Date.parse(item.writtenAt);
    const source: VaultEntrySource = {
      via: "bridge",
      owner: req.owner,
      bucket: req.bucket,
      kind: req.kind,
      itemId: item.id,
    };
    newEntries.push({
      id,
      content: JSON.stringify(item.data, null, 2),
      createdAt,
      updatedAt: Date.now(),
      source,
    });
  }

  if (newEntries.length > 0) {
    const result = saveBoxContent(boxId, [...loaded.entries, ...newEntries]);
    if (!result.success) {
      // Phase C failed. On a new box, roll the box back out of the index; the
      // content file was never successfully written. On an existing box the
      // write was atomic — the old file is intact, nothing to undo.
      if (createdNewBox) removeBox(boxId);
      return { success: false, error: result.error ?? "Could not write the imported entries" };
    }
  }

  return { success: true, boxId, added: newEntries.length, skipped };
}

/** Best-effort index removal for rollback; failures are logged, not thrown. */
function removeBox(boxId: string): void {
  try {
    // deleteBox also removes the content file — correct here: a rolled-back
    // import must not leave an orphaned file behind.
    deleteBox(boxId);
  } catch (error) {
    console.warn("[Vault Bridge] Rollback could not remove the new box:", boxId, error);
  }
}

/** Read a box's content — re-exported for tests. */
export function bridgeBoxContent(boxId: string) {
  return getBoxContent(boxId);
}
