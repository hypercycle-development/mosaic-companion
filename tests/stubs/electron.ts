/**
 * Electron stub for node-side unit tests.
 *
 * Modules under `electron/` import `electron` directly and resolve their file
 * paths from `app.getPath("userData")` **at module load** — `vault/index.ts:19`
 * is the case this stub was written for. Bundling a test with
 *
 *   npx esbuild <test>.ts --bundle --platform=node --alias:electron=./tests/stubs/electron.ts
 *
 * substitutes this module for the real one, so the module under test runs
 * unmodified against a throwaway directory. No path injection, no refactor.
 *
 * The temp directory is created when this stub loads, which is before any
 * importer's module body runs — so the constants they capture are already
 * pointing at it.
 */

import fs from "fs";
import os from "os";
import path from "path";

/** Throwaway userData root for this process. Created at stub load. */
export const userDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "mosaic-vault-test-"),
);

export interface AppStub {
  getPath(name: string): string;
  getName(): string;
  isReady(): boolean;
}

function defaultApp(): AppStub {
  return {
    getPath(name: string): string {
      if (name === "userData") return userDataDir;
      const dir = path.join(userDataDir, name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    getName: () => "mosaic-companion",
    isReady: () => true,
  };
}

/** Mutable on purpose, same as `safeStorage` below. */
export const app: AppStub = defaultApp();

/** Restore the default `app`. Called by `resetSafeStorage`. */
export function resetApp(): void {
  Object.assign(app, defaultApp());
}

/**
 * Empty `userDataDir` without replacing it — the paths the modules under test
 * captured at load must stay valid. Call between tests.
 */
export function resetUserData(): void {
  for (const entry of fs.readdirSync(userDataDir)) {
    fs.rmSync(path.join(userDataDir, entry), { recursive: true, force: true });
  }
}

// =============================================================================
// safeStorage
// =============================================================================

/**
 * The shape the vault crypto wrapper will use. `getSelectedStorageBackend` is
 * Linux-only on the real API and absent elsewhere, which is exactly why the
 * availability signal cannot be a boolean: `isEncryptionAvailable()` returns
 * true for the `basic_text` backend, which only obfuscates.
 */
export interface SafeStorageStub {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/**
 * Defaults are deliberately hostile in one direction: `decryptString` throws
 * unless a test overrides it. A test that means "this box decrypts" has to say
 * so, so a test that composes a read path without thinking about decryption
 * fails rather than silently passing against an accidental identity function.
 *
 * `encryptString` is a reversible marker, not encryption — enough to assert
 * that plaintext did not reach the file, and enough for a paired override of
 * `decryptString` to undo.
 */
const STUB_PREFIX = "stub-enc:";

function defaultSafeStorage(): SafeStorageStub {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (plainText: string) =>
      Buffer.from(STUB_PREFIX + plainText, "utf8"),
    decryptString: () => {
      throw new Error(
        "safeStorage.decryptString stub: override it in the test that needs it",
      );
    },
  };
}

/** Mutable on purpose: tests reassign individual methods per case. */
export const safeStorage: SafeStorageStub = defaultSafeStorage();

/** The inverse of the default `encryptString`. Tests opt into it explicitly. */
export function decryptStub(encrypted: Buffer): string {
  const text = encrypted.toString("utf8");
  if (!text.startsWith(STUB_PREFIX)) {
    throw new Error("stub decrypt: not produced by this stub's encryptString");
  }
  return text.slice(STUB_PREFIX.length);
}

/** Restore every default. Call between tests, alongside `resetUserData`. */
export function resetSafeStorage(): void {
  Object.assign(safeStorage, defaultSafeStorage());
  resetApp();
}

/**
 * Make `encryptString`/`decryptString` a real round-trip for one test. Returns
 * nothing — it mutates the stub, which `resetSafeStorage` undoes.
 */
export function enableStubRoundTrip(): void {
  safeStorage.decryptString = decryptStub;
}

// =============================================================================
// ipcMain
// =============================================================================

/**
 * Enough of `ipcMain` to capture a module's handlers and call them with a
 * chosen sender, which is the only way to test a handler that decides anything
 * from `event.sender.id`.
 *
 * The event this stub passes carries `sender.id` and nothing else — a handler
 * that reaches for more of `IpcMainInvokeEvent` will fail here, which is the
 * intended signal rather than a gap in the stub.
 */
export interface IpcInvokeEventStub {
  sender: { id: number };
}

type IpcInvokeHandler = (event: IpcInvokeEventStub, ...args: never[]) => unknown;

const ipcHandlers = new Map<string, IpcInvokeHandler>();

export const ipcMain = {
  handle(channel: string, handler: IpcInvokeHandler): void {
    ipcHandlers.set(channel, handler);
  },
  handleOnce(channel: string, handler: IpcInvokeHandler): void {
    ipcHandlers.set(channel, handler);
  },
  removeHandler(channel: string): void {
    ipcHandlers.delete(channel);
  },
  on(): void {},
  removeAllListeners(): void {},
};

/** Call a captured handler as `senderId` would have. Throws if nothing registered it. */
export function invokeIpc(channel: string, senderId: number, ...args: unknown[]): unknown {
  const handler = ipcHandlers.get(channel);
  if (!handler) {
    throw new Error(`ipcMain stub: no handler registered for "${channel}"`);
  }
  return handler({ sender: { id: senderId } }, ...(args as never[]));
}

/**
 * As `invokeIpc`, but the caller supplies the whole event. Needed by handlers
 * that compare `event.sender` against a window's `webContents` by identity, or
 * check `event.senderFrame` — neither of which a sender id can express.
 */
export function invokeIpcWithEvent(channel: string, event: unknown, ...args: unknown[]): unknown {
  const handler = ipcHandlers.get(channel);
  if (!handler) {
    throw new Error(`ipcMain stub: no handler registered for "${channel}"`);
  }
  return handler(event as IpcInvokeEventStub, ...(args as never[]));
}

export function resetIpcMain(): void {
  ipcHandlers.clear();
}

// =============================================================================
// BrowserWindow and dialog
// =============================================================================

/**
 * Enough of a window for a handler that checks whether a message came from the
 * main window's main frame. A test builds one, then invokes with an event that
 * either carries that `webContents` or does not.
 */
export interface BrowserWindowStub {
  webContents: { id: number; mainFrame: unknown };
  isDestroyed(): boolean;
}

export function makeWindowStub(id: number): BrowserWindowStub {
  return {
    webContents: { id, mainFrame: { name: "main" } },
    isDestroyed: () => false,
  };
}

/** Present so a named import resolves; nothing here constructs one. */
export const BrowserWindow = {
  getAllWindows: (): BrowserWindowStub[] => [],
};

export interface OpenDialogResultStub {
  canceled: boolean;
  filePaths: string[];
}

/**
 * Mutable on purpose, like `safeStorage`. The default is a cancelled picker, so
 * a test that means "the user chose a folder" has to say so rather than passing
 * by accident.
 */
export const dialog = {
  showOpenDialog: async (): Promise<OpenDialogResultStub> => ({ canceled: true, filePaths: [] }),
  showSaveDialog: async (): Promise<{ canceled: boolean; filePath?: string }> => ({
    canceled: true,
    filePath: undefined,
  }),
  // Defaults to the cancel button: a test meaning "the user agreed" says so.
  showMessageBox: async (): Promise<{ response: number }> => ({ response: 1 }),
};

export function setOpenDialogResult(result: OpenDialogResultStub): void {
  dialog.showOpenDialog = async () => result;
}

export function resetDialog(): void {
  dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
  dialog.showSaveDialog = async () => ({ canceled: true, filePath: undefined });
  dialog.showMessageBox = async () => ({ response: 1 });
}

export function setSaveDialogResult(result: { canceled: boolean; filePath?: string }): void {
  dialog.showSaveDialog = async () => result;
}

/** 0 is the first button. The default refuses, so a test must opt in. */
export function setMessageBoxResponse(response: number): void {
  dialog.showMessageBox = async () => ({ response });
}
