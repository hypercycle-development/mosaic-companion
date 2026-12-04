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
 *
 * Every field of a scope narrows, so a field that cannot be read is not
 * dropped: dropping it would be the widest possible default. A grant with an
 * unreadable scope is refused when offered and dropped when loaded, and a
 * policy file whose per-target ceilings cannot be read is not used at all.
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

/** The whole vocabulary. A verb outside it is not a verb. */
const VERBS: ReadonlySet<string> = new Set<Verb>([
  "read",
  "create",
  "append",
  "mutate",
  "delete",
  "invoke",
]);

/** The verbs a filesystem grant may carry in this release. */
const GRANTABLE_PATH_VERBS: ReadonlySet<Verb> = new Set<Verb>(["read"]);

/** The live object. Every read and every mutation is against this one. */
let file: GrantsFile = emptyFile();

/**
 * Until the policy has been read, this module does not know what the user has
 * granted — so it must not write a file derived from not knowing. Saving is
 * refused until `loadGrants` has run, whatever it found.
 */
let loaded = false;

/**
 * Non-null once the policy file has been found in a state this module must not
 * overwrite. It is the reason, shown to whoever tried to save.
 */
let saveRefusal: string | null = null;

type RevokedListener = (grant: Grant) => void;
const revokedListeners: RevokedListener[] = [];

function emptyFile(): GrantsFile {
  return { schemaVersion: 1, grants: [], targets: [] };
}

/** Reasons are logged and returned to nobody: every refusal is `null`. */
function logRefusal(reason: string): void {
  console.warn(`[grants] refused: ${reason}`);
}

/**
 * Records are frozen before they enter the live array, so a record handed to a
 * caller by `allows` or `listGrants` cannot be edited into a wider one.
 */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

// =============================================================================
// Reading stored values
// =============================================================================

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A byte count: a whole number of bytes, or nothing. `NaN` is nothing. */
function readByteCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
  return value;
}

/** A time: a string the clock can actually be compared against. */
function readTime(value: unknown): string | null {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  return value;
}

/**
 * Compared case-insensitively and without a leading dot, so `.MD` and `md` are
 * the same allow-list entry rather than two that fail to intersect.
 */
function normaliseExtension(value: string): string {
  return value.replace(/^\.+/, "").toLowerCase();
}

function readWitness(value: unknown): Witness | null {
  if (!isPlainObject(value)) return null;
  if (!Number.isInteger(value.dev) || !Number.isInteger(value.ino)) return null;
  return { dev: value.dev as number, ino: value.ino as number };
}

/**
 * A scope, or the name of the first field that could not be read.
 *
 * A present-but-unreadable field is never omitted. Every field here narrows
 * something, so omitting one grants more than was asked for.
 */
function parseScope(value: unknown): { scope: Scope } | { field: string } {
  if (value === undefined || value === null) return { scope: {} };
  if (!isPlainObject(value)) return { field: "scope" };
  const scope: Scope = {};

  for (const field of ["maxFileBytes", "maxBytes"] as const) {
    if (value[field] === undefined) continue;
    const count = readByteCount(value[field]);
    if (count === null) return { field };
    scope[field] = count;
  }

  for (const field of ["from", "until"] as const) {
    if (value[field] === undefined) continue;
    const time = readTime(value[field]);
    if (time === null) return { field };
    scope[field] = time;
  }

  if (value.extensions !== undefined) {
    if (!Array.isArray(value.extensions)) return { field: "extensions" };
    const extensions: string[] = [];
    for (const entry of value.extensions) {
      if (typeof entry !== "string" || !entry.trim()) return { field: "extensions" };
      extensions.push(normaliseExtension(entry));
    }
    scope.extensions = extensions;
  }

  if (value.includeHidden !== undefined) {
    if (typeof value.includeHidden !== "boolean") return { field: "includeHidden" };
    scope.includeHidden = value.includeHidden;
  }

  return { scope };
}

