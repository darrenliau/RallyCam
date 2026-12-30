import { COURT_L, COURT_LINES, COURT_W, courtMap, denormalizeCorners, type Corners, type Pt } from '../analysis/court';
import { FAR, NEAR } from '../export/playerColors';
import { lookAtCamera, NET_CENTRE_M, NET_POST_M, type CourtCamera, type CourtPoint } from './camera';
import type { AnalysisScene, FrameState, PlayerColor, SceneState } from './scene';

/**
 * The "rally analysis" dashboard: where each panel sits and how one frame is drawn. Everything here is plain geometry and drawing
 * calls on a minimal 2D context (`Ctx2D`, a subset of the browser canvas), so the offline renderer (tools/rally-render.ts, with
 * @napi-rs/canvas) and tests share it, and the phone's exporter can follow the same numbers.
 *
 * The layout follows the reference: 1280 x 588, the video on the left, the 45 degree flight view and the top view on the right,
 * the shot's numbers under them, and the sound strip along the bottom.
 */
export const DASH_W = 1280;
export const DASH_H = 588;

export interface Rect { x: number; y: number; w: number; h: number }

const M = 12; // outer margin and gap
const HEADER_H = 44;
const VIDEO_W = 752;
const VIDEO_H = Math.round((VIDEO_W * 9) / 16); // 423
const RIGHT_X = M + VIDEO_W + M; // 776
const RIGHT_W = DASH_W - RIGHT_X - M; // 492
const MAIN_Y = HEADER_H + 8; // 52
const FLIGHT_H = 250;
const LOWER_Y = MAIN_Y + FLIGHT_H + 8;
const LOWER_H = MAIN_Y + VIDEO_H - LOWER_Y;
const TOP_W = 290;
const AUDIO_Y = MAIN_Y + VIDEO_H + 10;

export const LAYOUT = {
  header: { x: 0, y: 0, w: DASH_W, h: HEADER_H },
  video: { x: M, y: MAIN_Y, w: VIDEO_W, h: VIDEO_H },
  flight: { x: RIGHT_X, y: MAIN_Y, w: RIGHT_W, h: FLIGHT_H },
  top: { x: RIGHT_X, y: LOWER_Y, w: TOP_W, h: LOWER_H },
  stats: { x: RIGHT_X + TOP_W + 8, y: LOWER_Y, w: RIGHT_W - TOP_W - 8, h: LOWER_H },
  audio: { x: M, y: AUDIO_Y, w: DASH_W - 2 * M, h: DASH_H - AUDIO_Y - M },
} satisfies Record<string, Rect>;

export const COLORS = {
  background: '#0a0e13',
  panel: '#11171f',
  border: '#223041',
  text: '#e8eef4',
  dim: '#7d8b99',
  accent: '#c8f23c',
  courtFloor: '#16352b',
  courtLine: '#d9e4dc',
  net: '#f2f5f7',
  shuttle: '#ffe45c',
  shadow: 'rgba(255, 228, 92, 0.35)',
  hit: '#ff5470',
  possible: '#ffb347',
  squeak: '#5ac8fa',
  other: '#5d6b79',
  contact: '#ffffff',
} as const;

/** The reference's player colours; "black" is drawn pink so it shows on the dark panels. Kept for scenes without player sides. */
export const PLAYER_HEX: Record<PlayerColor, string> = { lime: '#b6f23d', orange: '#ff8a2b', black: '#ff4fa3', blue: '#3d9bff' };

/**
 * A player's colour: the same as in the overlay drawn into the video while recording (export/playerColors.ts), by side and order,
 * so a player looks the same in both.
 */
export function playerHex(scene: AnalysisScene, label: string, fallback: PlayerColor): string {
  const p = scene.players.find((q) => q.label === label);
  if (!p) return PLAYER_HEX[fallback];
  const order = scene.players.filter((q) => q.side === p.side && q.index < p.index).length;
  return (p.side === 'A' ? NEAR : FAR)[order] ?? PLAYER_HEX[fallback];
}

const STATE_HEX: Record<SceneState, string> = { RALLY: COLORS.accent, READY: '#ffffff', RECOVERY: '#ff8a2b', 'BETWEEN RALLIES': COLORS.dim };

