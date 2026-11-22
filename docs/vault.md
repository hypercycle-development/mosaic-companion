# Vault System — Technical Documentation

## Overview

The Vault is MosAIc's structured data storage system. It lets users organize information into **boxes** and control which AI agents can access each box. Agents can only read boxes they've been explicitly granted access to — this is enforced at runtime in the main process.

Agents cannot write. They can only **propose** a new entry into a box they can already read; the proposal waits in a queue until the user accepts or rejects it. Nothing an agent produces reaches a box without an explicit user decision.

```
User → creates Boxes → adds Entries → assigns Agent Access
Agent → requests data → access checked → allowed or denied
Agent → proposes entry → queued → user accepts (write) or rejects
```

---

## Architecture

### Data Flow

```
┌─────────────┐     IPC      ┌──────────────┐     fs      ┌───────────────────┐
│  Renderer    │ ──────────→  │  Main Process │ ─────────→  │  Disk (~/.config)  │
│  (VaultPage) │              │  (IPC + Vault)│             │  vault.json        │
│  (ChatView)  │ ←────────── │  (ToolModule) │ ←───────── │  vault-content/    │
└─────────────┘              └──────────────┘             └───────────────────┘
```

### File Structure

```
~/.config/mosaic-companion/
├── vault.json                     # Box metadata (names, descriptions, timestamps)
├── vault-proposals.json           # Proposal queue (pending / approved / rejected)
├── vault-content/
│   ├── box-1740528000000.json     # Entries for box 1
│   ├── box-1740529000000.json     # Entries for box 2
│   └── ...
└── ai-agents.json                 # Agent configs (includes boxAccess[])
```

**Design decision:** Box metadata and content are stored separately. `vault.json` stays lean (just box names/IDs), while content files can grow large independently. Deleting a box also deletes its content file.

---

## Core Concepts

### Box

A named container for related data entries.

| Field         | Type                                      | Description                                   |
| ------------- | ----------------------------------------- | --------------------------------------------- |
| `id`          | string                                    | Unique identifier (e.g., `box-1740528000000`) |
| `name`        | string                                    | Human-readable name (must be unique)          |
| `description` | string?                                   | Optional description                          |
| `sourceType`  | `"manual"` \| `"import"` \| `"connector"` | How data enters this box                      |
| `createdAt`   | number                                    | Unix timestamp                                |
| `updatedAt`   | number                                    | Unix timestamp                                |

### Entry

A single piece of text content inside a box.

| Field       | Type    | Description                                     |
| ----------- | ------- | ----------------------------------------------- |
| `id`        | string  | Unique identifier (e.g., `entry-1740528000000`) |
| `label`     | string? | Optional short label/title                      |
| `content`   | string  | The actual text content                         |
| `createdAt` | number  | Unix timestamp                                  |
| `updatedAt` | number  | Unix timestamp                                  |
| `source`    | object? | Provenance for non-manual entries. Imported: `{ via: "bridge", owner, bucket, kind, itemId }`. Accepted from an agent: `{ via: "proposal", agentId, proposalId }`. Absent on user-created entries. |

### Agent Access

Each AI agent has an optional `boxAccess: string[]` field in its config (`ai-agents.json`). This is an array of box IDs that the agent is permitted to read. If the array is empty or missing, the agent has no vault access.

---

## API Reference

### User-Facing API (Preload Bridge)

These are called from the renderer process via `window.electronAPI.vault.*`. No access control — the user owns all data.

#### Box Management

| Method                   | Args                                           | Returns                     | Description                   |
| ------------------------ | ---------------------------------------------- | --------------------------- | ----------------------------- |
| `getBoxes()`             | —                                              | `VaultBox[]`                | List all boxes                |
| `getBox(id)`             | box ID                                         | `VaultBox \| null`          | Get a single box              |
| `addBox(input)`          | `{ name, description?, sourceType? }`          | `{ success, box?, error? }` | Create a box                  |
| `updateBox(id, updates)` | box ID, `{ name?, description?, sourceType? }` | `{ success, box?, error? }` | Update a box                  |
| `deleteBox(id)`          | box ID                                         | `{ success, error? }`       | Delete box + content file     |
| `getAgentBoxes(agentId)` | agent ID                                       | `VaultBox[]`                | Get boxes an agent can access |

