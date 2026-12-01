/**
 * The grant record: shapes only, no behaviour.
 *
 * One record is one authorisation: a holder may do one verb to one target,
 * within one scope. **One verb per record** is the load-bearing choice — a
 * record carrying a verb *set* turns revocation into an edit, and turns a
 * consent prompt into a paragraph nobody reads.
 *
 * Two grant systems already exist and this one deliberately copies the better
 * of them. Bucket grants sit on the reader's entry in `addon-state.json` and
 * are checked from memory on every call; vault box access sits on the agent's
 * record in `ai-agents.json` and is checked by re-reading and parsing that file
 * on every call. Both are plain configuration, both check per use, and neither
 * has a verb, a scope or a typed holder. Those three fields are the whole
 * difference here.
 *
 * Nothing in this file is a policy. What a verb guarantees is in
 * `notes/design/grant-verbs.md`; what the mediator enforces before any of this
 * is consulted is in `notes/design/folder-mediator.md`.
 */

/**
 * Four holder types are *named*; only two are accepted.
 *
 * `mcp-server` and `wasm-module` are refused at both `addGrant` and `allows`
 * because neither has a code-bound identity yet: an MCP server is identified by
 * the user-editable `name` in `mcp-plugins.json`, so renaming one would make it
 * inherit another's grants and reusing a name would steal them. They are in the
 * union so that the refusal is explicit rather than a missing case.
 */
export type HolderType = "agent" | "addon" | "mcp-server" | "wasm-module";

export interface Holder {
  type: HolderType;
  id: string;
}

/**
 * `invoke` is reserved: it is in the union, it has no legal target type, and
 * `addGrant` refuses it. It exists here so that the chain machinery in `allows`
 * can be written against the real verb set rather than retrofitted when the
 * MCP gate lands.
 */
export type Verb = "read" | "create" | "append" | "mutate" | "delete" | "invoke";

/**
 * The `(dev, ino)` pair seen when the grant was made.
 *
 * Captured by `addGrant` from the resolved real path, never supplied by a
 * caller. A path-only target would re-grant whatever later lands at that path —
 * a fresh directory, or a symlink to `~/.ssh`.
 *
 * Trap: `ino` is `0` on exFAT and FAT under Windows, so a check written as
 * `stored.ino === current.ino` passes trivially there. The check is "a witness
 * is present and nothing about it differs" — see `witnessMatches`.
 */
export interface Witness {
  dev: number;
  ino: number;
}

/**
 * A filesystem target is an **absolute real path**, not a vault-relative one.
 * There is no vault root: a granted folder is one the user picked anywhere in
 * their own space, so "vault folder" is the kind and not the location.
 */
export interface PathTarget {
  type: "folder" | "file";
  path: string;
  witness: Witness;
}

/** `invoke` edges, when they land. No verb accepts one today. */
export interface HolderTarget {
  type: "mcp-server" | "wasm-module";
  id: string;
}

export type Target = PathTarget | HolderTarget;

/**
 * Every field is optional, every present field narrows, and all of them are
 * re-evaluated on **every** call — a window that has closed or a cap that has
 * been reduced takes effect on the next operation, not at the next restart.
 *
 * `from`/`until` are ISO strings compared against the local clock. They bind a
 * well-behaved holder; the clock belongs to the same user and is not a trust
 * anchor, so a window is a convenience and never a containment claim.
 *
 * `maxFileBytes` applies to any verb — it is the only read-volume bound in the
 * design. `maxBytes` is write-only: it bounds the size of the granted root
 * after a write, and cannot bound reads because Mosaic has no way to attribute
 * read bytes to a holder over time.
 */
export interface Scope {
  maxFileBytes?: number;
  maxBytes?: number;
  /** Allow-list, matched case-insensitively against the real file name. */
  extensions?: string[];
  /** Dot entries are out of every listing and read unless this is true. */
  includeHidden?: boolean;
  from?: string;
  until?: string;
}

export interface Grant {
  /** `g_` plus random hex. Stable, and the only thing revocation needs. */
  id: string;
  holder: Holder;
  verb: Verb;
  target: Target;
  scope: Scope;
  grantedAt: string;
}

/**
 * Per-target policy, independent of who holds a grant on it.
 *
 * `scope` here is the ceiling for every grant naming this target: the effective
 * scope of a request is the tighter of the grant's and the target's.
 * `allowNames` is the per-path override that lets a credential-named file (an
 * `.env` meant to be shared with a build tool) be read at all — it unlocks
 * nothing in the fixed deny set, which yields to no override.
 *
 * Who may write one of these is policy and nobody has specified it. Until
 * somebody does, main writes them and no renderer payload becomes one.
 */
export interface TargetEntry {
  type: "folder" | "file";
  path: string;
  scope?: Scope;
  allowNames?: string[];
}

export interface GrantsFile {
  schemaVersion: 1;
  grants: Grant[];
  targets: TargetEntry[];
}

/**
 * What a request names. Paths only this week.
 *
 * `realPath` is already resolved: the mediator calls `fs.realpathSync.native`
 * on the nearest existing ancestor before it calls `allows`, so nothing in the
 * check ever touches the filesystem or compares an unresolved string.
 */
export interface AccessRequest {
  kind: "path";
  realPath: string;
}

/**
 * What a successful check returns: the grant that allowed it, and the scope the
 * caller must then enforce.
 *
 * The seam is deliberate and worth stating, because it is the kind of thing
 * that gets collapsed later by someone tidying up. `allows` answers *whether a
 * grant exists and is in force*. The mediator enforces the boundary, the deny
 * set, the device test, the witness, and the per-file parts of the scope
 * returned here. Neither is sufficient alone, and a caller that uses one
 * without the other has no containment at all.
 */
export interface GrantDecision {
  grant: Grant;
  scope: Scope;
}
