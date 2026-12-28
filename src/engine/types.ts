export type Side = 'A' | 'B';
export type MatchType = 'singles' | 'doubles';
export type Court = 'right' | 'left';

export interface MatchConfig {
  type: MatchType;
  /** Player names per side. Side A is the near side (closest to the camera). */
  players: { A: string[]; B: string[] };
  bestOf: 1 | 3;
  firstServer: Side;
  /** Practice: players and shuttle are tracked, but nothing is scored. */
  training?: boolean;
}

/** One finished rally. Only `winner` matters for the score; the rest is analysis metadata. */
export interface Rally {
  winner: Side;
  startMs?: number;
  endMs?: number;
  shots?: number;
  /** 0-1. Low values are flagged for the user to check. */
  confidence?: number;
  source: 'auto' | 'manual';
  /**
   * For an automatic point, with "Confirm points" on: whether someone checked it. `pending` is waiting for a tap (until the next serve
   * or point), `unconfirmed` was not checked in time, `disputed` was not checked and the next serve suggests the other side won,
   * `confirmed` was confirmed as suggested, `swapped` was turned round by a tap. Absent on manual points and older games.
   */
  confirm?: ConfirmState;
  /** When play started (the serve, as the camera saw it), ms on the video clock. `startMs` is when the point before was given. */
  playStartMs?: number;
  /** Picked for the highlights video. */
  starred?: boolean;
}

export type ConfirmState = 'pending' | 'unconfirmed' | 'disputed' | 'confirmed' | 'swapped';

export interface GameScore {
  A: number;
  B: number;
  winner?: Side;
}

export interface ServeInfo {
  side: Side;
  playerIndex: number;
  court: Court;
}

export interface MatchState {
  config: MatchConfig;
  rallies: Rally[];
  /** Completed games followed by the game in progress (if the match is not over). */
  games: GameScore[];
  serve: ServeInfo;
  matchWinner?: Side;
}
