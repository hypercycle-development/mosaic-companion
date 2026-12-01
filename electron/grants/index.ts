/**
 * The grant layer: one file, one in-memory object, one decision function.
 *
 * This is the authority for `folder` and `file` targets and for nothing else.
 * Box access stays on the agent's record in `ai-agents.json`; bucket grants
 * stay on the reader's entry in `addon-state.json`. **One authority per target
 * type, not even transitionally** — the failure being avoided is two checks
 * disagreeing while the user is looking at whichever one is not enforced.
 *
 * ## Three properties this module exists to hold
 *
 * **The check and every mutation touch the same object.** `allows` reads the
 * same array that `addGrant` and `revokeGrant` splice, so a revoke is live on
 * the next call with no restart. The shape to avoid is a set of a holder's
 * authorisations built once when that holder starts and refreshed only when it
 * restarts: a revoke then reaches the file while the holder keeps going, and a
 * test suite that exercises the file stays green throughout. Do not introduce a
 * per-holder, per-session or per-activation copy in a module whose whole
 * purpose is revocation.
 *
 * **Nothing carries authority out of a check.** No handle, token, stream or
 * subscription. `allows` returns a decision about one operation and the caller
 * must ask again for the next one. A handle that outlives its check is a grant
 * that cannot be revoked.
 *
 * **Every refusal is `null`.** No grant, expired, over cap, denied, inert,
 * unknown holder, no such path: the same `null`, with the reason logged
 * main-side only. A distinct error for "it exists but you may not have it" is
 * an existence oracle. Settings still has to distinguish *inert* from *revoked*
 * for the user — that is a question about a grant it already knows about, not
 * about a request, so it does not go through this path.
 *
 * ## What this module does NOT do
 *
 * It never touches the filesystem on a request. Resolution, the boundary test,
 * the device test, the deny set and the witness check are the mediator's
 * (`notes/design/folder-mediator.md`); a grant existing is not a path being
 * safe, and a caller that consults this module alone has no containment.
 *
 * And it does not authenticate the holder. The `holder` in a check is whatever
 * the calling path supplies, and how strongly that is established differs by
 * caller: an add-on's identity is resolved main-process-side from the sender,
 * an agent's is supplied by the caller. **So a grant is a statement about what
 * will be served to a named holder, not a proof of who asked.** Anything built
 * on this needs to say which of the two it is relying on; main-side agent
 * identity is its own piece of work and is not here.
 */

import { app } from "electron";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { getErrorMessage } from "../utils";
import { writeFileAtomic } from "../utils/atomicWrite";
import type {
  AccessRequest,
  Grant,
  GrantDecision,
  GrantsFile,
  Holder,
  HolderType,
  PathTarget,
  Scope,
  TargetEntry,
  Verb,
  Witness,
} from "./types";

export * from "./types";

/**
 * Captured at module load, as every other store here does, so the test stub's
 * `userData` is in force before this module's body runs.
 *
 * Plain JSON, outside the secrets store, on purpose: losing the keychain must
 * not lose the policy. The cost is stated rather than hidden — a plain file is
 * editable by anything running as the user, so integrity, not secrecy, is what
 * this file needs and does not yet have.
 */
const grantsPath = path.join(app.getPath("userData"), "grants.json");

/** Named in the union, accepted here. See `HolderType`. */
const ACCEPTED_HOLDER_TYPES: ReadonlySet<HolderType> = new Set<HolderType>(["agent", "addon"]);

/**
 * The verbs a filesystem grant may carry **this release**. The other four are
 * in the type and go through this same path; widening this set is the whole
 * change when a caller asks for one, and no caller has.
 */
const GRANTABLE_PATH_VERBS: ReadonlySet<Verb> = new Set<Verb>(["read"]);

/** The live object. Every read and every mutation is against this one. */
let file: GrantsFile = emptyFile();

/**
 * False once we have found a `grants.json` we could not read *and* could not
 * set aside. While it is false every save is refused, because the alternative
 * is overwriting the only copy of the user's policy with a file derived from
 * having failed to read it.
 */
let savable = true;

type RevokedListener = (grant: Grant) => void;
const revokedListeners: RevokedListener[] = [];

function emptyFile(): GrantsFile {
  return { schemaVersion: 1, grants: [], targets: [] };
}

/**
 * Refusal reasons are logged here and returned to nobody. Every caller-visible
 * refusal is `null`.
 */
function logRefusal(reason: string): void {
  console.warn(`[grants] refused: ${reason}`);
}

