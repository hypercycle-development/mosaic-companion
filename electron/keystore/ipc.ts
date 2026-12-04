/**
 * The key store's channels.
 *
 * `get` has none and never will: reading a secret is something the main
 * process does on a caller's behalf, not something a renderer asks for. What
 * is here is the part the user drives — unlocking, setting a passphrase,
 * making a backup, and revealing a wallet key.
 *
 * Every channel answers only the main window's main frame, by identity rather
 * than by id, so a subframe or an add-on webview reaches none of them.
 *
 * The backup is written to disk by this process. Handing its bytes to the
 * renderer would put a file that decrypts to the user's keys into a context
 * that has no business holding one, for no gain — the renderer only ever
 * needed to choose where it goes.
 */

import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron";
import fs from "fs";
import { getErrorMessage } from "../utils";
import {
  backupReadiness,
  exportPortable,
  inspectPortable,
  reveal,
  setBackupPassphrase,
} from "./backup";
import type { SecretKind } from "./types";
import {
  entryKind,
  hasPassphraseWrap,
  isExposed,
  listEntryIds,
  lock,
  rewrapExposed,
  silentUnlockHasFailed,
  status,
  unlock,
  unopenableReason,
} from "./store";
import { suggestPassphrase, type SuggestionKind } from "./generate";
import { migrateSecrets } from "./migrate";
import { createProtectedStore, needsPassphraseToStart } from "./startup";
import { readAgentsStored } from "../agents";
import { pluginManagerInstance } from "../integrations/mcp/plugin";
import { writeFileAtomic } from "../utils/atomicWrite";

function isMainFrameOfMainWindow(event: IpcMainInvokeEvent, mainWindow: BrowserWindow | null): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (event.sender !== mainWindow.webContents) return false;
  return event.senderFrame === event.sender.mainFrame;
}

export interface KeystoreState {
  status: ReturnType<typeof status>;
  /** The data key is protected by something that is not protection. */
  exposed: boolean;
  /**
   * True when there are secrets waiting and this machine cannot protect them
   * without being given a passphrase. `status` alone cannot say this: it reads
   * "absent", which is also what a machine with nothing to store reads.
   */
  needsPassphrase: boolean;
  /**
   * True when a silent unlock was tried and no wrap opened the store.
   *
   * Without it, a keychain that REFUSED looks exactly like a store waiting for
   * a passphrase — and if there is no passphrase wrap, asking for one is asking
   * for something that was never set. A screen that cannot tell those apart
   * tells the user to type a passphrase that will never work.
   */
  silentUnlockFailed: boolean;
  /** A backup is possible, or would be once a passphrase is set. */
  hasPassphrase: boolean;
  /** Ids only — what a backup would contain, and what is locked away. */
  entries: string[];
  /**
   * Entry id -> the name of whatever it belongs to, where that is still known.
   *
   * The ids carry an agent or plugin id, which is what the store is keyed on
   * and has to stay. But a list of `Agent 3f2a…` tells the user nothing about
   * which agent it is, so the name is resolved here, where both registers are
   * already in hand. ABSENT IS NORMAL: a secret outlives the agent it belonged
   * to, and the panel falls back to the id rather than hiding the entry — an
   * orphaned secret is exactly the one worth seeing.
   */
  entryNames: Record<string, string>;
  /** Present only when nothing here can open the store. */
  unopenable?: ReturnType<typeof unopenableReason>;
}

/**
 * Names for the entry ids, best effort. Either register failing costs only its
 * own names — the keys list is still correct without them, and a panel that
 * threw here would show nothing at all.
 */
function namesForEntries(entries: string[]): Record<string, string> {
  const owners = new Map<string, string>();
  try {
    for (const agent of readAgentsStored()) owners.set(`agent:${agent.id}`, agent.name);
  } catch {
    /* no agent names this time */
  }
  try {
    for (const plugin of pluginManagerInstance().list()) owners.set(`mcp:${plugin.id}`, plugin.name);
  } catch {
    /* no server names this time */
  }

  const named: Record<string, string> = {};
  for (const id of entries) {
    const [kind, owner] = id.split(":");
    const name = owners.get(`${kind}:${owner}`);
    if (name) named[id] = name;
  }
  return named;
}

