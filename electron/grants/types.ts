/**
 * The grant record: shapes only, no behaviour.
 *
 * One record is one authorisation — a holder may do one verb to one target,
 * within one scope. The design reasoning is in `notes/design/grant-record.md`
 * and the invariant register beside it.
 */

/**
 * `mcp-server` and `wasm-module` are named so that the refusal is an explicit
 * case rather than a missing one. Only `agent` and `addon` are accepted.
 */
export type HolderType = "agent" | "addon" | "mcp-server" | "wasm-module";

export interface Holder {
  type: HolderType;
  id: string;
}

/** `invoke` is reserved: no target type accepts it and `addGrant` refuses it. */
export type Verb = "read" | "create" | "append" | "mutate" | "delete" | "invoke";

/**
 * The `(dev, ino)` pair seen when the grant was made, read by `addGrant` from
 * the resolved path and never supplied by a caller.
 *
 * Compare it with `witnessMatches`, not with `===` on `ino`: `ino` is `0` on
 * exFAT and FAT under Windows, where an equality test passes trivially.
 */
export interface Witness {
  dev: number;
  ino: number;
}

/** An absolute real path. There is no vault root for these to be relative to. */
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
 * Every field is optional and every present field narrows. All of them are
 * re-read on each call, so a reduced cap or a closed window applies to the next
 * operation.
 *
 * `maxFileBytes` applies to any verb; `maxBytes` bounds the size of the granted
 * root after a write and so is write-only. `from`/`until` are ISO strings.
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
  /** `g_` plus random hex. Stable; revocation needs nothing else. */
  id: string;
  holder: Holder;
  verb: Verb;
  target: Target;
  scope: Scope;
  grantedAt: string;
}

/**
 * Per-target policy, independent of who holds a grant on it. `scope` is the
 * ceiling for every grant naming this target; `allowNames` is a per-path
 * override for credential-named files, and unlocks nothing in the fixed deny
 * set.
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
 * What a request names. Paths only, and `realPath` is already resolved — the
 * mediator calls `realpathSync.native` before it calls `allows`.
 */
export interface AccessRequest {
  kind: "path";
  realPath: string;
}

/**
 * The grant that allowed the operation, and the scope the caller must then
 * enforce. `allows` answers whether a grant is in force; the boundary, the deny
 * set, the witness and the per-file parts of `scope` are the mediator's.
 */
export interface GrantDecision {
  grant: Grant;
  scope: Scope;
}