// =============================================================================
// Load
// =============================================================================

/**
 * Set a file we could not trust aside instead of deleting or overwriting it.
 *
 * `rename` for a file that did not parse: we are not going to use any of it, so
 * move it out of the way and start clean. `copy` for a file that parsed but
 * held entries we dropped: we keep using the valid ones and will save over the
 * file, so the preserved copy is the only remaining record of what was dropped.
 *
 * A failure here is not cosmetic — it is the one condition that makes the store
 * unsavable, because after it we are the thing that would destroy the evidence.
 */
function setAside(mode: "rename" | "copy", why: string): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const aside = `${grantsPath}.${stamp}.set-aside`;
  try {
    if (mode === "rename") fs.renameSync(grantsPath, aside);
    else fs.copyFileSync(grantsPath, aside);
    console.error(`[grants] ${why}; original kept at ${aside}`);
  } catch (error) {
    savable = false;
    console.error(
      `[grants] ${why}, and it could not be set aside (${getErrorMessage(error)}). ` +
        `Refusing every save until this is resolved by hand, so the file is not overwritten.`,
    );
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readWitness(value: unknown): Witness | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.dev !== "number" || typeof value.ino !== "number") return null;
  return { dev: value.dev, ino: value.ino };
}

function readScope(value: unknown): Scope {
  if (!isPlainObject(value)) return {};
  const scope: Scope = {};
  if (typeof value.maxFileBytes === "number") scope.maxFileBytes = value.maxFileBytes;
  if (typeof value.maxBytes === "number") scope.maxBytes = value.maxBytes;
  if (Array.isArray(value.extensions)) {
    scope.extensions = value.extensions.filter((e): e is string => typeof e === "string");
  }
  if (typeof value.includeHidden === "boolean") scope.includeHidden = value.includeHidden;
  if (typeof value.from === "string") scope.from = value.from;
  if (typeof value.until === "string") scope.until = value.until;
  return scope;
}

/**
 * A stored record is only a record if every field a check depends on is there.
 * An entry missing its witness, its holder id or its verb is dropped rather
 * than defaulted: a default here would be an authorisation nobody granted.
 */
function readGrant(value: unknown): Grant | null {
  if (!isPlainObject(value)) return null;
  const { id, holder, verb, target, grantedAt } = value;
  if (typeof id !== "string" || !id) return null;
  if (typeof grantedAt !== "string" || !grantedAt) return null;
  if (!isPlainObject(holder) || typeof holder.id !== "string" || !holder.id) return null;
  if (typeof holder.type !== "string") return null;
  if (typeof verb !== "string") return null;
  if (!isPlainObject(target)) return null;
  if (target.type !== "folder" && target.type !== "file") return null;
  if (typeof target.path !== "string" || !path.isAbsolute(target.path)) return null;
  const witness = readWitness(target.witness);
  if (!witness) return null;
  return {
    id,
    holder: { type: holder.type as HolderType, id: holder.id },
    verb: verb as Verb,
    target: { type: target.type, path: target.path, witness },
    scope: readScope(value.scope),
    grantedAt,
  };
}

function readTargetEntry(value: unknown): TargetEntry | null {
  if (!isPlainObject(value)) return null;
  if (value.type !== "folder" && value.type !== "file") return null;
  if (typeof value.path !== "string" || !path.isAbsolute(value.path)) return null;
  const entry: TargetEntry = { type: value.type, path: value.path, scope: readScope(value.scope) };
  if (Array.isArray(value.allowNames)) {
    entry.allowNames = value.allowNames.filter((n): n is string => typeof n === "string");
  }
  return entry;
}

/**
 * Load the policy. **A file we cannot read is no grants, never all grants.**
 *
 * Returns the live object so that callers can read it; they must not mutate it.
 */
