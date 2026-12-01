/**
 * The grant layer: the authority for `folder` and `file` targets.
 *
 * Box access and bucket grants keep their own storage; nothing here reads or
 * writes either.
 *
 * `allows` reads the same array that `addGrant` and `revokeGrant` splice, which
 * is what makes a revoke take effect on the next call. Keep it that way: a copy
 * of a holder's grants, taken once and refreshed when that holder restarts,
 * breaks revocation while passing every test written against the file.
 *
 * Nothing here touches the filesystem on a request, and nothing here
 * authenticates a holder. Both belong to the caller — see `allows`.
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

/** Captured at module load, as the other stores here do. Plain JSON. */
const grantsPath = path.join(app.getPath("userData"), "grants.json");

const ACCEPTED_HOLDER_TYPES: ReadonlySet<HolderType> = new Set<HolderType>(["agent", "addon"]);

/** The verbs a filesystem grant may carry in this release. */
const GRANTABLE_PATH_VERBS: ReadonlySet<Verb> = new Set<Verb>(["read"]);

/** The live object. Every read and every mutation is against this one. */
let file: GrantsFile = emptyFile();

/**
 * False once a `grants.json` has been found that could neither be read nor set
 * aside. Every save is refused while it is false, so the unreadable file is not
 * overwritten by one derived from having failed to read it.
 */
let savable = true;

type RevokedListener = (grant: Grant) => void;
const revokedListeners: RevokedListener[] = [];

function emptyFile(): GrantsFile {
  return { schemaVersion: 1, grants: [], targets: [] };
}

/** Reasons are logged and returned to nobody: every refusal is `null`. */
function logRefusal(reason: string): void {
  console.warn(`[grants] refused: ${reason}`);
}

// =============================================================================
// Load
// =============================================================================

/**
 * Preserve a file that could not be trusted, instead of overwriting it.
 *
 * `rename` when nothing in it will be used. `copy` when the readable entries
 * stay in use, since the next save is what drops the rest. A failure here sets
 * `savable` false: from then on this module is what would destroy the original.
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
 * Returns null unless every field a check depends on is present. Nothing is
 * defaulted — a defaulted witness would match whatever is at the path now.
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
 * Load the policy. A file that cannot be read yields no grants, never all
 * grants. Returns the live object, which callers must not mutate.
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
 * Create a grant. Call it with a path read in the main process — a picker
 * result, not a value forwarded from a renderer.
 *
 * Two things it enforces whatever the caller does: the stored path is the one
 * the filesystem returned rather than the one passed in, and the witness is
 * read here from that resolved path, so no caller supplies one.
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
    // Refused rather than returned: the two scopes may differ, and returning
    // the existing id would hide that.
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
    // Do not serve a grant that was never written down.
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
 * Revoke by id. In force on the next call, since this splices the array
 * `allows` reads.
 *
 * `revoked` and `persisted` are separate because a failed save leaves the
 * holder refused now and granted again after a restart, which the caller has to
 * be able to tell the user.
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
 * Notified after a grant leaves the live object. A listener is a courtesy, not
 * part of enforcement — the check already refuses whether or not one runs.
 */
export function onGrantRevoked(listener: RevokedListener): void {
  revokedListeners.push(listener);
}

/** Display only. The array is a copy; the records in it are live. */
export function listGrants(holder?: Holder): Grant[] {
  if (!holder) return [...file.grants];
  return file.grants.filter((g) => g.holder.type === holder.type && g.holder.id === holder.id);
}

/** False when the target has been moved or replaced, which makes it inert. */
export function witnessMatches(stored: Witness, current: Witness): boolean {
  // Both fields, not `ino` alone: `ino` is 0 on exFAT and FAT under Windows,
  // where an equality test on it passes trivially.
  return stored.dev === current.dev && stored.ino === current.ino;
}

// =============================================================================
// The check
// =============================================================================

function isPathTarget(target: Grant["target"]): target is PathTarget {
  return target.type === "folder" || target.type === "file";
}

/** No verb implies another, with one exception: `mutate` satisfies `append`. */
function verbSatisfies(granted: Verb, requested: Verb): boolean {
  if (granted === requested) return true;
  return granted === "mutate" && requested === "append";
}

/**
 * Never case-folded: folding merges distinct paths on a case-sensitive volume.
 * Safe because both sides come from `realpathSync.native`, which returns
 * on-disk casing.
 */
function within(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  return candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * The tighter of the two, field by field: minimum for the caps, intersection
 * for `extensions`, later `from` and earlier `until`.
 *
 * `includeHidden` is not a minimum, which is why it is written out separately:
 * on a grant it is permission, on a target a ceiling, so the test is "granted
 * and not forbidden" and an absent target value is not a refusal.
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
 * Does this holder have a grant in force for this operation? Returns the grant
 * and the scope to enforce, or `null` for every kind of refusal.
 *
 * Called before any filesystem call, and it makes none itself: the caller is
 * responsible for the boundary, the deny set and the witness, and for
 * establishing that the holder is who it says it is.
 *
 * `chain` is a list so that authority can narrow along one — each holder needs
 * the grant and each adjacent pair an `invoke` edge. A single link is served
 * here; anything longer is refused.
 *
 * `delta` is the byte count a write would add, for `maxBytes`. Unconsulted
 * while `read` is the only grantable verb, since only the caller can size the
 * root after a write.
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

  // Nested roots can both cover one path. The most specific wins, so a broad
  // older grant cannot widen a narrower newer one.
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

/** Test seam: reset the live object without touching the file. */
export function resetGrantsForTest(): void {
  file = emptyFile();
  savable = true;
  revokedListeners.length = 0;
}
