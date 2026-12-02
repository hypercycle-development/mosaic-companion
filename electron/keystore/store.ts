/**
 * The key store: one file, one data key, two ways to wrap it.
 *
 * Every entry is AES-256-GCM under a random 32-byte data key with its own
 * nonce, and the tag binds the entry's id and kind — so an edited file cannot
 * relabel an API key as a revealable wallet key. The data key reaches disk only
 * wrapped.
 *
 * `get` has no IPC and nothing here is a tool or an add-on API method.
 *
 * Unlock is not authorisation. The data key being in memory says nothing about
 * whether a caller may read a particular secret; that is the grant layer's
 * business, and this module has no holder-facing surface for it to gate.
 *
 * A write that cannot be encrypted is refused. There is no plaintext fallback
 * anywhere in this file, which is the one behaviour that distinguishes it from
 * what it replaces.
 */

import { app, safeStorage } from "electron";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { getErrorMessage } from "../utils";
import { writeFileAtomic } from "../utils/atomicWrite";
import type {
  EntryStatus,
  GetResult,
  PutResult,
  SecretKind,
  StoreFile,
  StoreStatus,
  StoredEntry,
  UnopenableReason,
  Wrap,
} from "./types";

export * from "./types";

const storePath = path.join(app.getPath("userData"), "secrets.enc.json");

/** scrypt at these parameters takes ~1s and ~128 MB, which is the point. */
const SCRYPT = { N: 131072, r: 8, p: 1 } as const;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

/**
 * Linux backends that are not protection. Chromium's `basic_text` key is fixed
 * and public, and `isEncryptionAvailable()` answers true for it regardless.
 */
const WEAK_BACKENDS = new Set(["basic_text", "unknown"]);

let file: StoreFile | null = null;
/** Set when the file exists but could not be read. Nothing may overwrite it. */
let unreadable = false;
let dek: Buffer | null = null;

// =============================================================================
// Primitives
// =============================================================================

function aad(id: string, kind: SecretKind): Buffer {
  return Buffer.from(`secrets.v1|${id}|${kind}`, "utf8");
}

function seal(key: Buffer, plaintext: Buffer, associated: Buffer) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(associated);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv: iv.toString("base64"), ct: ct.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
}

/** Null rather than throwing: a tag failure is a normal, expected outcome. */
function open(key: Buffer, parts: { iv: string; ct: string; tag: string }, associated: Buffer): Buffer | null {
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(parts.iv, "base64"));
    decipher.setAAD(associated);
    decipher.setAuthTag(Buffer.from(parts.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(parts.ct, "base64")), decipher.final()]);
  } catch {
    return null;
  }
}

function deriveKek(passphrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(passphrase, salt, 32, { ...SCRYPT, maxmem: SCRYPT_MAXMEM });
}

/**
 * The backend only matters on Linux, where it may be a fixed public key. The
 * call is absent on other platforms, where a real keychain is the only option.
 */
function keychainBackend(): string {
  try {
    return safeStorage.getSelectedStorageBackend?.() ?? "platform";
  } catch {
    return "platform";
  }
}

/** Whether this machine can protect a store without asking the user. */
export function keychainAvailable(): boolean {
  return keychainUsable();
}

function keychainUsable(): boolean {
  try {
    if (!safeStorage.isEncryptionAvailable()) return false;
  } catch {
    return false;
  }
  return !WEAK_BACKENDS.has(keychainBackend());
}

// =============================================================================
// The file
// =============================================================================

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStore(): void {
  file = null;
  unreadable = false;
  let raw: string;
  try {
    raw = fs.readFileSync(storePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    unreadable = true;
    console.error(`[keystore] the store could not be read: ${getErrorMessage(error)}`);
    return;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed) || !Array.isArray(parsed.wraps) || !isPlainObject(parsed.entries)) {
      throw new Error("not a credential store");
    }
    file = {
      schemaVersion: 1,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
      wraps: parsed.wraps as Wrap[],
      entries: parsed.entries as Record<string, StoredEntry>,
    };
  } catch (error) {
    // Kept exactly as it is. A file that will not parse may still hold the only
    // copy of a wallet key, and a "start a new store" is the user's decision.
    unreadable = true;
    console.error(`[keystore] the store did not parse: ${getErrorMessage(error)}`);
  }
}

