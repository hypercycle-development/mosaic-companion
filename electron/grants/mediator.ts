/**
 * The folder mediator: the only path by which a holder reaches a granted file.
 *
 * `mediate` runs in a fixed order and nothing may be reordered or shortcut:
 *
 *   resolve → fixed denials → grant → witness and device → hidden names → caps
 *
 * Resolve is first because every later comparison is against what the
 * filesystem returned, not against what the caller typed. The fixed denials run
 * before the grant is consulted, so a denied path is refused without any grant
 * being looked at — deny beats grant, and a refusal reveals nothing about what
 * is granted. The parts that depend on a grant's scope necessarily come after
 * it.
 *
 * Every refusal is `null`, with the reason logged in this process and recorded
 * in the use log. A caller cannot tell "no grant" from "denied" from "not
 * there", which is what stops a refusal being a way to enumerate the disk.
 *
 * Nothing here is `async`. Node's event loop then serialises a whole operation
 * against a revoke arriving on another channel; a single `await` between the
 * check and the open would put a window back.
 */

import { app } from "electron";
import fs from "fs";
import path from "path";
import { allows } from "./index";
import { recordUse } from "./usage-log";
import type { Holder, PathTarget, Scope, Verb } from "./types";

/** `O_NOFOLLOW` does not exist on Windows; there the leaf-swap window stays. */
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/**
 * Names that are refused even with hidden entries allowed, unless the exact
 * name appears in the target's `allowNames`. The list is of credential-shaped
 * names, not an attempt at a complete one.
 */
const CREDENTIAL_NAMES: readonly RegExp[] = [
  /^\.env(\.|$)/i,
  /^\.netrc$/i,
  /^\.npmrc$/i,
  /^\.git-credentials$/i,
  /^credentials\.json$/i,
  /^secrets?\.[a-z0-9]+$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /\.(pem|key|pfx|p12|keystore)$/i,
];

/** Directories that are refused whatever any grant or override says. */
const CREDENTIAL_DIRS: readonly string[] = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".azure",
  ".docker",
  ".password-store",
  path.join(".local", "share", "keyrings"),
];

interface Boundaries {
  home: string;
  denyRoots: string[];
  carveOuts: string[];
  credentialDirs: string[];
}

let boundariesCache: Boundaries | null = null;

/** Resolved where it exists, left as written where it does not. */
function realOrAsWritten(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return target;
  }
}

/**
 * Computed once per run, on first use rather than at module load so that the
 * paths are read after Electron has settled them.
 */
