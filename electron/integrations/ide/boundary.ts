/**
 * What the editor may open, and the user's say in it.
 *
 * The IDE's `ide:fs:*` handlers take an absolute path from the renderer and
 * act on it — read, write, create, delete, rename. That is what an editor
 * does, and it is why they were written without a boundary: an editor the user
 * cannot point at their own files is not an editor.
 *
 * The cost of having no boundary at all is that the same window which hosts
 * the chat can name `~/.ssh/id_ed25519` and read it, or overwrite it. So there
 * is a default here rather than a wall — and the levels are the user's,
 * because a user may legitimately want to work on something in a place this
 * would otherwise refuse.
 *
 * THE RULES ARE THE MEDIATOR'S, imported rather than restated. Two copies of a
 * deny list drift, and the drift is invisible until the day it matters.
 */

import { fixedDenyReason, resolveNearestExisting, secretsDenyReason } from "../../grants/mediator";

/**
 * How much the editor is held to.
 *
 * - `protected`: everything the grant layer refuses — outside home, home
 *   itself, the application-data trees, the credential directories.
 * - `secrets`: the credential directories and application data stay refused;
 *   where the user may point the editor otherwise is up to them.
 * - `open`: no boundary. What the handlers did before any of this existed.
 */
export type IdeAccess = "protected" | "secrets" | "open";

export const IDE_ACCESS_LEVELS: readonly IdeAccess[] = ["protected", "secrets", "open"];

export function isIdeAccess(value: unknown): value is IdeAccess {
  return typeof value === "string" && (IDE_ACCESS_LEVELS as readonly string[]).includes(value);
}

/**
 * Why the editor may not touch this path at this level, or null.
 *
 * Unlike the mediator's refusals, this one SAYS WHY. The mediator answers a
 * holder that must learn nothing about the disk; this answers the person who
 * typed the path, who already knows what is there and needs to know which rule
 * stopped them and which setting changes it.
 *
 * The path is resolved to its nearest existing ancestor first, so creating a
 * file is judged by where it would go rather than by a string, and a symlink
 * cannot point past the boundary — resolve first, compare second, as the
 * add-on file jail does. The other order looks identical and escapes.
 */
export function ideRefusal(requested: string, level: IdeAccess): string | null {
  if (level === "open") return null;

  const real = resolveNearestExisting(requested);
  if (!real) return "that path cannot be resolved";

  if (level === "secrets") return secretsDenyReason(real);

  // BOTH, and in this order. `fixedDenyReason` is the grant layer's rule and
  // has no credential-NAME check; `secretsDenyReason` adds one. Applying only
  // the first made the DEFAULT level laxer than the one below it: `~/.npmrc`,
  // `~/.netrc` and a stray `.pem` opened at "Your own files" and were refused
  // at "Anywhere except where secrets live". Found by review 2026-12-02.
  // Each level must be at least as strict as the one under it, which is what
  // this expresses — not a cleverness, an invariant.
  return fixedDenyReason(real) ?? secretsDenyReason(real);
}
