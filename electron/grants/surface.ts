/**
 * What the grants screen is given, and the channels it uses.
 *
 * Rows are built here rather than in the renderer because two of the three
 * things a row says cannot be derived from the record alone: whether the grant
 * is inert needs the filesystem, and whether it narrows a grant above it needs
 * the other grants.
 *
 * Creating a grant is two steps on purpose. `grants:pick-folder` opens the
 * picker in the main process and remembers what it returned; `grants:create`
 * accepts only a path that step already approved for that sender. A path that
 * arrives from a renderer and was never picked is refused, so nothing in a
 * renderer can grant itself a folder by sending a path.
 */

import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron";
import fs from "fs";
import path from "path";
import { addGrant, listGrants, revokeGrant, witnessMatches } from "./index";
import { folderGrantRefusal, homeRoot } from "./mediator";
import type { Grant, Holder, PathTarget, Scope } from "./types";

/** Resource kinds the screen groups by. Boxes and buckets join this later. */
export type ResourceKind = "folder";

export interface GrantRow {
  id: string;
  resourceKind: ResourceKind;
  holder: Holder;
  verb: string;
  /** The full path, for the hover. */
  path: string;
  /** `~/alpha/beta.../zeta`, for the row. */
  shortPath: string;
  targetKind: "folder" | "file";
  grantedAt: string;
  limits: Scope;
  /** The folder it names is not the folder that is there now. */
  inert: boolean;
  nesting: {
    /** Id of the nearest grant above this one, same holder and verb. */
    inside?: string;
    /** How many grants this one contains, same holder and verb. */
    contains: number;
    /** True when this grant is tighter than the one above it — the confusing
     * direction, and the only one worth saying loudly. */
    narrowsParent: boolean;
  };
}

/**
 * `~/alpha/beta.../zeta`: the home directory as a tilde, the first two
 * segments, and the last. Long paths neither wrap nor lose which folder they
 * name — the full path is in `path` for the hover.
 */
export function shortenPath(target: string, home: string = homeRoot()): string {
  const withTilde = target === home ? "~" : target.startsWith(home + path.sep)
    ? `~${target.slice(home.length)}`
    : target;
  const parts = withTilde.split(path.sep);
  if (parts.length <= 4) return withTilde;
  return [parts[0], parts[1], `${parts[2]}...`, parts[parts.length - 1]].join(path.sep);
}

function isInert(grant: Grant): boolean {
  const target = grant.target as PathTarget;
  try {
    if (fs.realpathSync.native(target.path) !== target.path) return true;
    const stat = fs.statSync(target.path);
    return !witnessMatches(target.witness, { dev: stat.dev, ino: stat.ino });
  } catch {
    return true;
  }
}

function isWithin(root: string, candidate: string): boolean {
  if (candidate === root) return false;
  return candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * Is `inner` tighter than `outer` on any field? The direction that surprises:
 * reads inside the inner folder are more limited than reads around it, and
 * revoking the inner grant *widens* access.
 */
function narrows(inner: Scope, outer: Scope): boolean {
  if (inner.maxFileBytes !== undefined && (outer.maxFileBytes === undefined || inner.maxFileBytes < outer.maxFileBytes)) {
    return true;
  }
  if (inner.maxBytes !== undefined && (outer.maxBytes === undefined || inner.maxBytes < outer.maxBytes)) {
    return true;
  }
  if (inner.extensions) {
    // An allow-list where there was none is narrower; so is one whose
    // intersection with the outer list is smaller than that list.
    if (!outer.extensions) return true;
    const effective = inner.extensions.filter((e) => outer.extensions!.includes(e));
    if (effective.length < outer.extensions.length) return true;
  }
  if (inner.includeHidden !== true && outer.includeHidden === true) return true;
  if (inner.until && (!outer.until || Date.parse(inner.until) < Date.parse(outer.until))) return true;
  if (inner.from && (!outer.from || Date.parse(inner.from) > Date.parse(outer.from))) return true;
  return false;
}

/** Every row the screen shows, newest grant first within each holder. */
export function grantRows(home: string = homeRoot()): GrantRow[] {
  const all = listGrants().filter((g) => g.target.type === "folder" || g.target.type === "file");

  return all.map((grant) => {
    const target = grant.target as PathTarget;
    const siblings = all.filter(
      (other) =>
        other.id !== grant.id &&
        other.holder.type === grant.holder.type &&
        other.holder.id === grant.holder.id &&
        other.verb === grant.verb,
    );

    const ancestors = siblings
      .filter((other) => isWithin((other.target as PathTarget).path, target.path))
      .sort((a, b) => (b.target as PathTarget).path.length - (a.target as PathTarget).path.length);
    const nearest = ancestors[0];
    const contains = siblings.filter((other) => isWithin(target.path, (other.target as PathTarget).path)).length;

    return {
      id: grant.id,
      resourceKind: "folder" as const,
      holder: grant.holder,
      verb: grant.verb,
      path: target.path,
      shortPath: shortenPath(target.path, home),
      targetKind: target.type,
      grantedAt: grant.grantedAt,
      limits: grant.scope,
      inert: isInert(grant),
      nesting: {
        ...(nearest ? { inside: nearest.id } : {}),
        contains,
        narrowsParent: nearest ? narrows(grant.scope, nearest.scope) : false,
      },
    };
  });
}

// =============================================================================
// IPC
// =============================================================================

/**
 * The path the picker last returned, per sender. `grants:create` accepts
 * nothing else, so a renderer cannot name a folder the user did not choose in
 * this window. Cleared when the sender goes away.
 *
 * ONE PATH, NOT A SET, and dropped when the user backs out — both from a review
 * on 2026-12-02. A set outlived the grant it was made for: picking a folder and
 * then cancelling at the "who may read it" step left that path grantable for
 * the life of the window, with no picker on screen, which is the standing
 * permission the spend-on-use rule exists to prevent. The window is now the
 * interval between the pick and the user's next action on it.
 */
const pickedBySender = new Map<number, string>();

function isMainFrameOfMainWindow(event: IpcMainInvokeEvent, mainWindow: BrowserWindow | null): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (event.sender !== mainWindow.webContents) return false;
  return event.senderFrame === event.sender.mainFrame;
}