export function loadGrants(): GrantsFile {
  savable = true;
  file = emptyFile();

  let raw: string;
  try {
    if (!fs.existsSync(grantsPath)) return file;
    raw = fs.readFileSync(grantsPath, "utf8");
  } catch (error) {
    // Unreadable is not the same as malformed: there is nothing to set aside
    // because we may simply lack permission. Refuse to save over it.
    savable = false;
    console.error(
      `[grants] grants.json could not be read (${getErrorMessage(error)}). ` +
        `Treating it as no grants and refusing every save, so it is not overwritten.`,
    );
    return file;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    setAside("rename", `grants.json did not parse (${getErrorMessage(error)})`);
    return file;
  }

  if (!isPlainObject(parsed) || !Array.isArray(parsed.grants)) {
    setAside("rename", "grants.json has no grants array");
    return file;
  }

  const grants: Grant[] = [];
  let dropped = 0;
  for (const entry of parsed.grants) {
    const grant = readGrant(entry);
    if (grant) grants.push(grant);
    else dropped += 1;
  }

  const targets: TargetEntry[] = [];
  if (Array.isArray(parsed.targets)) {
    for (const entry of parsed.targets) {
      const target = readTargetEntry(entry);
      if (target) targets.push(target);
      else dropped += 1;
    }
  }

  if (dropped > 0) {
    setAside("copy", `grants.json held ${dropped} entr${dropped === 1 ? "y" : "ies"} that could not be read`);
  }

  file = { schemaVersion: 1, grants, targets };
  return file;
}

function saveGrants(): { success: boolean; error?: string } {
  if (!savable) {
    return {
      success: false,
      error:
        "grants.json could not be read and could not be set aside; refusing to overwrite it. " +
        "Move the file aside by hand to start a new policy.",
    };
  }
  try {
    writeFileAtomic(grantsPath, JSON.stringify(file, null, 2));
    return { success: true };
  } catch (error) {
    return { success: false, error: getErrorMessage(error) };
  }
}

// =============================================================================
// Granting
// =============================================================================

export interface GrantInput {
  holder: Holder;
  verb: Verb;
  target: { type: "folder" | "file"; path: string };
  scope?: Scope;
}

export type AddGrantResult = { success: true; grant: Grant } | { success: false; error: string };

/**
 * Create a grant.
 *
 * **Main calls this with a path it read itself** — from the picker result, not
 * from a renderer payload. That rule cannot be enforced from inside this
 * function, which is why it is stated here and belongs at the IPC boundary. It
 * is the same rule the add-on installer already states for permissions:
 * persisting a list that arrived from a renderer verbatim is how a grant ends
 * up being written by the party it is meant to bind.
 *
 * Two things this *does* enforce whoever calls it. The stored path is the one
 * the filesystem returned, not the one it was handed — otherwise the mediator's
 * boundary test compares against a string the kernel never agreed to. And the
 * witness is read here from that resolved path, so no caller can supply one.
 */
export function addGrant(input: GrantInput): AddGrantResult {
  const { holder, verb, target } = input;

  if (!holder || typeof holder.id !== "string" || !holder.id.trim()) {
    return { success: false, error: "A grant needs a holder id" };
  }
  if (!ACCEPTED_HOLDER_TYPES.has(holder.type)) {
    return {
      success: false,
      error:
        `Holder type "${holder.type}" cannot hold a grant: it has no code-bound identity. ` +
        `An MCP server is identified by its user-editable name, so renaming one would ` +
        `inherit another's grants and reusing a name would steal them.`,
    };
  }
  if (verb === "invoke") {
    return { success: false, error: "invoke is reserved and has no legal target type" };
  }
  if (!GRANTABLE_PATH_VERBS.has(verb)) {
    return {
      success: false,
      error: `Only ${[...GRANTABLE_PATH_VERBS].join(", ")} may be granted on a path in this release`,
    };
  }
  if (!target || (target.type !== "folder" && target.type !== "file")) {
    return { success: false, error: "A grant target must be a folder or a file" };
  }
  if (typeof target.path !== "string" || !path.isAbsolute(target.path)) {
    return { success: false, error: "A grant target path must be absolute" };
  }

  let realPath: string;
  let stat: fs.Stats;
  try {
    realPath = fs.realpathSync.native(target.path);
    stat = fs.statSync(realPath);
  } catch (error) {
    return { success: false, error: `That path cannot be resolved (${getErrorMessage(error)})` };
  }

  if (target.type === "folder" && !stat.isDirectory()) {
    return { success: false, error: "A folder grant needs a directory" };
  }
  if (target.type === "file" && !stat.isFile()) {
    return { success: false, error: "A file grant needs a regular file" };
  }

  const existing = file.grants.find(
    (g) =>
      g.holder.type === holder.type &&
      g.holder.id === holder.id &&
      g.verb === verb &&
      g.target.type === target.type &&
      isPathTarget(g.target) &&
      g.target.path === realPath,
  );
  if (existing) {
    // Refused rather than returned, because handing back a different record's
    // id would hide a scope difference between the two. The caller showing a
    // grant dialog should be showing the existing grant.
    return { success: false, error: `That holder already has this grant (${existing.id})` };
  }

  const grant: Grant = {
    id: `g_${crypto.randomBytes(9).toString("hex")}`,
    holder: { type: holder.type, id: holder.id },
    verb,
    target: {
      type: target.type,
      path: realPath,
      witness: { dev: stat.dev, ino: stat.ino },
    },
    scope: input.scope ? readScope(input.scope) : {},
    grantedAt: new Date().toISOString(),
  };

  file.grants.push(grant);
  const saved = saveGrants();
  if (!saved.success) {
    // Memory and file must not disagree in the direction of allowing something
    // that was never written down.
    file.grants.pop();
    return { success: false, error: `The grant was not saved (${saved.error})` };
  }
  return { success: true, grant };
}