function boundaries(): Boundaries {
  if (boundariesCache) return boundariesCache;

  const home = realOrAsWritten(app.getPath("home"));
  const userData = realOrAsWritten(app.getPath("userData"));

  const denyRoots = [
    userData,
    path.join(userData, "wallet-state"),
    realOrAsWritten(app.getPath("sessionData")),
    realOrAsWritten(app.getPath("logs")),
  ];
  const carveOuts: string[] = [];

  // Resolved as well as written. Every request is compared after
  // `realpathSync.native`, so a credential directory that is itself a link —
  // one pointing into a dotfiles repository is the common case — would be
  // compared against a string it can never equal, and granting that repository
  // would reach the keys. Both forms are kept: resolving costs one syscall and
  // keeping the written form is free.
  const bothForms = (target: string): string[] => {
    const real = realOrAsWritten(target);
    return real === target ? [target] : [target, real];
  };

  if (process.platform === "darwin") {
    denyRoots.push(...bothForms(path.join(home, "Library")));
    carveOuts.push(...bothForms(path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs")));
  } else if (process.platform === "win32") {
    denyRoots.push(...bothForms(path.join(home, "AppData")));
  }
  // On Linux the per-user application data lives in dot-directories, which the
  // hidden-entry rule already covers.

  boundariesCache = {
    home,
    denyRoots,
    carveOuts,
    credentialDirs: CREDENTIAL_DIRS.flatMap((dir) => bothForms(path.join(home, dir))),
  };
  return boundariesCache;
}

/**
 * The home directory the boundary is drawn against. Anything in this feature
 * that needs to know where home is reads it from here, so there is one notion
 * of it rather than one per caller.
 */
export function homeRoot(): string {
  return boundaries().home;
}

function isWithin(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  return candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** The components of `target` below `home`, or null if it is not below it. */
function componentsBelowHome(home: string, target: string): string[] | null {
  if (!isWithin(home, target) || target === home) return null;
  return target.slice(home.length).split(path.sep).filter(Boolean);
}

function isCredentialName(name: string): boolean {
  return CREDENTIAL_NAMES.some((pattern) => pattern.test(name));
}

/**
 * The reason this path is refused whatever anyone granted, or null.
 *
 * Scope-free on purpose: the folder picker calls it to refuse a choice by the
 * rule's name before any grant exists.
 */
export function fixedDenyReason(realPath: string): string | null {
  const { home, denyRoots, carveOuts, credentialDirs } = boundaries();

  if (!isWithin(home, realPath)) return "it is outside your home folder";
  if (realPath === home) return "it is your home folder itself";

  for (const dir of credentialDirs) {
    if (isWithin(dir, realPath)) return `it is inside ${path.basename(dir)}, which holds credentials`;
  }

  for (const root of denyRoots) {
    if (!isWithin(root, realPath)) continue;
    if (carveOuts.some((carveOut) => isWithin(carveOut, realPath))) continue;
    return `it is inside ${path.basename(root)}, which applications and this one keep their own data in`;
  }

  return null;
}

/**
 * The reason this path holds something nobody should reach by accident, or
 * null — the credential half of `fixedDenyReason`, without the half that is
 * about scope.
 *
 * Split out for the IDE, which the user may deliberately point anywhere,
 * including outside home. "Outside your home folder" is a scope rule and is
 * theirs to lift; "inside .ssh" is not a scope rule, and stays refused at
 * every level short of off. One implementation rather than two, because two
 * copies of a deny list drift and the drift is invisible until it matters.
 */
export function secretsDenyReason(realPath: string): string | null {
  const { denyRoots, carveOuts, credentialDirs } = boundaries();

  for (const dir of credentialDirs) {
    if (isWithin(dir, realPath)) return `it is inside ${path.basename(dir)}, which holds credentials`;
  }
  if (isCredentialName(path.basename(realPath))) {
    return "its name is one credentials are usually kept under";
  }
  for (const root of denyRoots) {
    if (!isWithin(root, realPath)) continue;
    if (carveOuts.some((carveOut) => isWithin(carveOut, realPath))) continue;
    return `it is inside ${path.basename(root)}, which applications and this one keep their own data in`;
  }
  return null;
}

/**
 * Resolve the nearest existing ancestor, then re-attach what does not exist
 * yet, so a path that is about to be created is still compared against a real
 * ancestor rather than a string. Exported for the IDE, which refuses on the
 * same resolved form this does.
 */
export function resolveNearestExisting(requested: string): string | null {
  return resolveNearest(requested);
}

function resolveNearest(requested: string): string | null {
  if (!path.isAbsolute(requested)) return null;
  let existing = requested;
  const missing: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(existing);
      return missing.length === 0 ? real : path.join(real, ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      const parent = path.dirname(existing);
      if (parent === existing) return null;
      missing.push(path.basename(existing));
      existing = parent;
    }
  }
}

export interface Mediated {
  /** The resolved path every operation must use. Never the requested one. */
  real: string;
  /** What was seen at resolution; the open is matched against it. */
  seen: { dev: number; ino: number };
  /** Size at resolution, so a caller can decide before reading. 0 for a folder. */
  size: number;
  grantId: string;
  scope: Scope;
  /** Credential-shaped names this grant may read, from the target's ceilings. */
  allowNames: string[];
}

function refuse(holder: Holder, verb: Verb, target: string, reason: string): null {
  console.warn(`[grants/mediator] refused: ${reason}`);
  recordUse({ holder, verb, target, outcome: "refused", reason });
  return null;
}

/**
 * The whole decision. `null` for every refusal; the caller must use `real` and
 * `seen` and never the path it asked about.
 */
export function mediate(chain: Holder[], verb: Verb, requested: string): Mediated | null {
  // Taken first so everything after it has a holder to record against. A call
  // with no holder is refused here and recorded nowhere, because there is
  // nobody to record it against.
  const holder = Array.isArray(chain) ? chain[0] : undefined;
  if (!holder) {
    console.warn("[grants/mediator] refused: no holder in the chain");
    return null;
  }

  if (typeof requested !== "string" || !path.isAbsolute(requested)) {
    return refuse(holder, verb, String(requested), "the path is not absolute");
  }

  const real = resolveNearest(requested);
  if (!real) return refuse(holder, verb, requested, "the path cannot be resolved");

  const denied = fixedDenyReason(real);
  if (denied) return refuse(holder, verb, real, denied);

  const decision = allows(chain, verb, { kind: "path", realPath: real });
  if (!decision) return refuse(holder, verb, real, "no grant covers it");

  const target = decision.grant.target as PathTarget;

  // The grant's own root is checked here rather than in the grant layer,
  // because this is the first point that may touch the filesystem. A root that
  // has moved or been replaced makes the grant inert: refused, never followed.
  // The root itself, not only the request. A request below a granted home
  // directory never equals the home directory, so the rule against granting it
  // would otherwise never bite on a grant written by hand. A legitimate grant
  // cannot fail this: the picker refused these same places before it existed.
  if (fixedDenyReason(target.path)) {
    return refuse(holder, verb, real, `grant ${decision.grant.id} names a place that is never granted`);
  }

  let rootStat: fs.Stats;
  try {
    const rootReal = fs.realpathSync.native(target.path);
    if (rootReal !== target.path) {
      return refuse(holder, verb, real, `grant ${decision.grant.id} names a path that now resolves elsewhere`);
    }
    rootStat = fs.statSync(rootReal);
  } catch {
    return refuse(holder, verb, real, `grant ${decision.grant.id} names a path that is no longer there`);
  }
  if (rootStat.dev !== target.witness.dev || rootStat.ino !== target.witness.ino) {
    return refuse(holder, verb, real, `grant ${decision.grant.id} is inert: its folder was replaced`);
  }

  let leafStat: fs.Stats;
  try {
    // lstat, never stat. On Windows `O_NOFOLLOW` does not exist, so a leaf
    // swapped for a link between resolution and the open would be followed to
    // wherever it points; seen as a link here, it fails the file test instead.
    leafStat = fs.lstatSync(real);
  } catch {
    return refuse(holder, verb, real, "it is not there");
  }
  // A volume mounted inside a granted folder passes the prefix test and is a
  // different filesystem, which is not what the user granted.
  if (leafStat.dev !== rootStat.dev) {
    return refuse(holder, verb, real, "it is on a different filesystem from the granted folder");
  }

  // Only the part below the granted root is tested: the root itself was named
  // explicitly in a grant, while everything under it is reached by traversal.
  const below = real === target.path ? [] : path.relative(target.path, real).split(path.sep).filter(Boolean);
  for (const component of below) {
    if (component.startsWith(".") && decision.scope.includeHidden !== true) {
      return refuse(holder, verb, real, "it is a hidden entry and this grant does not include them");
    }
  }

  // Every component below the root, not only the leaf. The listing already
  // hides a credential-shaped DIRECTORY, so checking the leaf alone left a file
  // inside one readable and the two disagreed about the same path.
  const allowNames = decision.allowNames ?? [];
  for (const component of below) {
    if (isCredentialName(component) && !allowNames.includes(component)) {
      return refuse(
        holder,
        verb,
        real,
        "its name is credential-shaped and is not in this grant's allowed names",
      );
    }
  }

  const leafName = path.basename(real);
  if (leafStat.isFile() && decision.scope.extensions) {
    // An empty list admits nothing: it is what the intersection of two
    // disjoint allow-lists produces, and reading it as "unrestricted" would
    // widen exactly the case a ceiling meant to close.
    const extension = path.extname(leafName).replace(/^\./, "").toLowerCase();
    if (!decision.scope.extensions.includes(extension)) {
      return refuse(holder, verb, real, "its file type is not in this grant's allowed types");
    }
  }

  if (
    leafStat.isFile() &&
    decision.scope.maxFileBytes !== undefined &&
    leafStat.size > decision.scope.maxFileBytes
  ) {
    return refuse(holder, verb, real, "it is larger than this grant's per-file limit");
  }

  recordUse({
    holder,
    verb,
    target: real,
    grantId: decision.grant.id,
    outcome: "allowed",
  });

  return {
    real,
    seen: { dev: leafStat.dev, ino: leafStat.ino },
    size: leafStat.isFile() ? leafStat.size : 0,
    grantId: decision.grant.id,
    scope: decision.scope,
    allowNames,
  };
}

// =============================================================================
// Operations
// =============================================================================

export interface FolderEntry {
  name: string;
  /** A symlink is reported as one, with no referent: resolving it would be a
   * route to what it points at, which may be outside the grant. */
  kind: "file" | "folder" | "symlink" | "other";
  /** Present for files only. */
  size?: number;
}

/**
 * The entries a read would return and no others — the listing and the read
 * agree, so a listing is not a way to learn what cannot be read.
 */
export function listFolder(chain: Holder[], requested: string): FolderEntry[] | null {
  const decision = mediate(chain, "read", requested);
  if (!decision) return null;

  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(decision.real, { withFileTypes: true });
  } catch {
    return null;
  }

  const allowNames = new Set(decision.allowNames);
  const entries: FolderEntry[] = [];
  for (const dirent of dirents) {
    const name = dirent.name;
    if (name.startsWith(".") && decision.scope.includeHidden !== true) continue;
    if (isCredentialName(name) && !allowNames.has(name)) continue;
    const full = path.join(decision.real, name);
    if (fixedDenyReason(full)) continue;

    // Reported as a link and not resolved: resolving it here would be a route
    // to whatever it points at, which need not be inside the grant.
    if (dirent.isSymbolicLink()) {
      entries.push({ name, kind: "symlink" });
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    // A mount inside the granted folder is a different filesystem, and a read
    // would refuse it — so the listing must not show it either.
    if (stat.dev !== decision.seen.dev) continue;

    if (stat.isDirectory()) {
      entries.push({ name, kind: "folder" });
      continue;
    }
    if (!stat.isFile()) {
      entries.push({ name, kind: "other" });
      continue;
    }

    const extension = path.extname(name).replace(/^\./, "").toLowerCase();
    if (decision.scope.extensions && !decision.scope.extensions.includes(extension)) continue;
    if (decision.scope.maxFileBytes !== undefined && stat.size > decision.scope.maxFileBytes) continue;
    entries.push({ name, kind: "file", size: stat.size });
  }
  return entries;
}

/**
 * Read a granted file. The open is `O_NOFOLLOW` and the descriptor is matched
 * against what was seen at resolution, so a leaf replaced between the two is
 * refused rather than read.
 *
 * An ancestor swapped in the same window is accepted and recorded: only a
 * process already running as this user can do it, and it has that authority
 * anyway.
 */
export function readFile(chain: Holder[], requested: string): Buffer | null {
  const decision = mediate(chain, "read", requested);
  if (!decision) return null;

  let fd: number;
  try {
    fd = fs.openSync(decision.real, fs.constants.O_RDONLY | NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (stat.dev !== decision.seen.dev || stat.ino !== decision.seen.ino) return null;
    if (!stat.isFile()) return null;
    if (decision.scope.maxFileBytes !== undefined && stat.size > decision.scope.maxFileBytes) {
      return null;
    }
    return fs.readFileSync(fd);
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * For the picker: the reason this folder cannot be granted, or null. The picker
 * names the rule and reopens — it never warns in a way that can be clicked
 * through, and never computes a narrower folder to offer instead.
 */
export function folderGrantRefusal(requested: string): string | null {
  const real = resolveNearest(requested);
  if (!real) return "that folder cannot be resolved";

  const fixed = fixedDenyReason(real);
  if (fixed) return fixed;

  const components = componentsBelowHome(boundaries().home, real) ?? [];
  if (components.some((component) => component.startsWith("."))) {
    return "it is a hidden folder, which cannot be the root of a grant";
  }
  try {
    if (!fs.statSync(real).isDirectory()) return "that is not a folder";
  } catch {
    return "that folder is not there";
  }
  return null;
}

/** Test seam: forget the computed boundaries so stubbed paths take effect. */
export function resetBoundariesForTest(): void {
  boundariesCache = null;
}