/** The part of the 2D canvas API the dashboard uses (browser canvas, @napi-rs/canvas and the test recorder all have it). */
export interface Ctx2D {
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  font: string;
  textAlign: 'left' | 'right' | 'center' | 'start' | 'end';
  textBaseline: 'top' | 'middle' | 'bottom' | 'alphabetic' | 'hanging' | 'ideographic';
  globalAlpha: number;
  save(): void;
  restore(): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, r: number, a0: number, a1: number): void;
  rect(x: number, y: number, w: number, h: number): void;
  fill(): void;
  stroke(): void;
  clip(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
  setLineDash(segments: number[]): void;
}

// ---------- formatting ----------

/** "01:07.40": minutes, seconds and hundredths. */
export function formatClock(t: number): string {
  const cs = Math.max(0, Math.round(t * 100));
  const m = Math.floor(cs / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}

/** The four numbers under the views, as text: "--" when there is no shot (or no net crossing yet). */
export function statsText(frame: FrameState): { segment: string; type: string; height: string; speed: string; net: string } {
  const s = frame.shot;
  if (!s) return { segment: '--', type: '', height: '--', speed: '--', net: '--' };
  if (s.estimated) {
    // a guess from where the shot was hit and came down: its numbers would look measured, so none are shown
    return { segment: s.label, type: [s.type, 'estimated'].filter(Boolean).join(' · '), height: '--', speed: '--', net: '--' };
  }
  const net = s.netClearance == null ? '--' : `${s.netClearance >= 0 ? '+' : ''}${s.netClearance.toFixed(2)} m`;
  return {
    segment: s.label,
    type: [s.type, s.quality === 'fitted' ? '' : s.quality === 'rough' ? 'rough fit' : 'court only'].filter(Boolean).join(' · '),
    height: `${Math.max(0, s.heightM).toFixed(2)} m`,
    speed: `${Math.round(s.speedKmh)} km/h`,
    net,
  };
}

// ---------- the views ----------

/** A view that turns court points into dashboard pixels. */
export interface CourtView { toPx(p: CourtPoint): Pt | null }

/**
 * The "FLIGHT / 45 DEG" view: a fixed virtual camera beside the court, 45 degrees up, looking at the middle, so the court runs
 * left to right. It is fitted to the panel so the court and the air up to `ceilingM` fill it.
 */
export function flightView(r: Rect, ceilingM = 3.5): CourtView {
  const target: CourtPoint = { x: COURT_W / 2, y: COURT_L / 2, z: 0.8 };
  const d = 13; // metres from the middle; 45 degrees up
  const cam = lookAtCamera({
    width: r.w, height: r.h, fOverW: 1,
    eye: { x: target.x - d * Math.SQRT1_2, y: target.y, z: target.z + d * Math.SQRT1_2 },
    target,
  });
  return fitToRect(cam, r, [
    ...[0, COURT_W].flatMap((x) => [0, COURT_L].map((y) => ({ x, y, z: 0 }))),
    ...[0, COURT_W].flatMap((x) => [0, COURT_L].map((y) => ({ x, y, z: ceilingM }))),
  ], 14);
}

/** Scales and centres a camera's picture so the given points fill the rectangle (less a margin). */
function fitToRect(cam: CourtCamera, r: Rect, pts: CourtPoint[], margin: number): CourtView {
  const ps = pts.map((p) => cam.project(p)).filter((p): p is Pt => !!p);
  const minX = Math.min(...ps.map((p) => p.x)), maxX = Math.max(...ps.map((p) => p.x));
  const minY = Math.min(...ps.map((p) => p.y)), maxY = Math.max(...ps.map((p) => p.y));
  const s = Math.min((r.w - 2 * margin) / (maxX - minX), (r.h - 2 * margin - 18) / (maxY - minY));
  const ox = r.x + r.w / 2 - (s * (minX + maxX)) / 2;
  const oy = r.y + 18 + (r.h - 18) / 2 - (s * (minY + maxY)) / 2;
  return { toPx: (p) => { const q = cam.project(p); return q ? { x: ox + s * q.x, y: oy + s * q.y } : null; } };
}

/** The "COURT / TOP VIEW": the court from above, lengthways, the far end (y = 0) on the left. Height is ignored. */
export function topView(r: Rect): CourtView {
  // 26 px for the title above, 18 for the FAR / NEAR labels below
  const inner = { w: r.w - 24, h: r.h - 26 - 18 - 6 };
  const s = Math.min(inner.w / COURT_L, inner.h / COURT_W);
  const ox = r.x + (r.w - s * COURT_L) / 2;
  const oy = r.y + 26 + (inner.h - s * COURT_W) / 2;
  return { toPx: (p) => ({ x: ox + p.y * s, y: oy + p.x * s }) };
}

/**
 * The real camera's picture scaled into the video panel. With the court corners, a point's place on the floor comes from the corners
 * (exact at them whatever the lens, and the same mapping as the overlay drawn while recording) and the camera model adds only its
 * height above the floor; the camera model alone drifts near the camera with a wide lens it cannot fit exactly.
 */
export function videoView(cam: CourtCamera, r: Rect, corners?: Corners | null): CourtView {
  const s = Math.min(r.w / cam.width, r.h / cam.height);
  const ox = r.x + (r.w - s * cam.width) / 2, oy = r.y + (r.h - s * cam.height) / 2;
  const map = corners ? courtMap(denormalizeCorners(corners, cam.width, cam.height)) : null;
  const inPicture = (p: CourtPoint): Pt | null => {
    if (!map) return cam.project(p);
    const floor = map.toScreen(p.x / COURT_W, p.y / COURT_L);
    if (!Number.isFinite(floor.x) || !Number.isFinite(floor.y)) return cam.project(p);
    if (!p.z) return floor;
    const up = cam.project(p), down = cam.project({ ...p, z: 0 });
    return up && down ? { x: floor.x + up.x - down.x, y: floor.y + up.y - down.y } : floor;
  };
  return { toPx: (p) => { const q = inPicture(p); return q ? { x: ox + s * q.x, y: oy + s * q.y } : null; } };
}

/** How many of the rally's hits the top view marks (the latest). */
export const TOP_CONTACTS = 8;

/** The sound strip's window: this many seconds either side of the playhead. */
export const AUDIO_WINDOW_S = 4;

// ---------- drawing ----------

export interface DrawOptions {
  /** The real camera (sceneCamera), to mark the shuttle and players on the video and to draw the court when there is no video. */
  camera?: CourtCamera | null;
  /** True when the video frame is already in the video panel; else the panel shows the court as the camera saw it. */
  hasVideo?: boolean;
  /**
   * The video already has the app's own overlay drawn in (no clean copy): its rings and shuttle marks are there, so the dashboard
   * draws none of its own on the video (they would be a second, different set).
   */
  bakedOverlay?: boolean;
}

// The views depend only on the layout (and the camera), so they are worked out once: on the phone the dashboard runs without a JIT.
const viewCache = new WeakMap<object, CourtView>();
function cached(key: object, make: () => CourtView): CourtView {
  let v = viewCache.get(key);
  if (!v) { v = make(); viewCache.set(key, v); }
  return v;
}

/** Draws everything but the video picture itself. Call it after putting the frame into LAYOUT.video. */
export function drawDashboard(ctx: Ctx2D, scene: AnalysisScene, frame: FrameState, opts: DrawOptions = {}): void {
  if (!opts.hasVideo) {
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, DASH_W, DASH_H);
  } else {
    // paint around the video only
    const v = LAYOUT.video;
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, DASH_W, v.y);
    ctx.fillRect(0, v.y, v.x, v.h);
    ctx.fillRect(v.x + v.w, v.y, DASH_W - v.x - v.w, v.h);
    ctx.fillRect(0, v.y + v.h, DASH_W, DASH_H - v.y - v.h);
  }
  drawHeader(ctx, scene, frame);
  drawVideoPanel(ctx, scene, frame, opts);
  drawFlight(ctx, scene, frame);
  drawTop(ctx, scene, frame);
  drawStats(ctx, frame);
  drawAudio(ctx, scene, frame);
}