export interface PickResult {
  path?: string;
  shortPath?: string;
  /** Why that folder cannot be granted, in the rule's own words. */
  refused?: string;
  cancelled?: boolean;
}

/**
 * Register the channels. `getMainWindow` is a function because the window is
 * replaced over the app's life and a captured reference goes stale.
 */
export function registerGrantsIpc(getMainWindow: () => BrowserWindow | null): void {
  const guard = (event: IpcMainInvokeEvent): boolean => isMainFrameOfMainWindow(event, getMainWindow());

  ipcMain.handle("grants:list", (event) => {
    if (!guard(event)) return { success: false, error: "Not available here" };
    return { success: true, rows: grantRows() };
  });

  ipcMain.handle("grants:revoke", (event, id: unknown) => {
    if (!guard(event)) return { success: false, error: "Not available here" };
    if (typeof id !== "string") return { success: false, error: "A grant id is required" };
    const result = revokeGrant(id);
    return { success: result.revoked, persisted: result.persisted, error: result.error };
  });

  /** Step one of making a grant: the user picks, main remembers. */
  ipcMain.handle("grants:pick-folder", async (event): Promise<PickResult> => {
    if (!guard(event)) return { refused: "Not available here" };
    const window = getMainWindow();
    if (!window) return { cancelled: true };

    const chosen = await dialog.showOpenDialog(window, {
      properties: ["openDirectory"],
      title: "Choose a folder to share",
    });
    if (chosen.canceled || chosen.filePaths.length === 0) return { cancelled: true };

    const requested = chosen.filePaths[0];
    const refused = folderGrantRefusal(requested);
    if (refused) return { refused };

    // The resolved path is what is remembered and what a grant will name. It
    // replaces any earlier pick rather than joining it: only the folder the
    // user is looking at now is grantable.
    const real = fs.realpathSync.native(requested);
    pickedBySender.set(event.sender.id, real);
    return { path: real, shortPath: shortenPath(real) };
  });

  /**
   * The user backed out of the holder step. Forget the pick: it was permission
   * for the grant they were making, and they stopped making it.
   */
  ipcMain.handle("grants:forget-pick", (event) => {
    if (!guard(event)) return { success: false, error: "Not available here" };
    pickedBySender.delete(event.sender.id);
    return { success: true };
  });

  /**
   * Step two: the folder, then the holders. Several at once, because granting
   * one folder to three agents should not mean opening the picker three times.
   */
  ipcMain.handle("grants:create", (event, folder: unknown, holders: unknown) => {
    if (!guard(event)) return { success: false, error: "Not available here" };
    if (typeof folder !== "string") return { success: false, error: "A folder is required" };
    if (pickedBySender.get(event.sender.id) !== folder) {
      // Not an error the user caused: it is the rule that main grants only what
      // main's own picker returned.
      return { success: false, error: "That folder was not chosen in this window" };
    }
    // Holders are checked BEFORE the pick is spent: a call with none is not an
    // attempt to grant, and burning the pick on it would make the user open the
    // picker again to fix a mistake they could not see.
    if (!Array.isArray(holders) || holders.length === 0) {
      return { success: false, error: "At least one holder is required" };
    }
    // Spent on use. A pick is permission for the grant the user was making,
    // not standing permission for the life of the window — otherwise a folder
    // chosen once could be granted to anyone, later, with no picker shown. It
    // is spent even if what follows refuses: the picker reopens on a refusal,
    // and the path must not stay grantable in the meantime.
    pickedBySender.delete(event.sender.id);

    // Checked again here rather than trusted from pick time. What is at that
    // path can have changed since, and `addGrant` resolves the path afresh, so
    // without this a folder replaced by a link would be granted as its target.
    const refused = folderGrantRefusal(folder);
    if (refused) return { success: false, error: refused };
    try {
      if (fs.realpathSync.native(folder) !== folder) {
        return { success: false, error: "That folder is not the one that was chosen" };
      }
    } catch {
      return { success: false, error: "That folder is no longer there" };
    }

    const results = holders.map((holder) => {
      if (
        typeof holder !== "object" ||
        holder === null ||
        typeof (holder as Holder).id !== "string" ||
        typeof (holder as Holder).type !== "string"
      ) {
        return { holder: null, success: false, error: "A holder needs a type and an id" };
      }
      const outcome = addGrant({
        holder: holder as Holder,
        verb: "read",
        target: { type: "folder", path: folder },
      });
      // `=== true`, not truthiness: this project's tsconfig has strictNullChecks
      // off, so a truthy test does not narrow the union.
      return outcome.success === true
        ? { holder: holder as Holder, success: true, id: outcome.grant.id }
        : { holder: holder as Holder, success: false, error: outcome.error };
    });

    return { success: results.some((r) => r.success), results };
  });
}

/** Called when a renderer goes away, as turn handles are. */
export function forgetPicksForSender(senderId: number): void {
  pickedBySender.delete(senderId);
}

/** Test seam. */
export function resetSurfaceForTest(): void {
  pickedBySender.clear();
}