#### Content Management

| Method                                 | Args                                     | Returns                       | Description              |
| -------------------------------------- | ---------------------------------------- | ----------------------------- | ------------------------ |
| `getBoxContent(boxId)`                 | box ID                                   | `BoxContentResult`            | Load a box: its entries, or why it is unreadable |
| `addEntry(boxId, input)`               | box ID, `{ content, label? }`            | `{ success, entry?, error? }` | Add an entry             |
| `updateEntry(boxId, entryId, updates)` | box ID, entry ID, `{ content?, label? }` | `{ success, entry?, error? }` | Update an entry          |
| `deleteEntry(boxId, entryId)`          | box ID, entry ID                         | `{ success, error? }`         | Delete an entry          |

`BoxContentResult` — `{ state: "ok", entries: VaultEntryWithSource[] } | { state: "unreadable", reason: string }`. An unreadable box is never collapsed into an empty one: "no entries" and "could not be read" are different facts, and callers must be able to tell them apart.

#### Proposal Queue (Agent → User)

Two renderer methods back the Proposals panel in VaultPage. Both are user-only channels (`isTrustedMainRenderer`) — they are never exposed to addons or to agents, so an agent can never accept its own proposal.

| Method                             | Args                                    | Returns                | Description                                                        |
| ---------------------------------- | --------------------------------------- | ---------------------- | ------------------------------------------------------------------ |
| `listProposals(status?)`           | `"pending" \| "approved" \| "rejected"` | `VaultProposal[]`      | Proposals in the queue; expired pending ones are filtered out      |
| `decideProposal(proposalId, what)` | proposal ID, `"approve" \| "reject"`    | `DecideProposalResult` | Approve → writes the entry; reject → records the rejection         |

`DecideProposalResult` — `{ success, entry?, error? }`. On approval the entry is created through the normal `addEntry` path, so it is atomic and sealed like any other entry, and it carries `source: { via: "proposal", agentId, proposalId }`. If that write fails the error is reported and the proposal **stays pending**, so the user can retry.

#### Bucket Bridge (Addon → Vault)

Two renderer methods back the "Import from Addon" panel (`window.electronAPI.vault.*`). Both run in the main process; the renderer's request is re-validated there and never trusted.

| Method                    | Args                        | Returns              | Description                                                  |
| ------------------------- | --------------------------- | -------------------- | ------------------------------------------------------------ |
| `listImportableBuckets()` | —                           | `ImportableBucket[]` | Every declared, currently-readable bucket an addon publishes |
| `importBucket(request)`   | `ImportRequest` (see below) | `ImportResult`       | One-way, all-or-nothing import into a Vault box              |

`ImportableBucket` — `{ owner, ownerName, bucket, kind, label, itemCount, bytes, updatedAt }`. A bucket whose file is unreadable is listed with `itemCount: 0` rather than hidden: it exists, it is just not importable right now.

`ImportRequest` — `{ owner, bucket, kind, target }` where `target` is exactly one of `{ newBoxName }` (create a box) or `{ boxId }` (append to an existing box). Both or neither is malformed and rejected.

`ImportResult` — `{ success, boxId?, added?, skipped?, error? }`.

### Agent-Facing API (ToolModule)

These are exposed through the Tool Registry as `vault:list_boxes`, `vault:read_box` and `vault:propose_entry`. Access control is enforced via `ExecutionContext.agentId`. Only the first two return data; `propose_entry` never writes — it queues a suggestion for the user.

#### `vault:list_boxes`

Lists boxes the calling agent has access to.

- **Input:** `{}` (no args)
- **Context required:** `{ agentId: string }`
- **Returns:** Array of `{ id, name, description, sourceType }` — only boxes in the agent's `boxAccess[]`
- **Without context:** Returns `{ success: false, error: "No agent context — access denied" }`

#### `vault:read_box`

Reads all entries from a box.

- **Input:** `{ boxId: string }`
- **Context required:** `{ agentId: string }`
- **Returns:** Array of `{ id, label, content, createdAt }` — only if agent has access
- **Without access:** Returns `{ success: false, error: "Access denied — you do not have access to this box" }`. A box that cannot be read returns `{ success: false, error: "This box could not be read (<reason>). Its contents are not available." }` — it is never reported as empty.

