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
  /** Recorded, not dispatched — fire them with `emitAppEvent`. */
  on(event: string, listener: (...args: any[]) => void): AppStub;
  whenReady(): Promise<void>;
  listeners: Map<string, ((...args: any[]) => void)[]>;
}

function defaultApp(): AppStub {
  const listeners = new Map<string, ((...args: any[]) => void)[]>();
  return {
    getPath(name: string): string {
      if (name === "userData") return userDataDir;
      const dir = path.join(userDataDir, name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    getName: () => "mosaic-companion",
    isReady: () => true,
    on(event, listener) {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
      return this as AppStub;
    },
    whenReady: () => Promise.resolve(),
    listeners,
  };
}

/** Dispatch an `app.on(...)` event the module under test registered for. */
export function emitAppEvent(event: string, ...args: any[]): void {
  for (const listener of app.listeners.get(event) ?? []) listener(...args);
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

// =============================================================================
// session / webContents — enough for the permission policy
// =============================================================================

export type RequestHandler = (
  wc: WebContentsStub | null,
  permission: string,
  callback: (granted: boolean) => void,
  details?: { mediaTypes?: Array<"video" | "audio"> },
) => void;

export type CheckHandler = (
  wc: WebContentsStub | null,
  permission: string,
  origin?: string,
  details?: { mediaType?: "video" | "audio" },
) => boolean;

/** Captures the handlers the module under test installs, so a test can call them. */
export interface SessionStub {
  requestHandler: RequestHandler | null;
  checkHandler: CheckHandler | null;
  setPermissionRequestHandler(handler: RequestHandler | null): void;
  setPermissionCheckHandler(handler: CheckHandler | null): void;
}

export function makeSession(): SessionStub {
  return {
    requestHandler: null,
    checkHandler: null,
    setPermissionRequestHandler(handler) {
      this.requestHandler = handler;
    },
    setPermissionCheckHandler(handler) {
      this.checkHandler = handler;
    },
  };
}

export const session = { defaultSession: makeSession() };

/**
 * A webContents as far as the permission policy is concerned: an id, a type,
 * and a `destroyed` event. `destroy()` fires it, which is how a test checks
 * that a closed window stops being trusted.
 */
export interface WebContentsStub {
  id: number;
  getType(): string;
  once(event: string, listener: () => void): void;
  destroy(): void;
}

let nextWebContentsId = 1;

export function makeWebContents(type: "window" | "webview" = "window"): WebContentsStub {
  const onDestroyed: (() => void)[] = [];
  return {
    id: nextWebContentsId++,
    getType: () => type,
    once(event, listener) {
      if (event === "destroyed") onDestroyed.push(listener);
    },
    destroy() {
      for (const listener of onDestroyed) listener();
    },
  };
}

// =============================================================================
// Inert module stubs
//
// `electron/permissions.ts` reaches the addon loader for an addon's granted
// permissions and its manifest name, and the loader in turn pulls the addon
// protocol module. esbuild bundles that whole graph, so every named import
// along it has to exist here or the bundle will not build. None of these is
// exercised by the permission tests — the addon branch is not reached — so
// they only have to be present and harmless.
// =============================================================================

export const ipcMain = {
  handle(_channel: string, _listener: (...args: any[]) => any): void {},
  on(_channel: string, _listener: (...args: any[]) => any): void {},
  removeHandler(_channel: string): void {},
};

export const protocol = {
  handle(_scheme: string, _handler: (...args: any[]) => any): void {},
  registerSchemesAsPrivileged(_schemes: unknown[]): void {},
};

export const net = {
  fetch(_input: unknown, _init?: unknown): Promise<never> {
    throw new Error("stub net.fetch: not available in tests");
  },
};

export const dialog = {
  showMessageBox(_options: unknown): Promise<{ response: number }> {
    throw new Error("stub dialog.showMessageBox: not available in tests");
  },
};

export const systemPreferences = {
  askForMediaAccess(_device: string): Promise<boolean> {
    throw new Error("stub systemPreferences.askForMediaAccess: not available in tests");
  },
};

export const BrowserWindow = {
  getAllWindows(): unknown[] {
    return [];
  },
};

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