export interface RevokeResult {
  /** True once the grant is out of the live object: no further call is served. */
  revoked: boolean;
  /** False if it is out of memory but the file was not rewritten. */
  persisted: boolean;
  error?: string;
}

/**
 * Revoke by id. In force on the very next call, by construction — the array
 * this splices is the array `allows` reads.
 *
 * The two results are reported separately on purpose. A failed save leaves the
 * holder refused now and granted again after a restart, which is a real state
 * the user has to be told about rather than a detail to collapse into `false`.
 */
export function revokeGrant(id: string): RevokeResult {
  const index = file.grants.findIndex((g) => g.id === id);
  if (index < 0) return { revoked: false, persisted: false, error: `No grant ${id}` };

  const [grant] = file.grants.splice(index, 1);
  const saved = saveGrants();

  for (const listener of revokedListeners) {
    try {
      listener(grant);
    } catch (error) {
      console.error(`[grants] a grant:revoked listener threw: ${getErrorMessage(error)}`);
    }
  }

  return saved.success
    ? { revoked: true, persisted: true }
    : {
        revoked: true,
        persisted: false,
        error:
          `The grant is revoked for this session but the change was not saved ` +
          `(${saved.error}); it will be back after a restart.`,
      };
}

/**
 * Notified after a grant leaves the live object.
 *
 * The holder-facing `grant:revoked` event is wired on top of this rather than
 * emitted from here, because reaching an add-on means the webviews map and
 * reaching an agent means a channel that does not exist yet. What matters at
 * this level is that nothing *has* to be notified for the revocation to be in
 * force: the check already refuses.
 */
export function onGrantRevoked(listener: RevokedListener): void {
  revokedListeners.push(listener);
}

/** Display only. The array is a copy; the records in it are live. */
export function listGrants(holder?: Holder): Grant[] {
  if (!holder) return [...file.grants];
  return file.grants.filter((g) => g.holder.type === holder.type && g.holder.id === holder.id);
}

/** For the Settings distinction M8 requires: a grant whose target has moved. */
export function witnessMatches(stored: Witness, current: Witness): boolean {
  // Written as "nothing differs" rather than "ino is equal" because `ino` is 0
  // on exFAT and FAT under Windows, where an equality test passes trivially.
  return stored.dev === current.dev && stored.ino === current.ino;
}

// =============================================================================
// The check
// =============================================================================

function isPathTarget(target: Grant["target"]): target is PathTarget {
  return target.type === "folder" || target.type === "file";
}

/** V1: no verb implies another, with one exception — `mutate` satisfies `append`. */
function verbSatisfies(granted: Verb, requested: Verb): boolean {
  if (granted === requested) return true;
  return granted === "mutate" && requested === "append";
}

/**
 * Exact comparison on what the filesystem returned. **Never case-folded**:
 * folding both sides merges distinct paths on a case-sensitive volume, and not
 * folding is safe here because both sides come from `realpathSync.native`,
 * which returns on-disk casing.
 */