function panel(ctx: Ctx2D, r: Rect, title: string, fill = true) {
  if (fill) {
    ctx.fillStyle = COLORS.panel;
    ctx.fillRect(r.x, r.y, r.w, r.h);
  }
  ctx.strokeStyle = COLORS.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);
  if (title) {
    ctx.font = 'bold 11px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillStyle = COLORS.dim;
    ctx.fillText(title, r.x + 10, r.y + 8);
  }
}

function line(ctx: Ctx2D, a: Pt | null, b: Pt | null) {
  if (!a || !b) return;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.stroke();
}

function polyline(ctx: Ctx2D, pts: (Pt | null)[]) {
  ctx.beginPath();
  let pen = false;
  for (const p of pts) {
    if (!p) { pen = false; continue; }
    if (pen) ctx.lineTo(p.x, p.y); else ctx.moveTo(p.x, p.y);
    pen = true;
  }
  ctx.stroke();
}

function dot(ctx: Ctx2D, p: Pt | null, r: number, fill: string, ring?: string) {
  if (!p) return;
  ctx.beginPath();
  ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
  if (ring) { ctx.strokeStyle = ring; ctx.lineWidth = 1.5; ctx.stroke(); }
}

function label(ctx: Ctx2D, text: string, x: number, y: number, font: string, color: string, align: Ctx2D['textAlign'] = 'left', baseline: Ctx2D['textBaseline'] = 'middle') {
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  ctx.fillText(text, x, y);
}

