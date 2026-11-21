/**
 * Vault Proposal Queue (vault-proposal-workflow-design, WP1).
 *
 * Agent → proposal → user → Vault. A proposal is data, not action: nothing
 * here ever writes to a box. Writes happen only in Phase C (decide), through
 * the existing addEntry path in vault/index.ts — the same sealed, atomic
 * write the UI uses.
 *
 * Storage: userData/vault-proposals.json, same JSON pattern as vault.json,
 * atomically written. Records that do not match the schema are discarded at
 * read — a half-read record must never be the reason something is written.
 *
 * Limits (design §2):
 *   - 14 days pending TTL; rejected-memory ages out after 30 days
 *   - 20 pending proposals per agent; 256 KB per proposal
 *   - 1 MB total for the file: full queue refuses new proposals with an
 *     explicit error — never silent discard of pending proposals.
 *   - "No" is remembered on agentId + boxId + content hash: the host does
 *     not propose the same thing again.
 */

import { app } from "electron";
import fs from "fs";
import path from "path";
import { createHash } from "node:crypto";
import { writeFileAtomic } from "../../utils/atomicWrite";
import { getBox, getBoxContent, addEntry, saveBoxContent } from "./index";
import type { VaultEntryWithSource } from "./types";

// =============================================================================
// Constants (design §2)
// =============================================================================

const PENDING_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const REJECTION_MEMORY_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_PENDING_PER_AGENT = 20;
const MAX_PROPOSAL_BYTES = 256 * 1024;
const MAX_FILE_BYTES = 1024 * 1024;

// =============================================================================
// Data model (design §3)
// =============================================================================

export interface VaultProposal {
  id: string; // "prop-<ms>-<rand>"
  agentId: string;
  /** Snapshot name for display; the agent may be gone by decide time. */
  agentName?: string;
  boxId: string;
  label?: string;
  /** Finished text — never raw data/structure. */
  content: string;
  rationale?: string;
  createdAt: string; // ISO
  expiresAt: string; // ISO — createdAt + 14 days
  status: "pending" | "approved" | "rejected";
  decidedAt?: string; // ISO
}

interface ProposalFile {
  schemaVersion: 1;
  proposals: VaultProposal[];
}

export type ProposeResult =
  | { success: true; status: "proposed" | "already-proposed"; proposal: VaultProposal }
  | { success: false; error: string };

export type DecideResult =
  | { success: true; status: "approved"; entryId?: string }
  | { success: true; status: "rejected" }
  | { success: false; error: string };

// =============================================================================
// Persistence
// =============================================================================

const proposalsPath = path.join(app.getPath("userData"), "vault-proposals.json");

/**
 * Set when the file exists but could not be read as a proposal file, and
 * cleared on every successful load. While set, writes refuse — same guard as
 * vault.json: read degrades, writes refuse, nothing is destroyed.
 */
let proposalsUnreadable: string | null = null;

export function proposalsError(): string | null {
  return proposalsUnreadable;
}

/** Parse and schema-filter one record; unknown shapes are discarded. */
function parseProposal(raw: unknown): VaultProposal | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Partial<VaultProposal>;
  if (typeof p.id !== "string" || p.id.length === 0) return null;
  if (typeof p.agentId !== "string" || p.agentId.length === 0) return null;
  if (typeof p.boxId !== "string" || p.boxId.length === 0) return null;
  if (typeof p.content !== "string") return null;
  if (typeof p.createdAt !== "string" || Number.isNaN(Date.parse(p.createdAt))) return null;
  if (typeof p.expiresAt !== "string" || Number.isNaN(Date.parse(p.expiresAt))) return null;
  if (p.status !== "pending" && p.status !== "approved" && p.status !== "rejected") return null;
  if (p.agentName !== undefined && typeof p.agentName !== "string") return null;
  if (p.label !== undefined && (typeof p.label !== "string" || p.label.length === 0)) return null;
  if (p.rationale !== undefined && (typeof p.rationale !== "string" || p.rationale.length === 0))
    return null;
  if (p.decidedAt !== undefined && (typeof p.decidedAt !== "string" || Number.isNaN(Date.parse(p.decidedAt))))
    return null;
  return {
    id: p.id,
    agentId: p.agentId,
    agentName: p.agentName,
    boxId: p.boxId,
    label: p.label,
    content: p.content,
    rationale: p.rationale,
    createdAt: p.createdAt,
    expiresAt: p.expiresAt,
    status: p.status,
    decidedAt: p.decidedAt,
  };
}

