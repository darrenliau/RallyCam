import { describe, expect, it } from 'vitest';
import type { OverlayData } from '../analysis/overlay';
import type { MatchRecord } from '../db/matches';
import type { MatchState } from '../engine/types';
import { buildGameExport, gameExportName } from './gameData';

const corners = { farLeft: { x: 0.3, y: 0.3 }, farRight: { x: 0.7, y: 0.3 }, nearRight: { x: 0.95, y: 0.8 }, nearLeft: { x: 0.05, y: 0.8 } };
const overlay: OverlayData = {
  version: 1, frameAspect: 16 / 9, corners,
  snapshots: [{ t: 0, tracks: [{ id: 1, u: 0.5, v: 0.8 }], assign: [0, 0], dist: [0, null] }],
  shots: [{ t: 1200, number: 1, player: 0, type: 'SERVE', confidence: 0.5, kmh: null, metres: null, from: null, to: null }],
};
const state = {
  config: { type: 'singles', players: { A: ['Ann'], B: ['Bo'] }, bestOf: 1, firstServer: 'A' },
  rallies: [
    { winner: 'A', startMs: 1000, endMs: 6000, source: 'auto', confidence: 0.8 },
    { winner: 'B', startMs: 9000, endMs: 12000, source: 'manual' },
  ],
} as unknown as MatchState;
const match: MatchRecord = {
  id: 'mx1-abc', createdAt: 1797000000000, videoUri: 'file:///v.mov', overlayVideoUri: null, durationMs: 15000,
  status: 'done', venueName: 'Hall', autoUndone: 0, state,
};

describe('buildGameExport', () => {
  it("holds the worker's game.json fields and everything recorded", () => {
    const g = buildGameExport(match, overlay);
    expect(g.version).toBe(1);
    expect(g.session).toBe('mx1-abc');
    expect(g.config).toEqual(state.config);
    expect(g.corners).toEqual(corners);
    expect(g.manualRallies).toEqual([state.rallies[1]]);
    expect(g.recorded.rallies).toHaveLength(2);
    expect(g.recorded.overlay?.shots?.[0].type).toBe('SERVE');
    expect(g.recorded.durationMs).toBe(15000);
    expect(gameExportName(match)).toBe('mx1-abc.game.json');
  });

  it('survives a JSON round trip, and copes with no overlay', () => {
    const g = buildGameExport(match, overlay);
    expect(JSON.parse(JSON.stringify(g))).toEqual(g);
    const bare = buildGameExport(match, null);
    expect(bare.corners).toBeNull();
    expect(bare.recorded.overlay).toBeNull();
  });
});
