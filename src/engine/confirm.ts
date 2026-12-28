import { editRally } from './scoring';
import type { ConfirmState, MatchState, Rally, Side } from './types';

/**
 * "Confirm points": an automatic point goes on the score at once (so it is never lost), marked `pending`, and the phone and the watch
 * ask "Point to …? Confirm / Swap". One tap confirms it, one tap turns it round. If nobody taps before the next serve (or the next
 * point), it stays as suggested and is marked `unconfirmed`, or `disputed` when the next serve says the other side won, and Review
 * flags it. These are the rules; the Record screen and the watch call them.
 */

const other = (s: Side): Side => (s === 'A' ? 'B' : 'A');

/** The point waiting for a tap: the last one, if it is automatic and pending. */
export function pendingIndex(state: MatchState): number | null {
  const i = state.rallies.length - 1;
  return i >= 0 && state.rallies[i].source === 'auto' && state.rallies[i].confirm === 'pending' ? i : null;
}

/** The confirm state a new automatic point starts with. */
export const newAutoConfirm = (confirmPoints: boolean): ConfirmState | undefined => (confirmPoints ? 'pending' : undefined);

/** One tap on Confirm. Only the pending point (by index, so a late tap cannot touch a later point). */
export function confirmPoint(state: MatchState, index: number): MatchState {
  if (pendingIndex(state) !== index) return state;
  return editRally(state, index, { confirm: 'confirmed' });
}

/**
 * One tap on Swap: the other side won. Works on the pending point, and on an automatic point that is unconfirmed or disputed (from
 * Review). The point stays automatic, so how often the camera was right can still be counted.
 */
export function swapPoint(state: MatchState, index: number): MatchState {
  const r = state.rallies[index];
  if (!r || r.source !== 'auto') return state;
  if (r.confirm === 'pending' && pendingIndex(state) !== index) return state;
  if (r.confirm === 'confirmed' || r.confirm === 'swapped') return state;
  return editRally(state, index, { winner: other(r.winner), confirm: 'swapped' });
}

/** Confirm from Review: an unconfirmed or disputed point was right after all. */
export function confirmLater(state: MatchState, index: number): MatchState {
  const r = state.rallies[index];
  if (!r || r.source !== 'auto' || !(r.confirm === 'unconfirmed' || r.confirm === 'disputed')) return state;
  return editRally(state, index, { confirm: 'confirmed' });
}

/**
 * The next serve was seen (or another point started) while a point was still pending: nobody tapped. The point keeps its winner and
 * is marked for Review. `serverSide` is who served next, when known: in rally scoring the side that won serves, so a server from the
 * other side disputes the point.
 */
export function closePending(state: MatchState, serverSide?: Side): MatchState {
  const i = pendingIndex(state);
  if (i == null) return state;
  const disputed = serverSide != null && serverSide !== state.rallies[i].winner;
  return editRally(state, i, { confirm: disputed ? 'disputed' : 'unconfirmed' });
}

/** Adds a point after closing a pending one, so a pending point is never left behind a newer point. */
export function closeThen(state: MatchState, add: (s: MatchState) => MatchState): MatchState {
  return add(closePending(state));
}

/** Review should ask about this point. Older games (no confirm state) fall back to the camera's own confidence. */
export function needsCheck(r: Rally): boolean {
  if (r.source !== 'auto') return false;
  if (r.confirm) return r.confirm === 'pending' || r.confirm === 'unconfirmed' || r.confirm === 'disputed';
  return (r.confidence ?? 1) < 0.6;
}

export interface SuggestionAccuracy {
  /** Automatic points suggested in the game (still on the score). */
  suggested: number;
  /** Confirmed as suggested. */
  right: number;
  /** Turned round by a tap, plus automatic points taken back with Undo. */
  wrong: number;
  /** Nobody tapped (pending, unconfirmed or disputed). */
  unanswered: number;
  /** right / (right + wrong), or null before anything was answered. The target is 0.9. */
  rate: number | null;
}

export const ACCURACY_TARGET = 0.9;

/** How often the camera's suggestion was right in a game. `undoneAuto` counts automatic points taken back with Undo. */
export function suggestionAccuracy(rallies: Rally[], undoneAuto = 0): SuggestionAccuracy {
  let right = 0, wrong = undoneAuto, unanswered = 0, suggested = 0;
  for (const r of rallies) {
    if (r.source !== 'auto' || !r.confirm) continue;
    suggested += 1;
    if (r.confirm === 'confirmed') right += 1;
    else if (r.confirm === 'swapped') wrong += 1;
    else unanswered += 1;
  }
  return { suggested, right, wrong, unanswered, rate: right + wrong > 0 ? right / (right + wrong) : null };
}

/** "18 of 20 right (90%), 2 swapped, 3 not answered" for the debug panel and Review. */
export function describeAccuracy(a: SuggestionAccuracy): string {
  if (!a.suggested && !a.wrong) return 'no automatic points yet';
  const answered = a.right + a.wrong;
  const pct = a.rate == null ? '' : ` (${Math.round(a.rate * 100)}%${a.rate >= ACCURACY_TARGET ? '' : `, target ${Math.round(ACCURACY_TARGET * 100)}%`})`;
  return `${a.right} of ${answered} right${pct}, ${a.wrong} wrong, ${a.unanswered} not answered`;
}
