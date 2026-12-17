import { COURT_L, COURT_W, type Corners, type Pt } from '../analysis/court';
import {
  cross, fromCols, levenbergMarquardt, matVec, norm, rodrigues, rotationVector, scale, solve, sub, transpose, unit,
  type Mat3, type Vec3,
} from './linalg';

/**
 * A point on or above the court, in metres. x runs across the court (0 = left doubles side line, as `u` = 0 in court.ts), y runs
 * along it (0 = far baseline, as `v` = 0), z is the height above the floor.
 */
export interface CourtPoint { x: number; y: number; z: number }

/** Height of the net at the posts and in the middle (Laws of Badminton). */
export const NET_POST_M = 1.55;
export const NET_CENTRE_M = 1.524;

/**
 * The real camera, recovered from the court: a pinhole with square pixels and the principal point in the middle of the frame
 * (true enough for a phone's video). Positions are video pixels.
 */
export interface CourtCamera {
  width: number;
  height: number;
  /** Focal length in pixels. */
  f: number;
  /** Whether f came from the court's perspective or, when the view is too square on to tell, from a typical phone lens. */
  focalSource: 'solved' | 'assumed';
  /** Horizontal field of view, degrees. */
  hfovDeg: number;
  /** Where the lens is, in court metres (z = height of the phone). */
  position: CourtPoint;
  /** World (internal right-handed frame) to camera rotation and translation. */
  R: Mat3;
  t: Vec3;
  /** Root mean square of how far the court points land from where they were marked, pixels. */
  rmsPx: number;
  /** Picture position of a point, or null when it is behind the camera. */
  project(p: CourtPoint): Pt | null;
  /** The viewing ray through a picture position: from the lens, a unit direction in court metres. */
  ray(px: Pt): { origin: CourtPoint; dir: CourtPoint };
  /** Where the ray through a picture position meets the horizontal plane at height z, or null when it never does in front of the camera. */
  onPlane(px: Pt, z: number): CourtPoint | null;
}

/** A known point of the court, and where it is in the picture (pixels). */
export interface Correspondence { court: CourtPoint; px: Pt }

/**
 * Internally the frame is right-handed with z up: (x, L - y, z). court.ts's v runs from far to near, which with x across and z up
 * would be left-handed, and a rotation cannot turn a right-handed frame into a left-handed one.
 */
const toWorld = (p: CourtPoint): Vec3 => [p.x, COURT_L - p.y, p.z];
const fromWorld = (w: Vec3): CourtPoint => ({ x: w[0], y: COURT_L - w[1], z: w[2] });

/**
 * Focal length over frame width of the iPhone main (1x) camera in 16:9 video: 26 mm equivalent over a 36 mm frame width, about 69 degrees.
 * Used when the court cannot tell the focal length. The 0.5x lens is about 0.42.
 */
export const PHONE_MAIN_F_OVER_W = 26 / 36;

const KEYS = ['farLeft', 'farRight', 'nearRight', 'nearLeft'] as const;
const CORNER_COURT: Record<(typeof KEYS)[number], CourtPoint> = {
  farLeft: { x: 0, y: 0, z: 0 },
  farRight: { x: COURT_W, y: 0, z: 0 },
  nearRight: { x: COURT_W, y: COURT_L, z: 0 },
  nearLeft: { x: 0, y: COURT_L, z: 0 },
};

/** The four corners (fractions of the frame, as saved) as correspondences in pixels. */
export function cornerCorrespondences(c: Corners, width: number, height: number): Correspondence[] {
  return KEYS.map((k) => ({ court: CORNER_COURT[k], px: { x: c[k].x * width, y: c[k].y * height } }));
}

/** Homography (row-major 3x3) from floor metres (internal frame) to centred, width-scaled picture positions, by the DLT with h33 = 1. */
function floorHomography(pts: { w: Vec3; q: Pt }[]): number[] | null {
  const A: number[][] = [];
  const b: number[] = [];
  for (const { w, q } of pts) {
    const [X, Y] = w;
    A.push([X, Y, 1, 0, 0, 0, -q.x * X, -q.x * Y]); b.push(q.x);
    A.push([0, 0, 0, X, Y, 1, -q.y * X, -q.y * Y]); b.push(q.y);
  }
  // least squares through the normal equations (exact for 4 points)
  const AtA = Array.from({ length: 8 }, (_, i) => Array.from({ length: 8 }, (_, j) => A.reduce((s, row) => s + row[i] * row[j], 0)));
  const Atb = Array.from({ length: 8 }, (_, i) => A.reduce((s, row, k) => s + row[i] * b[k], 0));
  const h = solve(AtA, Atb);
  return h ? [...h, 1] : null;
}