/**
 * Returns null unless every field a check depends on is present and readable.
 * Nothing is defaulted — a defaulted witness would match whatever is at the
 * path now, and a defaulted scope would be no scope at all.
 */
function readGrant(value: unknown): Grant | null {
  if (!isPlainObject(value)) return null;
  const { id, holder, verb, target, grantedAt } = value;
  if (typeof id !== "string" || !id) return null;
  if (typeof grantedAt !== "string" || !grantedAt) return null;
  if (!isPlainObject(holder) || typeof holder.id !== "string" || !holder.id) return null;
  if (typeof holder.type !== "string") return null;
  if (typeof verb !== "string" || !VERBS.has(verb)) return null;
  if (!isPlainObject(target)) return null;
  if (target.type !== "folder" && target.type !== "file") return null;
  if (typeof target.path !== "string" || !path.isAbsolute(target.path)) return null;
  const witness = readWitness(target.witness);
  if (!witness) return null;
  const scope = parseScope(value.scope);
  if ("field" in scope) return null;
  return {
    id,
    holder: { type: holder.type as HolderType, id: holder.id },
    verb: verb as Verb,
    target: { type: target.type, path: target.path, witness },
    scope: scope.scope,
    grantedAt,
  };
}

function readTargetEntry(value: unknown): TargetEntry | null {
  if (!isPlainObject(value)) return null;
  if (value.type !== "folder" && value.type !== "file") return null;
  if (typeof value.path !== "string" || !path.isAbsolute(value.path)) return null;
  const scope = parseScope(value.scope);
  if ("field" in scope) return null;
  const entry: TargetEntry = { type: value.type, path: value.path, scope: scope.scope };
  if (value.allowNames !== undefined) {
    if (!Array.isArray(value.allowNames)) return null;
    for (const name of value.allowNames) {
      if (typeof name !== "string" || !name.trim()) return null;
    }
    entry.allowNames = value.allowNames as string[];
  }
  return entry;
}

// =============================================================================
// Load and save
// =============================================================================

/**
 * A name no earlier set-aside is using.
 *
 * The timestamp is only to milliseconds, and two set-asides in one millisecond
 * are reachable — a load that discards a file and a later one that discards its
 * replacement. Both `rename` and `copyFile` overwrite silently, and each
 * set-aside is the only copy of what it holds.
 */