#### `vault:propose_entry`

Queues a proposed entry for the user to accept or reject. This is the only agent-exposed call that can change what a box eventually contains, and it cannot write: the box is untouched until a user decides.

- **Input:** `{ boxId: string, content: string, label?: string, rationale?: string }`
- **Context required:** `{ agentId: string }`
- **Returns:** `{ success: false, error: "Access denied" }` if `canAgentAccessBox` fails; otherwise a confirmation naming the proposal ID and the box
- **Rejections:** box missing or `unreadable`; duplicate of an existing entry or of the agent's own pending proposal; quota, per-proposal size or total queue size exceeded; previously rejected by the user for the same content
- **Requires:** existing box — a proposal can never create, delete, rename or re-permission a box

---

## Bucket Bridge (Addon → Vault Import)

One-way import of addon bucket items into Vault boxes, user-initiated from VaultPage ("Import from Addon"). Implemented in `electron/integrations/vault/bucket-bridge.ts` per `docs/vault-bucket-bridge-design.md`. Addons never gain Vault access and agents never gain bucket access — the only data route between the two is this user-triggered import.

### Data Route

Bucket files are read exclusively through `readBucketFileForBridge(owner, bucket, kind)` (`electron/addons/buckets.ts`), which validates the owner/bucket/kind triple against the addon's manifest before any filesystem access. No free path construction ever happens; `kind` always comes from the declaration, and an import whose `kind` does not match the declaration is rejected.

### Entry Identity & Dedup

Imported entries get stable, collision-safe IDs derived from provenance:

```
bb-<sha256(owner|bucket|itemId)>-<n>
```

- Hashing the provenance triple removes the delimiter ambiguity a raw concatenation would have.
- The disambiguator `n` (1, 2, …) keeps duplicate item IDs within one file from colliding; it is deterministic, so re-importing the same file yields the same IDs.
- Dedup key = owner + bucket + itemId, expressed in the entry ID. Re-import is purely additive: existing entries are skipped (reported as `skipped`), never rewritten — a user-edited imported entry survives re-import because its ID is stable.

Each entry carries a `source` provenance object: `{ via: "bridge", owner, bucket, kind, itemId }`.

### Provenance & Legacy Entries

`source` is optional and additive. Entries that predate the bridge — and entries typed by hand in the VaultPage editor — carry no `source` field at all. The vault never writes `{ via: "manual" }`, even though the type declares that variant.

- **No retroactive backfill.** Existing entries are never assigned a `source` after the fact. A missing `source` means "provenance unknown" — it does not mean "imported", and it does not mean "manual".
- **Recognition is by discriminator.** `source?.via === "bridge"` is the only reliable test for an imported entry; `source?.via === "proposal"` for one accepted from an agent. Origin must never be inferred from content, labels or timing.
- **Re-import does not repair provenance.** It matches on the stable `bb-…` ID (which encodes owner + bucket + itemId) and skips existing entries. It never rewrites an entry, and never adds `source` to an entry that lacks one.
- **Readers must tolerate absence.** Any UI or query that filters on provenance has to treat `source === undefined` as its own case rather than defaulting it to a known origin.

### Size Limits (enforced before any write)

| Limit               | Value  | Behaviour                              |
| ------------------- | ------ | -------------------------------------- |
| Per-item serialised | 256 KB | Whole import rejected (`RangeError`)   |
| Per content file    | 10 MB  | Whole import rejected (`RangeError`)   |

Items are measured as the pretty-printed `VaultEntry` representation the write will actually persist (including provenance metadata), not the compact bucket item — keeping "fails before any write" airtight at the boundary. Items that cannot be serialised to JSON, have an invalid `id`, or an unparseable `writtenAt` also abort the import in the read/validate phase.

### Phases (All-or-Nothing)

```
A — read + validate      no writes; any failure aborts with nothing changed
B — resolve target       create box (newBoxName) or resolve existing boxId
C — write entries        via saveBoxContent (sealEntries → writeFileAtomic)
```