const at = (u: number, v: number, z = 0): CourtPoint => ({ x: u * COURT_W, y: v * COURT_L, z });

/** The court's lines (and, with `withNet`, the net) through a view. */
function drawCourt(ctx: Ctx2D, view: CourtView, opts: { floor?: boolean; withNet?: boolean; lineWidth?: number }) {
  if (opts.floor) {
    const c = [at(0, 0), at(1, 0), at(1, 1), at(0, 1)].map((p) => view.toPx(p));
    if (c.every(Boolean)) {
      ctx.beginPath();
      c.forEach((p, i) => (i ? ctx.lineTo(p!.x, p!.y) : ctx.moveTo(p!.x, p!.y)));
      ctx.closePath();
      ctx.fillStyle = COLORS.courtFloor;
      ctx.fill();
    }
  }
  ctx.strokeStyle = COLORS.courtLine;
  ctx.lineWidth = opts.lineWidth ?? 1.2;
  for (const [[u0, v0], [u1, v1]] of COURT_LINES) {
    if (v0 === 0.5 && v1 === 0.5) continue; // the net is drawn on its own
    line(ctx, view.toPx(at(u0, v0)), view.toPx(at(u1, v1)));
  }
  if (opts.withNet) {
    const y = COURT_L / 2;
    const postL = { x: 0, y, z: NET_POST_M }, postR = { x: COURT_W, y, z: NET_POST_M };
    ctx.strokeStyle = COLORS.net;
    ctx.lineWidth = 1.5;
    line(ctx, view.toPx({ x: 0, y, z: 0 }), view.toPx(postL));
    line(ctx, view.toPx({ x: COURT_W, y, z: 0 }), view.toPx(postR));
    polyline(ctx, [view.toPx(postL), view.toPx({ x: COURT_W / 2, y, z: NET_CENTRE_M }), view.toPx(postR)]);
    // the mesh, faintly
    ctx.globalAlpha = 0.25;
    ctx.lineWidth = 1;
    polyline(ctx, [view.toPx({ x: 0, y, z: 0.76 }), view.toPx({ x: COURT_W, y, z: 0.76 })]);
    for (let x = 0.61; x < COURT_W; x += 0.61) line(ctx, view.toPx({ x, y, z: 0.76 }), view.toPx({ x, y, z: NET_CENTRE_M }));
    ctx.globalAlpha = 1;
  } else {
    ctx.strokeStyle = COLORS.net;
    ctx.lineWidth = 2;
    line(ctx, view.toPx(at(0, 0.5)), view.toPx(at(1, 0.5)));
  }
}

