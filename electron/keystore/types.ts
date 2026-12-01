/**
 * The credential store's file format. Shapes only.
 *
 * One file, one data key, two ways to wrap it. Design and reasoning are in
 * `notes/design/` — the store note and the invariant register.
 */

/** What an entry holds, which decides whether it may ever be revealed. */
export type SecretKind = "agent-api-key" | "wallet-key" | "mcp-secret";

export type StoreStatus = "absent" | "locked" | "unlocked" | "unopenable";

/**
 * The data key wrapped by the operating system's keychain.
 *
 * `backend` is recorded because on Linux it decides whether this is protection
 * at all: Chromium's `basic_text` backend has a fixed, public key.
 */
export interface KeychainWrap {
  method: "os-keychain";
  backend: string;
  /** base64 of safeStorage's output over the base64 data key. */
  wrapped: string;
  createdAt: string;
}

/** The data key wrapped by a key derived from a passphrase. */
export interface PassphraseWrap {
  method: "passphrase";
  kdf: "scrypt";
  N: number;
  r: number;
  p: number;
  salt: string;
  iv: string;
  tag: string;
  wrapped: string;
  createdAt: string;
}

export type Wrap = KeychainWrap | PassphraseWrap;

export interface StoredEntry {
  kind: SecretKind;
  /** Only a revealable entry may ever be shown to the user. Wallet keys. */
  revealable: boolean;
  iv: string;
  tag: string;
  ct: string;
  updatedAt: string;
}

export interface StoreFile {
  schemaVersion: 1;
  createdAt: string;
  wraps: Wrap[];
  entries: Record<string, StoredEntry>;
}

export type GetResult =
  | { ok: true; value: string }
  | { ok: false; reason: "locked" | "absent" | "corrupt" };

export type PutResult = { ok: true } | { ok: false; reason: string };

export type EntryStatus = "absent" | "present" | "corrupt" | "locked";

/**
 * Why the store cannot be opened here, when it cannot. Surfaced in words: a
 * restored backup on a machine with no passphrase wrap is the case this exists
 * for, and treating it as "no store" would have the user re-enter keys over a
 * file holding the only copy of something.
 */
export interface UnopenableReason {
  /** The wraps the file carries, so the message can say what is needed. */
  methods: Wrap["method"][];
  needsPassphrase: boolean;
}