function save(): PutResult {
  if (!file) return { ok: false, reason: "There is no store to save" };
  if (unreadable) {
    return { ok: false, reason: "The existing store could not be read; refusing to overwrite it" };
  }
  try {
    writeFileAtomic(storePath, JSON.stringify(file, null, 2), 0o600);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: getErrorMessage(error) };
  }
}

/** Call once at startup, after the app is ready. */
export function initCredentialStore(): StoreStatus {
  readStore();
  dek = null;
  return status();
}

export function status(): StoreStatus {
  if (unreadable) return "unopenable";
  if (!file) return "absent";
  if (dek) return "unlocked";
  return openableHere() ? "locked" : "unopenable";
}

function openableHere(): boolean {
  if (!file) return false;
  // A keychain wrap opens only where there is a usable keychain. The recorded
  // backend says how it was wrapped, not whether this machine can undo it;
  // reading it as permission is what would make a restored backup look merely
  // locked, which is the one state the user must not be shown for a file
  // nothing here can open.
  return file.wraps.some((wrap) =>
    wrap.method === "passphrase" ? true : keychainUsable() && !WEAK_BACKENDS.has(wrap.backend),
  );
}

/** What the "cannot be opened here" message needs in order to be specific. */
export function unopenableReason(): UnopenableReason | null {
  if (!file || status() !== "unopenable") return null;
  return {
    methods: file.wraps.map((w) => w.method),
    needsPassphrase: !file.wraps.some((w) => w.method === "passphrase"),
  };
}

// =============================================================================
// Unlock
// =============================================================================

/**
 * Open the data key. A keychain wrap opens silently; a passphrase wrap needs
 * the passphrase. Cancelling leaves the store locked and every secret-dependent
 * operation failing fast with that status — never an automatic re-prompt.
 */
export function unlock(passphrase?: string): StoreStatus {
  if (!file || unreadable) return status();
  if (dek) return "unlocked";

  for (const wrap of file.wraps) {
    if (wrap.method === "os-keychain") {
      // A wrap written under a weak backend is not trusted to open the store
      // even if it would succeed: see `isExposed`.
      if (WEAK_BACKENDS.has(wrap.backend) || !keychainUsable()) continue;
      try {
        const base64 = safeStorage.decryptString(Buffer.from(wrap.wrapped, "base64"));
        const candidate = Buffer.from(base64, "base64");
        if (candidate.length === 32) {
          dek = candidate;
          return "unlocked";
        }
      } catch {
        // Another wrap may still open it.
      }
    } else if (passphrase) {
      const kek = deriveKek(passphrase, Buffer.from(wrap.salt, "base64"));
      const opened = open(kek, { iv: wrap.iv, ct: wrap.wrapped, tag: wrap.tag }, Buffer.from("secrets.v1|dek", "utf8"));
      kek.fill(0);
      // The tag is the correctness check: a wrong passphrase fails here, so
      // there is no separate verifier to get out of step with the data.
      if (opened && opened.length === 32) {
        dek = opened;
        return "unlocked";
      }
    }
  }
  return status();
}

/** Zero the data key. JS strings already handed out cannot be zeroed. */
export function lock(): void {
  if (dek) dek.fill(0);
  dek = null;
}

/**
 * True when the data key is protected by something that is not protection — a
 * wrap written under a weak Linux backend. The user is told and offered a
 * passphrase; the key is not rotated silently, because on such a machine there
 * is nothing to rotate into without asking them anyway.
 */
export function isExposed(): boolean {
  if (!file) return false;
  const hasStrong = file.wraps.some((w) => w.method === "passphrase" || !WEAK_BACKENDS.has(w.backend));
  return !hasStrong && file.wraps.length > 0;
}

// =============================================================================
// Creating and wrapping
// =============================================================================

