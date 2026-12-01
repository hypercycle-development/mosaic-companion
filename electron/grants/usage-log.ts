/**
 * The record of grant use: one line per decision, allowed and refused alike.
 *
 * It lives in the application's own log directory, which the mediator's deny
 * set covers, so a holder cannot read the record of what it has been reading.
 *
 * Nothing here can deny or allow anything. A failure to write is logged once
 * and swallowed, because a decision that has already been made must not be
 * reversed by the bookkeeping that follows it.
 */

import { app } from "electron";
import fs from "fs";
import path from "path";
import { getErrorMessage } from "../utils";
import type { Holder, Verb } from "./types";

/** One rotation at this size. Compaction by consequence is a later concern. */
export const MAX_LOG_BYTES = 8 * 1024 * 1024;

const logPath = path.join(app.getPath("logs"), "grant-use.log");

export interface UseRecord {
  holder: Holder;
  verb: Verb;
  /** The resolved path the decision was about. No file contents, ever. */
  target: string;
  /** Present when a grant allowed it; absent on a refusal. */
  grantId?: string;
  /** The turn the call belonged to, where the caller had one. */
  turnId?: string;
  outcome: "allowed" | "refused";
  /** Why it was refused. Never sent to the holder. */
  reason?: string;
}

let warned = false;

function warnOnce(message: string): void {
  if (warned) return;
  warned = true;
  console.error(`[grants/usage] ${message}; use is no longer being recorded`);
}

/**
 * Rotate before the append that would cross the cap, so the live file is never
 * larger than the cap plus one line. The previous rotation is replaced.
 */
function rotateIfNeeded(addingBytes: number): void {
  let size = 0;
  try {
    size = fs.statSync(logPath).size;
  } catch {
    return; // No file yet, or no access; the append reports either.
  }
  if (size + addingBytes <= MAX_LOG_BYTES) return;
  fs.renameSync(logPath, `${logPath}.1`);
}

/** Append one decision. Returns nothing: no caller may branch on the record. */
export function recordUse(record: UseRecord, now: number = Date.now()): void {
  if (warned) return;
  const line = `${JSON.stringify({
    at: new Date(now).toISOString(),
    holder: `${record.holder.type}:${record.holder.id}`,
    verb: record.verb,
    target: record.target,
    outcome: record.outcome,
    ...(record.grantId ? { grant: record.grantId } : {}),
    ...(record.turnId ? { turn: record.turnId } : {}),
    ...(record.reason ? { reason: record.reason } : {}),
  })}\n`;

  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    rotateIfNeeded(Buffer.byteLength(line));
    fs.appendFileSync(logPath, line, { mode: 0o600 });
  } catch (error) {
    warnOnce(getErrorMessage(error));
  }
}

/** The path, for Settings to show the user where the record is. */
export function usageLogPath(): string {
  return logPath;
}

/** Test seam: clears the write-failure latch. */
export function resetUsageLogForTest(): void {
  warned = false;
}