function drawHeader(ctx: Ctx2D, scene: AnalysisScene, frame: FrameState) {
  const h = LAYOUT.header;
  ctx.fillStyle = COLORS.panel;
  ctx.fillRect(h.x, h.y, h.w, h.h);
  ctx.fillStyle = COLORS.accent;
  ctx.fillRect(h.x, h.y + h.h - 2, h.w, 2);
  label(ctx, 'BADMINTON', M, 15, 'bold 10px sans-serif', COLORS.accent);
  label(ctx, 'RALLY ANALYSIS', M, 30, 'bold 16px sans-serif', COLORS.text);
  label(ctx, `SESSION ${scene.session}`, 190, 15, '10px sans-serif', COLORS.dim);
  label(ctx, 'SINGLE CAMERA + 3D ESTIMATE', 190, 30, 'bold 11px sans-serif', COLORS.text);
  // state pill and clock, right
  const clock = formatClock(frame.t);
  label(ctx, clock, h.w - M, h.h / 2, 'bold 18px monospace', COLORS.text, 'right');
  const pillW = 8 * frame.stateLabel.length + 24, pillX = h.w - M - 130 - pillW, pillY = 11;
  ctx.fillStyle = STATE_HEX[frame.state];
  ctx.globalAlpha = frame.state === 'RALLY' ? 1 : 0.18;
  ctx.fillRect(pillX, pillY, pillW, 22);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = STATE_HEX[frame.state];
  ctx.lineWidth = 1;
  ctx.strokeRect(pillX + 0.5, pillY + 0.5, pillW - 1, 21);
  label(ctx, frame.stateLabel, pillX + pillW / 2, pillY + 11, 'bold 12px sans-serif', frame.state === 'RALLY' ? '#0a0e13' : STATE_HEX[frame.state], 'center');
}

function drawVideoPanel(ctx: Ctx2D, scene: AnalysisScene, frame: FrameState, opts: DrawOptions) {
  const r = LAYOUT.video;
  const cam = opts.camera;
  if (!opts.hasVideo) {
    panel(ctx, r, '');
    if (cam) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(r.x, r.y, r.w, r.h);
      ctx.clip();
      drawCourt(ctx, cached(cam, () => videoView(cam, r, scene.corners)), { withNet: true, lineWidth: 1 });
      ctx.restore();
    }
    label(ctx, 'NO VIDEO · COURT AS THE CAMERA SAW IT', r.x + r.w / 2, r.y + r.h - 16, 'bold 11px sans-serif', COLORS.dim, 'center');
  }
  if (cam && !opts.bakedOverlay) {
    const view = cached(cam, () => videoView(cam, r, scene.corners));
    ctx.save();
    ctx.beginPath();
    ctx.rect(r.x, r.y, r.w, r.h);
    ctx.clip();
    for (const p of frame.players) {
      const q = view.toPx({ x: p.x, y: p.y, z: 0 });
      if (!q) continue;
      const hex = playerHex(scene, p.label, p.color);
      ctx.strokeStyle = hex;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(q.x, q.y, 9, 0, Math.PI * 2);
      ctx.stroke();
      label(ctx, p.label, q.x, q.y + 18, 'bold 11px sans-serif', hex, 'center');
    }
    if (frame.shot && !frame.shot.estimated) {
      const q = view.toPx(frame.shot.shuttle);
      if (q) {
        ctx.strokeStyle = COLORS.shuttle;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(q.x, q.y, 7, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.restore();
  }
  panel(ctx, r, '', false);
  label(ctx, 'VIDEO', r.x + 10, r.y + 14, 'bold 11px sans-serif', COLORS.dim);
}

function drawFlight(ctx: Ctx2D, scene: AnalysisScene, frame: FrameState) {
  const r = LAYOUT.flight;
  panel(ctx, r, 'FLIGHT / 45 DEG');
  const view = cached(r, () => flightView(r));
  drawCourt(ctx, view, { floor: true, withNet: true });
  // player pins: a stalk from the floor and a numbered head
  for (const p of frame.players) {
    const foot = view.toPx({ x: p.x, y: p.y, z: 0 }), head = view.toPx({ x: p.x, y: p.y, z: 1.9 });
    if (!foot || !head) continue;
    const hex = playerHex(scene, p.label, p.color);
    ctx.strokeStyle = hex;
    ctx.lineWidth = 2;
    line(ctx, foot, head);
    dot(ctx, head, 8, hex);
    label(ctx, p.label.replace('P', ''), head.x, head.y, 'bold 10px sans-serif', '#0a0e13', 'center');
  }
  const s = frame.shot;
  if (s) {
    // the shadow on the floor, the flight, and a drop line from the shuttle
    ctx.strokeStyle = COLORS.shadow;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 4]);
    polyline(ctx, s.trail.map((p) => view.toPx({ ...p, z: 0 })));
    line(ctx, view.toPx(s.shuttle), view.toPx({ ...s.shuttle, z: 0 }));
    ctx.setLineDash([]);
    ctx.strokeStyle = COLORS.shuttle;
    ctx.lineWidth = s.estimated ? 1.5 : 2.5;
    if (s.estimated) { ctx.globalAlpha = 0.6; ctx.setLineDash([6, 5]); }
    polyline(ctx, s.trail.map((p) => view.toPx(p)));
    ctx.setLineDash([]);
    dot(ctx, view.toPx(s.shuttle), 4.5, COLORS.shuttle, '#0a0e13');
    ctx.globalAlpha = 1;
    const q = view.toPx(s.shuttle);
    if (q && s.estimated) {
      label(ctx, `${s.label}  estimated`, q.x + 9, q.y - 10, '11px sans-serif', COLORS.dim);
    } else if (q) {
      label(ctx, `${s.label}  H ${Math.max(0, s.heightM).toFixed(2)} m`, q.x + 9, q.y - 10, 'bold 11px sans-serif', COLORS.shuttle);
      if (s.netClearance != null) label(ctx, `NET ${s.netClearance >= 0 ? '+' : ''}${s.netClearance.toFixed(2)} m`, q.x + 9, q.y + 4, '10px sans-serif', COLORS.text);
    }
  }
  if (!scene.camera) label(ctx, 'NO CAMERA: COURT CORNERS MISSING', r.x + r.w / 2, r.y + r.h / 2, 'bold 12px sans-serif', COLORS.dim, 'center');
}