function within(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  return candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * The tighter of the two, field by field: minimum for the caps, intersection
 * for `extensions`, later `from` and earlier `until`.
 *
 * `includeHidden` is not a minimum and is written out rather than folded into
 * the loop: on a grant it is permission to see dot entries, on a target it is a
 * ceiling. So the answer is "the grant allows it and the target does not forbid
 * it", and an absent target value is not a refusal.
 */
function tighter(grant: Scope, target?: Scope): Scope {
  if (!target) return { ...grant };
  const merged: Scope = { ...grant };

  const minOf = (a?: number, b?: number): number | undefined => {
    if (typeof a === "number" && typeof b === "number") return Math.min(a, b);
    return typeof a === "number" ? a : b;
  };
  merged.maxFileBytes = minOf(grant.maxFileBytes, target.maxFileBytes);
  merged.maxBytes = minOf(grant.maxBytes, target.maxBytes);
  if (merged.maxFileBytes === undefined) delete merged.maxFileBytes;
  if (merged.maxBytes === undefined) delete merged.maxBytes;

  if (grant.extensions && target.extensions) {
    const allowed = new Set(target.extensions.map((e) => e.toLowerCase()));
    merged.extensions = grant.extensions.filter((e) => allowed.has(e.toLowerCase()));
  } else if (target.extensions) {
    merged.extensions = [...target.extensions];
  }

  merged.includeHidden = grant.includeHidden === true && target.includeHidden !== false;

  if (target.from && (!grant.from || target.from > grant.from)) merged.from = target.from;
  if (target.until && (!grant.until || target.until < grant.until)) merged.until = target.until;

  return merged;
}

function inWindow(scope: Scope, now: number): boolean {
  if (scope.from && now < Date.parse(scope.from)) return false;
  if (scope.until && now > Date.parse(scope.until)) return false;
  return true;
}

/**
 * **Does this holder hold a grant that is in force for this operation?**
 *
 * Runs first in every handler, before any filesystem call, against the live
 * array. Cost is a scan of tens of records — cheaper than the shipped box check,
 * which re-reads and parses `ai-agents.json` on every call.
 *
 * `chain` is a list because authority has to be able to shrink along one: every
 * holder in a chain needs the grant, and every adjacent pair needs an `invoke`
 * edge. Checking only the last link is the confused deputy — an agent with no
 * folder grant reading through a server that has one. **This release enforces a
 * single link** and refuses anything longer, because the only way to produce
 * one today is a Mosaic bug rather than a holder's call.
 *
 * `delta` is the byte count a write would add, for `maxBytes`. It is in the
 * signature and unconsulted while `read` is the only grantable verb: the root's
 * size after a write is something only the mediator can compute.
 *
 * Returns the grant plus the scope the caller must then enforce, or `null`.
 */
export function allows(
  chain: Holder[],
  verb: Verb,
  request: AccessRequest,
  now: number = Date.now(),
  delta = 0,
): GrantDecision | null {
  if (!Array.isArray(chain) || chain.length === 0) {
    logRefusal("no holder in the chain");
    return null;
  }
  if (chain.length > 1) {
    logRefusal(`chain of ${chain.length} holders; only a single link is served in this release`);
    return null;
  }
  const holder = chain[0];
  if (!holder || !ACCEPTED_HOLDER_TYPES.has(holder.type)) {
    logRefusal(`holder type "${holder?.type}" cannot hold a grant`);
    return null;
  }
  if (!request || request.kind !== "path" || !path.isAbsolute(request.realPath)) {
    logRefusal("request is not an absolute resolved path");
    return null;
  }

  const matches = file.grants.filter((grant) => {
    if (grant.holder.type !== holder.type || grant.holder.id !== holder.id) return false;
    if (!verbSatisfies(grant.verb, verb)) return false;
    if (!isPathTarget(grant.target)) return false;
    return grant.target.type === "folder"
      ? within(grant.target.path, request.realPath)
      : grant.target.path === request.realPath;
  });

  if (matches.length === 0) {
    logRefusal(`${holder.type} ${holder.id} has no ${verb} grant covering the request`);
    return null;
  }

  // Two grants can cover one path when their roots nest. The most specific one
  // wins: it is the narrowest statement the user made about that subtree, and
  // the alternative — the union of both scopes — would let a broad old grant
  // widen a deliberately tight new one. Recorded as a pick, not a given.
  matches.sort((a, b) => (b.target as PathTarget).path.length - (a.target as PathTarget).path.length);
  const grant = matches[0];
  const targetPath = (grant.target as PathTarget).path;
  const entry = file.targets.find((t) => t.path === targetPath && t.type === grant.target.type);
  const scope = tighter(grant.scope, entry?.scope);

  if (!inWindow(scope, now)) {
    logRefusal(`grant ${grant.id} is outside its window`);
    return null;
  }

  return { grant, scope };
}

/**
 * Test seam. Resets the live object and the savable flag without touching the
 * file, so a test can start from a known state in the same process.
 */
export function resetGrantsForTest(): void {
  file = emptyFile();
  savable = true;
  revokedListeners.length = 0;
}
