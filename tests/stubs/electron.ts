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
  /** Loader tests: manifest `minAppVersion` compares against this. */
  getVersion(): string;
  /** Loader tests: dev-install gate (`!app.isPackaged`). */
  isPackaged: boolean;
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
    getVersion: () => "0.1.13",
    isPackaged: false,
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
// ipcMain
// =============================================================================

/**
 * Records registrations so tests can assert both sides of the lifecycle:
 * that `ctx.ipc.handle` really put a handler on the channel, and that
 * deactivate/crash teardown removed it. Same hostile-default philosophy as
 * `safeStorage` above — nothing here is functional beyond bookkeeping, so a
 * test that wants to *invoke* a handler pulls it out of `ipcHandlers` and
 * calls it directly.
 */
export interface IpcMainStub {
  handle(channel: string, fn: (...args: unknown[]) => unknown): void;
  removeHandler(channel: string): void;
}

/** channel -> handler, exactly what a real ipcMain would dispatch on. */
export const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();

/** Channels passed to removeHandler, in order — teardown assertions read this. */
export const removedChannels: string[] = [];

export const ipcMain: IpcMainStub = {
  handle(channel, fn) {
    ipcHandlers.set(channel, fn);
  },
  removeHandler(channel) {
    ipcHandlers.delete(channel);
    removedChannels.push(channel);
  },
};

/** Clear ipcMain bookkeeping. Call between tests, alongside `resetUserData`. */
export function resetIpcMain(): void {
  ipcHandlers.clear();
  removedChannels.length = 0;
}

// =============================================================================
// protocol / session / net
// =============================================================================

/**
 * Minimum surface for `addons/protocol.ts`, which registers the
 * `mosaic-addon://` handler per session. The webviews test drives
 * `registerAddonProtocolForSession` against its own fake session, so these
 * objects only satisfy the imports; `session.defaultSession` mirrors the real
 * shape (`{ protocol }`) in case a code path touches it.
 */
export const protocol = {
  handle(
    _scheme: string,
    _fn: (request: Request) => Response | Promise<Response>,
  ): void {},
  isProtocolHandled(_scheme: string): boolean {
    return false;
  },
};

export const session = {
  defaultSession: { protocol },
};

/** Only referenced inside the protocol handler body, which no unit test invokes. */
export const net = {
  fetch(_url: string): Promise<Response> {
    return Promise.reject(
      new Error("net.fetch stub: not available in unit tests"),
    );
  },
};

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
