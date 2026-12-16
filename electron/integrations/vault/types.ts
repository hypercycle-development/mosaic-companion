/**
 * Vault Types
 *
 * The Vault is MosAIc's structured data storage layer.
 * Users put data into named "boxes" inside the vault.
 * Each AI agent's config specifies which boxes it can access.
 */

// =============================================================================
// Box Source Types
// =============================================================================

/**
 * How data gets into a box.
 * - "manual"    → User manually added content
 * - "import"    → One-time bulk import (e.g. import all emails)
 * - "connector" → Ongoing input (e.g. IMAP polling)
 */
export type BoxSourceType = "manual" | "import" | "connector";

// =============================================================================
// Vault Box
// =============================================================================

/** A named container for user data inside the Vault */
export interface VaultBox {
  /** Unique identifier (e.g. "box-1740528000000") */
  id: string;
  /** Human-readable name (e.g. "Alice's Emails") */
  name: string;
  /** Optional description of what this box contains */
  description?: string;
  /** How data enters this box */
  sourceType: BoxSourceType;
  /** Unix timestamp — when the box was created */
  createdAt: number;
  /** Unix timestamp — last modification */
  updatedAt: number;
}

// =============================================================================
// Vault Config (persisted to disk)
// =============================================================================

/** The full vault configuration stored at ~/.config/mosaic-companion/vault.json */
export interface VaultConfig {
  boxes: VaultBox[];
}

// =============================================================================
// Box Content (persisted per-box to disk)
// =============================================================================

/** A single piece of text content inside a box */
export interface VaultEntry {
  /** Unique identifier (e.g. "entry-1740528000000") */
  id: string;
  /** Optional short label / title for this entry */
  label?: string;
  /** The actual text content */
  content: string;
  /** Unix timestamp — when the entry was created */
  createdAt: number;
  /** Unix timestamp — last modification */
  updatedAt: number;
}

/**
 * The content file for a single box.
 * Stored at ~/.config/mosaic-companion/vault-content/<boxId>.json
 */
export interface BoxContent {
  boxId: string;
  entries: VaultEntryWithSource[];
}

/**
 * The result of reading a box's content.
 *
 * A discriminated union rather than `VaultEntry[]`, because the two cases it
 * separates were previously indistinguishable and the collapse was
 * destructive: a box whose file is absent is legitimately empty and safe to
 * write to, while a box whose file is present but unreadable must never be
 * written to. Reading both as `[]` presented the second as an empty, editable
 * box, and the next save overwrote the user's data with the empty array.
 *
 * The union shape is deliberate. A nullable array would let a caller write
 * `?? []` and keep type-checking while reintroducing exactly that bug — which
 * is what `VaultPage.tsx` did.
 */
export type BoxContentResult =
  | {
      state: "ok";
      entries: VaultEntryWithSource[];
      /**
       * Whether the file on disk was in encrypted form. Carried through rather
       * than collapsed, because upgrade-on-open has to be gated on it: a box
       * already encrypted must not be re-sealed on every open, and a machine
       * with no keychain available must not rewrite legacy boxes in plaintext
       * forever.
       */
      encrypted: boolean;
    }
  | { state: "unreadable"; reason: string };

// =============================================================================
// Vault Bucket Bridge — provenance types
// =============================================================================

/**
 * Where a vault entry came from.
 *
 * A discriminated union, not an optional field, so that "no source recorded"
 * and "source is the bridge" cannot be confused: `source` absent means the
 * entry predates the bridge or was typed by hand, and code must not guess.
 * `kind` is repeated from the source record so a reader can tell what a
 * bucket was when the entry was copied, independent of what the publisher's
 * manifest says now.
 */
export type VaultEntrySource =
  | {
      via: "bridge";
      owner: string;
      bucket: string;
      kind: string;
      /** The bucket item this entry was copied from — the re-import dedup key. */
      itemId: string;
      label?: string;
    }
  /**
   * Proposal-approved entry (vault-proposal-workflow-design, WP1): the user
   * approved an agent's proposal, and decideProposal wrote it through the
   * normal addEntry path. Carries the proposing agent and the proposal id so
   * the UI can show provenance and the queue can be traced.
   */
  | { via: "proposal"; agentId: string; proposalId: string }
  | { via: "manual" };

/**
 * A vault entry that records where it came from.
 *
 * Optional, not defaulted: `source?` on VaultEntry means old entries and
 * hand-typed entries simply lack the field, and `source?.via === "bridge"` is
 * the only way to recognise bridge-copied content.
 */
export interface VaultEntryWithSource extends VaultEntry {
  source?: VaultEntrySource;
}

// =============================================================================
// Vault Write-server — intent contract (vault-write-server-design rev 5, §3)
// =============================================================================

/**
 * The kinds an agent may propose (§3.1, D6). Nothing else.
 *
 * `delete`, `link` and `merge` exist in the contract space but are reserved
 * (§3.2): they are never agent rights, and `parseIntent` rejects them from
 * agent context with a reason that points the right way (§0.1).
 */
export type VaultWriteIntentKind = "create" | "update";

/** Base for intents that target an existing entry (§3.1). */
interface WriteIntentBase {
  boxId: string;
  /**
   * The entry's monotone revision counter as read by the server at submission.
   * Monotone per entry (not per box), starts at 1 on create (§3.3). Set by the
   * server — an agent-supplied value is rejected, otherwise an agent could
   * claim a revision it has never seen.
   */
  baseRevision: number;
}

/** What an agent may propose (D6). Nothing else. */
export type VaultWriteIntent =
  | { kind: "create"; boxId: string; label?: string; content: string }
  | ({ kind: "update"; entryId: string; label?: string; content: string } & WriteIntentBase);