/** Nearest rotation to M (polar decomposition by repeated averaging with the inverse transpose). */
function orthonormalize(M: Mat3): Mat3 {
  let R = M;
  for (let i = 0; i < 20; i++) {
    const inv = invert(R);
    if (!inv) break;
    const it = transpose(inv);
    R = R.map((v, k) => (v + it[k]) / 2) as Mat3;
  }
  return R;
}

function invert(m: Mat3): Mat3 | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-15) return null;
  const adj: Mat3 = [e * i - f * h, c * h - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d];
  return adj.map((v) => v / det) as Mat3;
}

/**
 * Focal length (over frame width) from a floor homography with the principal point at the origin: the first two columns of
 * K^-1 H are the court's x and y axes seen by the camera, so they must be at right angles and of equal length. Each condition
 * is linear in 1 / f^2; both are solved together by least squares. Null when the view gives no usable answer (for example a
 * camera exactly square on to the court, where neither condition depends on f).
 */
function focalFromHomography(H: number[]): number | null {
  const h1 = [H[0], H[3], H[6]];
  const h2 = [H[1], H[4], H[7]];
  const a1 = h1[0] * h2[0] + h1[1] * h2[1];
  const b1 = h1[2] * h2[2];
  const a2 = h1[0] ** 2 + h1[1] ** 2 - h2[0] ** 2 - h2[1] ** 2;
  const b2 = h1[2] ** 2 - h2[2] ** 2;
  const den = a1 * a1 + a2 * a2;
  if (den < 1e-20) return null;
  const w = -(a1 * b1 + a2 * b2) / den;
  if (!(w > 0)) return null;
  // how strongly the answer is pinned down, relative to the size of the terms: weak answers are not trusted
  const strength = (Math.abs(b1) + Math.abs(b2)) / (Math.hypot(h1[0], h1[1]) * Math.hypot(h2[0], h2[1]) + 1e-20);
  if (strength < 1e-4) return null;
  return 1 / Math.sqrt(w);
}

function poseFromHomography(H: number[], fw: number): { R: Mat3; t: Vec3 } | null {
  const kinv = (v: number[]): Vec3 => [v[0] / fw, v[1] / fw, v[2]];
  const g1 = kinv([H[0], H[3], H[6]]);
  const g2 = kinv([H[1], H[4], H[7]]);
  const g3 = kinv([H[2], H[5], H[8]]);
  let lambda = 2 / (norm(g1) + norm(g2));
  // the court must be in front of the camera
  if (g3[2] * lambda < 0) lambda = -lambda;
  const r1 = scale(g1, lambda);
  const r2 = scale(g2, lambda);
  const r3 = cross(r1, r2);
  const R = orthonormalize(fromCols(r1, r2, r3));
  const t = scale(g3, lambda);
  return [...R, ...t].every(Number.isFinite) ? { R, t } : null;
}

function makeCamera(width: number, height: number, f: number, R: Mat3, t: Vec3, focalSource: CourtCamera['focalSource'], rmsPx: number): CourtCamera {
  const cx = width / 2;
  const cy = height / 2;
  const Rt = transpose(R);
  const centre = scale(matVec(Rt, t), -1);
  const project = (p: CourtPoint): Pt | null => {
    const c = matVec(R, toWorld(p));
    const z = c[2] + t[2];
    if (z <= 1e-6) return null;
    return { x: cx + (f * (c[0] + t[0])) / z, y: cy + (f * (c[1] + t[1])) / z };
  };
  const ray = (px: Pt) => {
    const d = unit(matVec(Rt, [(px.x - cx) / f, (px.y - cy) / f, 1]));
    return { origin: fromWorld(centre), dir: { x: d[0], y: -d[1], z: d[2] } };
  };
  const onPlane = (px: Pt, z: number): CourtPoint | null => {
    const r = ray(px);
    if (Math.abs(r.dir.z) < 1e-9) return null;
    const s = (z - r.origin.z) / r.dir.z;
    if (!(s > 0)) return null;
    return { x: r.origin.x + s * r.dir.x, y: r.origin.y + s * r.dir.y, z };
  };
  return {
    width, height, f, focalSource, rmsPx, R, t, project, ray, onPlane,
    hfovDeg: (2 * Math.atan(width / 2 / f) * 180) / Math.PI,
    position: fromWorld(centre),
  };
}

export interface CalibrateOptions {
  /** More known points (net post tops, other line crossings) to pin the camera down better. */
  extra?: Correspondence[];
  /** Focal length over frame width to fall back to, and to lean towards a little. Default: the iPhone main camera. */
  defaultFOverW?: number;
  /** Use this focal length (over frame width) and do not solve for it, for example when the lens is known. */
  fixedFOverW?: number;
}