function unusedAsidePath(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = `${grantsPath}.${stamp}.set-aside`;
  if (!fs.existsSync(base)) return base;
  for (let n = 2; n < 100; n += 1) {
    const candidate = `${base}.${n}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return `${base}.${crypto.randomBytes(4).toString("hex")}`;
}

/**
 * Preserve a file that could not be trusted, instead of overwriting it.
 *
 * `rename` when nothing in it will be used. `copy` when the readable entries
 * stay in use, since the next save is what drops the rest. A failure here stops
 * every save: from then on this module is what would destroy the original.
 */
function setAside(mode: "rename" | "copy", why: string): void {
  const aside = unusedAsidePath();
  try {
    if (mode === "rename") fs.renameSync(grantsPath, aside);
    else fs.copyFileSync(grantsPath, aside);
    console.error(`[grants] ${why}; original kept at ${aside}`);
  } catch (error) {
    saveRefusal =
      `grants.json could not be used and could not be set aside ` +
      `(${getErrorMessage(error)}). Move it aside by hand to start a new policy.`;
    console.error(`[grants] ${why}, and it could not be set aside; refusing every save`);
  }
}

export interface LoadResult {
  grants: number;
  targets: number;
  /** True when the file was unusable, whatever happened to it. */
  discarded: boolean;
}

/**
 * Load the policy. A file that cannot be used yields no grants, never all
 * grants, and is never overwritten by the save that follows.
 *
 * Call this before anything else in this module: saving is refused until it has
 * run, so that a forgotten load cannot replace the user's policy with an empty
 * one.
 */
export function loadGrants(): LoadResult {
  file = emptyFile();
  loaded = true;
  saveRefusal = null;

  let raw: string;
  try {
    raw = fs.readFileSync(grantsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { grants: 0, targets: 0, discarded: false };
    }
    // Unreadable is not malformed — there may be nothing wrong with the file
    // and no reason to move it. Refuse to write over it.
    saveRefusal =
      `grants.json could not be read (${getErrorMessage(error)}). ` +
      `Refusing every save so that it is not overwritten.`;
    console.error(`[grants] ${saveRefusal}`);
    return { grants: 0, targets: 0, discarded: true };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    setAside("rename", `grants.json did not parse (${getErrorMessage(error)})`);
    return { grants: 0, targets: 0, discarded: true };
  }

  if (!isPlainObject(parsed) || !Array.isArray(parsed.grants)) {
    setAside("rename", "grants.json has no grants array");
    return { grants: 0, targets: 0, discarded: true };
  }
  if (parsed.schemaVersion !== 1) {
    setAside("rename", `grants.json is schema version ${JSON.stringify(parsed.schemaVersion)}, not 1`);
    return { grants: 0, targets: 0, discarded: true };
  }

  // Target entries are ceilings, so the rule for grants is inverted here:
  // dropping one widens a grant. A file with a ceiling that cannot be read is
  // not a file to use part of.
  const targets: TargetEntry[] = [];
  if (parsed.targets !== undefined) {
    if (!Array.isArray(parsed.targets)) {
      setAside("rename", "grants.json has a targets field that is not an array");
      return { grants: 0, targets: 0, discarded: true };
    }
    for (const entry of parsed.targets) {
      const target = readTargetEntry(entry);
      if (!target) {
        setAside("rename", "grants.json holds a per-target ceiling that could not be read");
        return { grants: 0, targets: 0, discarded: true };
      }
      targets.push(deepFreeze(target));
    }
  }

  const grants: Grant[] = [];
  let dropped = 0;
  for (const entry of parsed.grants) {
    const grant = readGrant(entry);
    if (grant) grants.push(deepFreeze(grant));
    else dropped += 1;
  }

  if (dropped > 0) {
    setAside("copy", `grants.json held ${dropped} grant${dropped === 1 ? "" : "s"} that could not be read`);
  }

  file = { schemaVersion: 1, grants, targets };
  return { grants: grants.length, targets: targets.length, discarded: false };
}

function saveGrants(): { success: boolean; error?: string } {
  if (!loaded) {
    return {
      success: false,
      error: "The policy has not been loaded yet; refusing to save over whatever is on disk.",
    };
  }
  if (saveRefusal) return { success: false, error: saveRefusal };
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

  const scope = parseScope(input.scope);
  if ("field" in scope) {
    // Refused rather than dropped: every scope field narrows, so ignoring one
    // would hand back a wider grant than was asked for and report success.
    return { success: false, error: `The scope's ${scope.field} could not be read` };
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

  const grant: Grant = deepFreeze({
    id: `g_${crypto.randomBytes(9).toString("hex")}`,
    holder: { type: holder.type, id: holder.id },
    verb,
    target: {
      type: target.type,
      path: realPath,
      witness: { dev: stat.dev, ino: stat.ino },
    },
    scope: scope.scope,
    grantedAt: new Date().toISOString(),
  });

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

  // Built before the listeners run: one that revokes something else of its own
  // would otherwise change what this call reports about its own save.
  const result: RevokeResult = saved.success
    ? { revoked: true, persisted: true }
    : {
        revoked: true,
        persisted: false,
        error:
          `The grant is revoked for this session but the change was not saved ` +
          `(${saved.error}); it will be back after a restart.`,
      };

  for (const listener of revokedListeners) {
    try {
      listener(grant);
    } catch (error) {
      console.error(`[grants] a grant:revoked listener threw: ${getErrorMessage(error)}`);
    }
  }

  return result;
}

/**
 * Notified after a grant leaves the live object. A listener is a courtesy, not
 * part of enforcement — the check already refuses whether or not one runs.
 */
export function onGrantRevoked(listener: RevokedListener): void {
  revokedListeners.push(listener);
}

/** Display only. The records are frozen; the array is a copy. */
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
export function verbSatisfies(granted: Verb, requested: Verb): boolean {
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
 * The tighter of the grant's scope and every per-target ceiling on that exact
 * path: minimum for the caps, intersection for `extensions`, latest `from` and
 * earliest `until`.
 *
 * Times are compared as instants, not as strings — two ISO strings in different
 * offsets order lexically the wrong way round.
 *
 * `includeHidden` is not a minimum, which is why it is written out separately:
 * on a grant it is permission, on a ceiling a veto, so the test is "granted and
 * not forbidden" and an absent ceiling value is not a refusal.
 */
function tighter(grant: Scope, entries: TargetEntry[]): { scope: Scope; allowNames?: string[] } {
  const merged: Scope = { ...grant };
  if (grant.extensions) merged.extensions = [...grant.extensions];
  const allowNames = new Set<string>();

  for (const entry of entries) {
    for (const name of entry.allowNames ?? []) allowNames.add(name);
    const ceiling = entry.scope;
    if (!ceiling) continue;

    for (const field of ["maxFileBytes", "maxBytes"] as const) {
      const limit = ceiling[field];
      if (limit === undefined) continue;
      const current = merged[field];
      merged[field] = current === undefined ? limit : Math.min(current, limit);
    }

    if (ceiling.extensions) {
      const allowed = new Set(ceiling.extensions);
      merged.extensions = merged.extensions
        ? merged.extensions.filter((e) => allowed.has(e))
        : [...ceiling.extensions];
    }

    if (ceiling.includeHidden === false) merged.includeHidden = false;

    if (ceiling.from && (!merged.from || Date.parse(ceiling.from) > Date.parse(merged.from))) {
      merged.from = ceiling.from;
    }
    if (ceiling.until && (!merged.until || Date.parse(ceiling.until) < Date.parse(merged.until))) {
      merged.until = ceiling.until;
    }
  }

  merged.includeHidden = merged.includeHidden === true;
  return allowNames.size > 0
    ? { scope: merged, allowNames: [...allowNames] }
    : { scope: merged };
}

/** A window with a time that cannot be compared is a window that has closed. */
function inWindow(scope: Scope, now: number): boolean {
  if (scope.from !== undefined) {
    const from = Date.parse(scope.from);
    if (!Number.isFinite(from) || now < from) return false;
  }
  if (scope.until !== undefined) {
    const until = Date.parse(scope.until);
    if (!Number.isFinite(until) || now > until) return false;
  }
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
  if (!request || request.kind !== "path" || typeof request.realPath !== "string") {
    logRefusal("request is not a path");
    return null;
  }
  if (!path.isAbsolute(request.realPath)) {
    logRefusal("request path is not absolute");
    return null;
  }

  const matches = file.grants.filter((grant) => {
    if (grant.holder.type !== holder.type || grant.holder.id !== holder.id) return false;
    // Gated here as well as at `addGrant`: a verb no code path can grant is a
    // verb no stored record may be served for either.
    if (!GRANTABLE_PATH_VERBS.has(grant.verb)) return false;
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
  const entries = file.targets.filter((t) => t.path === targetPath && t.type === grant.target.type);
  const { scope, allowNames } = tighter(grant.scope, entries);

  if (!inWindow(scope, now)) {
    logRefusal(`grant ${grant.id} is outside its window`);
    return null;
  }

  return deepFreeze(allowNames ? { grant, scope, allowNames } : { grant, scope });
}

/** Test seam: forget the policy, including that it was ever loaded. */
export function resetGrantsForTest(): void {
  file = emptyFile();
  loaded = false;
  saveRefusal = null;
  revokedListeners.length = 0;
}