function wrapWithKeychain(key: Buffer): Wrap | null {
  if (!keychainUsable()) return null;
  try {
    return {
      method: "os-keychain",
      backend: keychainBackend(),
      wrapped: safeStorage.encryptString(key.toString("base64")).toString("base64"),
      createdAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function wrapWithPassphrase(key: Buffer, passphrase: string): Wrap {
  const salt = crypto.randomBytes(32);
  const kek = deriveKek(passphrase, salt);
  const sealed = seal(kek, key, Buffer.from("secrets.v1|dek", "utf8"));
  kek.fill(0);
  return {
    method: "passphrase",
    kdf: "scrypt",
    ...SCRYPT,
    salt: salt.toString("base64"),
    iv: sealed.iv,
    tag: sealed.tag,
    wrapped: sealed.ct,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Create the store. A machine with no usable keychain must supply a passphrase
 * — there is no third option, and no store at all is better than one whose key
 * sits beside it in the clear.
 */
export function createStore(passphrase?: string): PutResult {
  if (file) return { ok: false, reason: "A store already exists" };
  if (unreadable) return { ok: false, reason: "The existing store could not be read" };

  const key = crypto.randomBytes(32);
  const wraps: Wrap[] = [];
  const keychain = wrapWithKeychain(key);
  if (keychain) wraps.push(keychain);
  if (passphrase) wraps.push(wrapWithPassphrase(key, passphrase));

  if (wraps.length === 0) {
    key.fill(0);
    return {
      ok: false,
      reason: "This computer has no system keyring, so a passphrase is needed to protect the store",
    };
  }

  file = { schemaVersion: 1, createdAt: new Date().toISOString(), wraps, entries: {} };
  const saved = save();
  if (!saved.ok) {
    file = null;
    key.fill(0);
    return saved;
  }
  dek = key;
  return { ok: true };
}

/** The export path, and the way back in on a new machine. */
export function addPassphraseWrap(passphrase: string): PutResult {
  if (!file || !dek) return { ok: false, reason: "The store is not unlocked" };
  if (!passphrase) return { ok: false, reason: "A passphrase is required" };
  file.wraps = file.wraps.filter((w) => w.method !== "passphrase");
  file.wraps.push(wrapWithPassphrase(dek, passphrase));
  return save();
}

/** Refuses the last wrap: a store nothing can open is not a state to create. */
export function removeWrap(method: Wrap["method"]): PutResult {
  if (!file || !dek) return { ok: false, reason: "The store is not unlocked" };
  const remaining = file.wraps.filter((w) => w.method !== method);
  if (remaining.length === 0) return { ok: false, reason: "That is the only way into this store" };
  file.wraps = remaining;
  return save();
}

/**
 * New data key, every entry re-sealed under it, every wrap rewritten. For a
 * store found under a weak wrap, once the user has set a passphrase.
 */
export function rotateDataKey(passphrase?: string): PutResult {
  if (!file || !dek) return { ok: false, reason: "The store is not unlocked" };

  const fresh = crypto.randomBytes(32);
  const entries: Record<string, StoredEntry> = {};
  for (const [id, entry] of Object.entries(file.entries)) {
    const plain = open(dek, entry, aad(id, entry.kind));
    // A corrupt entry is carried across untouched rather than dropped: it may
    // still be recoverable, and rotation is not the place to decide that.
    if (!plain) {
      entries[id] = entry;
      continue;
    }
    const sealed = seal(fresh, plain, aad(id, entry.kind));
    plain.fill(0);
    entries[id] = { ...entry, ...sealed, updatedAt: new Date().toISOString() };
  }

  const wraps: Wrap[] = [];
  const keychain = wrapWithKeychain(fresh);
  if (keychain) wraps.push(keychain);
  if (passphrase) wraps.push(wrapWithPassphrase(fresh, passphrase));
  if (wraps.length === 0) {
    fresh.fill(0);
    return { ok: false, reason: "A passphrase is needed: this computer has no system keyring" };
  }

  const previous = { entries: file.entries, wraps: file.wraps };
  file.entries = entries;
  file.wraps = wraps;
  const saved = save();
  if (!saved.ok) {
    file.entries = previous.entries;
    file.wraps = previous.wraps;
    fresh.fill(0);
    return saved;
  }
  dek.fill(0);
  dek = fresh;
  return { ok: true };
}

// =============================================================================
// Entries
// =============================================================================

export function get(id: string): GetResult {
  if (!file || unreadable) return { ok: false, reason: "absent" };
  if (!dek) return { ok: false, reason: "locked" };
  const entry = file.entries[id];
  if (!entry) return { ok: false, reason: "absent" };
  const plain = open(dek, entry, aad(id, entry.kind));
  if (!plain) return { ok: false, reason: "corrupt" };
  const value = plain.toString("utf8");
  plain.fill(0);
  return { ok: true, value };
}

export interface PutOptions {
  revealable?: boolean;
}

/**
 * Write a secret. Refused rather than written weakly: there is no path through
 * this function that stores a value unencrypted.
 *
 * A wallet key is refused while the data key's only protection is a weak wrap.
 * The reason is exposure rather than loss — such a file is readable by anything
 * running as this user, so storing a spending key in it would be false
 * assurance. Once a passphrase wrap exists it is accepted, and that same wrap
 * is what makes a backup off this machine possible.
 */
export function put(id: string, kind: SecretKind, value: string, options: PutOptions = {}): PutResult {
  if (unreadable) return { ok: false, reason: "The existing store could not be read" };
  if (!file) return { ok: false, reason: "There is no store yet" };
  if (!dek) return { ok: false, reason: "locked" };
  if (typeof value !== "string" || value.length === 0) {
    return { ok: false, reason: "A secret needs a value" };
  }
  if (kind === "wallet-key" && isExposed()) {
    return {
      ok: false,
      reason: "This computer has no system keyring. Set a passphrase before storing a wallet key here.",
    };
  }

  const sealed = seal(dek, Buffer.from(value, "utf8"), aad(id, kind));
  const previous = file.entries[id];
  file.entries[id] = {
    kind,
    revealable: options.revealable === true,
    ...sealed,
    updatedAt: new Date().toISOString(),
  };
  const saved = save();
  if (!saved.ok) {
    if (previous) file.entries[id] = previous;
    else delete file.entries[id];
    return saved;
  }
  return { ok: true };
}

/** The wallet needs this: never overwrite a key by accident. */
export function putIfAbsent(id: string, kind: SecretKind, value: string, options: PutOptions = {}): PutResult {
  if (file && file.entries[id]) return { ok: false, reason: "That entry already exists" };
  return put(id, kind, value, options);
}

/** Explicit, because a corrupt entry is never replaced by a `put` without one. */
export function remove(id: string): PutResult {
  if (!file) return { ok: false, reason: "There is no store" };
  if (unreadable) return { ok: false, reason: "The existing store could not be read" };
  if (!file.entries[id]) return { ok: false, reason: "That entry is not there" };
  const previous = file.entries[id];
  delete file.entries[id];
  const saved = save();
  if (!saved.ok) file.entries[id] = previous;
  return saved;
}

export function entryStatus(id: string): EntryStatus {
  if (!file || !file.entries[id]) return "absent";
  if (!dek) return "locked";
  return open(dek, file.entries[id], aad(id, file.entries[id].kind)) ? "present" : "corrupt";
}

/** Ids only. Used by migration and by the settings screen; never values. */
export function listEntryIds(): string[] {
  return file ? Object.keys(file.entries) : [];
}

/** True when this store can be opened somewhere other than this machine. */
export function hasPassphraseWrap(): boolean {
  return file ? file.wraps.some((wrap) => wrap.method === "passphrase") : false;
}

/**
 * A copy of the file as it stands, for a caller writing a backup. A copy
 * rather than the live object: everything in it is ciphertext, but a caller
 * able to edit the live wraps could drop the one holding the data key.
 */
export function snapshot(): StoreFile | null {
  return file ? (JSON.parse(JSON.stringify(file)) as StoreFile) : null;
}

export function isRevealable(id: string): boolean {
  const entry = file?.entries[id];
  return entry?.kind === "wallet-key" && entry.revealable === true;
}

/** Test seam. */
export function resetCredentialStoreForTest(): void {
  lock();
  file = null;
  unreadable = false;
}