export function keystoreState(): KeystoreState {
  const current = status();
  const entries = listEntryIds();
  return {
    status: current,
    exposed: isExposed(),
    needsPassphrase: needsPassphraseToStart(),
    silentUnlockFailed: silentUnlockHasFailed(),
    hasPassphrase: hasPassphraseWrap(),
    entries,
    entryNames: namesForEntries(entries),
    ...(current === "unopenable" ? { unopenable: unopenableReason() } : {}),
  };
}

/**
 * What the confirmation says, for the kind of thing being revealed. A wallet
 * key is the one the user may be seeing for the first and only time, so it is
 * the one told to write it down.
 */
function wordsFor(kind: SecretKind | null): { message: string; detail: string } {
  const seen =
    "Anyone who can see your screen, or any software recording it, will see it. Close this as " +
    "soon as you have what you need.";
  if (kind === "wallet-key") {
    return {
      message: "Show your wallet key on screen?",
      detail:
        "Anyone who can see your screen, or any software recording it, will see the key. " +
        "Write it down somewhere safe and close this as soon as you have.",
    };
  }
  if (kind === "mcp-secret") {
    return { message: "Show this server's secret on screen?", detail: seen };
  }
  return { message: "Show this API key on screen?", detail: seen };
}

export function registerKeystoreIpc(getMainWindow: () => BrowserWindow | null): void {
  const guard = (event: IpcMainInvokeEvent): boolean => isMainFrameOfMainWindow(event, getMainWindow());
  const refuse = { ok: false as const, reason: "Not available here" };

  ipcMain.handle("secrets:state", (event) => {
    if (!guard(event)) return refuse;
    return { ok: true, state: keystoreState() };
  });

  ipcMain.handle("secrets:unlock", (event, passphrase: unknown) => {
    if (!guard(event)) return refuse;
    // `undefined` is the silent keychain attempt; a string is the user's
    // passphrase. Anything else is neither.
    if (passphrase !== undefined && typeof passphrase !== "string") {
      return { ok: false, reason: "A passphrase must be text" };
    }
    const result = unlock(passphrase as string | undefined);
    // MIGRATE ON EVERY SUCCESSFUL UNLOCK, not only at startup. A store whose
    // only wrap is a passphrase is never unlocked at startup — nothing has the
    // passphrase then — so `startKeystore`'s migration never ran for it after
    // the first time. An agent added later kept its API key in the plain
    // config file for ever, on exactly the machines that had just been asked
    // to protect their keys. Migration is idempotent: an already-moved secret
    // is counted as done and nothing is rewritten.
    if (result === "unlocked") {
      const moved = migrateSecrets();
      const count = moved.agents.moved + moved.mcp.moved;
      if (count > 0) console.log(`[keystore] moved ${count} secret(s) in after unlock`);
      if (moved.agents.failed.length > 0 || moved.mcp.failed.length > 0) {
        console.error(
          `[keystore] could not move: ${[...moved.agents.failed, ...moved.mcp.failed].join(", ")}`,
        );
      }
    }
    return { ok: result === "unlocked", state: keystoreState() };
  });

  /**
   * The way in on a machine that cannot protect a store by itself. Creates it
   * behind the passphrase and moves what was waiting, which is the pair of
   * steps a machine with a keychain gets at launch without being asked.
   */
  ipcMain.handle("secrets:create", (event, passphrase: unknown) => {
    if (!guard(event)) return refuse;
    if (typeof passphrase !== "string") return { ok: false, reason: "A passphrase must be text" };
    const report = createProtectedStore(passphrase);
    return report.created === true
      ? { ok: true, state: keystoreState(), moved: report.migrated }
      : { ok: false, reason: report.note, state: keystoreState() };
  });

  /**
   * A passphrase the user did not have to invent. Generated here because the
   * wordlist and the CSPRNG both belong on this side, and because a renderer
   * that drew its own would be one `Math.random` away from a passphrase worth
   * nothing. Call it again for another.
   */
  ipcMain.handle("secrets:suggest", (event, kind: unknown, count: unknown) => {
    if (!guard(event)) return refuse;
    const asked: SuggestionKind = kind === "characters" ? "characters" : "words";
    return { ok: true, suggestion: suggestPassphrase(asked, count as number | undefined) };
  });

  ipcMain.handle("secrets:lock", (event) => {
    if (!guard(event)) return refuse;
    lock();
    return { ok: true, state: keystoreState() };
  });

  ipcMain.handle("secrets:set-passphrase", (event, passphrase: unknown) => {
    if (!guard(event)) return refuse;
    if (typeof passphrase !== "string") return { ok: false, reason: "A passphrase must be text" };
    const result = setBackupPassphrase(passphrase);
    return { ...result, state: keystoreState() };
  });

  /** The way out of a store wrapped by something that is not protection. */
  ipcMain.handle("secrets:rewrap", (event, passphrase: unknown) => {
    if (!guard(event)) return refuse;
    if (typeof passphrase !== "string") return { ok: false, reason: "A passphrase must be text" };
    const result = rewrapExposed(passphrase);
    return result.ok === true
      ? { ok: true, state: keystoreState() }
      : { ok: false, reason: result.reason, state: keystoreState() };
  });

  ipcMain.handle("secrets:backup-readiness", (event) => {
    if (!guard(event)) return refuse;
    return { ok: true, readiness: backupReadiness() };
  });

  /**
   * Written here, not handed back. The renderer chooses the destination and
   * never holds the bytes.
   */
  ipcMain.handle("secrets:export", async (event) => {
    if (!guard(event)) return refuse;
    const window = getMainWindow();
    if (!window) return { ok: false, reason: "No window" };

    const exported = exportPortable();
    if (exported.ok !== true) return { ok: false, reason: exported.reason };

    const chosen = await dialog.showSaveDialog(window, {
      title: "Save a backup of your keys",
      defaultPath: `mosaic-keys-backup-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: "Mosaic key backup", extensions: ["json"] }],
    });
    if (chosen.canceled || !chosen.filePath) return { ok: false, cancelled: true };

    try {
      // Atomic, and owner-only even when replacing a file that already exists.
      // `writeFileSync`'s mode applies on creation only, so exporting over an
      // older backup kept whatever mode that one had — and a backup is the one
      // file in this system that holds every secret at once. Found by review
      // 2026-12-03.
      writeFileAtomic(chosen.filePath, exported.contents);
    } catch (error) {
      return { ok: false, reason: getErrorMessage(error) };
    }
    return { ok: true, path: chosen.filePath, entries: exported.entries };
  });

  /** Read here for the same reason: the renderer picks the file, not the bytes. */
  ipcMain.handle("secrets:inspect-backup", async (event, passphrase: unknown) => {
    if (!guard(event)) return refuse;
    if (typeof passphrase !== "string") return { ok: false, reason: "A passphrase must be text" };
    const window = getMainWindow();
    if (!window) return { ok: false, reason: "No window" };

    const chosen = await dialog.showOpenDialog(window, {
      title: "Check a backup",
      properties: ["openFile"],
      filters: [{ name: "Mosaic key backup", extensions: ["json"] }],
    });
    if (chosen.canceled || chosen.filePaths.length === 0) return { ok: false, cancelled: true };

    let contents: string;
    try {
      contents = fs.readFileSync(chosen.filePaths[0], "utf8");
    } catch (error) {
      return { ok: false, reason: getErrorMessage(error) };
    }
    return { ok: true, summary: inspectPortable(contents, passphrase) };
  });

  /**
   * A reveal asks the user again, here, at the moment of revealing. A
   * confirmation the renderer collected earlier is a confirmation this process
   * cannot verify happened.
   */
  ipcMain.handle("secrets:reveal", async (event, id: unknown) => {
    if (!guard(event)) return refuse;
    if (typeof id !== "string") return { ok: false, reason: "An entry id is required" };
    const window = getMainWindow();
    if (!window) return { ok: false, reason: "No window" };

    const answer = await dialog.showMessageBox(window, {
      type: "warning",
      buttons: ["Show the key", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: "Show this key?",
      // Said of the thing actually being shown. This dialog was written when a
      // wallet key was the only revealable kind and said so for every one of
      // them; the first live run of the keys list raised "Show your wallet key
      // on screen?" over an agent's API key.
      ...wordsFor(entryKind(id)),
    });
    if (answer.response !== 0) return { ok: false, cancelled: true };

    const result = reveal(id);
    return result.ok === true ? { ok: true, value: result.value } : { ok: false, reason: result.reason };
  });
}