function drawTop(ctx: Ctx2D, scene: AnalysisScene, frame: FrameState) {
  const r = LAYOUT.top;
  panel(ctx, r, 'COURT / TOP VIEW');
  const view = cached(r, () => topView(r));
  drawCourt(ctx, view, { floor: true });
  if (frame.shot) {
    ctx.strokeStyle = COLORS.shuttle;
    ctx.lineWidth = frame.shot.estimated ? 1.5 : 2;
    if (frame.shot.estimated) { ctx.globalAlpha = 0.6; ctx.setLineDash([6, 5]); }
    polyline(ctx, frame.shot.trail.map((p) => view.toPx(p)));
    ctx.setLineDash([]);
    dot(ctx, view.toPx(frame.shot.shuttle), 3.5, COLORS.shuttle);
    ctx.globalAlpha = 1;
  }
  // the rally's latest hits, older ones fainter
  const recent = frame.contacts.slice(-TOP_CONTACTS);
  recent.forEach((c, i) => {
    const q = view.toPx({ x: c.x, y: c.y, z: 0 });
    if (!q) return;
    ctx.globalAlpha = 0.35 + (0.65 * (i + 1)) / recent.length;
    dot(ctx, q, 6, '#0a0e13', COLORS.contact);
    label(ctx, String(c.number), q.x, q.y + 0.5, 'bold 8px sans-serif', COLORS.contact, 'center');
  });
  ctx.globalAlpha = 1;
  for (const p of frame.players) dot(ctx, view.toPx({ x: p.x, y: p.y, z: 0 }), 5, playerHex(scene, p.label, p.color), '#0a0e13');
  label(ctx, 'FAR', r.x + 12, r.y + r.h - 10, '9px sans-serif', COLORS.dim);
  label(ctx, 'NET', r.x + r.w / 2, r.y + r.h - 10, '9px sans-serif', COLORS.dim, 'center');
  label(ctx, 'NEAR', r.x + r.w - 12, r.y + r.h - 10, '9px sans-serif', COLORS.dim, 'right');
}

function drawStats(ctx: Ctx2D, frame: FrameState) {
  const r = LAYOUT.stats;
  const t = statsText(frame);
  const rows: [string, string, string][] = [
    ['SEGMENT', t.segment, t.type],
    ['HEIGHT', t.height, ''],
    ['SPEED', t.speed, ''],
    ['NET CLEARANCE', t.net, ''],
  ];
  const h = (r.h - 3 * 6) / 4;
  rows.forEach(([name, value, note], i) => {
    const box = { x: r.x, y: r.y + i * (h + 6), w: r.w, h };
    panel(ctx, box, '');
    label(ctx, name, box.x + 10, box.y + 12, 'bold 9px sans-serif', COLORS.dim);
    label(ctx, value, box.x + 10, box.y + h - 13, 'bold 17px sans-serif', i === 0 ? COLORS.accent : COLORS.text);
    if (note) label(ctx, note.toUpperCase(), box.x + box.w - 8, box.y + 12, '9px sans-serif', COLORS.dim, 'right');
  });
}

