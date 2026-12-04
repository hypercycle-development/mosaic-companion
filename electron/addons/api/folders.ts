/**
 * `addonAPI.folders` — read-only access to folders the user has granted this
 * add-on, through the grant mediator. The add-on-facing half of the same
 * feature `integrations/tools/modules/folders.ts` gives an agent; that file is
 * the worked example and this one keeps its discipline.
 *
 * Two things are required and neither substitutes for the other. The manifest
 * permission `folders:read` is the add-on's *declaration*, checked by the
 * dispatcher before a handler here runs; a grant is the user's *consent*,
 * checked by the mediator on every call. An add-on with the permission and no
 * grant reaches nothing, and a grant made to an add-on that never declared the
 * permission is never reached either.
 *
 * The holder is `ctx.addonId` — resolved main-side in `api/index.ts` from
 * `event.sender.id`, which the renderer cannot state or forge. Nothing in this
 * file reads an id, a holder or a type out of the arguments.
 *
 * Every refusal the mediator makes becomes one fixed sentence, whatever caused
 * it: no grant, a denied path, a hidden name, the wrong file type, over the
 * user's size limit, nothing there. The reason is the one given at the top of
 * `modules/folders.ts` — an add-on that could tell those apart could use this
 * namespace to map the disk, one refusal at a time. So do not add a
 * distinguishable case here, and do not report a path this add-on did not
 * already send.
 *
 * Deliberately absent: any way to *request* a grant (the request queue is
 * deferred — the user grants on the Access screen), any write verb, and any
 * route to bytes. A granted file is returned as UTF-8 text, as it is to an
 * agent; a `readBinary` is a later decision, not an omission.
 */

import { listGrants } from "../../grants";
import { listFolder, mediate, readFile } from "../../grants/mediator";
import type { Holder, PathTarget } from "../../grants/types";
import { assertString, ApiValidationError, type ApiNamespace, type AddonApiContext } from "./types";

/** The permission every method here is gated on. In `PERMISSION_VOCABULARY`. */
const PERMISSION = "folders:read";

/** One answer for every refusal the mediator makes. */
const NO_ACCESS = "That path is not available to this addon.";

/** The same ceiling the agent-side tool applies, and for a sharper reason here. */
const MAX_READ_BYTES = 256 * 1024;

/**
 * Built here and only here. `ctx.addonId` came from the webContents map, so a
 * compromised addon webview has nothing to put in a payload that would change
 * it.
 */
function holderFor(ctx: AddonApiContext): Holder {
  return { type: "addon", id: ctx.addonId };
}

/** An absolute path the caller sent, or the one fixed refusal. */
function requirePath(value: unknown): string {
  const requested = assertString(value, "path");
  if (!requested.trim()) throw new ApiValidationError(NO_ACCESS);
  return requested;
}

export const methods: ApiNamespace = {
  /**
   * What this add-on has been granted. Its own grants only, so there is
   * nothing here it does not already hold — but the paths are the user's own
   * folder names, which is why it is gated like the rest and why nothing else
   * in this namespace reports a path the caller did not send.
   */
  listGranted: {
    permission: PERMISSION,
    handler: (ctx) =>
      listGrants(holderFor(ctx))
        .filter((grant) => grant.target.type === "folder" || grant.target.type === "file")
        .map((grant) => {
          const target = grant.target as PathTarget;
          return {
            path: target.path,
            kind: target.type,
            grantedAt: grant.grantedAt,
            // Reported so an add-on can avoid a refusal it could have
            // predicted; every one of these is enforced in the mediator.
            limits: {
              ...(grant.scope.extensions ? { fileTypes: grant.scope.extensions } : {}),
              ...(grant.scope.maxFileBytes !== undefined
                ? { maxFileBytes: grant.scope.maxFileBytes }
                : {}),
              ...(grant.scope.includeHidden === true ? { hiddenEntries: true } : {}),
              ...(grant.scope.until ? { until: grant.scope.until } : {}),
            },
          };
        }),
  },

  /**
   * The entries of a granted folder, or of a folder inside one. The listing
   * and a read agree, because both are the mediator's — a listing is not a way
   * to learn what cannot be read.
   */
  list: {
    permission: PERMISSION,
    handler: (ctx, requested) => {
      const entries = listFolder([holderFor(ctx)], requirePath(requested));
      if (!entries) throw new ApiValidationError(NO_ACCESS);
      return entries;
    },
  },

  /** A text file inside a granted folder, as UTF-8. */
  read: {
    permission: PERMISSION,
    handler: (ctx, requested) => {
      const path = requirePath(requested);
      const holder = holderFor(ctx);

      // SIZE IS CHECKED BEFORE THE READ, as it is on the agent side, and here
      // it matters more. `readFile` is a synchronous read of the whole file
      // into the main process: an add-on with a grant on a folder holding a
      // large video could stall every window in the app for the length of it,
      // at IPC rate, repeatedly. It also removed a distinguishable refusal —
      // a file too large to turn into a string threw out of the handler with
      // a different message, which told the caller the file was there and
      // readable when every other refusal says nothing at all.
      const decision = mediate([holder], "read", path);
      if (!decision || decision.size > MAX_READ_BYTES) throw new ApiValidationError(NO_ACCESS);

      const bytes = readFile([holder], path);
      if (!bytes) throw new ApiValidationError(NO_ACCESS);
      // A NUL byte is the cheap test for "this is not text", and decoding one
      // as UTF-8 hands back replacement characters that look like a short,
      // corrupted file rather than a refusal — worse than either answer. It
      // refuses in the same words as everything else here: an add-on learning
      // "that one is binary" is an add-on learning something about the disk.
      if (bytes.includes(0)) throw new ApiValidationError(NO_ACCESS);
      return bytes.toString("utf8");
    },
  },
};
