import { describe, expect, it } from 'vitest';
import {
  closePending, closeThen, confirmLater, confirmPoint, describeAccuracy, needsCheck, newAutoConfirm, pendingIndex, suggestionAccuracy, swapPoint,
} from './confirm';
import { addRally, currentGame, newMatch } from './scoring';
import type { MatchConfig, MatchState, Rally } from './types';

const config: MatchConfig = { type: 'singles', players: { A: ['Ann'], B: ['Bo'] }, bestOf: 1, firstServer: 'A' };
const auto = (winner: 'A' | 'B', confirm = newAutoConfirm(true)): Rally => ({ winner, source: 'auto', confidence: 0.8, confirm });
const withPending = (winner: 'A' | 'B'): MatchState => addRally(newMatch(config), auto(winner));

describe('Confirm points', () => {
  it('puts the suggested point on the score at once, waiting for a tap', () => {
    const s = withPending('A');
    expect(currentGame(s)).toMatchObject({ A: 1, B: 0 });
    expect(pendingIndex(s)).toBe(0);
    expect(newAutoConfirm(false)).toBeUndefined();
  });

  it('confirms with one tap, and only the pending point', () => {
    const s = withPending('A');
    expect(confirmPoint(s, 0).rallies[0].confirm).toBe('confirmed');
    expect(confirmPoint(s, 1)).toBe(s); // a stale tap for another point does nothing
    expect(pendingIndex(confirmPoint(s, 0))).toBeNull();
  });

  it('swaps with one tap, moving the point to the other side and keeping it automatic', () => {
    const s = swapPoint(withPending('A'), 0);
    expect(currentGame(s)).toMatchObject({ A: 0, B: 1 });
    expect(s.rallies[0]).toMatchObject({ winner: 'B', source: 'auto', confirm: 'swapped' });
    expect(s.serve.side).toBe('B'); // the score and the server follow the swap
    expect(swapPoint(s, 0)).toBe(s); // a second tap does not swap it back
  });

  it('never loses an unanswered point: the next serve closes it as unconfirmed, or disputed if the other side serves', () => {
    const agrees = closePending(withPending('A'), 'A');
    expect(agrees.rallies[0]).toMatchObject({ winner: 'A', confirm: 'unconfirmed' });
    expect(currentGame(agrees)).toMatchObject({ A: 1, B: 0 });
    const disputed = closePending(withPending('A'), 'B');
    expect(disputed.rallies[0]).toMatchObject({ winner: 'A', confirm: 'disputed' });
    expect(closePending(withPending('A')).rallies[0].confirm).toBe('unconfirmed'); // server not seen
    const none = newMatch(config);
    expect(closePending(none)).toBe(none);
  });

  it('closes a pending point before the next one is added', () => {
    const s = closeThen(withPending('A'), (x) => addRally(x, auto('B')));
    expect(s.rallies.map((r) => r.confirm)).toEqual(['unconfirmed', 'pending']);
    expect(pendingIndex(s)).toBe(1);
  });

  it('lets Review confirm or swap a point nobody checked, and flags the right ones', () => {
    const disputed = closePending(withPending('A'), 'B');
    expect(needsCheck(disputed.rallies[0])).toBe(true);
    expect(confirmLater(disputed, 0).rallies[0].confirm).toBe('confirmed');
    expect(swapPoint(disputed, 0).rallies[0]).toMatchObject({ winner: 'B', confirm: 'swapped' });
    expect(needsCheck(confirmPoint(withPending('A'), 0).rallies[0])).toBe(false);
    expect(needsCheck({ winner: 'A', source: 'manual' })).toBe(false);
    // older games: by the camera's confidence
    expect(needsCheck({ winner: 'A', source: 'auto', confidence: 0.4 })).toBe(true);
    expect(needsCheck({ winner: 'A', source: 'auto', confidence: 0.9 })).toBe(false);
  });

  it('counts how often the suggestion was right', () => {
    const rallies: Rally[] = [
      ...Array.from({ length: 9 }, () => auto('A', 'confirmed')),
      auto('B', 'swapped'),
      auto('A', 'unconfirmed'),
      auto('A', 'disputed'),
      { winner: 'B', source: 'manual' },
      { winner: 'A', source: 'auto', confidence: 0.9 }, // Confirm points off: not counted
    ];
    const a = suggestionAccuracy(rallies);
    expect(a).toEqual({ suggested: 12, right: 9, wrong: 1, unanswered: 2, rate: 0.9 });
    expect(describeAccuracy(a)).toBe('9 of 10 right (90%), 1 wrong, 2 not answered');
    expect(suggestionAccuracy(rallies, 2).rate).toBeCloseTo(9 / 12); // undone automatic points count as wrong
    expect(describeAccuracy(suggestionAccuracy(rallies, 2))).toContain('target 90%');
    expect(describeAccuracy(suggestionAccuracy([]))).toBe('no automatic points yet');
  });
});
