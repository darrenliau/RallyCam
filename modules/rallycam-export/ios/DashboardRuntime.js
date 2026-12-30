"use strict";
(() => {
  var __defProp = Object.defineProperty;
  var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
  var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);

  // src/export/rallyCut.ts
  var CUT_DEFAULTS = { padBeforeMs: 1500, padAfterMs: 1500, fallbackMs: 12e3, hitGapMs: 4e3 };
  function startFromHits(hitsMs, after, end, gap) {
    const inside = hitsMs.filter((t) => t > after && t <= end).sort((a, b) => a - b);
    if (inside.length < 2) return null;
    if (end - inside[inside.length - 1] > gap * 2) return null;
    let start = inside[inside.length - 1];
    for (let k = inside.length - 2; k >= 0; k--) {
      if (start - inside[k] > gap) break;
      start = inside[k];
    }
    return start < inside[inside.length - 1] ? start : null;
  }
  function rallyCut(rallies, extra = {}, options = {}) {
    const o = { ...CUT_DEFAULTS, ...options };
    const shots = [...extra.shots ?? []].sort((a, b) => a.t - b.t);
    const windows = [];
    const skipped = [];
    let prevEnd = 0;
    rallies.forEach((r, i) => {
      const end = r.endMs;
      if (end == null || !(end > prevEnd)) {
        skipped.push(i + 1);
        if (end != null) prevEnd = Math.max(prevEnd, end);
        return;
      }
      const after = Math.max(prevEnd, r.startMs ?? 0);
      let start = null;
      let source = "estimate";
      if (r.playStartMs != null && r.playStartMs > after && r.playStartMs < end) {
        start = r.playStartMs;
        source = "serve";
      }
      if (start == null) {
        const shot = shots.find((s) => s.t > after && s.t < end);
        if (shot) {
          start = shot.t;
          source = "shot";
        }
      }
      if (start == null && extra.hitsMs) {
        const h = startFromHits(extra.hitsMs, after, end, o.hitGapMs);
        if (h != null) {
          start = h;
          source = "sound";
        }
      }
      if (start == null) {
        start = Math.max(after, end - o.fallbackMs);
        source = "estimate";
      }
      windows.push({ rally: i + 1, playStart: start, playEnd: end, source });
      prevEnd = end;
    });
    return { clips: joinClips(windows, o), windows, skipped };
  }
  function joinClips(windows, options = {}) {
    const o = { ...CUT_DEFAULTS, ...options };
    const clips = [];
    for (const w of [...windows].sort((a, b) => a.playStart - b.playStart)) {
      const start = Math.max(0, w.playStart - o.padBeforeMs);
      const end = o.durationMs != null ? Math.min(o.durationMs, w.playEnd + o.padAfterMs) : w.playEnd + o.padAfterMs;
      if (!(end > start)) continue;
      const last = clips[clips.length - 1];
      if (last && start <= last.end) {
        last.end = Math.max(last.end, end);
        last.rallies.push(w.rally);
      } else clips.push({ start, end, rallies: [w.rally] });
    }
    return clips;
  }
  function pickHighlights(cut, longest, picked, options = {}) {
    const byLength = [...cut.windows].sort((a, b) => b.playEnd - b.playStart - (a.playEnd - a.playStart));
    const keep = /* @__PURE__ */ new Set([...byLength.slice(0, Math.max(0, longest)).map((w) => w.rally), ...picked]);
    const windows = cut.windows.filter((w) => keep.has(w.rally));
    return { clips: joinClips(windows, options), windows, skipped: cut.skipped.filter((n) => picked.includes(n)) };
  }

  // src/rallyExport/audioHits.ts
  var HOP_S = 25e-4;
  var WIN_S = 5e-3;
  var BACKGROUND_S = 1;
  var MIN_GAP_S = 0.06;
  function runningMedian(v, w) {
    const out = new Float64Array(v.length);
    const half = Math.floor(w / 2);
    const stride = Math.max(1, Math.floor(w / 40));
    for (let i = 0; i < v.length; i += stride) {
      const a = Math.max(0, i - half), b = Math.min(v.length, i + half + 1);
      const win = [];
      for (let k = a; k < b; k += stride) win.push(v[k]);
      win.sort((x, y) => x - y);
      const m = win[Math.floor(win.length / 2)];
      for (let k = i; k < Math.min(v.length, i + stride); k++) out[k] = m;
    }
    return out;
  }
  function tonalityAt(x, start, len, sr) {
    const end = Math.min(x.length, start + len);
    if (end - start < 64) return 0;
    const minLag = Math.max(2, Math.floor(sr / 5e3));
    const maxLag = Math.min(Math.floor(sr / 600), Math.floor((end - start) / 2));
    let e0 = 0;
    for (let i = start; i < end; i++) e0 += x[i] * x[i];
    if (e0 <= 1e-12) return 0;
    let best = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let s = 0, ea = 0, eb = 0;
      for (let i = start; i + lag < end; i++) {
        s += x[i] * x[i + lag];
        ea += x[i] * x[i];
        eb += x[i + lag] * x[i + lag];
      }
      const r = s / Math.sqrt(ea * eb + 1e-20);
      if (r > best) best = r;
    }
    return Math.max(0, Math.min(1, best));
  }
  function detectAudioEvents(samples, sampleRate, opts = {}) {
    const minProm = opts.minProminenceDb ?? 10;
    const hop = Math.max(1, Math.round(HOP_S * sampleRate));
    const win = Math.max(hop, Math.round(WIN_S * sampleRate));
    const hp = new Float32Array(samples.length);
    for (let i = 1; i < samples.length; i++) hp[i] = samples[i] - samples[i - 1];
    const n = Math.max(0, Math.floor((hp.length - win) / hop) + 1);
    const db = new Float64Array(n);
    for (let f2 = 0; f2 < n; f2++) {
      let e = 0;
      const a = f2 * hop;
      for (let i = a; i < a + win; i++) e += hp[i] * hp[i];
      db[f2] = 10 * Math.log10(e / win + 1e-12);
    }
    const bg = runningMedian(db, Math.round(BACKGROUND_S / HOP_S));
    const events = [];
    const gap = Math.round(MIN_GAP_S / HOP_S);
    let f = 2;
    while (f < n - 1) {
      const prom = db[f] - bg[f];
      const rise = db[f] - Math.min(db[f - 1], db[f - 2]);
      if (prom < minProm || rise < 4) {
        f++;
        continue;
      }
      let p = f;
      for (let k = f; k < Math.min(n, f + Math.round(0.03 / HOP_S)); k++) if (db[k] > db[p]) p = k;
      const peakDb = db[p];
      let o = p;
      while (o > 0 && db[o - 1] > Math.max(peakDb - 20, bg[o] + 3) && p - o < 40) o--;
      let d = p;
      while (d < n - 1 && db[d + 1] > Math.max(peakDb - 15, bg[d] + 3) && d - p < 400) d++;
      const prominenceDb = peakDb - bg[p];
      const riseMs = (p - o) * HOP_S * 1e3;
      const decayMs = (d - p) * HOP_S * 1e3;
      const tonality = tonalityAt(samples, p * hop, Math.round(0.03 * sampleRate), sampleRate);
      const ev = classify({ t: o * hop / sampleRate, prominenceDb, riseMs, decayMs, tonality });
      events.push(ev);
      f = Math.max(d, p + gap) + 1;
    }
    return events;
  }
  function classify(m) {
    const clamp = (v) => Math.max(0, Math.min(1, v));
    if (m.tonality >= 0.6 && m.decayMs >= 30) {
      return { ...m, kind: "squeak", confidence: clamp((m.tonality - 0.5) * 2.5) };
    }
    const sharp = clamp(1 - (m.riseMs - 4) / 12);
    const short = clamp(1 - (m.decayMs - 40) / 80);
    const noisy = clamp(1 - (m.tonality - 0.35) / 0.4);
    const loud = clamp((m.prominenceDb - 10) / 15);
    const score = sharp * short * noisy * (0.4 + 0.6 * loud);
    if (score >= 0.55 && m.prominenceDb >= 18) return { ...m, kind: "hit", confidence: clamp(score) };
    if (score >= 0.25) return { ...m, kind: "possible", confidence: clamp(score) };
    return { ...m, kind: "other", confidence: clamp(1 - score) };
  }
  function waveformPeaks(samples, bins) {
    const out = new Array(bins).fill(0);
    if (!samples.length) return out;
    const per = samples.length / bins;
    let top = 0;
    for (let b = 0; b < bins; b++) {
      let m = 0;
      const a = Math.floor(b * per), e = Math.min(samples.length, Math.floor((b + 1) * per));
      for (let i = a; i < e; i++) m = Math.max(m, Math.abs(samples[i]));
      out[b] = m;
      top = Math.max(top, m);
    }
    return top > 0 ? out.map((v) => v / top) : out;
  }
  var SOUND_MS = 343;
  function fuseContacts(visualHits, events, opts = {}) {
    const window = opts.window ?? 0.15;
    const used = /* @__PURE__ */ new Set();
    const out = [];
    visualHits.forEach((tv, i) => {
      const delay = (opts.soundDistanceM?.(i) ?? 0) / SOUND_MS;
      let best = -1;
      let bestScore = -Infinity;
      events.forEach((e, k) => {
        if (used.has(k) || e.kind !== "hit" && e.kind !== "possible") return;
        const dt = Math.abs(e.t - delay - tv);
        if (dt > window) return;
        const score = (e.kind === "hit" ? 1 : 0.5) + e.confidence - dt / window;
        if (score > bestScore) {
          bestScore = score;
          best = k;
        }
      });
      if (best >= 0) {
        used.add(best);
        out.push({ t: events[best].t - delay, source: "audio+video", hit: i });
      } else out.push({ t: tv, source: "video", hit: i });
    });
    if (opts.rallies) {
      events.forEach((e, k) => {
        if (used.has(k) || e.kind !== "hit") return;
        if (!opts.rallies.some((r) => e.t >= r.start && e.t <= r.end)) return;
        if (out.some((c) => Math.abs(c.t - e.t) < window)) return;
        out.push({ t: e.t, source: "audio" });
      });
    }
    return out.sort((a, b) => a.t - b.t);
  }

  // src/analysis/court.ts
  var COURT_W = 6.1;
  var COURT_L = 13.4;
  function squareToQuad(q) {
    const [p0, p1, p2, p3] = q;
    const sx = p0.x - p1.x + p2.x - p3.x;
    const sy = p0.y - p1.y + p2.y - p3.y;
    const dx1 = p1.x - p2.x;
    const dx2 = p3.x - p2.x;
    const dy1 = p1.y - p2.y;
    const dy2 = p3.y - p2.y;
    const den = dx1 * dy2 - dx2 * dy1;
    let g = 0;
    let h = 0;
    if (Math.abs(sx) > 1e-9 || Math.abs(sy) > 1e-9) {
      if (Math.abs(den) < 1e-9) throw new Error("Court corners are degenerate");
      g = (sx * dy2 - dx2 * sy) / den;
      h = (dx1 * sy - sx * dy1) / den;
    }
    const m = [p1.x - p0.x + g * p1.x, p3.x - p0.x + h * p3.x, p0.x, p1.y - p0.y + g * p1.y, p3.y - p0.y + h * p3.y, p0.y, g, h, 1];
    const det = m[0] * (m[4] - m[5] * m[7]) - m[1] * (m[3] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
    if (!Number.isFinite(det) || Math.abs(det) < 1e-9) throw new Error("Court corners are degenerate");
    return m;
  }
  function adjugate(m) {
    const [a, b, c, d, e, f, g, h, i] = m;
    return [e * i - f * h, c * h - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d];
  }
  var apply = (m, x, y) => {
    const w = m[6] * x + m[7] * y + m[8];
    return { x: (m[0] * x + m[1] * y + m[2]) / w, y: (m[3] * x + m[4] * y + m[5]) / w };
  };
  function courtMap(c) {
    const fwd = squareToQuad([c.farLeft, c.farRight, c.nearRight, c.nearLeft]);
    const inv = adjugate(fwd);
    const wAt = (p) => inv[6] * p.x + inv[7] * p.y + inv[8];
    const wCentre = wAt(apply(fwd, 0.5, 0.5));
    return {
      belowHorizon: (p) => wAt(p) * wCentre > 0,
      toScreen: (u, v) => apply(fwd, u, v),
      toCourt: (p) => {
        const q = apply(inv, p.x, p.y);
        return { u: q.x, v: q.y };
      }
    };
  }
  var KEYS = ["farLeft", "farRight", "nearRight", "nearLeft"];
  function denormalizeCorners(c, w, h) {
    const out = {};
    for (const k of KEYS) out[k] = { x: c[k].x * w, y: c[k].y * h };
    return out;
  }
  var SINGLES_SIDE = 0.46 / COURT_W;
  var SHORT_SERVICE = 1.98 / COURT_L;
  var LONG_SERVICE = 0.76 / COURT_L;
  var COURT_LINES = [
    [[0, 0], [1, 0]],
    [[0, 1], [1, 1]],
    [[0, 0], [0, 1]],
    [[1, 0], [1, 1]],
    [[SINGLES_SIDE, 0], [SINGLES_SIDE, 1]],
    [[1 - SINGLES_SIDE, 0], [1 - SINGLES_SIDE, 1]],
    [[0, 0.5 - SHORT_SERVICE], [1, 0.5 - SHORT_SERVICE]],
    [[0, 0.5 + SHORT_SERVICE], [1, 0.5 + SHORT_SERVICE]],
    [[0.5, 0], [0.5, 0.5 - SHORT_SERVICE]],
    [[0.5, 0.5 + SHORT_SERVICE], [0.5, 1]],
    [[0, LONG_SERVICE], [1, LONG_SERVICE]],
    [[0, 1 - LONG_SERVICE], [1, 1 - LONG_SERVICE]],
    [[0, 0.5], [1, 0.5]]
    // the net
  ];

  // src/export/playerColors.ts
  var NEAR = ["#C8F04A", "#3FD6C6"];
  var FAR = ["#A98BFF", "#FF6F9A"];

  // src/rallyExport/linalg.ts
  var sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  var scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
  var norm = (a) => Math.hypot(a[0], a[1], a[2]);
  var cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  var unit = (a) => scale(a, 1 / norm(a));
  var matVec = (m, v) => [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2]
  ];
  var transpose = (m) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
  var fromCols = (a, b, c) => [a[0], b[0], c[0], a[1], b[1], c[1], a[2], b[2], c[2]];
  function rodrigues(w) {
    const th = norm(w);
    if (th < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const [x, y, z] = scale(w, 1 / th);
    const c = Math.cos(th), s = Math.sin(th), C = 1 - c;
    return [
      c + x * x * C,
      x * y * C - z * s,
      x * z * C + y * s,
      y * x * C + z * s,
      c + y * y * C,
      y * z * C - x * s,
      z * x * C - y * s,
      z * y * C + x * s,
      c + z * z * C
    ];
  }
  function rotationVector(R) {
    const cos = Math.max(-1, Math.min(1, (R[0] + R[4] + R[8] - 1) / 2));
    const th = Math.acos(cos);
    if (th < 1e-9) return [0, 0, 0];
    if (Math.PI - th < 1e-6) {
      const x = Math.sqrt(Math.max(0, (R[0] + 1) / 2));
      const y = Math.sqrt(Math.max(0, (R[4] + 1) / 2)) * (R[1] >= 0 ? 1 : -1);
      const z = Math.sqrt(Math.max(0, (R[8] + 1) / 2)) * (R[2] >= 0 ? 1 : -1);
      return scale(unit([x, y, z]), th);
    }
    const k = th / (2 * Math.sin(th));
    return [(R[7] - R[5]) * k, (R[2] - R[6]) * k, (R[3] - R[1]) * k];
  }
  function solve(A, b) {
    const n = b.length;
    const M2 = A.map((row, i) => [...row, b[i]]);
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(M2[r][c]) > Math.abs(M2[p][c])) p = r;
      if (Math.abs(M2[p][c]) < 1e-14) return null;
      [M2[c], M2[p]] = [M2[p], M2[c]];
      for (let r = c + 1; r < n; r++) {
        const f = M2[r][c] / M2[c][c];
        if (f === 0) continue;
        for (let k = c; k <= n; k++) M2[r][k] -= f * M2[c][k];
      }
    }
    const x = new Array(n).fill(0);
    for (let r = n - 1; r >= 0; r--) {
      let s = M2[r][n];
      for (let k = r + 1; k < n; k++) s -= M2[r][k] * x[k];
      x[r] = s / M2[r][r];
    }
    return x.every(Number.isFinite) ? x : null;
  }
  function levenbergMarquardt(residuals, x0, opts = {}) {
    const n = x0.length;
    const steps = opts.steps ?? x0.map((v) => 1e-6 * Math.max(1, Math.abs(v)));
    const maxIt = opts.maxIterations ?? 100;
    const tol = opts.tolerance ?? 1e-10;
    let x = [...x0];
    let r = residuals(x);
    let cost = r.reduce((s, v) => s + v * v, 0);
    let lambda = 1e-3;
    let it = 0;
    for (; it < maxIt; it++) {
      const J = r.map(() => new Array(n).fill(0));
      for (let j = 0; j < n; j++) {
        const xp = [...x];
        xp[j] += steps[j];
        const rp = residuals(xp);
        for (let i = 0; i < r.length; i++) J[i][j] = (rp[i] - r[i]) / steps[j];
      }
      const JtJ = Array.from({ length: n }, () => new Array(n).fill(0));
      const Jtr = new Array(n).fill(0);
      for (let i = 0; i < r.length; i++) {
        for (let a = 0; a < n; a++) {
          Jtr[a] += J[i][a] * r[i];
          for (let b = a; b < n; b++) JtJ[a][b] += J[i][a] * J[i][b];
        }
      }
      for (let a = 0; a < n; a++) for (let b = 0; b < a; b++) JtJ[a][b] = JtJ[b][a];
      let improved = false;
      for (let tries = 0; tries < 10; tries++) {
        const A = JtJ.map((row, a) => row.map((v, b) => a === b ? v + lambda * (v + 1e-12) : v));
        const dx = solve(A, Jtr.map((v) => -v));
        if (!dx) {
          lambda *= 10;
          continue;
        }
        const xn = x.map((v, i) => v + dx[i]);
        const rn = residuals(xn);
        const cn = rn.reduce((s, v) => s + v * v, 0);
        if (Number.isFinite(cn) && cn < cost) {
          const gain = cost - cn;
          x = xn;
          r = rn;
          cost = cn;
          lambda = Math.max(lambda / 10, 1e-12);
          improved = true;
          if (gain < tol * (1 + cost)) return { x, cost, iterations: it + 1 };
          break;
        }
        lambda *= 10;
      }
      if (!improved) break;
    }
    return { x, cost, iterations: it };
  }

  // src/rallyExport/camera.ts
  var NET_POST_M = 1.55;
  var NET_CENTRE_M = 1.524;
  var toWorld = (p) => [p.x, COURT_L - p.y, p.z];
  var fromWorld = (w) => ({ x: w[0], y: COURT_L - w[1], z: w[2] });
  var PHONE_MAIN_F_OVER_W = 26 / 36;
  var KEYS2 = ["farLeft", "farRight", "nearRight", "nearLeft"];
  var CORNER_COURT = {
    farLeft: { x: 0, y: 0, z: 0 },
    farRight: { x: COURT_W, y: 0, z: 0 },
    nearRight: { x: COURT_W, y: COURT_L, z: 0 },
    nearLeft: { x: 0, y: COURT_L, z: 0 }
  };
  function cornerCorrespondences(c, width, height) {
    return KEYS2.map((k) => ({ court: CORNER_COURT[k], px: { x: c[k].x * width, y: c[k].y * height } }));
  }
  function floorHomography(pts) {
    const A = [];
    const b = [];
    for (const { w, q } of pts) {
      const [X, Y] = w;
      A.push([X, Y, 1, 0, 0, 0, -q.x * X, -q.x * Y]);
      b.push(q.x);
      A.push([0, 0, 0, X, Y, 1, -q.y * X, -q.y * Y]);
      b.push(q.y);
    }
    const AtA = Array.from({ length: 8 }, (_, i) => Array.from({ length: 8 }, (_2, j) => A.reduce((s, row) => s + row[i] * row[j], 0)));
    const Atb = Array.from({ length: 8 }, (_, i) => A.reduce((s, row, k) => s + row[i] * b[k], 0));
    const h = solve(AtA, Atb);
    return h ? [...h, 1] : null;
  }
  function orthonormalize(M2) {
    let R = M2;
    for (let i = 0; i < 20; i++) {
      const inv = invert(R);
      if (!inv) break;
      const it = transpose(inv);
      R = R.map((v, k) => (v + it[k]) / 2);
    }
    return R;
  }
  function invert(m) {
    const [a, b, c, d, e, f, g, h, i] = m;
    const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    if (Math.abs(det) < 1e-15) return null;
    const adj = [e * i - f * h, c * h - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d];
    return adj.map((v) => v / det);
  }
  function focalFromHomography(H) {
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
    const strength = (Math.abs(b1) + Math.abs(b2)) / (Math.hypot(h1[0], h1[1]) * Math.hypot(h2[0], h2[1]) + 1e-20);
    if (strength < 1e-4) return null;
    return 1 / Math.sqrt(w);
  }
  function poseFromHomography(H, fw) {
    const kinv = (v) => [v[0] / fw, v[1] / fw, v[2]];
    const g1 = kinv([H[0], H[3], H[6]]);
    const g2 = kinv([H[1], H[4], H[7]]);
    const g3 = kinv([H[2], H[5], H[8]]);
    let lambda = 2 / (norm(g1) + norm(g2));
    if (g3[2] * lambda < 0) lambda = -lambda;
    const r1 = scale(g1, lambda);
    const r2 = scale(g2, lambda);
    const r3 = cross(r1, r2);
    const R = orthonormalize(fromCols(r1, r2, r3));
    const t = scale(g3, lambda);
    return [...R, ...t].every(Number.isFinite) ? { R, t } : null;
  }
  function makeCamera(width, height, f, R, t, focalSource, rmsPx) {
    const cx = width / 2;
    const cy = height / 2;
    const Rt = transpose(R);
    const centre = scale(matVec(Rt, t), -1);
    const project = (p) => {
      const c = matVec(R, toWorld(p));
      const z = c[2] + t[2];
      if (z <= 1e-6) return null;
      return { x: cx + f * (c[0] + t[0]) / z, y: cy + f * (c[1] + t[1]) / z };
    };
    const ray = (px) => {
      const d = unit(matVec(Rt, [(px.x - cx) / f, (px.y - cy) / f, 1]));
      return { origin: fromWorld(centre), dir: { x: d[0], y: -d[1], z: d[2] } };
    };
    const onPlane = (px, z) => {
      const r = ray(px);
      if (Math.abs(r.dir.z) < 1e-9) return null;
      const s = (z - r.origin.z) / r.dir.z;
      if (!(s > 0)) return null;
      return { x: r.origin.x + s * r.dir.x, y: r.origin.y + s * r.dir.y, z };
    };
    return {
      width,
      height,
      f,
      focalSource,
      rmsPx,
      R,
      t,
      project,
      ray,
      onPlane,
      hfovDeg: 2 * Math.atan(width / 2 / f) * 180 / Math.PI,
      position: fromWorld(centre)
    };
  }
  function calibrateCamera(points, width, height, opts = {}) {
    const all = [...points, ...opts.extra ?? []];
    if (all.length < 4) return null;
    const cx = width / 2;
    const cy = height / 2;
    const norm2 = (p) => ({ x: (p.x - cx) / width, y: (p.y - cy) / width });
    const floor = all.filter((c) => c.court.z === 0);
    if (floor.length < 4) return null;
    const H = floorHomography(floor.map((c) => ({ w: toWorld(c.court), q: norm2(c.px) })));
    if (!H) return null;
    const fallback = opts.defaultFOverW ?? PHONE_MAIN_F_OVER_W;
    const solved = opts.fixedFOverW ?? focalFromHomography(H);
    const plausible2 = solved != null && solved > 0.3 && solved < 4;
    let fw = plausible2 ? solved : fallback;
    const pose = poseFromHomography(H, fw);
    if (!pose) return null;
    const fixed = opts.fixedFOverW != null;
    const x0 = [...rotationVector(pose.R), ...pose.t, Math.log(fw)];
    const unpack = (x) => ({ R: rodrigues([x[0], x[1], x[2]]), t: [x[3], x[4], x[5]], fw: fixed ? opts.fixedFOverW : Math.exp(x[6]) });
    const residuals = (x) => {
      const { R: R2, t: t2, fw: f } = unpack(x);
      const r = [];
      for (const c of all) {
        const p = matVec(R2, toWorld(c.court));
        const z = p[2] + t2[2];
        const q = norm2(c.px);
        if (z <= 1e-6) {
          r.push(10, 10);
          continue;
        }
        r.push((f * (p[0] + t2[0]) / z - q.x) * 100, (f * (p[1] + t2[1]) / z - q.y) * 100);
      }
      if (!fixed) r.push((x[6] - Math.log(fallback)) / 0.7);
      return r;
    };
    const fit = levenbergMarquardt(residuals, x0, { maxIterations: 200 });
    const { R, t, fw: fBest } = unpack(fit.x);
    fw = fBest;
    const cam0 = makeCamera(width, height, fw * width, R, t, plausible2 || fixed ? "solved" : "assumed", 0);
    let sum = 0;
    for (const c of all) {
      const q = cam0.project(c.court);
      if (!q) return null;
      sum += (q.x - c.px.x) ** 2 + (q.y - c.px.y) ** 2;
    }
    const rms = Math.sqrt(sum / all.length);
    if (!(cam0.position.z > 0)) return null;
    return makeCamera(width, height, fw * width, R, t, cam0.focalSource, rms);
  }
  function calibrateFromCorners(c, width, height, opts = {}) {
    return calibrateCamera(cornerCorrespondences(c, width, height), width, height, opts);
  }
  function cameraFromPose(width, height, f, R, t) {
    return makeCamera(width, height, f, R, t, "solved", 0);
  }
  function lookAtCamera(opts) {
    const eye = toWorld(opts.eye);
    const fwd = unit(sub(toWorld(opts.target), eye));
    const right = unit(cross(fwd, [0, 0, 1]));
    const down = cross(fwd, right);
    const R = [...right, ...down, ...fwd];
    const t = scale(matVec(R, eye), -1);
    return makeCamera(opts.width, opts.height, opts.fOverW * opts.width, R, t, "solved", 0);
  }
  var distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  var courtPoint = (u, v, z = 0) => ({ x: u * COURT_W, y: v * COURT_L, z });

  // src/rallyExport/dashboard.ts
  var DASH_W = 1280;
  var DASH_H = 588;
  var M = 12;
  var HEADER_H = 44;
  var VIDEO_W = 752;
  var VIDEO_H = Math.round(VIDEO_W * 9 / 16);
  var RIGHT_X = M + VIDEO_W + M;
  var RIGHT_W = DASH_W - RIGHT_X - M;
  var MAIN_Y = HEADER_H + 8;
  var FLIGHT_H = 250;
  var LOWER_Y = MAIN_Y + FLIGHT_H + 8;
  var LOWER_H = MAIN_Y + VIDEO_H - LOWER_Y;
  var TOP_W = 290;
  var AUDIO_Y = MAIN_Y + VIDEO_H + 10;
  var LAYOUT = {
    header: { x: 0, y: 0, w: DASH_W, h: HEADER_H },
    video: { x: M, y: MAIN_Y, w: VIDEO_W, h: VIDEO_H },
    flight: { x: RIGHT_X, y: MAIN_Y, w: RIGHT_W, h: FLIGHT_H },
    top: { x: RIGHT_X, y: LOWER_Y, w: TOP_W, h: LOWER_H },
    stats: { x: RIGHT_X + TOP_W + 8, y: LOWER_Y, w: RIGHT_W - TOP_W - 8, h: LOWER_H },
    audio: { x: M, y: AUDIO_Y, w: DASH_W - 2 * M, h: DASH_H - AUDIO_Y - M }
  };
  var COLORS = {
    background: "#0a0e13",
    panel: "#11171f",
    border: "#223041",
    text: "#e8eef4",
    dim: "#7d8b99",
    accent: "#c8f23c",
    courtFloor: "#16352b",
    courtLine: "#d9e4dc",
    net: "#f2f5f7",
    shuttle: "#ffe45c",
    shadow: "rgba(255, 228, 92, 0.35)",
    hit: "#ff5470",
    possible: "#ffb347",
    squeak: "#5ac8fa",
    other: "#5d6b79",
    contact: "#ffffff"
  };
  var PLAYER_HEX = { lime: "#b6f23d", orange: "#ff8a2b", black: "#ff4fa3", blue: "#3d9bff" };
  function playerHex(scene2, label2, fallback) {
    const p = scene2.players.find((q) => q.label === label2);
    if (!p) return PLAYER_HEX[fallback];
    const order = scene2.players.filter((q) => q.side === p.side && q.index < p.index).length;
    return (p.side === "A" ? NEAR : FAR)[order] ?? PLAYER_HEX[fallback];
  }
  var STATE_HEX = { RALLY: COLORS.accent, READY: "#ffffff", RECOVERY: "#ff8a2b", "BETWEEN RALLIES": COLORS.dim };
  function formatClock(t) {
    const cs = Math.max(0, Math.round(t * 100));
    const m = Math.floor(cs / 6e3);
    const s = Math.floor(cs % 6e3 / 100);
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
  }
  function statsText(frame) {
    const s = frame.shot;
    if (!s) return { segment: "--", type: "", height: "--", speed: "--", net: "--" };
    if (s.estimated) {
      return { segment: s.label, type: [s.type, "estimated"].filter(Boolean).join(" \xB7 "), height: "--", speed: "--", net: "--" };
    }
    const net = s.netClearance == null ? "--" : `${s.netClearance >= 0 ? "+" : ""}${s.netClearance.toFixed(2)} m`;
    return {
      segment: s.label,
      type: [s.type, s.quality === "fitted" ? "" : s.quality === "rough" ? "rough fit" : "court only"].filter(Boolean).join(" \xB7 "),
      height: `${Math.max(0, s.heightM).toFixed(2)} m`,
      speed: `${Math.round(s.speedKmh)} km/h`,
      net
    };
  }
  function flightView(r, ceilingM = 3.5) {
    const target = { x: COURT_W / 2, y: COURT_L / 2, z: 0.8 };
    const d = 13;
    const cam = lookAtCamera({
      width: r.w,
      height: r.h,
      fOverW: 1,
      eye: { x: target.x - d * Math.SQRT1_2, y: target.y, z: target.z + d * Math.SQRT1_2 },
      target
    });
    return fitToRect(cam, r, [
      ...[0, COURT_W].flatMap((x) => [0, COURT_L].map((y) => ({ x, y, z: 0 }))),
      ...[0, COURT_W].flatMap((x) => [0, COURT_L].map((y) => ({ x, y, z: ceilingM })))
    ], 14);
  }
  function fitToRect(cam, r, pts, margin) {
    const ps = pts.map((p) => cam.project(p)).filter((p) => !!p);
    const minX = Math.min(...ps.map((p) => p.x)), maxX = Math.max(...ps.map((p) => p.x));
    const minY = Math.min(...ps.map((p) => p.y)), maxY = Math.max(...ps.map((p) => p.y));
    const s = Math.min((r.w - 2 * margin) / (maxX - minX), (r.h - 2 * margin - 18) / (maxY - minY));
    const ox = r.x + r.w / 2 - s * (minX + maxX) / 2;
    const oy = r.y + 18 + (r.h - 18) / 2 - s * (minY + maxY) / 2;
    return { toPx: (p) => {
      const q = cam.project(p);
      return q ? { x: ox + s * q.x, y: oy + s * q.y } : null;
    } };
  }
  function topView(r) {
    const inner = { w: r.w - 24, h: r.h - 26 - 18 - 6 };
    const s = Math.min(inner.w / COURT_L, inner.h / COURT_W);
    const ox = r.x + (r.w - s * COURT_L) / 2;
    const oy = r.y + 26 + (inner.h - s * COURT_W) / 2;
    return { toPx: (p) => ({ x: ox + p.y * s, y: oy + p.x * s }) };
  }
  function videoView(cam, r, corners) {
    const s = Math.min(r.w / cam.width, r.h / cam.height);
    const ox = r.x + (r.w - s * cam.width) / 2, oy = r.y + (r.h - s * cam.height) / 2;
    const map = corners ? courtMap(denormalizeCorners(corners, cam.width, cam.height)) : null;
    const inPicture = (p) => {
      if (!map) return cam.project(p);
      const floor = map.toScreen(p.x / COURT_W, p.y / COURT_L);
      if (!Number.isFinite(floor.x) || !Number.isFinite(floor.y)) return cam.project(p);
      if (!p.z) return floor;
      const up = cam.project(p), down = cam.project({ ...p, z: 0 });
      return up && down ? { x: floor.x + up.x - down.x, y: floor.y + up.y - down.y } : floor;
    };
    return { toPx: (p) => {
      const q = inPicture(p);
      return q ? { x: ox + s * q.x, y: oy + s * q.y } : null;
    } };
  }
  var TOP_CONTACTS = 8;
  var AUDIO_WINDOW_S = 4;
  var viewCache = /* @__PURE__ */ new WeakMap();
  function cached(key, make) {
    let v = viewCache.get(key);
    if (!v) {
      v = make();
      viewCache.set(key, v);
    }
    return v;
  }
  function drawDashboard(ctx, scene2, frame, opts = {}) {
    if (!opts.hasVideo) {
      ctx.fillStyle = COLORS.background;
      ctx.fillRect(0, 0, DASH_W, DASH_H);
    } else {
      const v = LAYOUT.video;
      ctx.fillStyle = COLORS.background;
      ctx.fillRect(0, 0, DASH_W, v.y);
      ctx.fillRect(0, v.y, v.x, v.h);
      ctx.fillRect(v.x + v.w, v.y, DASH_W - v.x - v.w, v.h);
      ctx.fillRect(0, v.y + v.h, DASH_W, DASH_H - v.y - v.h);
    }
    drawHeader(ctx, scene2, frame);
    drawVideoPanel(ctx, scene2, frame, opts);
    drawFlight(ctx, scene2, frame);
    drawTop(ctx, scene2, frame);
    drawStats(ctx, frame);
    drawAudio(ctx, scene2, frame);
  }
  function panel(ctx, r, title, fill = true) {
    if (fill) {
      ctx.fillStyle = COLORS.panel;
      ctx.fillRect(r.x, r.y, r.w, r.h);
    }
    ctx.strokeStyle = COLORS.border;
    ctx.lineWidth = 1;
    ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);
    if (title) {
      ctx.font = "bold 11px sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillStyle = COLORS.dim;
      ctx.fillText(title, r.x + 10, r.y + 8);
    }
  }
  function line(ctx, a, b) {
    if (!a || !b) return;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  function polyline(ctx, pts) {
    ctx.beginPath();
    let pen = false;
    for (const p of pts) {
      if (!p) {
        pen = false;
        continue;
      }
      if (pen) ctx.lineTo(p.x, p.y);
      else ctx.moveTo(p.x, p.y);
      pen = true;
    }
    ctx.stroke();
  }
  function dot(ctx, p, r, fill, ring) {
    if (!p) return;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    if (ring) {
      ctx.strokeStyle = ring;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }
  function label(ctx, text, x, y, font, color, align = "left", baseline = "middle") {
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = baseline;
    ctx.fillText(text, x, y);
  }
  var at = (u, v, z = 0) => ({ x: u * COURT_W, y: v * COURT_L, z });
  function drawCourt(ctx, view, opts) {
    if (opts.floor) {
      const c = [at(0, 0), at(1, 0), at(1, 1), at(0, 1)].map((p) => view.toPx(p));
      if (c.every(Boolean)) {
        ctx.beginPath();
        c.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
        ctx.closePath();
        ctx.fillStyle = COLORS.courtFloor;
        ctx.fill();
      }
    }
    ctx.strokeStyle = COLORS.courtLine;
    ctx.lineWidth = opts.lineWidth ?? 1.2;
    for (const [[u0, v0], [u1, v1]] of COURT_LINES) {
      if (v0 === 0.5 && v1 === 0.5) continue;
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
  function drawHeader(ctx, scene2, frame) {
    const h = LAYOUT.header;
    ctx.fillStyle = COLORS.panel;
    ctx.fillRect(h.x, h.y, h.w, h.h);
    ctx.fillStyle = COLORS.accent;
    ctx.fillRect(h.x, h.y + h.h - 2, h.w, 2);
    label(ctx, "BADMINTON", M, 15, "bold 10px sans-serif", COLORS.accent);
    label(ctx, "RALLY ANALYSIS", M, 30, "bold 16px sans-serif", COLORS.text);
    label(ctx, `SESSION ${scene2.session}`, 190, 15, "10px sans-serif", COLORS.dim);
    label(ctx, "SINGLE CAMERA + 3D ESTIMATE", 190, 30, "bold 11px sans-serif", COLORS.text);
    const clock = formatClock(frame.t);
    label(ctx, clock, h.w - M, h.h / 2, "bold 18px monospace", COLORS.text, "right");
    const pillW = 8 * frame.stateLabel.length + 24, pillX = h.w - M - 130 - pillW, pillY = 11;
    ctx.fillStyle = STATE_HEX[frame.state];
    ctx.globalAlpha = frame.state === "RALLY" ? 1 : 0.18;
    ctx.fillRect(pillX, pillY, pillW, 22);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = STATE_HEX[frame.state];
    ctx.lineWidth = 1;
    ctx.strokeRect(pillX + 0.5, pillY + 0.5, pillW - 1, 21);
    label(ctx, frame.stateLabel, pillX + pillW / 2, pillY + 11, "bold 12px sans-serif", frame.state === "RALLY" ? "#0a0e13" : STATE_HEX[frame.state], "center");
  }
  function drawVideoPanel(ctx, scene2, frame, opts) {
    const r = LAYOUT.video;
    const cam = opts.camera;
    if (!opts.hasVideo) {
      panel(ctx, r, "");
      if (cam) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(r.x, r.y, r.w, r.h);
        ctx.clip();
        drawCourt(ctx, cached(cam, () => videoView(cam, r, scene2.corners)), { withNet: true, lineWidth: 1 });
        ctx.restore();
      }
      label(ctx, "NO VIDEO \xB7 COURT AS THE CAMERA SAW IT", r.x + r.w / 2, r.y + r.h - 16, "bold 11px sans-serif", COLORS.dim, "center");
    }
    if (cam && !opts.bakedOverlay) {
      const view = cached(cam, () => videoView(cam, r, scene2.corners));
      ctx.save();
      ctx.beginPath();
      ctx.rect(r.x, r.y, r.w, r.h);
      ctx.clip();
      for (const p of frame.players) {
        const q = view.toPx({ x: p.x, y: p.y, z: 0 });
        if (!q) continue;
        const hex = playerHex(scene2, p.label, p.color);
        ctx.strokeStyle = hex;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(q.x, q.y, 9, 0, Math.PI * 2);
        ctx.stroke();
        label(ctx, p.label, q.x, q.y + 18, "bold 11px sans-serif", hex, "center");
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
    panel(ctx, r, "", false);
    label(ctx, "VIDEO", r.x + 10, r.y + 14, "bold 11px sans-serif", COLORS.dim);
  }
  function drawFlight(ctx, scene2, frame) {
    const r = LAYOUT.flight;
    panel(ctx, r, "FLIGHT / 45 DEG");
    const view = cached(r, () => flightView(r));
    drawCourt(ctx, view, { floor: true, withNet: true });
    for (const p of frame.players) {
      const foot = view.toPx({ x: p.x, y: p.y, z: 0 }), head = view.toPx({ x: p.x, y: p.y, z: 1.9 });
      if (!foot || !head) continue;
      const hex = playerHex(scene2, p.label, p.color);
      ctx.strokeStyle = hex;
      ctx.lineWidth = 2;
      line(ctx, foot, head);
      dot(ctx, head, 8, hex);
      label(ctx, p.label.replace("P", ""), head.x, head.y, "bold 10px sans-serif", "#0a0e13", "center");
    }
    const s = frame.shot;
    if (s) {
      ctx.strokeStyle = COLORS.shadow;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 4]);
      polyline(ctx, s.trail.map((p) => view.toPx({ ...p, z: 0 })));
      line(ctx, view.toPx(s.shuttle), view.toPx({ ...s.shuttle, z: 0 }));
      ctx.setLineDash([]);
      ctx.strokeStyle = COLORS.shuttle;
      ctx.lineWidth = s.estimated ? 1.5 : 2.5;
      if (s.estimated) {
        ctx.globalAlpha = 0.6;
        ctx.setLineDash([6, 5]);
      }
      polyline(ctx, s.trail.map((p) => view.toPx(p)));
      ctx.setLineDash([]);
      dot(ctx, view.toPx(s.shuttle), 4.5, COLORS.shuttle, "#0a0e13");
      ctx.globalAlpha = 1;
      const q = view.toPx(s.shuttle);
      if (q && s.estimated) {
        label(ctx, `${s.label}  estimated`, q.x + 9, q.y - 10, "11px sans-serif", COLORS.dim);
      } else if (q) {
        label(ctx, `${s.label}  H ${Math.max(0, s.heightM).toFixed(2)} m`, q.x + 9, q.y - 10, "bold 11px sans-serif", COLORS.shuttle);
        if (s.netClearance != null) label(ctx, `NET ${s.netClearance >= 0 ? "+" : ""}${s.netClearance.toFixed(2)} m`, q.x + 9, q.y + 4, "10px sans-serif", COLORS.text);
      }
    }
    if (!scene2.camera) label(ctx, "NO CAMERA: COURT CORNERS MISSING", r.x + r.w / 2, r.y + r.h / 2, "bold 12px sans-serif", COLORS.dim, "center");
  }
  function drawTop(ctx, scene2, frame) {
    const r = LAYOUT.top;
    panel(ctx, r, "COURT / TOP VIEW");
    const view = cached(r, () => topView(r));
    drawCourt(ctx, view, { floor: true });
    if (frame.shot) {
      ctx.strokeStyle = COLORS.shuttle;
      ctx.lineWidth = frame.shot.estimated ? 1.5 : 2;
      if (frame.shot.estimated) {
        ctx.globalAlpha = 0.6;
        ctx.setLineDash([6, 5]);
      }
      polyline(ctx, frame.shot.trail.map((p) => view.toPx(p)));
      ctx.setLineDash([]);
      dot(ctx, view.toPx(frame.shot.shuttle), 3.5, COLORS.shuttle);
      ctx.globalAlpha = 1;
    }
    const recent = frame.contacts.slice(-TOP_CONTACTS);
    recent.forEach((c, i) => {
      const q = view.toPx({ x: c.x, y: c.y, z: 0 });
      if (!q) return;
      ctx.globalAlpha = 0.35 + 0.65 * (i + 1) / recent.length;
      dot(ctx, q, 6, "#0a0e13", COLORS.contact);
      label(ctx, String(c.number), q.x, q.y + 0.5, "bold 8px sans-serif", COLORS.contact, "center");
    });
    ctx.globalAlpha = 1;
    for (const p of frame.players) dot(ctx, view.toPx({ x: p.x, y: p.y, z: 0 }), 5, playerHex(scene2, p.label, p.color), "#0a0e13");
    label(ctx, "FAR", r.x + 12, r.y + r.h - 10, "9px sans-serif", COLORS.dim);
    label(ctx, "NET", r.x + r.w / 2, r.y + r.h - 10, "9px sans-serif", COLORS.dim, "center");
    label(ctx, "NEAR", r.x + r.w - 12, r.y + r.h - 10, "9px sans-serif", COLORS.dim, "right");
  }
  function drawStats(ctx, frame) {
    const r = LAYOUT.stats;
    const t = statsText(frame);
    const rows = [
      ["SEGMENT", t.segment, t.type],
      ["HEIGHT", t.height, ""],
      ["SPEED", t.speed, ""],
      ["NET CLEARANCE", t.net, ""]
    ];
    const h = (r.h - 3 * 6) / 4;
    rows.forEach(([name, value, note], i) => {
      const box = { x: r.x, y: r.y + i * (h + 6), w: r.w, h };
      panel(ctx, box, "");
      label(ctx, name, box.x + 10, box.y + 12, "bold 9px sans-serif", COLORS.dim);
      label(ctx, value, box.x + 10, box.y + h - 13, "bold 17px sans-serif", i === 0 ? COLORS.accent : COLORS.text);
      if (note) label(ctx, note.toUpperCase(), box.x + box.w - 8, box.y + 12, "9px sans-serif", COLORS.dim, "right");
    });
  }
  function drawAudio(ctx, scene2, frame) {
    const r = LAYOUT.audio;
    panel(ctx, r, "SOURCE AUDIO");
    const inner = { x: r.x + 10, y: r.y + 24, w: r.w - 20, h: r.h - 34 };
    const mid = inner.y + inner.h / 2;
    const t0 = frame.t - AUDIO_WINDOW_S, t1 = frame.t + AUDIO_WINDOW_S;
    const xOf = (t) => inner.x + (t - t0) / (t1 - t0) * inner.w;
    const inWin = (t) => t >= t0 && t <= t1;
    ctx.fillStyle = COLORS.accent;
    ctx.globalAlpha = 0.07;
    for (const rl of scene2.rallies) {
      if (rl.end < t0 || rl.start > t1) continue;
      const a = xOf(Math.max(t0, rl.start)), b = xOf(Math.min(t1, rl.end));
      ctx.fillRect(a, inner.y, b - a, inner.h);
    }
    ctx.globalAlpha = 1;
    const audio = scene2.audio;
    if (audio && audio.waveform.length) {
      const binS = audio.duration / audio.waveform.length;
      ctx.strokeStyle = "#5e7a96";
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = 0; x < inner.w; x += 2) {
        const t = t0 + x / inner.w * (t1 - t0);
        const k = Math.floor(t / binS);
        if (k < 0 || k >= audio.waveform.length) continue;
        const a = Math.min(1, audio.waveform[k]) * (inner.h / 2 - 2);
        ctx.moveTo(inner.x + x, mid - a);
        ctx.lineTo(inner.x + x, mid + a);
      }
      ctx.stroke();
      const kinds = { hit: [COLORS.hit, "HIT PEAK"], possible: [COLORS.possible, "POSSIBLE HIT"], squeak: [COLORS.squeak, "SQUEAK"], other: [COLORS.other, "OTHER"] };
      for (const e of audio.events) {
        if (!inWin(e.t)) continue;
        const [color] = kinds[e.kind] ?? kinds.other;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        line(ctx, { x: xOf(e.t), y: inner.y }, { x: xOf(e.t), y: inner.y + inner.h });
      }
      let lx = r.x + r.w - 10;
      for (const [color, name] of Object.values(kinds).reverse()) {
        const w = 6.4 * name.length;
        label(ctx, name, lx, r.y + 13, "9px sans-serif", COLORS.dim, "right");
        ctx.fillStyle = color;
        ctx.fillRect(lx - w - 11, r.y + 9, 7, 7);
        lx -= w + 26;
      }
    } else {
      ctx.strokeStyle = COLORS.border;
      ctx.lineWidth = 1;
      line(ctx, { x: inner.x, y: mid }, { x: inner.x + inner.w, y: mid });
      label(ctx, "NO SOUND IN THIS RECORDING", inner.x + inner.w / 2, mid - 12, "bold 10px sans-serif", COLORS.dim, "center");
    }
    for (const c of scene2.contacts) {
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
    const px = xOf(frame.t);
    ctx.strokeStyle = COLORS.accent;
    ctx.lineWidth = 2;
    line(ctx, { x: px, y: inner.y - 4 }, { x: px, y: inner.y + inner.h + 4 });
    label(ctx, `FRAME ${String(frame.frame).padStart(6, "0")}`, r.x + 120, r.y + 13, "9px monospace", COLORS.dim);
    label(ctx, `\xB1${AUDIO_WINDOW_S} S`, r.x + 220, r.y + 13, "9px monospace", COLORS.dim);
  }

  // src/rallyExport/drawList.ts
  var OP = {
    save: 0,
    restore: 1,
    beginPath: 2,
    closePath: 3,
    moveTo: 4,
    lineTo: 5,
    arc: 6,
    rect: 7,
    fill: 8,
    stroke: 9,
    clip: 10,
    fillRect: 11,
    strokeRect: 12,
    fillText: 13,
    setLineDash: 14,
    fillStyle: 20,
    strokeStyle: 21,
    lineWidth: 22,
    font: 23,
    textAlign: 24,
    textBaseline: 25,
    globalAlpha: 26
  };
  var ARGS = {
    [OP.save]: 0,
    [OP.restore]: 0,
    [OP.beginPath]: 0,
    [OP.closePath]: 0,
    [OP.moveTo]: 2,
    [OP.lineTo]: 2,
    [OP.arc]: 5,
    [OP.rect]: 4,
    [OP.fill]: 0,
    [OP.stroke]: 0,
    [OP.clip]: 0,
    [OP.fillRect]: 4,
    [OP.strokeRect]: 4,
    [OP.fillText]: 3,
    [OP.fillStyle]: 1,
    [OP.strokeStyle]: 1,
    [OP.lineWidth]: 1,
    [OP.font]: 1,
    [OP.textAlign]: 1,
    [OP.textBaseline]: 1,
    [OP.globalAlpha]: 1
  };
  var TEXT_ALIGN = ["left", "right", "center", "start", "end"];
  var TEXT_BASELINE = ["top", "middle", "bottom", "alphabetic", "hanging", "ideographic"];
  var DrawListRecorder = class {
    constructor() {
      __publicField(this, "ops", new Float64Array(16384));
      __publicField(this, "length", 0);
      __publicField(this, "strings", []);
      __publicField(this, "index", /* @__PURE__ */ new Map());
      __publicField(this, "handedOver", 0);
      __publicField(this, "state", { fillStyle: "#000000", strokeStyle: "#000000", lineWidth: 1, font: "10px sans-serif", textAlign: "start", textBaseline: "alphabetic", globalAlpha: 1 });
      __publicField(this, "stack", []);
    }
    reset() {
      this.length = 0;
      this.stack = [];
      this.state = { fillStyle: "#000000", strokeStyle: "#000000", lineWidth: 1, font: "10px sans-serif", textAlign: "start", textBaseline: "alphabetic", globalAlpha: 1 };
    }
    /** The strings added since the last call, in order (their numbers follow on from the ones already handed over). */
    takeNewStrings() {
      const out = this.strings.slice(this.handedOver);
      this.handedOver = this.strings.length;
      return out;
    }
    /** Every string so far, for a replay that starts from nothing. */
    allStrings() {
      return this.strings;
    }
    str(s) {
      let i = this.index.get(s);
      if (i === void 0) {
        i = this.strings.length;
        this.strings.push(s);
        this.index.set(s, i);
      }
      return i;
    }
    push(...v) {
      if (this.length + v.length > this.ops.length) {
        const grown = new Float64Array(this.ops.length * 2 + v.length);
        grown.set(this.ops.subarray(0, this.length));
        this.ops = grown;
      }
      for (const x of v) this.ops[this.length++] = x;
    }
    get fillStyle() {
      return this.state.fillStyle;
    }
    set fillStyle(v) {
      this.state.fillStyle = v;
      this.push(OP.fillStyle, this.str(v));
    }
    get strokeStyle() {
      return this.state.strokeStyle;
    }
    set strokeStyle(v) {
      this.state.strokeStyle = v;
      this.push(OP.strokeStyle, this.str(v));
    }
    get lineWidth() {
      return this.state.lineWidth;
    }
    set lineWidth(v) {
      this.state.lineWidth = v;
      this.push(OP.lineWidth, v);
    }
    get font() {
      return this.state.font;
    }
    set font(v) {
      this.state.font = v;
      this.push(OP.font, this.str(v));
    }
    get textAlign() {
      return this.state.textAlign;
    }
    set textAlign(v) {
      this.state.textAlign = v;
      this.push(OP.textAlign, TEXT_ALIGN.indexOf(v));
    }
    get textBaseline() {
      return this.state.textBaseline;
    }
    set textBaseline(v) {
      this.state.textBaseline = v;
      this.push(OP.textBaseline, TEXT_BASELINE.indexOf(v));
    }
    get globalAlpha() {
      return this.state.globalAlpha;
    }
    set globalAlpha(v) {
      this.state.globalAlpha = v;
      this.push(OP.globalAlpha, v);
    }
    save() {
      this.stack.push({ ...this.state });
      this.push(OP.save);
    }
    restore() {
      const s = this.stack.pop();
      if (s) this.state = s;
      this.push(OP.restore);
    }
    beginPath() {
      this.push(OP.beginPath);
    }
    closePath() {
      this.push(OP.closePath);
    }
    moveTo(x, y) {
      this.push(OP.moveTo, x, y);
    }
    lineTo(x, y) {
      this.push(OP.lineTo, x, y);
    }
    arc(x, y, r, a0, a1) {
      this.push(OP.arc, x, y, r, a0, a1);
    }
    rect(x, y, w, h) {
      this.push(OP.rect, x, y, w, h);
    }
    fill() {
      this.push(OP.fill);
    }
    stroke() {
      this.push(OP.stroke);
    }
    clip() {
      this.push(OP.clip);
    }
    fillRect(x, y, w, h) {
      this.push(OP.fillRect, x, y, w, h);
    }
    strokeRect(x, y, w, h) {
      this.push(OP.strokeRect, x, y, w, h);
    }
    fillText(text, x, y) {
      this.push(OP.fillText, this.str(text), x, y);
    }
    setLineDash(segments) {
      this.push(OP.setLineDash, segments.length, ...segments);
    }
  };

  // src/rallyExport/flight.ts
  var GRAVITY = 9.81;
  var TERMINAL_MS = 6.7;
  var STEP_S = 1 / 120;
  function stepFlight(s, dt, terminal = TERMINAL_MS) {
    const k = GRAVITY / (terminal * terminal);
    const acc = (v5) => {
      const sp = Math.hypot(v5.x, v5.y, v5.z);
      return { x: -k * sp * v5.x, y: -k * sp * v5.y, z: -GRAVITY - k * sp * v5.z };
    };
    const addv = (a, b, h) => ({ x: a.x + b.x * h, y: a.y + b.y * h, z: a.z + b.z * h });
    const a1 = acc(s.v);
    const v2 = addv(s.v, a1, dt / 2);
    const a2 = acc(v2);
    const v3 = addv(s.v, a2, dt / 2);
    const a3 = acc(v3);
    const v4 = addv(s.v, a3, dt);
    const a4 = acc(v4);
    const p = {
      x: s.p.x + dt / 6 * (s.v.x + 2 * v2.x + 2 * v3.x + v4.x),
      y: s.p.y + dt / 6 * (s.v.y + 2 * v2.y + 2 * v3.y + v4.y),
      z: s.p.z + dt / 6 * (s.v.z + 2 * v2.z + 2 * v3.z + v4.z)
    };
    const v = {
      x: s.v.x + dt / 6 * (a1.x + 2 * a2.x + 2 * a3.x + a4.x),
      y: s.v.y + dt / 6 * (a1.y + 2 * a2.y + 2 * a3.y + a4.y),
      z: s.v.z + dt / 6 * (a1.z + 2 * a2.z + 2 * a3.z + a4.z)
    };
    return { p, v };
  }
  function simulate(start, duration, terminal = TERMINAL_MS) {
    const n = Math.max(1, Math.ceil(duration / STEP_S));
    const out = [start];
    let s = start;
    for (let i = 0; i < n; i++) {
      s = stepFlight(s, STEP_S, terminal);
      out.push(s);
    }
    return out;
  }
  function stateAt(path, t) {
    const f = Math.max(0, Math.min(path.length - 1, t / STEP_S));
    const i = Math.min(path.length - 2, Math.floor(f));
    if (i < 0) return path[0];
    const w = f - i;
    const a = path[i], b = path[i + 1];
    const mix = (p, q) => ({ x: p.x + (q.x - p.x) * w, y: p.y + (q.y - p.y) * w, z: p.z + (q.z - p.z) * w });
    return { p: mix(a.p, b.p), v: mix(a.v, b.v) };
  }
  function netHeightAt(x) {
    const d = (x - COURT_W / 2) / (COURT_W / 2);
    return NET_CENTRE_M + (NET_POST_M - NET_CENTRE_M) * Math.min(1, d * d);
  }
  var CONTACT_Z = {
    overhead: [2.6, 0.45],
    side: [1.3, 0.5],
    low: [0.6, 0.4],
    unknown: [1.8, 0.9]
  };
  var OBS_SIGMA_PX = 5;
  var MIN_OBS = 4;
  function fitFlight(cam, input) {
    const T = input.t1 - input.t0;
    if (!(T > 0.05 && T < 4)) return null;
    const pxScale = cam.width / 1920;
    const obs = mainChain(input.obs.filter((o) => o.t >= input.t0 - 1e-6 && o.t <= input.t1 + 1e-6), pxScale);
    const sigmaPx = OBS_SIGMA_PX * pxScale;
    const [z0, z0s] = CONTACT_Z[input.hitHeight ?? "unknown"];
    const hitter = input.hitter;
    const end = input.end;
    const receiver = end?.kind === "hit" ? end.receiver : void 0;
    const landing = end?.kind === "floor" ? end.landing : void 0;
    const [z1, z1s] = end?.kind === "hit" ? CONTACT_Z[end.height ?? "unknown"] : [0, 0.1];
    const residuals = (x2, withObs = true) => {
      const start2 = { p: { x: x2[0], y: x2[1], z: x2[2] }, v: { x: x2[3], y: x2[4], z: x2[5] } };
      const path2 = simulate(start2, T);
      const r = [];
      if (withObs) {
        for (const o of obs) {
          const q = cam.project(stateAt(path2, o.t - input.t0).p);
          if (!q) {
            r.push(50, 50);
            continue;
          }
          const ex = (q.x - o.px.x) / sigmaPx, ey = (q.y - o.px.y) / sigmaPx;
          const e2 = Math.hypot(ex, ey);
          const w = e2 > 3 ? Math.sqrt(3 * (2 * e2 - 3) / (e2 * e2)) : 1;
          r.push(ex * w, ey * w);
        }
      }
      if (hitter) {
        r.push((x2[0] - hitter.x) / 1, (x2[1] - hitter.y) / 1);
      } else {
        r.push((x2[0] - COURT_W / 2) / 5, (x2[1] - COURT_L / 2) / 8);
      }
      r.push((x2[2] - z0) / z0s);
      const e = stateAt(path2, T).p;
      if (receiver) r.push((e.x - receiver.x) / 1.2, (e.y - receiver.y) / 1.2);
      if (landing) r.push((e.x - landing.x) / 0.6, (e.y - landing.y) / 0.6);
      if (end) r.push((e.z - z1) / z1s);
      let below = 0;
      let above = 0;
      for (let i = 0; i < path2.length; i += 3) {
        below = Math.max(below, -path2[i].p.z);
        above = Math.max(above, path2[i].p.z - 12);
      }
      r.push(below / 0.05, above / 0.5);
      const sp = Math.hypot(x2[3], x2[4], x2[5]);
      r.push(sp > 120 ? (sp - 120) / 2 : sp < 3 ? (3 - sp) / 1 : 0);
      return r;
    };
    const starts = [];
    const p0s = [];
    if (hitter) p0s.push({ x: hitter.x, y: hitter.y, z: z0 });
    if (obs.length) {
      const q = cam.onPlane(obs[0].px, z0);
      if (q && q.x > -3 && q.x < COURT_W + 3 && q.y > -3 && q.y < COURT_L + 3) p0s.push(q);
    }
    if (!p0s.length) p0s.push({ x: COURT_W / 2, y: COURT_L * 0.75, z: z0 });
    const targets = [];
    if (receiver) targets.push(receiver);
    if (landing) targets.push(landing);
    if (obs.length >= 2) {
      const q = cam.onPlane(obs[obs.length - 1].px, end?.kind === "floor" ? 0.2 : z1);
      if (q && q.x > -3 && q.x < COURT_W + 3 && q.y > -3 && q.y < COURT_L + 3) targets.push(q);
    }
    if (!targets.length) for (const p of p0s) targets.push({ x: COURT_W - p.x, y: COURT_L - p.y, z: 1.5 });
    const L = TERMINAL_MS * TERMINAL_MS / GRAVITY;
    for (const p0 of p0s) {
      for (const tgt of targets) {
        const d = Math.hypot(tgt.x - p0.x, tgt.y - p0.y);
        const vh = Math.min(110, L / T * (Math.exp(Math.min(d, 25) / L) - 1));
        const ux = d > 1e-6 ? (tgt.x - p0.x) / d : 0;
        const uy = d > 1e-6 ? (tgt.y - p0.y) / d : 1;
        for (const lift of [-0.4, 0, 0.5, 1.2, 2.5]) starts.push([p0.x, p0.y, p0.z, vh * ux, vh * uy, Math.max(2, vh) * lift]);
      }
    }
    const useObs = obs.length >= MIN_OBS;
    const steps = [1e-3, 1e-3, 1e-3, 1e-3, 1e-3, 1e-3];
    const ranked = starts.map((x0) => ({ x0, c: residuals(x0, useObs).reduce((s, v) => s + v * v, 0) })).sort((a, b) => a.c - b.c).slice(0, 3);
    let best = null;
    for (const { x0 } of ranked) {
      const fit = levenbergMarquardt((x2) => residuals(x2, useObs), x0, { steps, maxIterations: 40, tolerance: 1e-6 });
      if (!best || fit.cost < best.cost) best = fit;
    }
    if (!best) return null;
    const x = best.x;
    const start = { p: { x: x[0], y: x[1], z: x[2] }, v: { x: x[3], y: x[4], z: x[5] } };
    const path = simulate(start, T);
    let rmsPx = null;
    if (useObs) {
      let s = 0;
      for (const o of obs) {
        const q = cam.project(stateAt(path, o.t - input.t0).p);
        s += q ? (q.x - o.px.x) ** 2 + (q.y - o.px.y) ** 2 : 1e6;
      }
      rmsPx = Math.sqrt(s / obs.length);
    }
    let apex = path[0].p;
    let netClearance = null;
    for (let i = 0; i < path.length; i++) {
      if (path[i].p.z > apex.z) apex = path[i].p;
      if (i > 0 && netClearance == null) {
        const a = path[i - 1].p, b = path[i].p;
        const half = COURT_L / 2;
        if ((a.y - half) * (b.y - half) <= 0 && a.y !== b.y) {
          const w = (half - a.y) / (b.y - a.y);
          const z = a.z + (b.z - a.z) * w;
          const xx = a.x + (b.x - a.x) * w;
          netClearance = z - netHeightAt(xx);
        }
      }
    }
    const kmh = (v) => Math.hypot(v.x, v.y, v.z) * 3.6;
    const samples = [];
    for (let t = 0; t <= T + 1e-9; t += 1 / 60) {
      const s = stateAt(path, t);
      samples.push({ t: input.t0 + t, p: s.p, speedKmh: kmh(s.v) });
    }
    const goodPx = 12 * pxScale;
    return {
      t0: input.t0,
      t1: input.t1,
      start,
      samples,
      startKmh: kmh(start.v),
      apex,
      netClearance,
      rmsPx,
      quality: !useObs ? "priors" : rmsPx <= goodPx ? "fitted" : "rough",
      at(t) {
        const s = stateAt(path, Math.max(0, Math.min(T, t - input.t0)));
        return { p: s.p, speedKmh: kmh(s.v) };
      }
    };
  }
  function mainChain(obs, pxScale = 1) {
    if (obs.length < 3) return obs;
    const chains = [];
    for (const o of obs) {
      let best = null;
      let bestD = Infinity;
      for (const c of chains) {
        const last = c[c.length - 1];
        const dt = o.t - last.t;
        if (dt <= 0 || dt > 0.4) continue;
        const d = Math.hypot(o.px.x - last.px.x, o.px.y - last.px.y);
        const reach = (40 + 24e3 * dt) * pxScale;
        if (d <= reach && d < bestD) {
          bestD = d;
          best = c;
        }
      }
      if (best) best.push(o);
      else chains.push([o]);
    }
    chains.sort((a, b) => b.length - a.length);
    return chains[0];
  }

  // src/rallyExport/scene.ts
  var PLAYER_COLORS = ["lime", "orange", "black", "blue"];
  function playersAt(tracks, n, t) {
    const out = new Array(n).fill(null);
    if (!tracks.length) return out;
    let lo = 0, hi = tracks.length - 1, i = -1;
    while (lo <= hi) {
      const mid = lo + hi >> 1;
      if (tracks[mid].t <= t) {
        i = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    const a = i >= 0 ? tracks[i] : void 0;
    const b = tracks[i + 1];
    for (let p = 0; p < n; p++) {
      const pa = a?.pos[p], pb = b?.pos[p];
      if (pa && pb && a && b && b.t - a.t < 1.5) {
        const w = (t - a.t) / (b.t - a.t);
        out[p] = { x: pa.x + (pb.x - pa.x) * w, y: pa.y + (pb.y - pa.y) * w };
      } else if (pa && a && t - a.t < 1.5) out[p] = pa;
      else if (pb && b && b.t - t < 0.3) out[p] = pb;
    }
    return out;
  }
  var HEIGHT_OF = { overhead: "overhead", side: "side", low: "low" };
  function buildScene(input) {
    const { width, height } = input.video;
    const cam = input.corners ? calibrateFromCorners(input.corners, width, height, input.calibration) : null;
    const names = [...input.config.players.A, ...input.config.players.B];
    const nA = input.config.players.A.length;
    const players = names.map((name, i) => ({
      index: i,
      label: `P${i + 1}`,
      color: PLAYER_COLORS[i % PLAYER_COLORS.length],
      name,
      side: i < nA ? "A" : "B"
    }));
    const playerTracks = (input.snapshots ?? []).map((s) => {
      const pos = new Array(names.length).fill(null);
      for (const tr of s.tracks) {
        if (tr.lost) continue;
        const p = s.assign[tr.id] ?? tr.id;
        if (p >= 0 && p < names.length) pos[p] = { x: tr.u * COURT_W, y: tr.v * COURT_L };
      }
      return { t: s.t / 1e3, pos };
    });
    const rallies = input.rallies.filter((r) => r.startMs != null && r.endMs != null).map((r, i) => ({ number: i + 1, start: r.startMs / 1e3, end: r.endMs / 1e3, winner: r.winner }));
    const rallyOf = (t) => rallies.find((r) => t >= r.start - 0.5 && t <= r.end + 0.5);
    let audio = null;
    let events = [];
    if (input.audio && input.audio.samples.length) {
      events = detectAudioEvents(input.audio.samples, input.audio.sampleRate);
      audio = {
        duration: input.audio.samples.length / input.audio.sampleRate,
        waveform: waveformPeaks(input.audio.samples, input.waveformBins ?? 600),
        events: events.map((e) => ({ t: e.t, kind: e.kind }))
      };
    }
    const shots = [...input.shots ?? []].sort((a, b) => a.t - b.t);
    const hitterPos = (s) => {
      if (s.from) return courtPoint(s.from.u, s.from.v);
      if (s.player != null) {
        const p = playersAt(playerTracks, names.length, s.t / 1e3)[s.player];
        if (p) return { x: p.x, y: p.y, z: 0 };
      }
      return void 0;
    };
    const contacts = fuseContacts(shots.map((s) => s.t / 1e3), events, {
      rallies,
      soundDistanceM: (i) => {
        const p = hitterPos(shots[i]);
        return cam && p ? distance({ ...p, z: 1.5 }, cam.position) : 0;
      }
    });
    const contactTime = /* @__PURE__ */ new Map();
    for (const c of contacts) if (c.hit != null) contactTime.set(c.hit, c.t);
    const sightings = [...input.shuttle ?? []].sort((a, b) => a.t - b.t);
    const segments = [];
    if (cam) {
      shots.forEach((s, i) => {
        const t0 = contactTime.get(i) ?? s.t / 1e3;
        const rally = rallyOf(t0);
        if (!rally) return;
        const next = shots[i + 1];
        const nextT = next ? contactTime.get(i + 1) ?? next.t / 1e3 : void 0;
        const nextInRally = next && nextT != null && nextT <= rally.end + 0.5 && next.number > s.number;
        const t1 = nextInRally ? nextT : Math.min(rally.end, t0 + 3);
        if (!(t1 - t0 > 0.1)) return;
        const hitter = hitterPos(s);
        const end = nextInRally ? { kind: "hit", receiver: hitterPos(next), height: next?.height ? HEIGHT_OF[next.height] : void 0 } : { kind: "floor", landing: s.to ? courtPoint(s.to.u, s.to.v) : void 0 };
        const obs = sightings.filter((o) => o.t >= t0 && o.t <= t1).map((o) => ({ t: o.t, px: { x: o.x, y: o.y } }));
        const pieces = fitWithSplits(cam, { t0, t1, obs, hitter, hitHeight: s.height ? HEIGHT_OF[s.height] : void 0, end });
        pieces.forEach((fit, k) => {
          const known = k === 0;
          const side = known && s.player != null ? s.player < nA ? "A" : "B" : fit.start.p.y < COURT_L / 2 ? "B" : "A";
          const r3 = (v) => Math.round(v * 1e3) / 1e3;
          segments.push({
            label: "",
            rally: rally.number,
            number: 0,
            player: known ? s.player : null,
            side,
            type: known ? s.type : void 0,
            t0: fit.t0,
            t1: fit.t1,
            quality: fit.quality,
            rmsPx: fit.rmsPx == null ? null : Math.round(fit.rmsPx * 10) / 10,
            startKmh: fit.startKmh,
            apexZ: fit.apex.z,
            netClearance: fit.netClearance,
            samples: fit.samples.map((q) => [r3(q.t), r3(q.p.x), r3(q.p.y), r3(q.p.z), Math.round(q.speedKmh * 10) / 10])
          });
        });
      });
    }
    const count = /* @__PURE__ */ new Map();
    for (const seg of segments) {
      const n = (count.get(seg.rally) ?? 0) + 1;
      count.set(seg.rally, n);
      seg.number = n;
      seg.label = `${seg.side}${n}`;
    }
    return {
      version: 1,
      session: input.session,
      video: input.video,
      corners: input.corners,
      camera: cam ? { f: cam.f, hfovDeg: cam.hfovDeg, position: cam.position, focalSource: cam.focalSource, rmsPx: cam.rmsPx, R: cam.R, t: cam.t } : null,
      players,
      playerTracks,
      rallies,
      segments,
      contacts,
      audio
    };
  }
  function sceneCamera(scene2) {
    const c = scene2.camera;
    return c ? cameraFromPose(scene2.video.width, scene2.video.height, c.f, c.R, c.t) : null;
  }
  var RECOVERY_S = 2.5;
  var READY_S = 2;
  function frameAt(scene2, t) {
    const frame = Math.floor(t * scene2.video.fps + 1e-6);
    const rally = scene2.rallies.find((r) => t >= r.start && t <= r.end) ?? null;
    let state;
    if (rally) state = "RALLY";
    else {
      const before = [...scene2.rallies].reverse().find((r) => r.end < t);
      const next = scene2.rallies.find((r) => r.start > t);
      if (before && t - before.end <= RECOVERY_S) state = "RECOVERY";
      else if (!before || next && next.start - t <= READY_S) state = "READY";
      else state = "BETWEEN RALLIES";
    }
    const stateLabel = rally ? `RALLY ${String(rally.number).padStart(2, "0")}` : state;
    const pos = playersAt(scene2.playerTracks, scene2.players.length, t);
    const players = scene2.players.flatMap((p, i) => pos[i] ? [{ label: p.label, color: p.color, side: p.side, x: pos[i].x, y: pos[i].y }] : []);
    let shot = null;
    const seg = rally ? scene2.segments.find((s) => s.rally === rally.number && t >= s.t0 && t < s.t1) : void 0;
    if (seg && seg.samples.length && plausible(seg)) {
      const k = Math.min(seg.samples.length - 1, Math.max(0, Math.floor((t - seg.t0) * 60)));
      const at2 = (q) => ({ x: q[1], y: q[2], z: q[3] });
      const cur = seg.samples[k];
      const trail = seg.samples.slice(0, k + 1).map(at2);
      const crossed = trail.length > 1 && (trail[0].y - COURT_L / 2) * (trail[trail.length - 1].y - COURT_L / 2) <= 0;
      shot = {
        label: seg.label,
        type: seg.type,
        quality: seg.quality,
        shuttle: at2(cur),
        trail,
        heightM: cur[3],
        speedKmh: cur[4],
        netClearance: crossed ? seg.netClearance : null,
        estimated: seg.quality === "priors"
      };
    }
    const contacts = rally ? scene2.segments.filter((s) => s.rally === rally.number && s.t0 <= t && s.samples.length).map((s) => ({ number: s.number, x: s.samples[0][1], y: s.samples[0][2], side: s.side })) : [];
    const audioPlayhead = scene2.audio && scene2.audio.duration > 0 ? Math.max(0, Math.min(1, t / scene2.audio.duration)) : null;
    return { t, frame, state, stateLabel, rally: rally?.number ?? null, players, shot, contacts, audioPlayhead };
  }
  var MAX_APEX_M = 7;
  var MAX_FLIGHT_S = 3;
  function plausible(seg) {
    if (seg.apexZ > MAX_APEX_M) return false;
    if (seg.quality === "priors" && seg.t1 - seg.t0 > MAX_FLIGHT_S) return false;
    return true;
  }
  function turningPoints(obs, t0, t1) {
    const out = [];
    for (let i = 2; i + 2 < obs.length; i++) {
      const a = obs[i - 2].px, b = obs[i].px, c = obs[i + 2].px;
      const ux = b.x - a.x, uy = b.y - a.y, vx = c.x - b.x, vy = c.y - b.y;
      const n = Math.hypot(ux, uy) * Math.hypot(vx, vy);
      if (n < 1) continue;
      const cos = (ux * vx + uy * vy) / n;
      if (cos < 0.5 && obs[i].t - t0 > 0.15 && t1 - obs[i].t > 0.15) out.push({ t: obs[i].t, cos });
    }
    out.sort((p, q) => p.cos - q.cos);
    const picked = [];
    for (const p of out) if (picked.every((t) => Math.abs(t - p.t) > 0.1) && picked.length < 4) picked.push(p.t);
    return picked;
  }
  var weightedRms = (fits, obs) => {
    let s = 0, n = 0;
    for (const f of fits) {
      const k = obs.filter((o) => o.t >= f.t0 && o.t <= f.t1).length;
      if (f.rmsPx == null) continue;
      s += f.rmsPx * f.rmsPx * k;
      n += k;
    }
    return n ? Math.sqrt(s / n) : Infinity;
  };
  function fitWithSplits(cam, input, depth = 0) {
    const whole = fitFlight(cam, input);
    if (!whole) return [];
    if (whole.quality !== "rough" || input.obs.length < 10 || depth >= 2) return [whole];
    let best = null;
    let bestRms = whole.rmsPx * 0.5;
    for (const tc of turningPoints(input.obs, input.t0, input.t1)) {
      const a2 = fitFlight(cam, { ...input, t1: tc, end: { kind: "hit" } });
      if (!a2) continue;
      const meet = a2.at(tc).p;
      const b2 = fitFlight(cam, { ...input, t0: tc, hitter: { ...meet, z: 0 }, hitHeight: void 0 });
      if (!b2) continue;
      const rms = weightedRms([a2, b2], input.obs);
      if (rms < bestRms) {
        bestRms = rms;
        best = [a2, b2];
      }
    }
    if (!best) return [whole];
    const [a, b] = best;
    return [
      ...fitWithSplits(cam, { ...input, t1: a.t1, end: { kind: "hit" } }, depth + 1),
      ...fitWithSplits(cam, { ...input, t0: b.t0, hitter: { ...a.at(a.t1).p, z: 0 }, hitHeight: void 0 }, depth + 1)
    ];
  }

  // src/rallyExport/fromGame.ts
  function sceneFromGame({ game, video, audio, shuttle }) {
    const overlay = game.recorded.overlay;
    const saved = overlay?.shuttleTrack;
    if (!shuttle && saved && saved.t.length === saved.x.length && saved.t.length === saved.y.length && saved.t.length) {
      shuttle = saved.t.map((t, i) => ({ t: t / 1e3, x: saved.x[i] * video.width, y: saved.y[i] * video.height }));
    }
    const notes = [];
    if (!game.corners) notes.push("The court was not set for this game, so there is no 3D view of the shots.");
    if (overlay && Math.abs(overlay.frameAspect - video.width / video.height) > 0.02) {
      notes.push(`The video is ${(video.width / video.height).toFixed(2)}:1 but the game was recorded at ${overlay.frameAspect.toFixed(2)}:1, so the court may not line up.`);
    }
    if (overlay?.framing) notes.push(`Auto-framing (${overlay.framing}) was on: if this is the framed video, the court moves in it and the 3D view will be off.`);
    if (!overlay?.snapshots.length) notes.push("Players were not tracked in this game, so no player positions are shown.");
    if (!overlay?.shots?.length) notes.push("Shot types were off in this game, so there are no shot flights.");
    else if (!shuttle?.length) notes.push("Where the shuttle was in the picture was not saved for this game (games from before this version), so the shot flights are estimates.");
    const scene2 = buildScene({
      session: game.session.slice(0, 12).toUpperCase(),
      video,
      config: game.config,
      corners: game.corners,
      snapshots: overlay?.snapshots,
      shots: overlay?.shots,
      rallies: game.recorded.rallies,
      shuttle,
      audio,
      // 50 slices a second, so the scrolling sound strip stays sharp
      waveformBins: Math.max(600, Math.round(video.duration * 50))
    });
    return { scene: scene2, notes };
  }

  // src/rallyExport/runtime.ts
  var STRING_SEPARATOR = "";
  var scene = null;
  var bakedOverlay = false;
  var camera = null;
  var recorder = new DrawListRecorder();
  var RallyDash = {
    load(gameJson, width, height, fps, duration, audio, sampleRate) {
      const game = JSON.parse(gameJson);
      if (game.version !== 1 || !game.recorded) throw new Error("Not a RallyCam game data file.");
      const built = sceneFromGame({
        game,
        video: { width, height, fps, duration },
        audio: audio && audio.length ? { samples: audio, sampleRate } : void 0
      });
      scene = built.scene;
      camera = sceneCamera(scene);
      bakedOverlay = !!game.render?.bakedOverlay;
      return JSON.stringify({
        notes: built.notes,
        rallies: scene.rallies.map((r) => ({ number: r.number, start: r.start, end: r.end })),
        segments: scene.segments.length,
        hits: scene.audio?.events.filter((e) => e.kind === "hit").length ?? 0
      });
    },
    layout() {
      return JSON.stringify({ width: DASH_W, height: DASH_H, video: LAYOUT.video });
    },
    frame(t) {
      if (!scene) throw new Error("RallyDash.load first.");
      recorder.reset();
      drawDashboard(recorder, scene, frameAt(scene, t), { camera, hasVideo: true, bakedOverlay });
      return recorder.length;
    },
    ops() {
      return recorder.ops;
    },
    rallyCut(gameJson, audio, sampleRate, optionsJson) {
      const game = JSON.parse(gameJson);
      if (game.version !== 1 || !game.recorded) throw new Error("Not a RallyCam game data file.");
      const opts = JSON.parse(optionsJson || "{}");
      const hitsMs = audio && audio.length ? detectAudioEvents(audio, sampleRate).filter((e) => e.kind === "hit" || e.kind === "possible").map((e) => e.t * 1e3) : void 0;
      const options = { durationMs: opts.durationMs };
      const all = rallyCut(game.recorded.rallies, { shots: game.recorded.overlay?.shots, hitsMs }, options);
      const cut = opts.mode === "highlights" ? pickHighlights(all, opts.longest ?? 5, opts.picked ?? [], options) : all;
      return JSON.stringify({ ...cut, heardSound: !!hitsMs });
    },
    takeStrings() {
      const s = recorder.takeNewStrings();
      if (s.some((x) => x.includes(STRING_SEPARATOR))) throw new Error("A dashboard string holds the separator.");
      return s.join(STRING_SEPARATOR);
    }
  };
  globalThis.RallyDash = RallyDash;
})();
