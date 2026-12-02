/**
 * Getting a secret off this machine, and getting it back.
 *
 * Two routes, because they answer different questions. `reveal` shows the user
 * one wallet key so they can write it down or put it somewhere else — the only
 * way a key whose only copy is in this store stops being a single point of
 * loss. `exportPortable` takes the whole store somewhere else, which is the
 * new-machine path rather than the paper-backup one.
 *
 * Both need a passphrase wrap. A store protected only by this machine's
 * keychain cannot be opened anywhere else, so exporting it would produce a file
 * that looks like a backup and is not one.
 */

import crypto from "crypto";
import { getErrorMessage } from "../utils";
import { recordUse } from "../grants/usage-log";
import {
  SCRYPT_N,
  SCRYPT_P,
  SCRYPT_R,
  addPassphraseWrap,
  get,
  hasPassphraseWrap,
  isRevealable,
  listEntryIds,
  snapshot,
  status,
} from "./store";

export type RevealResult = { ok: true; value: string } | { ok: false; reason: string };

/**
 * Show one wallet key. The caller is responsible for having asked the user, at
 * the moment of revealing, and for not keeping what it is given.
 *
 * Recorded as an event — time and which entry, never the value. Robert, on the
 * design's "unlogged": a reveal is worth knowing happened.
 */
export function reveal(id: string): RevealResult {
  if (status() !== "unlocked") return { ok: false, reason: "The store is locked" };
  if (!isRevealable(id)) {
    // Both "not a wallet key" and "not marked revealable" answer the same way:
    // a caller probing ids learns nothing about what is in there.
    return { ok: false, reason: "That entry cannot be revealed" };
  }
  const found = get(id);
  if (found.ok !== true) return { ok: false, reason: "That entry could not be read" };

  recordUse({
    holder: { type: "agent", id: "user" },
    verb: "read",
    target: `secret:${id}`,
    outcome: "allowed",
  });
  return { ok: true, value: found.value };
}

export interface BackupReadiness {
  ready: boolean;
  /** True when the only thing missing is a passphrase the user must choose. */
  needsPassphrase: boolean;
  reason?: string;
}

/**
 * Whether a backup can be made yet, and what is missing if not.
 *
 * Robert's flow: the user is asked to record a passphrase when the store is
 * found exposed or broken — so the passphrase is set in a moment that explains
 * itself, rather than being demanded up front. This is what a caller asks
 * before offering a backup.
 */
export function backupReadiness(): BackupReadiness {
  if (status() !== "unlocked") {
    return { ready: false, needsPassphrase: false, reason: "The store is locked" };
  }
  if (!hasPassphraseWrap()) {
    return {
      ready: false,
      needsPassphrase: true,
      reason: "A passphrase is needed before this store can be opened on another computer",
    };
  }
  return { ready: true, needsPassphrase: false };
}

export type ExportResult = { ok: true; contents: string; entries: number } | { ok: false; reason: string };

/**
 * The store as a file that opens elsewhere, given the passphrase.
 *
 * The keychain wrap is dropped: it is this machine's and nothing else can use
 * it, and leaving it in a file the user may carry around is a copy of their
 * data key wrapped by something the destination cannot check.
 */
export function exportPortable(): ExportResult {
  const readiness = backupReadiness();
  if (!readiness.ready) return { ok: false, reason: readiness.reason ?? "Not ready" };

  const current = snapshot();
  if (!current) return { ok: false, reason: "There is no store" };

  const portable = {
    ...current,
    exportedAt: new Date().toISOString(),
    wraps: current.wraps.filter((wrap) => wrap.method === "passphrase"),
  };
  return {
    ok: true,
    contents: JSON.stringify(portable, null, 2),
    entries: Object.keys(current.entries).length,
  };
}

export interface PortableSummary {
  ok: boolean;
  /** Entries that actually open with this passphrase. Ids, never values. */
  ids?: string[];
  /** Entries that are there and do not open. A restore would not recover them. */
  unreadable?: string[];
  exportedAt?: string;
  reason?: string;
}

/**
 * Can this file be opened with this passphrase, and what is in it?
 *
 * Deliberately separate from restoring. A user asking "is my backup any good"
 * should be able to find out without replacing anything, and a restore that
 * silently overwrote a working store would be the worst bug this module could
 * have.
 */
