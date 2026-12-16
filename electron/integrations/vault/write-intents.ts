/**
 * Vault Write Intent — parsing and validation (write-server design rev 5, §3).
 *
 * Pure validation — no I/O, no Electron imports, so the module can be imported
 * directly in tests (WP1 acceptance). An intent is data, not action: nothing
 * here writes, reads or mutates anything. The proposal queue (proposals.ts)
 * and decide-time revalidation (WP4) consume parsed intents; agents never
 * construct one directly.
 *
 * Invariants enforced here:
 * - I2: an update intent carries the baseRevision it was computed against —
 *   set by the server at submission time, never by the agent (§3.3).
 * - §0.1: `delete`, `link` and `merge` are reserved kinds, not agent rights.
 *   They are rejected from agent context with a reason that points the right
 *   way, BEFORE the proposal queue is reached. No future contract extension
 *   grants the agent delete/link rights implicitly (D1/D3/D7/D8, D11).
 * - §3.5: unknown kinds are rejected explicitly — no coercing to `create`.
 */

import type { VaultWriteIntent } from "./types";

/**
 * Context carried with the submission (§3.5). Access is read access (D5);
 * it is re-checked at decide time (WP4) — this context only gates admission.
 */
export interface IntentContext {
  agentId: string;
  boxId: string;
  /** Result of the existing `canAgentAccessBox` check (index.ts:276). */
  canAgentAccessBox: boolean;
  /**
   * Server-supplied base revision for update intents. Optional only because
   * create intents do not need it; update intents require it.
   */
  baseRevision?: number;
}

export type IntentParseResult =
  | { ok: true; intent: VaultWriteIntent }
  | { ok: false; reason: string };

/** Kinds that exist in the contract space but are never agent intents (§3.2). */
const RESERVED_KINDS = ["delete", "link", "merge"] as const;

/**
 * Reserved-kind rejections (§0.1). Each reason says what the agent CAN do
 * instead — the WP3 requirement that a rejection point the right way, applied
 * already at the contract boundary.
 */
const RESERVED_REJECTIONS: Record<(typeof RESERVED_KINDS)[number], string> = {
  delete:
    "Sletting er en brukerhandling og kan ikke foreslås av en agent (D8). Les entryen på nytt og foreslå en update med det innholdet som skal stå, eller be brukeren slette entryen i Vault-UI.",
  link:
    "Vault-til-Vault-kobling er ikke støttet ennå (D11). Foreslå en update med innholdet du ønsker, eller vent på eget design for linking.",
  merge:
    "Sammenslåing er ikke en agent-operasjon fordi den inneholder sletting (D7/D8). Foreslå én update på den overlevende entryen med sammenslått innhold; brukeren sletter de absorberte entries som egen handling.",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reject(reason: string): IntentParseResult {
  return { ok: false, reason };
}

/**
 * Narrowing validators: return the narrowed value when valid, null otherwise.
 * This keeps TypeScript's flow analysis intact — no `as` casts needed.
 */
function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * Parse and validate a raw submission into a VaultWriteIntent.
 *
 * Order of checks (fail-fast, cheapest first):
 * 1. shape / kind presence
 * 2. reserved kinds (§0.1) — rejected with a reason pointing the right way
 * 3. unknown kinds — explicit rejection, no coercing to `create` (§3.5)
 * 4. access (read access, D5) — no intent without box access
 * 5. required fields per kind
 * 6. baseRevision: server-supplied only; an agent-provided value is rejected
 */
export function parseIntent(input: unknown, ctx: IntentContext): IntentParseResult {
  if (!isRecord(input)) return reject("Intent må være et objekt.");
  if (typeof input.kind !== "string" || input.kind.length === 0) {
    return reject("Manglende felt: kind.");
  }
  const kind = input.kind;

  // §0.1 — reserved kinds never reach the queue.
  if ((RESERVED_KINDS as readonly string[]).includes(kind)) {
    return reject(RESERVED_REJECTIONS[kind as (typeof RESERVED_KINDS)[number]]);
  }

  if (kind !== "create" && kind !== "update") {
    return reject(`Ukjent intent-kind: "${kind}". Tillatte kinds for agenter: create, update.`);
  }

  if (!ctx.canAgentAccessBox) {
    return reject("Agenten har ikke lesetilgang til boksen; ingen intent kan leveres (D5).");
  }

  // label: optional, but when present it must be a non-empty string.
  let label: string | undefined;
  if (input.label !== undefined) {
    const parsed = asNonEmptyString(input.label);
    if (parsed === null) {
      return reject("label må være en ikke-tom streng når den er oppgitt.");
    }
    label = parsed;
  }

  if (kind === "create") {
    const content = asNonEmptyString(input.content);
    if (content === null) {
      return reject("Manglende eller tomt felt: content.");
    }
    const intent: VaultWriteIntent = { kind: "create", boxId: ctx.boxId, content };
    if (label !== undefined) intent.label = label;
    return { ok: true, intent };
  }

  // kind === "update"
  const entryId = asNonEmptyString(input.entryId);
  if (entryId === null) {
    return reject("Manglende eller tomt felt: entryId.");
  }
  const content = asNonEmptyString(input.content);
  if (content === null) {
    return reject("Manglende eller tomt felt: content.");
  }

  if (
    typeof ctx.baseRevision !== "number" ||
    !Number.isInteger(ctx.baseRevision) ||
    ctx.baseRevision < 1
  ) {
    return reject("Manglende eller ugyldig baseRevision fra serveren ved innlevering (§3.3).");
  }
  // An agent-supplied baseRevision is never trusted — the server sets it (§3.3).
  if (
    "baseRevision" in input &&
    input.baseRevision !== undefined &&
    input.baseRevision !== ctx.baseRevision
  ) {
    return reject("baseRevision settes av serveren ved innlevering og kan ikke oppgis av agenten (§3.3).");
  }

  const intent: VaultWriteIntent = {
    kind: "update",
    boxId: ctx.boxId,
    entryId,
    content,
    baseRevision: ctx.baseRevision,
  };
  if (label !== undefined) intent.label = label;
  return { ok: true, intent };
}

/**
 * Human-readable description of an intent, for the approval UI and the
 * revision log (§3; WP5/WP6 consumers).
 */
export function describeIntent(intent: VaultWriteIntent): string {
  const label = intent.label ? ` «${intent.label}»` : "";
  if (intent.kind === "create") {
    return `Opprett ny entry${label} i boksen.`;
  }
  return `Oppdater entry «${intent.entryId}»${label} fra revisjon ${intent.baseRevision}.`;
}