- Phase C writes through the existing `saveBoxContent` path, so imported boxes are encrypted from the first write and a failed write leaves the old file intact (atomic replace).
- Phase-C failure on a **new** box removes the box again (best-effort rollback via `deleteBox`, which also removes the orphaned content file).
- Phase-C failure on an **existing** box needs no rollback — the content file was never touched.
- A target box whose content is unreadable aborts the import; nothing is ever written over an unreadable box.

---

## Proposal Queue (Agent → User Write Gate)

Agents never write to the Vault. The one route from an agent's head into a box is a **proposal**, which is inert until the user accepts it. Implemented in `electron/integrations/vault/proposals.ts` per `docs/vault-proposal-workflow-design.md`.

### Storage

`userData/vault-proposals.json`, same JSON pattern as `vault.json` and atomically replaced on every write:

```ts
interface VaultProposal {
  id: string;              // "prop-<ms>-<rand>"
  agentId: string;
  agentName?: string;      // display only
  boxId: string;           // must already exist
  label?: string;
  content: string;         // finished text — never raw structure
  rationale?: string;      // why the agent proposes it
  createdAt: string;       // ISO
  expiresAt: string;       // ISO — createdAt + 14 days
  status: "pending" | "approved" | "rejected";
  decidedAt?: string;      // ISO
}
```

Stored as `{ schemaVersion: 1, proposals: VaultProposal[] }`. Unknown fields and records that fail the schema are **dropped on read** — same principle as addon grants: a half-read record must never be the reason something gets written.

### Limits (all enforced before any write)

| Limit                  | Value  | Behaviour                                                                 |
| ---------------------- | ------ | ------------------------------------------------------------------------- |
| Pending per agent      | 20     | New proposal refused with a quota error                                   |
| Per proposal           | 256 KB | New proposal refused with a size error                                    |
| Total `vault-proposals.json` | 1 MB | New proposal refused: "proposal storage full — resolve existing proposals" |
| Pending TTL            | 14 days | Expired pending proposals are filtered out and are no longer decidable    |
| Rejection memory       | 30 days | The host will not propose the same content to the same agent/box again    |

**A full queue is never silently pruned.** The queue rejects new proposals instead: the user decides or deletes what is there, so an agent can never clear its own backlog to make room — and an existing pending proposal is never discarded to admit a new one.

### Phases

```
A — validate    no writes; box exists and reads as "ok", quota, size, dedup
B — queue       append as pending (atomic write); agent is told "proposed"
C — decide      approve → addEntry path (atomic, sealed)   │   reject → rejected + memory
```

- **Phase A** refuses a proposal aimed at an `unreadable` box — an agent must never act on a box whose contents it cannot see, so the same gate applies as for `read_box`. An identical pending proposal from the same agent returns "already proposed" rather than a duplicate entry.
- **Phase C** approval reuses the ordinary `addEntry` path in `vault/index.ts`, so the entry is encrypted from the first write and a failed write leaves the box file intact. A failure here keeps the proposal pending.

### Provenance

Accepted entries carry `source: { via: "proposal", agentId, proposalId }`, so a box can always answer where an entry came from. `boxAccess` is never touched by a proposal, and a proposal can never change box metadata.

---

## Security Model

### Access Control Enforcement

```
Agent sends: <use_tool server="vault" tool="read_box">{"boxId":"box-123"}</use_tool>

Chatview.tsx
  → executeMCPAction(action, selectedAgent.id)        // agentId injected here
    → tools:execute("vault:read_box", args, { agentId })
      → ToolRegistry.executeTool(name, args, context)
        → VaultToolModule.readBox(args, context)
          → canAgentAccessBox(agentId, boxId)           // ENFORCEMENT GATE
            → reads ai-agents.json → checks boxAccess[]
              → ALLOW or DENY
```

### Key Security Properties

1. **Main process enforcement** — Access checks happen in the Electron main process (`canAgentAccessBox()`), not in the renderer. The renderer cannot bypass this.

2. **Agent identity is injected, not self-declared** — The `agentId` comes from `selectedAgent.id` in Chatview, not from the agent's own request. An agent cannot claim to be a different agent.