export function inspectPortable(contents: string, passphrase: string): PortableSummary {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(contents) as Record<string, unknown>;
  } catch (error) {
    return { ok: false, reason: `That file is not a backup: ${getErrorMessage(error)}` };
  }

  // The same shape rules the store itself applies on load. They were written
  // out separately here once and diverged in five places, which meant this
  // could report a backup good that the store would then refuse.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "That file is not a backup" };
  }
  if (parsed.schemaVersion !== 1) {
    return { ok: false, reason: "That backup was written by a different version of Mosaic" };
  }
  const entries = parsed.entries;
  if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
    return { ok: false, reason: "That backup has no entries" };
  }

  const wraps = Array.isArray(parsed.wraps) ? parsed.wraps : [];
  const wrap = wraps.find((w) => (w as { method?: string })?.method === "passphrase") as
    | { salt: string; iv: string; tag: string; wrapped: string; N?: number; r?: number; p?: number }
    | undefined;
  if (!wrap) return { ok: false, reason: "That backup has no passphrase, so it cannot be opened here" };
  if (typeof wrap.salt !== "string" || typeof wrap.iv !== "string" || typeof wrap.tag !== "string") {
    return { ok: false, reason: "That backup's passphrase record is damaged" };
  }

  let dataKey: Buffer;
  try {
    const kek = crypto.scryptSync(passphrase, Buffer.from(wrap.salt, "base64"), 32, {
      // Defaulting to Node's own parameters rather than the store's would
      // derive a different key and read as a wrong passphrase.
      N: typeof wrap.N === "number" ? wrap.N : SCRYPT_N,
      r: typeof wrap.r === "number" ? wrap.r : SCRYPT_R,
      p: typeof wrap.p === "number" ? wrap.p : SCRYPT_P,
      maxmem: 256 * 1024 * 1024,
    });
    const decipher = crypto.createDecipheriv("aes-256-gcm", kek, Buffer.from(wrap.iv, "base64"), {
      authTagLength: 16,
    });
    decipher.setAAD(Buffer.from("secrets.v1|dek", "utf8"));
    decipher.setAuthTag(Buffer.from(wrap.tag, "base64"));
    dataKey = Buffer.concat([decipher.update(Buffer.from(wrap.wrapped, "base64")), decipher.final()]);
    kek.fill(0);
  } catch {
    // The tag failing is a wrong passphrase. There is no other verifier, which
    // is why there is nothing here that can be wrong about a right one.
    return { ok: false, reason: "That passphrase does not open this backup" };
  }
  if (dataKey.length !== 32) {
    dataKey.fill(0);
    return { ok: false, reason: "That backup's data key is damaged" };
  }

  // Each entry is opened, not just counted. An id listed by this function is a
  // secret a restore would actually recover; one that will not open is named
  // separately, because finding that out at restore time is finding out too
  // late.
  const ids: string[] = [];
  const unreadable: string[] = [];
  for (const [id, entry] of Object.entries(entries as Record<string, StoredEntryShape>)) {
    (opensWith(dataKey, id, entry) ? ids : unreadable).push(id);
  }
  dataKey.fill(0);

  return {
    ok: true,
    ids,
    ...(unreadable.length > 0 ? { unreadable } : {}),
    exportedAt: typeof parsed.exportedAt === "string" ? parsed.exportedAt : undefined,
  };
}

interface StoredEntryShape {
  kind?: string;
  iv?: string;
  tag?: string;
  ct?: string;
}

function opensWith(dataKey: Buffer, id: string, entry: StoredEntryShape): boolean {
  if (!entry || typeof entry.iv !== "string" || typeof entry.tag !== "string" || typeof entry.ct !== "string") {
    return false;
  }
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", dataKey, Buffer.from(entry.iv, "base64"), {
      authTagLength: 16,
    });
    decipher.setAAD(Buffer.from(`secrets.v1|${id}|${entry.kind}`, "utf8"));
    decipher.setAuthTag(Buffer.from(entry.tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(entry.ct, "base64")), decipher.final()]);
    plain.fill(0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Set the passphrase, in the moment the user is being asked for one. Thin on
 * purpose: the wrap already exists, and what was missing was anything that
 * asks for it.
 */
export function setBackupPassphrase(passphrase: string): { ok: boolean; reason?: string } {
  if (status() !== "unlocked") return { ok: false, reason: "The store is locked" };
  if (typeof passphrase !== "string" || passphrase.length < 8) {
    return { ok: false, reason: "A backup passphrase needs at least 8 characters" };
  }
  // `=== true`: strictNullChecks is off here, so truthiness does not narrow.
  const result = addPassphraseWrap(passphrase);
  return result.ok === true ? { ok: true } : { ok: false, reason: result.reason };
}

/** Ids held, for a caller showing the user what a backup would contain. */
export function backupContents(): string[] {
  return listEntryIds();
}