/**
 * Recovers the camera (focal length, where the phone is and where it points) from the court corners and any other known
 * points. The closed form from the floor homography is the start; a least-squares fit of every point then refines it, with a gentle
 * pull of the focal length towards a phone lens so that views which barely show it (camera square on) still give a sensible answer.
 */
export function calibrateCamera(points: Correspondence[], width: number, height: number, opts: CalibrateOptions = {}): CourtCamera | null {
  const all = [...points, ...(opts.extra ?? [])];
  if (all.length < 4) return null;
  const cx = width / 2;
  const cy = height / 2;
  const norm2 = (p: Pt): Pt => ({ x: (p.x - cx) / width, y: (p.y - cy) / width });
  const floor = all.filter((c) => c.court.z === 0);
  if (floor.length < 4) return null;
  const H = floorHomography(floor.map((c) => ({ w: toWorld(c.court), q: norm2(c.px) })));
  if (!H) return null;

  const fallback = opts.defaultFOverW ?? PHONE_MAIN_F_OVER_W;
  const solved = opts.fixedFOverW ?? focalFromHomography(H);
  const plausible = solved != null && solved > 0.3 && solved < 4;
  let fw = plausible ? (solved as number) : fallback;
  const pose = poseFromHomography(H, fw);
  if (!pose) return null;

  // refine: rotation vector, translation, log focal length
  const fixed = opts.fixedFOverW != null;
  const x0 = [...rotationVector(pose.R), ...pose.t, Math.log(fw)];
  const unpack = (x: number[]) => ({ R: rodrigues([x[0], x[1], x[2]]), t: [x[3], x[4], x[5]] as Vec3, fw: fixed ? (opts.fixedFOverW as number) : Math.exp(x[6]) });
  const residuals = (x: number[]) => {
    const { R, t, fw: f } = unpack(x);
    const r: number[] = [];
    for (const c of all) {
      const p = matVec(R, toWorld(c.court));
      const z = p[2] + t[2];
      const q = norm2(c.px);
      if (z <= 1e-6) { r.push(10, 10); continue; }
      r.push(((f * (p[0] + t[0])) / z - q.x) * 100, ((f * (p[1] + t[1])) / z - q.y) * 100);
    }
    // weak prior on the lens: one unit of residual for a factor of e^0.7 (about 2x) away from a phone lens
    if (!fixed) r.push((x[6] - Math.log(fallback)) / 0.7);
    return r;
  };
  const fit = levenbergMarquardt(residuals, x0, { maxIterations: 200 });
  const { R, t, fw: fBest } = unpack(fit.x);
  fw = fBest;
  const cam0 = makeCamera(width, height, fw * width, R, t, plausible || fixed ? 'solved' : 'assumed', 0);
  let sum = 0;
  for (const c of all) {
    const q = cam0.project(c.court);
    if (!q) return null;
    sum += (q.x - c.px.x) ** 2 + (q.y - c.px.y) ** 2;
  }
  const rms = Math.sqrt(sum / all.length);
  // the camera must be above the floor and the court in front of it
  if (!(cam0.position.z > 0)) return null;
  return makeCamera(width, height, fw * width, R, t, cam0.focalSource, rms);
}

/** Calibrates straight from saved corners (fractions of the frame). */
export function calibrateFromCorners(c: Corners, width: number, height: number, opts: CalibrateOptions = {}): CourtCamera | null {
  return calibrateCamera(cornerCorrespondences(c, width, height), width, height, opts);
}

/** Rebuilds a camera from a saved pose (as the scene file keeps it): focal length in pixels, rotation R and translation t. */
export function cameraFromPose(width: number, height: number, f: number, R: Mat3, t: Vec3): CourtCamera {
  return makeCamera(width, height, f, R, t, 'solved', 0);
}

/** Builds a camera from where it is and what it looks at, for tests and for the virtual "45 degree" view of the dashboard. */
export function lookAtCamera(opts: { width: number; height: number; fOverW: number; eye: CourtPoint; target: CourtPoint }): CourtCamera {
  const eye = toWorld(opts.eye);
  const fwd = unit(sub(toWorld(opts.target), eye));
  const right = unit(cross(fwd, [0, 0, 1]));
  const down = cross(fwd, right);
  // rows: camera x (right), camera y (down), camera z (forward)
  const R: Mat3 = [...right, ...down, ...fwd] as Mat3;
  const t = scale(matVec(R, eye), -1);
  return makeCamera(opts.width, opts.height, opts.fOverW * opts.width, R, t, 'solved', 0);
}

/** Distance in metres between two court points. */
export const distance = (a: CourtPoint, b: CourtPoint) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** The court point for court-map coordinates (u, v as in court.ts) at height z. */
export const courtPoint = (u: number, v: number, z = 0): CourtPoint => ({ x: u * COURT_W, y: v * COURT_L, z });

