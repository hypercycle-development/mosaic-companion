/**
 * Turns: main-process handles that say which agent a tool call belongs to.
 *
 * A turn is opened for one agent, bound to the `webContents` that opened it,
 * and answers to an opaque handle. `resolveTurn` is the only way back to an
 * agent id, so a tool call carries a handle rather than a name and the agent it
 * is attributed to is read from this table instead of from the call.
 *
 * What this does not do: the caller still chooses which agent to open a turn
 * for, so the agent named at that moment is a claim. Within a turn the identity
 * cannot be changed, and no caller can present another sender's handle.
 */

import crypto from "crypto";

export interface Turn {
  handle: string;
  agentId: string;
  /** `webContents.id` of the opener. A handle works for no other sender. */
  senderId: number;
  openedAt: number;
}

/**
 * A turn left open by a caller that never closed it stops resolving after this.
 * Long enough for a slow model turn with many tool calls.
 */
export const TURN_MAX_AGE_MS = 60 * 60 * 1000;

/** Bounds what one sender can accumulate by opening turns and never closing. */
export const MAX_OPEN_TURNS_PER_SENDER = 64;

const turns = new Map<string, Turn>();

function isExpired(turn: Turn, now: number): boolean {
  return now - turn.openedAt > TURN_MAX_AGE_MS;
}

/** Drops expired turns, then the oldest, until the sender is under the cap. */
function enforceCap(senderId: number, now: number): void {
  for (const [handle, turn] of turns) {
    if (isExpired(turn, now)) turns.delete(handle);
  }
  const mine = [...turns.values()]
    .filter((t) => t.senderId === senderId)
    .sort((a, b) => a.openedAt - b.openedAt);
  for (let i = 0; i <= mine.length - MAX_OPEN_TURNS_PER_SENDER; i += 1) {
    console.warn(`[turns] dropping turn ${mine[i].handle} — sender ${senderId} is at the open-turn cap`);
    turns.delete(mine[i].handle);
  }
}

/**
 * Open a turn for `agentId` on behalf of `senderId`, returning the handle.
 *
 * Call it from an IPC handler using `event.sender.id`, never a sender id taken
 * from the message.
 */
export function openTurn(agentId: string, senderId: number, now: number = Date.now()): string {
  if (typeof agentId !== "string" || !agentId.trim()) {
    throw new TypeError("openTurn needs an agent id");
  }
  if (!Number.isInteger(senderId)) {
    throw new TypeError("openTurn needs the sender's webContents id");
  }
  enforceCap(senderId, now);
  // 32 bytes: a handle is the only thing standing between a caller and another
  // agent's attribution, so it must not be guessable within a session.
  const handle = `t_${crypto.randomBytes(32).toString("base64url")}`;
  turns.set(handle, { handle, agentId, senderId, openedAt: now });
  return handle;
}

/**
 * The turn this handle names, or `null` for an unknown handle, an expired one,
 * or one presented by a different sender. An expired turn is deleted here.
 */
export function resolveTurn(handle: unknown, senderId: number, now: number = Date.now()): Turn | null {
  if (typeof handle !== "string" || !handle) return null;
  const turn = turns.get(handle);
  if (!turn) return null;
  if (turn.senderId !== senderId) {
    console.warn(`[turns] handle presented by sender ${senderId}, which did not open it`);
    return null;
  }
  if (isExpired(turn, now)) {
    turns.delete(handle);
    return null;
  }
  return turn;
}

/** True if this sender's turn was open and is now closed. */
export function closeTurn(handle: unknown, senderId: number): boolean {
  const turn = resolveTurn(handle, senderId);
  if (!turn) return false;
  turns.delete(turn.handle);
  return true;
}

/** For `webContents` destruction: a dead sender's turns resolve for nobody. */
export function closeTurnsForSender(senderId: number): number {
  let closed = 0;
  for (const [handle, turn] of turns) {
    if (turn.senderId === senderId) {
      turns.delete(handle);
      closed += 1;
    }
  }
  return closed;
}

/** Diagnostics. Never a route to a handle: the handle is omitted. */
export function openTurnCount(): number {
  return turns.size;
}

/** Test seam. */
export function resetTurnsForTest(): void {
  turns.clear();
}
