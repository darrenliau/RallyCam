import { currentGame, serverName, sideLabel } from './engine/scoring';
import type { MatchState, Side } from './engine/types';
import { describeLastGame, type LastGame } from './lastGame';

/** What the watch app is told about the game, a few times a second. Short names keep it small; the watch reads the same keys (targets/watch/RallyState.swift). */
export interface WatchState {
  /** The Record screen is open (this is the state of its game). */
  screen: 'record';
  /** Recording now. */
  rec: boolean;
  /** Seconds recorded. */
  secs: number;
  /** Score of the side nearest the camera (A) and of the other side (B) in the game being played. */
  a: number;
  b: number;
  /** Who is on each side, for the buttons: "You & Mia". */
  nameA: string;
  nameB: string;
  /** Which side serves and from which court, and who. */
  serving: Side;
  court: 'left' | 'right';
  server: string;
  fps?: number;
  /** Free storage in megabytes, to warn when it runs low. */
  freeMb?: number;
  /** The court has been locked, so recording can start. */
  locked: boolean;
  /** Points played so far. It changes with every point, which is how the watch knows to tap the wrist. */
  points: number;
  /** How the last point was given: by the camera ("auto"), by hand ("manual"), or none yet. */
  last: 'auto' | 'manual' | 'none';
  /** The side that has won the game, once it is over. */
  over?: Side;
  /** Training: nothing is scored. */
  training: boolean;
  /** "Confirm points": the side the camera just gave a point to, waiting for Confirm or Swap, and that point's number (index). */
  pend?: Side;
  pendIdx?: number;
}

export function buildWatchState(input: {
  state: MatchState;
  recording: boolean;
  elapsedMs: number;
  fps?: number;
  freeBytes?: number;
  locked: boolean;
  training: boolean;
  /** The point waiting for Confirm or Swap (engine/confirm.ts pendingIndex), if any. */
  pendingIndex?: number | null;
}): string {
  const { state } = input;
  const game = currentGame(state);
  const last = state.rallies[state.rallies.length - 1];
  const out: WatchState = {
    screen: 'record',
    rec: input.recording,
    secs: Math.max(0, Math.floor(input.elapsedMs / 1000)),
    a: game.A,
    b: game.B,
    nameA: sideLabel(state.config, 'A'),
    nameB: sideLabel(state.config, 'B'),
    serving: state.serve.side,
    court: state.serve.court,
    server: serverName(state) ?? '',
    ...(input.fps != null ? { fps: Math.round(input.fps) } : {}),
    ...(input.freeBytes != null && Number.isFinite(input.freeBytes) ? { freeMb: Math.round(input.freeBytes / 1e6) } : {}),
    locked: input.locked,
    points: state.rallies.length,
    last: last ? last.source : 'none',
    ...(state.matchWinner ? { over: state.matchWinner } : {}),
    training: input.training,
  };
  const p = input.pendingIndex;
  if (p != null && state.rallies[p]) { out.pend = state.rallies[p].winner; out.pendIdx = p; }
  return JSON.stringify(out);
}

/** What the watch is told while the Record screen is not open: that there is no game running, and what a new one would be. */
export function buildIdleWatchState(last: LastGame | undefined): string {
  return JSON.stringify({
    screen: 'idle',
    hasLast: !!last,
    ...(last ? { lastNames: describeLastGame(last), ...(last.venueName ? { lastVenue: last.venueName } : {}) } : {}),
  });
}

export type WatchCommand =
  | { kind: 'point'; side: Side }
  | { kind: 'undo' }
  /** Turn the last automatic point round; `index` (when the watch sends it) says which point the tap was for. */
  | { kind: 'swap'; index?: number }
  /** "Confirm points": the suggested point is right. */
  | { kind: 'confirm'; index: number }
  | { kind: 'end' }
  /** Lock the court and start recording (the Record screen is open and the court is not locked yet). */
  | { kind: 'lock' }
  /** Start a new game, or training, with the setup of the last one (the Record screen is not open). */
  | { kind: 'startGame' }
  | { kind: 'startTraining' };

/** Reads a message from the watch. Anything that is not one of the commands is ignored. */
export function parseWatchCommand(message: { command?: string; side?: string; index?: number }): WatchCommand | null {
  const index = typeof message.index === 'number' && Number.isInteger(message.index) && message.index >= 0 ? message.index : undefined;
  switch (message.command) {
    case 'point':
      return message.side === 'A' || message.side === 'B' ? { kind: 'point', side: message.side } : null;
    case 'undo':
      return { kind: 'undo' };
    case 'swap':
      return index != null ? { kind: 'swap', index } : { kind: 'swap' };
    case 'confirm':
      return index != null ? { kind: 'confirm', index } : null;
    case 'end':
      return { kind: 'end' };
    case 'lock':
      return { kind: 'lock' };
    case 'startGame':
      return { kind: 'startGame' };
    case 'startTraining':
      return { kind: 'startTraining' };
    default:
      return null;
  }
}

/**
 * Whether a command makes sense right now. A watch can be raised at any moment, so presses that do not fit are dropped rather than
 * acted on: a point before recording has started, or after the game is won, or in Training where nothing is scored.
 */
export function watchCommandAllowed(
  cmd: WatchCommand,
  now: { recording: boolean; over: boolean; training: boolean; ending: boolean; rallies: number; lastSource?: 'auto' | 'manual'; /** the point waiting for Confirm or Swap */ pending?: number | null; /** the court has not been locked yet */ aligning?: boolean; /** the court is being tapped or a lens is switching */ busy?: boolean },
): boolean {
  if (now.ending) return false;
  switch (cmd.kind) {
    case 'lock':
      return !!now.aligning && !now.recording && !now.busy;
    case 'startGame':
    case 'startTraining':
      return false; // those are for when the Record screen is not open: see watchStartAllowed
    case 'point':
      return now.recording && !now.over && !now.training;
    case 'undo':
      return now.rallies > 0 && !now.training;
    case 'swap':
      // a tap for a point that is no longer the last one (another point came first) is dropped
      return now.rallies > 0 && now.lastSource === 'auto' && !now.training && (cmd.index == null || cmd.index === now.rallies - 1);
    case 'confirm':
      return !now.training && now.pending != null && cmd.index === now.pending;
    case 'end':
      return now.recording || now.rallies > 0;
  }
}

/** Starting a game from the watch: only when the Record screen is not open (it is already running one), and a last game exists to copy. */
export function watchStartAllowed(now: { onRecord: boolean; hasLast: boolean }): boolean {
  return !now.onRecord && now.hasLast;
}