/** Load the proposal file. Absent is legitimately empty; unreadable degrades to empty with the guard set. */
function loadProposals(): ProposalFile {
  try {
    if (!fs.existsSync(proposalsPath)) {
      proposalsUnreadable = null;
      return { schemaVersion: 1, proposals: [] };
    }
    const parsed = JSON.parse(fs.readFileSync(proposalsPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("vault-proposals.json is not a proposal file object");
    }
    if (!Array.isArray(parsed.proposals)) {
      throw new Error("vault-proposals.json has no proposal list");
    }
    proposalsUnreadable = null;
    // Unknown fields and non-matching records are discarded at read (design §3).
    const proposals = parsed.proposals
      .map(parseProposal)
      .filter((p: VaultProposal | null): p is VaultProposal => p !== null);
    return { schemaVersion: 1, proposals };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    proposalsUnreadable = msg;
    console.error("[Vault Proposals] file is present but unreadable:", msg);
    return { schemaVersion: 1, proposals: [] };
  }
}

/** Save the proposal file; refuses while the on-disk file is unreadable. */
function saveProposals(file: ProposalFile): { success: boolean; error?: string } {
  if (proposalsUnreadable) {
    return {
      success: false,
      error:
        `The proposal file could not be read (${proposalsUnreadable}), so it will not be ` +
        `overwritten. Existing proposals are still on disk.`,
    };
  }
  try {
    writeFileAtomic(proposalsPath, JSON.stringify(file, null, 2));
    return { success: true };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("[Vault Proposals] Failed to save:", msg);
    return { success: false, error: msg };
  }
}

// =============================================================================
// Dedup & rejection memory (design §2 #6, #7)
// =============================================================================

/** Normalised content key: trimmed content + trimmed label, hashed. */
function contentKey(content: string, label?: string): string {
  return createHash("sha256")
    .update(`${(label ?? "").trim().toLowerCase()}\n${content.trim()}`)
    .digest("hex");
}

/** Rejection memory key: agentId + boxId + content hash (design §2 #7). */
function rejectionKey(agentId: string, boxId: string, content: string, label?: string): string {
  return `${agentId}|${boxId}|${contentKey(content, label)}`;
}

/** Rejected proposals younger than 30 days, keyed for the rejection memory. */
function activeRejections(proposals: VaultProposal[], now: number): Set<string> {
  const keys = new Set<string>();
  for (const p of proposals) {
    if (p.status !== "rejected") continue;
    const decided = p.decidedAt ? Date.parse(p.decidedAt) : Date.parse(p.createdAt);
    if (Number.isNaN(decided) || now - decided > REJECTION_MEMORY_MS) continue;
    keys.add(rejectionKey(p.agentId, p.boxId, p.content, p.label));
  }
  return keys;
}

// =============================================================================
// Phase A+B — propose (validate, then store pending; never touches a box)
// =============================================================================

/**
 * Propose an entry for an existing box. Runs FASE A (validation, no writes)
 * then FASE B (store pending). The agent must have read access to the box
 * (checked by the caller in vault-tools via canAgentAccessBox) — this layer
 * re-checks everything that concerns the box itself.
 */
export function proposeEntry(input: {
  agentId: string;
  agentName?: string;
  boxId: string;
  content: string;
  label?: string;
  rationale?: string;
}): ProposeResult {
  const now = Date.now();

  if (typeof input.agentId !== "string" || input.agentId.length === 0) {
    return { success: false, error: "Missing agentId" };
  }
  if (typeof input.content !== "string" || input.content.trim().length === 0) {
    return { success: false, error: "Proposal content cannot be empty" };
  }
  if (input.label !== undefined && typeof input.label !== "string") {
    return { success: false, error: "Label must be a string" };
  }
  if (input.rationale !== undefined && typeof input.rationale !== "string") {
    return { success: false, error: "Rationale must be a string" };
  }

  // Size cap before anything else touches the file: a giant proposal must not
  // even be read into the queue.
  const probe = JSON.stringify(
    { content: input.content, label: input.label, rationale: input.rationale },
    null,
    2,
  );
  if (Buffer.byteLength(probe, "utf8") > MAX_PROPOSAL_BYTES) {
    return { success: false, error: `Proposal exceeds the ${MAX_PROPOSAL_BYTES}-byte limit` };
  }

  const file = loadProposals();
  if (proposalsUnreadable) {
    return {
      success: false,
      error: `The proposal store could not be read (${proposalsUnreadable}); new proposals are refused until it is recovered.`,
    };
  }

  // Design §2 #13: total limit — full queue refuses explicitly, never silently
  // discards pending proposals to make room.
  const fileBytes = Buffer.byteLength(JSON.stringify(file, null, 2), "utf8");
  if (fileBytes + Buffer.byteLength(probe, "utf8") > MAX_FILE_BYTES) {
    return {
      success: false,
      error: "proposal storage full — resolve existing proposals",
    };
  }

  // Design §2 #2: proposals target an EXISTING box only.
  const box = getBox(input.boxId);
  if (!box) {
    return { success: false, error: "Box not found" };
  }

  // Design §2 #3 / §4 FASE A: the box must be readable — an agent should never
  // act on a box it cannot see the content of.
  const loaded = getBoxContent(input.boxId);
  if (loaded.state === "unreadable") {
    return { success: false, error: `The box could not be read (${loaded.reason})` };
  }

  // Dedup (design §2 #6): against the box's entries and against the agent's
  // own pending proposals.
  const norm = (s: string) => s.trim().toLowerCase();
  const contentNorm = input.content.trim();
  const labelNorm = input.label ? norm(input.label) : undefined;
  const dupInBox = loaded.entries.some(
    (e) => e.content.trim() === contentNorm && (e.label ? norm(e.label) : undefined) === labelNorm,
  );
  if (dupInBox) {
    return { success: false, error: "An entry with this content already exists in the box" };
  }

  const pending = file.proposals.filter((p) => p.status === "pending" && now < Date.parse(p.expiresAt));
  const dupPending = pending.some(
    (p) =>
      p.agentId === input.agentId &&
      p.boxId === input.boxId &&
      p.content.trim() === contentNorm &&
      (p.label ? norm(p.label) : undefined) === labelNorm,
  );
  if (dupPending) {
    // Identical pending from the same agent is "already proposed", not a new item.
    const existing = pending.find(
      (p) =>
        p.agentId === input.agentId &&
        p.boxId === input.boxId &&
        p.content.trim() === contentNorm &&
        (p.label ? norm(p.label) : undefined) === labelNorm,
    )!;
    return { success: true, status: "already-proposed", proposal: existing };
  }

  // Rejection memory (design §2 #7): the host does not re-propose a remembered "no".
  const rejections = activeRejections(file.proposals, now);
  if (rejections.has(rejectionKey(input.agentId, input.boxId, input.content, input.label))) {
    return {
      success: false,
      error: "This proposal was previously rejected for this box; the user's decision is remembered.",
    };
  }

  // Quota (design §2 #10): 20 pending per agent.
  const agentPending = pending.filter((p) => p.agentId === input.agentId);
  if (agentPending.length >= MAX_PENDING_PER_AGENT) {
    return {
      success: false,
      error: `Pending proposal quota reached (${MAX_PENDING_PER_AGENT} for this agent)`,
    };
  }

  // ---- FASE B: store pending. No box is touched. ---------------------------
  const createdAt = new Date(now).toISOString();
  const proposal: VaultProposal = {
    id: `prop-${now}-${Math.random().toString(36).slice(2, 8)}`,
    agentId: input.agentId,
    agentName: input.agentName,
    boxId: input.boxId,
    label: input.label?.trim() || undefined,
    content: input.content.trim(),
    rationale: input.rationale?.trim() || undefined,
    createdAt,
    expiresAt: new Date(now + PENDING_TTL_MS).toISOString(),
    status: "pending",
  };

  const result = saveProposals({ schemaVersion: 1, proposals: [...file.proposals, proposal] });
  if (!result.success) {
    return { success: false, error: result.error ?? "Could not store the proposal" };
  }
  return { success: true, status: "proposed", proposal };
}

// =============================================================================
// Listing
// =============================================================================

/** All proposals, expired pending filtered out (TTL, design §2 #8). */
export function listProposals(): VaultProposal[] {
  const now = Date.now();
  const file = loadProposals();
  return file.proposals.filter((p) => p.status !== "pending" || now < Date.parse(p.expiresAt));
}

/** Pending proposals only — the agent-facing view. */
export function listPendingProposals(agentId?: string): VaultProposal[] {
  const now = Date.now();
  return listProposals().filter(
    (p) => p.status === "pending" && (!agentId || p.agentId === agentId),
  );
}

// =============================================================================
// Phase C — decide (the only path from proposal to box write)
// =============================================================================

/**
 * Decide a proposal. Approved → the existing addEntry path in vault/index.ts
 * (atomic, sealed; the entry gets source.via = "proposal"). On a write error
 * the proposal stays pending so the user can retry. Rejected → rejected +
 * rejection memory. Renderer-user-only by policy (design §5) — enforced at
 * the IPC layer, not here.
 */
export function decideProposal(
  proposalId: string,
  decision: "approve" | "reject",
): DecideResult {
  if (typeof proposalId !== "string" || proposalId.length === 0) {
    return { success: false, error: "Missing proposalId" };
  }
  if (decision !== "approve" && decision !== "reject") {
    return { success: false, error: "Decision must be 'approve' or 'reject'" };
  }

  const file = loadProposals();
  if (proposalsUnreadable) {
    return {
      success: false,
      error: `The proposal store could not be read (${proposalsUnreadable}); decisions are refused until it is recovered.`,
    };
  }

  const index = file.proposals.findIndex((p) => p.id === proposalId);
  if (index === -1) {
    return { success: false, error: "Proposal not found" };
  }
  const proposal = file.proposals[index];
  const now = Date.now();

  // TTL: an expired pending proposal is no longer decidable.
  if (proposal.status === "pending" && now >= Date.parse(proposal.expiresAt)) {
    return { success: false, error: "This proposal has expired" };
  }
  if (proposal.status !== "pending") {
    return { success: false, error: `Proposal is already ${proposal.status}` };
  }

  if (decision === "reject") {
    const updated: VaultProposal = {
      ...proposal,
      status: "rejected",
      decidedAt: new Date(now).toISOString(),
    };
    const next = [...file.proposals];
    next[index] = updated;
    const result = saveProposals({ schemaVersion: 1, proposals: next });
    if (!result.success) return { success: false, error: result.error ?? "Could not save the decision" };
    return { success: true, status: "rejected" };
  }

  // ---- Approve: through the same write path the UI uses --------------------
  // Re-approval guard: a previous approve can have written the entry and then
  // failed on the status update, leaving the proposal pending on disk with the
  // content already in the box. Writing again would duplicate the entry, so an
  // identical entry completes the approval instead of calling addEntry again.
  // Same comparison as proposeEntry's dupInBox, so both paths agree on what
  // "identical" means. An unreadable box is never written to and never assumed
  // empty — same rule as proposeEntry; the proposal stays pending for retry.
  const current = getBoxContent(proposal.boxId);
  if (current.state === "unreadable") {
    return { success: false, error: `The box could not be read (${current.reason})` };
  }
  const labelNorm = proposal.label ? proposal.label.trim().toLowerCase() : undefined;
  const alreadyWritten = current.entries.find(
    (e) =>
      e.content.trim() === proposal.content.trim() &&
      (e.label ? e.label.trim().toLowerCase() : undefined) === labelNorm,
  );
  if (alreadyWritten) {
    const updated: VaultProposal = {
      ...proposal,
      status: "approved",
      decidedAt: new Date(now).toISOString(),
    };
    const next = [...file.proposals];
    next[index] = updated;
    const save = saveProposals({ schemaVersion: 1, proposals: next });
    if (!save.success) {
      return {
        success: false,
        error: `Entry already exists in the box, but the proposal status could not be updated: ${save.error}`,
      };
    }
    return { success: true, status: "approved", entryId: alreadyWritten.id };
  }

  const add = addEntry(proposal.boxId, {
    content: proposal.content,
    label: proposal.label,
  });
  if (!add.success) {
    // Write failed: the proposal stays pending so the user can retry (design §4).
    return { success: false, error: add.error ?? "Could not add the entry" };
  }

  // Provenance: mark the new entry as proposal-sourced. Best-effort — the
  // entry is already written and must not be rolled back if the metadata
  // update fails; the proposal record itself carries the same ids.
  if (add.entry) {
    attachProposalSource(proposal.boxId, add.entry.id, proposal.id, proposal.agentId);
  }

  const updated: VaultProposal = {
    ...proposal,
    status: "approved",
    decidedAt: new Date(now).toISOString(),
  };
  const next = [...file.proposals];
  next[index] = updated;
  const save = saveProposals({ schemaVersion: 1, proposals: next });
  if (!save.success) {
    // The entry was written; the status update failed. Report it — the entry
    // exists and the proposal will show as pending until the file recovers.
    console.error("[Vault Proposals] Entry written but status update failed:", save.error);
    return { success: false, error: `Entry written, but the proposal status could not be updated: ${save.error}` };
  }
  return { success: true, status: "approved", entryId: add.entry?.id };
}

/**
 * Attach proposal provenance to a freshly written entry. Exported for the
 * decide path's callers/tests; addEntry does not take a source parameter, so
 * the provenance is written in a second, additive update through the same
 * sealed path.
 */
export function attachProposalSource(boxId: string, entryId: string, proposalId: string, agentId: string): boolean {
  const loaded = getBoxContent(boxId);
  if (loaded.state !== "ok") return false;
  const index = loaded.entries.findIndex((e) => e.id === entryId);
  if (index === -1) return false;
  const entries = [...loaded.entries];
  entries[index] = { ...entries[index], source: { via: "proposal", agentId, proposalId } };
  return saveBoxContent(boxId, entries).success;
}