function drawAudio(ctx: Ctx2D, scene: AnalysisScene, frame: FrameState) {
  const r = LAYOUT.audio;
  panel(ctx, r, 'SOURCE AUDIO');
  const inner = { x: r.x + 10, y: r.y + 24, w: r.w - 20, h: r.h - 34 };
  const mid = inner.y + inner.h / 2;
  const t0 = frame.t - AUDIO_WINDOW_S, t1 = frame.t + AUDIO_WINDOW_S;
  const xOf = (t: number) => inner.x + ((t - t0) / (t1 - t0)) * inner.w;
  const inWin = (t: number) => t >= t0 && t <= t1;

  // rallies as faint bands
  ctx.fillStyle = COLORS.accent;
  ctx.globalAlpha = 0.07;
  for (const rl of scene.rallies) {
    if (rl.end < t0 || rl.start > t1) continue;
    const a = xOf(Math.max(t0, rl.start)), b = xOf(Math.min(t1, rl.end));
    ctx.fillRect(a, inner.y, b - a, inner.h);
  }
  ctx.globalAlpha = 1;

  const audio = scene.audio;
  if (audio && audio.waveform.length) {
    const binS = audio.duration / audio.waveform.length;
    ctx.strokeStyle = '#5e7a96';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x < inner.w; x += 2) {
      const t = t0 + (x / inner.w) * (t1 - t0);
      const k = Math.floor(t / binS);
      if (k < 0 || k >= audio.waveform.length) continue;
      const a = Math.min(1, audio.waveform[k]) * (inner.h / 2 - 2);
      ctx.moveTo(inner.x + x, mid - a);
      ctx.lineTo(inner.x + x, mid + a);
    }
    ctx.stroke();
    const kinds: Record<string, [string, string]> = { hit: [COLORS.hit, 'HIT PEAK'], possible: [COLORS.possible, 'POSSIBLE HIT'], squeak: [COLORS.squeak, 'SQUEAK'], other: [COLORS.other, 'OTHER'] };
    for (const e of audio.events) {
      if (!inWin(e.t)) continue;
      const [color] = kinds[e.kind] ?? kinds.other;
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      line(ctx, { x: xOf(e.t), y: inner.y }, { x: xOf(e.t), y: inner.y + inner.h });
    }
    // legend
    let lx = r.x + r.w - 10;
    for (const [color, name] of Object.values(kinds).reverse()) {
      const w = 6.4 * name.length; // a little over the width of 9px capitals
      label(ctx, name, lx, r.y + 13, '9px sans-serif', COLORS.dim, 'right');
      ctx.fillStyle = color;
      ctx.fillRect(lx - w - 11, r.y + 9, 7, 7);
      lx -= w + 26;
    }
  } else {
    ctx.strokeStyle = COLORS.border;
    ctx.lineWidth = 1;
    line(ctx, { x: inner.x, y: mid }, { x: inner.x + inner.w, y: mid });
    label(ctx, 'NO SOUND IN THIS RECORDING', inner.x + inner.w / 2, mid - 12, 'bold 10px sans-serif', COLORS.dim, 'center');
  }

  // estimated contacts (the hits the export uses) as triangles under the strip
  for (const c of scene.contacts) {
    if (!inWin(c.t)) continue;
    const x = xOf(c.t), y = inner.y + inner.h;
    ctx.beginPath();
    ctx.moveTo(x, y - 7);
    ctx.lineTo(x - 5, y + 2);
    ctx.lineTo(x + 5, y + 2);
    ctx.closePath();
    ctx.fillStyle = COLORS.contact;
    ctx.fill();
  }

  // playhead and frame counter
  const px = xOf(frame.t);
  ctx.strokeStyle = COLORS.accent;
  ctx.lineWidth = 2;
  line(ctx, { x: px, y: inner.y - 4 }, { x: px, y: inner.y + inner.h + 4 });
  label(ctx, `FRAME ${String(frame.frame).padStart(6, '0')}`, r.x + 120, r.y + 13, '9px monospace', COLORS.dim);
  label(ctx, `±${AUDIO_WINDOW_S} S`, r.x + 220, r.y + 13, '9px monospace', COLORS.dim);
}