3. **Read-only for agents, propose-only writes** — Agents can `list_boxes`, `read_box` and `propose_entry`. They cannot create, modify, or delete boxes or entries. `propose_entry` writes nothing to the box; it queues a proposal the user must accept in VaultPage before an entry exists. Only the user UI holds write access.

4. **Agents cannot accept their own proposals** — `listProposals` and `decideProposal` are registered on the user-only channel and gated by `isTrustedMainRenderer`, the same gate that protects agent config. No tool, addon or renderer path can approve a proposal on the user's behalf, so the human decision cannot be routed around.

5. **Declarative access** — `boxAccess` is stored on the agent config, not on the box. This means:
   - A box doesn't know which agents can see it (agents know which boxes they can see)
   - Removing a box from `boxAccess[]` instantly revokes that agent's access
   - The VaultPage UI provides toggles for managing this

6. **Content isolation** — Each box stores its content in a separate file. Reading one box's content doesn't load other boxes into memory.

7. **A proposal cannot widen its own permissions** — Proposals target one existing box and carry text only. They cannot create or delete a box, touch `boxAccess[]`, rename anything, or modify box metadata; and a proposal aimed at an `unreadable` box is refused before it is queued.

### Known Limitations

- **Encryption at rest is conditional** — Since [#110](https://github.com/hypercycle-development/mosaic-companion/issues/110), box contents are sealed with the OS keychain (`safeStorage`) on write, and imported boxes are encrypted from the first write. Where the platform cannot encrypt, the write falls back to plaintext on that device — the Vault page states this caveat rather than claiming an unconditional guarantee.
- **No audit logging** — There's no log of which agent accessed which box and when. Future: add an access log.
- **No rate limiting** — An agent could call `read_box` in a tight loop. Not currently a concern since tool calls go through the LLM response cycle.
- **Timestamp-based IDs (technical debt, deferred)** — Box and entry IDs use `Date.now()` (`box-${now}` in the box index, `entry-${now}` in `electron/integrations/vault/index.ts`). Two entries created in the same millisecond could collide. Vault/buckets code review: recommend `crypto.randomUUID()` (or equivalent collision-safe generation) for new IDs; existing IDs are preserved as-is. The Bucket Bridge avoids this debt with its own namespaced, collision-safe entry IDs (see above).

---

## UI Components

### VaultPage (`src/components/VaultPage.tsx`)

The main management interface. Accessed via the Lock icon in the sidebar.

- **Box list** — Cards showing each box with metadata (source type, agent count, entry count)
- **Import from Addon** — Toggles the Bucket Bridge panel: lists importable addon buckets (item count, size, last updated), then imports into a new box (pre-filled name) or an existing box. Empty buckets show a clear "0 items" before confirm; a name collision surfaces the backend error.
- **Add box form** — Name, description, source type selector
- **Inline editing** — Click edit icon on a box to modify name/description
- **Expandable drawer** — Each box expands to show two tabs:
  - **Content tab** — Lists entries, add new entries form, delete on hover
  - **Agent Access tab** — Toggle switches for each configured agent
- **Proposals panel** — Pending agent proposals with agent name, target box, rationale and full proposed text; approve or reject per proposal. Approving writes the entry and the panel shows where it landed; rejecting keeps the text out of the box and stops the same agent re-proposing it. Only reachable by the user.

### Chat Integration (`src/components/Chatview.tsx`)

- **System prompt injection** — When an agent has box access, the system prompt includes a list of accessible boxes with names and IDs
- **Tool call rendering** — Tool calls (`<use_tool>`) render as collapsed chips with a wrench icon
- **Tool output rendering** — Tool outputs render as centered, neutral system rows (not user bubbles)

---

## Backend Modules

### `electron/integrations/vault/types.ts`

Type definitions: `BoxSourceType`, `VaultBox`, `VaultConfig`, `VaultEntry`, `VaultEntryWithSource`, `VaultEntrySource`, `BoxContent`, `BoxContentResult`.

### `electron/integrations/vault/index.ts`

Core CRUD operations and persistence:

- `loadVault()` / `saveVault()` — Read/write `vault.json`
- `getBoxes()`, `getBox()`, `addBox()`, `updateBox()`, `deleteBox()` — Box CRUD
- `getAgentBoxes()`, `canAgentAccessBox()` — Access control helpers
- `loadBoxContent()` / `saveBoxContent()` — Per-box content file I/O
- `getBoxContent()`, `addEntry()`, `updateEntry()`, `deleteEntry()` — Entry CRUD

### `electron/integrations/vault/proposals.ts`

The agent → user write gate (see the Proposal Queue section above):

- `VaultProposal` — proposal record type, exported alongside the store functions
- `loadProposals()` / `saveProposals()` — Module-internal, not exported: read/write `vault-proposals.json`; malformed records are dropped on read
- `proposalsError()` — Non-null when the store could not be read; `proposeEntry()` refuses new proposals until it recovers
- `listProposals()` — Full queue, with expired pending proposals filtered out
- `listPendingProposals(agentId?)` — Pending only; the agent-facing view, optionally narrowed to one agent
- `proposeEntry(input)` — Validates the box (exists, readable), applies size/quota/dedup/rejection-memory checks, then queues as pending; returns `status: "already-proposed"` for an identical pending item from the same agent
- `decideProposal(id, decision)` — Approve writes through `addEntry()`; reject records the decision and the rejection memory
- `attachProposalSource(boxId, entryId, proposalId, agentId)` — Stamps `source.via = "proposal"` provenance on the entry an approval wrote

### `electron/integrations/vault/bucket-bridge.ts`

One-way addon bucket → Vault import (see the Bucket Bridge section above):

- `listImportableBuckets()` — Declared, currently-readable buckets across all addons, for the VaultPage picker
- `importBucketToVault(req)` — Re-validates the renderer's request, then runs the all-or-nothing A/B/C import phases
- `importedEntryId()` — Provenance-hash entry IDs (`bb-<sha256>-<n>`)
- `validateItems()` — Pre-write structural and size validation (256 KB/item, 10 MB/file)

### `electron/integrations/tools/modules/vault-tools.ts`

Read-only-by-default ToolModule for AI agents. Implements `list_boxes` and `read_box` (return data) and `propose_entry` (queues a proposal, writes nothing) with access enforcement via `ExecutionContext`.

### `electron/integrations/tools/types.ts`

Defines `ExecutionContext` (`{ agentId?: string }`) — threaded through the entire tool execution pipeline.

---

## Validation Rules

| Rule                                        | Enforcement Location                            |
| ------------------------------------------- | ----------------------------------------------- |
| Box name is required                        | `addBox()` in `vault/index.ts`                  |
| Box names must be unique (case-insensitive) | `addBox()` in `vault/index.ts`                  |
| Entry content cannot be empty               | `addEntry()` in `vault/index.ts`                |
| Agent must have access to read a box        | `readBox()` in `vault-tools.ts`                 |
| Agent context is required for tool calls    | `listBoxes()` / `readBox()` in `vault-tools.ts` |
| Proposal target box must exist and be readable | `proposeEntry()` in `vault/proposals.ts`   |
| Proposal content cannot be empty; ≤ 256 KB   | `proposeEntry()` in `vault/proposals.ts`      |
| Max 20 pending proposals per agent          | `proposeEntry()` in `vault/proposals.ts`      |
| Proposal store ≤ 1 MB (refuse, never prune) | `proposeEntry()` in `vault/proposals.ts`      |
| Duplicate of existing entry or pending proposal is refused | `proposeEntry()` in `vault/proposals.ts` |
| Only the user can decide a proposal         | `decideProposal()` channel in `electron/main.ts` / preload |
| Deleting a box removes its content file     | `deleteBox()` in `vault/index.ts`               |
| Import request has exactly one target form  | `validateRequest()` in `vault/bucket-bridge.ts` |
| Import kind must match the manifest declaration | `importBucketToVault()` in `vault/bucket-bridge.ts` |
| Bucket item ≤ 256 KB, import ≤ 10 MB per file | `validateItems()` in `vault/bucket-bridge.ts`   |
| Re-import skips entries whose ID already exists | `importBucketToVault()` in `vault/bucket-bridge.ts` |
| Unreadable target box aborts the import     | `importBucketToVault()` in `vault/bucket-bridge.ts` |
