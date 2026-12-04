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

/**
 * How often one holder's REFUSALS may each write a line, and how many are
 * collapsed into the next one when they come faster.
 *
 * WHY THIS EXISTS, found by review on 2026-12-02: a refusal needs no grant.
 * Anything that can call the mediator can therefore produce log lines as fast
 * as it can call — and an add-on, unlike an agent, is not paced by model
 * turns. Eighty thousand refusals is under a minute at IPC rate and two
 * rotations, which replaces both the live file and the single `.1` beside it.
 * The record of what every holder actually read would be gone, erased by the
 * holder, through a channel that only ever told it "no".
 *
 * Allowed uses are never throttled: those are bounded by a real grant, and
 * they are the half of the record that matters most.
 */
const REFUSAL_INTERVAL_MS = 1000;
const lastRefusalAt = new Map<string, { at: number; suppressed: number }>();

/**
 * Should this refusal be written, and how many went unwritten before it?
 * `null` means hold it — the count travels to whichever one is written next,
 * so the number of attempts survives even when the lines do not.
 */
function refusalBudget(holderKey: string, now: number): number | null {
  const seen = lastRefusalAt.get(holderKey);
  if (seen && now - seen.at < REFUSAL_INTERVAL_MS) {
    seen.suppressed += 1;
    return null;
  }
  lastRefusalAt.set(holderKey, { at: now, suppressed: 0 });
  return seen?.suppressed ?? 0;
}

/** Append one decision. Returns nothing: no caller may branch on the record. */
export function recordUse(record: UseRecord, now: number = Date.now()): void {
  if (warned) return;

  const holderKey = `${record.holder.type}:${record.holder.id}`;
  let suppressed = 0;
  if (record.outcome === "refused") {
    const budget = refusalBudget(holderKey, now);
    if (budget === null) return;
    suppressed = budget;
  }

  const line = `${JSON.stringify({
    at: new Date(now).toISOString(),
    holder: holderKey,
    verb: record.verb,
    target: record.target,
    outcome: record.outcome,
    ...(record.grantId ? { grant: record.grantId } : {}),
    ...(record.turnId ? { turn: record.turnId } : {}),
    ...(record.reason ? { reason: record.reason } : {}),
    // The refusals this holder made in the second before this one, which are
    // not in the file. A reader seeing a large number is seeing a holder that
    // hammered the mediator, which is worth more than the lines would have been.
    ...(suppressed > 0 ? { alsoRefused: suppressed } : {}),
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

/** Test seam: clears the write-failure latch and the refusal throttle. */
export function resetUsageLogForTest(): void {
  warned = false;
  lastRefusalAt.clear();
}
