/** Atomic - world plan (terrain, settlements, road network, monorail).
 *
 * A sunlit Soviet retro-futurist alpine world on the Space torus: snow-capped massifs,
 * crystal lakes, wildflower meadows and birch/cypress groves, linked by a logically
 * consistent road network between planned "naukograd" science towns.
 *
 * Everything here is a pure, memoised function of world coordinates and the seed, so
 * any crop of the world can be rasterised independently and tiles join seamlessly.
 *
 * Torus seamlessness is exact rather than blended:
 *   - every noise layer is periodic Perlin noise whose lattice period divides both
 *     world sizes (16384 x 2048), so terrain(x + W, z) === terrain(x, z);
 *   - settlements live on a 32 x 4 site lattice (512 m cells). Each feature is
 *     computed once in its canonical cell and translated by whole world periods
 *     when requested from another copy, so geometry never differs across the seam.
 *
 * Road network:
 *   - Every site becomes a planned town, a hamlet, a rural roundabout or a pass-through
 *     waypoint. East-west trunk roads link every pair of row neighbours (so the network
 *     is always connected around the ring); north-south trunks exist per segment.
 *   - Trunk roads are routed with A* over the terrain (valleys, gentle slopes, short
 *     bridges), smoothed into C1 splines and given grade-limited vertical profiles that
 *     bridge water, cut through rises and tunnel under ridges. Two trunks only cross with
 *     a full level separation (the lower-priority road is pinned to fly over).
 *   - Trunks always terminate on the outer ring boulevard (or roundabout) of a node, at
 *     the node's level, radially, so every junction is an at-grade T on a flat plateau.
 *   - Towns use radial-ring (plaza roundabout, spokes, middle ring) or orthogonal grid
 *     layouts; all their streets lie on the town plateau and meet at grade.
 *   - An elevated monorail network serves every town: east-west lines along each site row,
 *     north-south lines in well-spaced columns meeting them at two-level interchanges, straight
 *     through-stations, A*-routed curvature- and grade-limited viaducts (see the monorail section).
 *   - Towns also plan courtyard yards (playgrounds, sports courts, laundry yards) and entry steles.
 */

import { TORUS_SIZE_X, TORUS_SIZE_Z } from '../../torus/TorusWorld.ts';

export const ATOMIC_W = TORUS_SIZE_X;
export const ATOMIC_D = TORUS_SIZE_Z;
export const ATOMIC_WATER = 10;
export const ATOMIC_SNOW = 90;

const CELL = 512;
/** The player spawns on a meadow knoll at the origin, looking west (where the torus ring rises
 * into view) across a lake to the spawn town, its monument hill and a snowy range behind. */
const SPAWN_TOWN = { x: -360, z: -16 };
const SPAWN_LAKE = { x: -104, z: -4, r: 108, k: 0.5 };
const SPAWN_HILL = { x: -196, z: -178, r: 50, h: 22 };
const NI = ATOMIC_W / CELL;
const NJ = ATOMIC_D / CELL;

export const clamp = (v: number, a = 0, b = 1) => (v < a ? a : v > b ? b : v);

/** Spawn viewpoint framing: 1 inside the open view corridor (west across the lake to the town),
 * 2 on its flanks where birches frame the view, 0 elsewhere. */
export function spawnViewZone(x: number, z: number): number {
  const sx = centered(x, ATOMIC_W), sz = centered(z, ATOMIC_D);
  if (sx < -170 || sx > 60 || Math.abs(sz) > 150) return 0;
  const half = 22 + Math.max(0, -sx) * 0.62;
  if (sx > 18) return Math.abs(sz) < 26 ? 1 : 0;
  if (Math.abs(sz) < half) return 1;
  return Math.abs(sz) < half + 16 && sx > -70 ? 2 : 0;
}

/** Keeps trunk roads off the spawn knoll and out of its view across the lake to the town. */
function spawnViewPenalty(x: number, z: number): number {
  const sx = centered(x, ATOMIC_W), sz = centered(z, ATOMIC_D);
  if (sx < -260 || sx > 160 || sz < -170 || sz > 170) return 0;
  if (sx * sx + sz * sz < 110 * 110) return 30;
  // Corridor from the knoll over the lake towards the town ring.
  const t = clamp(-sx / 200);
  const cz = sz + 4 * t;
  return Math.abs(cz) < 95 - t * 15 && sx < 30 ? 20 : 0;
}
export const smooth = (v: number) => { const t = clamp(v); return t * t * (3 - 2 * t); };
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const mod = (v: number, m: number) => ((v % m) + m) % m;
export const centered = (v: number, m: number) => (v >= -m / 2 && v < m / 2 ? v : mod(v + m / 2, m) - m / 2);
export const wrapAtomicX = (x: number) => centered(x, ATOMIC_W);
export const wrapAtomicZ = (z: number) => centered(z, ATOMIC_D);

export function hashU(x: number, z: number, salt: number, seed: number): number {
  let h = Math.imul(x ^ seed ^ 0x517cc1b7, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 16) ^ z, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 13) ^ salt, 0x27d4eb2f);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  return (h ^ (h >>> 16)) >>> 0;
}
export const ahash = (x: number, z: number, salt: number, seed: number) => hashU(x, z, salt, seed) / 4294967296;

// ---------------------------------------------------------------------------
// Periodic gradient noise (lattice period divides both world sizes)
// ---------------------------------------------------------------------------

const GX = new Float64Array(16), GZ = new Float64Array(16);
for (let k = 0; k < 16; k++) { GX[k] = Math.cos(k * Math.PI / 8); GZ[k] = Math.sin(k * Math.PI / 8); }

/** Periodic 2D Perlin noise in [0, 1]. `cell` must divide 2048. */
export function pnoise(x: number, z: number, cell: number, salt: number, seed: number): number {
  const nx = ATOMIC_W / cell, nz = ATOMIC_D / cell;
  const gx = x / cell, gz = z / cell;
  const ix = Math.floor(gx), iz = Math.floor(gz);
  const fx = gx - ix, fz = gz - iz;
  const x0 = mod(ix, nx), z0 = mod(iz, nz);
  const x1 = x0 + 1 === nx ? 0 : x0 + 1, z1 = z0 + 1 === nz ? 0 : z0 + 1;
  const h00 = hashU(x0, z0, salt, seed) & 15, h10 = hashU(x1, z0, salt, seed) & 15;
  const h01 = hashU(x0, z1, salt, seed) & 15, h11 = hashU(x1, z1, salt, seed) & 15;
  const n00 = GX[h00] * fx + GZ[h00] * fz;
  const n10 = GX[h10] * (fx - 1) + GZ[h10] * fz;
  const n01 = GX[h01] * fx + GZ[h01] * (fz - 1);
  const n11 = GX[h11] * (fx - 1) + GZ[h11] * (fz - 1);
  const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const v = fz * fz * fz * (fz * (fz * 6 - 15) + 10);
  const n = (n00 + (n10 - n00) * u) * (1 - v) + (n01 + (n11 - n01) * u) * v;
  return 0.5 + n * 0.7071;
}

export function pfbm(x: number, z: number, cell: number, oct: number, salt: number, seed: number): number {
  let sum = 0, amp = 1, norm = 0, c = cell;
  for (let o = 0; o < oct && c >= 2; o++) {
    sum += pnoise(x, z, c, salt + o * 31, seed) * amp;
    norm += amp;
    amp *= 0.5;
    c /= 2;
  }
  return sum / norm;
}

function pridged(x: number, z: number, cell: number, oct: number, salt: number, seed: number): number {
  let sum = 0, amp = 1, norm = 0, c = cell, weight = 1;
  for (let o = 0; o < oct && c >= 2; o++) {
    let r = 1 - Math.abs(pnoise(x, z, c, salt + o * 37, seed) * 2 - 1);
    r *= r;
    sum += r * amp * weight;
    norm += amp;
    weight = clamp(r * 1.6, 0.25, 1);
    amp *= 0.5;
    c /= 2;
  }
  return sum / norm;
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

export interface P2 { x: number; z: number }
export interface AtomicPoint { x: number; z: number; tx: number; tz: number; s: number; h: number }

export const MODE_GRADE = 0;
export const MODE_ELEV = 1;
export const MODE_CUT = 2;
export const MODE_TUNNEL = 3;

export function resample(raw: P2[], ds = 1, closed = false): AtomicPoint[] {
  const out: AtomicPoint[] = [];
  if (raw.length < 2) return out;
  const cum = [0];
  for (let i = 1; i < raw.length; i++) cum.push(cum[i - 1] + Math.hypot(raw[i].x - raw[i - 1].x, raw[i].z - raw[i - 1].z));
  const total = cum[cum.length - 1];
  const n = Math.max(1, Math.round(total / ds));
  let seg = 0;
  for (let k = 0; k <= n; k++) {
    if (closed && k === n) break;
    const s = total * k / n;
    while (seg < raw.length - 2 && cum[seg + 1] < s) seg++;
    const l = cum[seg + 1] - cum[seg] || 1;
    const t = clamp((s - cum[seg]) / l);
    const a = raw[seg], b = raw[seg + 1];
    out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t, tx: 1, tz: 0, s, h: 0 });
  }
  const m = out.length;
  for (let k = 0; k < m; k++) {
    const p = closed ? out[(k - 1 + m) % m] : out[Math.max(0, k - 1)];
    const q = closed ? out[(k + 1) % m] : out[Math.min(m - 1, k + 1)];
    const dx = q.x - p.x, dz = q.z - p.z, l = Math.hypot(dx, dz) || 1;
    out[k].tx = dx / l;
    out[k].tz = dz / l;
  }
  return out;
}

function verticalCurve(t: number, b = 0.25): number {
  t = clamp(t);
  if (t <= b) return 0.5 * t * t / (b * (1 - b));
  if (t >= 1 - b) { const u = 1 - t; return 1 - 0.5 * u * u / (b * (1 - b)); }
  return (t - 0.5 * b) / (1 - b);
}

interface ProfileOpts {
  fixed0: number; fixed1: number; level0: number; level1: number;
  lift: number; window: number; grade: number; band?: number;
  pins?: { s: number; min: number; r: number }[];
  /** Upper bounds (dive beneath a crossing road). */
  caps?: { s: number; max: number; r: number }[];
  waterMin: number;
}

/** Grade-limited vertical profile: smoothed terrain + lift, pinned to fixed end levels, raised
 * (never lowered) for clearance pins and water crossings, with C1 vertical curves. */
function solveProfile(pts: AtomicPoint[], terr: Float32Array, o: ProfileOpts): Float32Array {
  const n = pts.length;
  const d = new Float32Array(n);
  if (!n) return d;
  const ds = n > 1 ? pts[n - 1].s / (n - 1) : 1;
  const pre = new Float64Array(n + 1);
  for (let k = 0; k < n; k++) pre[k + 1] = pre[k] + Math.max(terr[k], ATOMIC_WATER + 1);
  const wn = Math.max(1, Math.round(o.window / ds));
  const span = Math.max(1, o.fixed1 - o.fixed0);
  const effGrade = Math.max(o.grade, Math.abs(o.level1 - o.level0) / Math.max(1, span - Math.min(span * 0.25, 6)) * 1.05);
  const mins = new Float32Array(n).fill(-1e9);
  for (let k = 0; k < n; k++) if (terr[k] < ATOMIC_WATER + 0.6) mins[k] = o.waterMin;
  // Widen water clearance a little so bridge abutments land on dry banks.
  const wet = Float32Array.from(mins);
  for (let k = 0; k < n; k++) {
    if (wet[k] < -1e8) continue;
    for (let q = Math.max(0, k - 6); q <= Math.min(n - 1, k + 6); q++) mins[q] = Math.max(mins[q], o.waterMin - Math.abs(q - k) * 0.35);
  }
  for (const pin of o.pins ?? []) {
    for (let k = 0; k < n; k++) {
      const m = pin.min - Math.max(0, Math.abs(pts[k].s - pin.s) - pin.r) * effGrade * 0.82;
      if (m > mins[k]) mins[k] = m;
    }
  }
  let kFixed0 = 0, kFixed1 = n - 1;
  for (let k = 0; k < n; k++) { if (pts[k].s <= o.fixed0) kFixed0 = k; else break; }
  for (let k = n - 1; k >= 0; k--) { if (pts[k].s >= o.fixed1) kFixed1 = k; else break; }
  const hiEnv = (s: number) => Math.min(o.level0 + effGrade * (s - o.fixed0), o.level1 + effGrade * (o.fixed1 - s));
  const loEnv = (s: number) => Math.max(o.level0 - effGrade * (s - o.fixed0), o.level1 - effGrade * (o.fixed1 - s));
  const maxs = new Float32Array(n).fill(1e9);
  for (const cp of o.caps ?? []) {
    for (let k = 0; k < n; k++) {
      const s = Math.max(o.fixed0, Math.min(o.fixed1, pts[k].s));
      // Caps can never demand more descent than the fixed ends allow within the grade limit.
      const m = Math.max(cp.max + Math.max(0, Math.abs(pts[k].s - cp.s) - cp.r) * effGrade * 0.82, loEnv(s));
      if (m < maxs[k]) maxs[k] = m;
    }
  }
  for (let k = 0; k < n; k++) if (maxs[k] < 1e8) mins[k] = Math.min(mins[k], maxs[k]);
  // Clearances can never demand more than the fixed ends can reach within the grade limit.
  for (let k = 0; k < n; k++) mins[k] = Math.min(mins[k], hiEnv(Math.max(o.fixed0, Math.min(o.fixed1, pts[k].s))));
  const blendLen = Math.min(72, span * 0.45);
  for (let k = 0; k < n; k++) {
    const s = pts[k].s;
    if (k <= kFixed0) { d[k] = o.level0; continue; }
    if (k >= kFixed1) { d[k] = o.level1; continue; }
    const lo = Math.max(0, k - wn), hi = Math.min(n - 1, k + wn);
    let target = (pre[hi + 1] - pre[lo]) / (hi - lo + 1) + o.lift;
    const lin = lerp(o.level0, o.level1, verticalCurve((s - o.fixed0) / span, 0.28));
    if (o.band !== undefined) target = clamp(target, lin - o.band, lin + o.band);
    const w = smooth(Math.min(s - o.fixed0, o.fixed1 - s) / Math.max(1, blendLen));
    d[k] = Math.max(Math.min(lerp(lin, target, w * w), hiEnv(s), maxs[k]), mins[k]);
  }
  if (kFixed1 <= kFixed0 + 1) return d;
  const g = effGrade * ds;
  const localG = (k: number) => g * clamp(0.22 + 0.14 * Math.min(k - kFixed0, kFixed1 - k), 0.22, 1);
  const rMax = Math.max(2, Math.round(14 / ds));
  const sm = new Float32Array(n);
  for (let pass = 0; pass < 4; pass++) {
    for (let k = kFixed0 + 1; k < kFixed1; k++) { const gk = localG(k); d[k] = Math.max(clamp(d[k], d[k - 1] - gk, d[k - 1] + gk), mins[k]); }
    for (let k = kFixed1 - 1; k > kFixed0; k--) { const gk = localG(k); d[k] = Math.max(clamp(d[k], d[k + 1] - gk, d[k + 1] + gk), mins[k]); }
    sm.set(d);
    for (let k = kFixed0 + 1; k < kFixed1; k++) {
      const rk = Math.min(rMax, k - kFixed0, kFixed1 - k);
      let sum = 0, wsum = 0;
      for (let q = k - rk; q <= k + rk; q++) { const wt = rk + 1 - Math.abs(q - k); sum += d[q] * wt; wsum += wt; }
      sm[k] = Math.max(Math.min(sum / wsum, hiEnv(pts[k].s), maxs[k]), mins[k]);
    }
    d.set(sm);
  }
  for (let k = kFixed0 + 1; k < kFixed1; k++) d[k] = Math.max(clamp(d[k], d[k - 1] - g, d[k - 1] + g), mins[k]);
  for (let k = kFixed1 - 1; k > kFixed0; k--) d[k] = Math.max(clamp(d[k], d[k + 1] - g, d[k + 1] + g), mins[k]);
  if (kFixed1 - kFixed0 > 6) {
    sm.set(d);
    for (let k = kFixed0 + 1; k < kFixed1; k++) {
      const rk = Math.min(4, k - kFixed0, kFixed1 - k);
      let sum = 0, wsum = 0;
      for (let q = k - rk; q <= k + rk; q++) { const wt = rk + 1 - Math.abs(q - k); sum += d[q] * wt; wsum += wt; }
      sm[k] = Math.max(Math.min(sum / wsum, hiEnv(pts[k].s), maxs[k]), mins[k]);
    }
    d.set(sm);
  }
  return d;
}

function intersectPolylines(
  A: AtomicPoint[], B: AtomicPoint[], step: number,
  cb: (sa: number, sb: number, ka: number, kb: number) => void,
) {
  for (let i = 0; i + 1 < A.length; i += step) {
    const a0 = A[i], a1 = A[Math.min(A.length - 1, i + step)];
    const aMinX = Math.min(a0.x, a1.x), aMaxX = Math.max(a0.x, a1.x);
    const aMinZ = Math.min(a0.z, a1.z), aMaxZ = Math.max(a0.z, a1.z);
    for (let j = 0; j + 1 < B.length; j += step) {
      const b0 = B[j], b1 = B[Math.min(B.length - 1, j + step)];
      if (Math.max(b0.x, b1.x) < aMinX || Math.min(b0.x, b1.x) > aMaxX) continue;
      if (Math.max(b0.z, b1.z) < aMinZ || Math.min(b0.z, b1.z) > aMaxZ) continue;
      const rx = a1.x - a0.x, rz = a1.z - a0.z, sx = b1.x - b0.x, sz = b1.z - b0.z;
      const den = rx * sz - rz * sx;
      if (Math.abs(den) < 1e-9) continue;
      const qx = b0.x - a0.x, qz = b0.z - a0.z;
      const t = (qx * sz - qz * sx) / den, u = (qx * rz - qz * rx) / den;
      if (t < 0 || t >= 1 || u < 0 || u >= 1) continue;
      cb(a0.s + (a1.s - a0.s) * t, b0.s + (b1.s - b0.s) * u,
        Math.round(i + (Math.min(A.length - 1, i + step) - i) * t), Math.round(j + (Math.min(B.length - 1, j + step) - j) * u));
    }
  }
}

/** Centripetal Catmull-Rom through control points (end tangents mirror the end segments). */
function catmull(ctrl: P2[], out: P2[], fixedTan?: Map<number, P2>) {
  const n = ctrl.length;
  out.push({ ...ctrl[0] });
  for (let i = 0; i + 1 < n; i++) {
    const p0 = ctrl[Math.max(0, i - 1)], p1 = ctrl[i], p2 = ctrl[i + 1], p3 = ctrl[Math.min(n - 1, i + 2)];
    const d = Math.hypot(p2.x - p1.x, p2.z - p1.z);
    const steps = Math.max(2, Math.ceil(d / 0.5));
    const d0 = Math.max(1e-3, Math.hypot(p1.x - p0.x, p1.z - p0.z)), d2 = Math.max(1e-3, Math.hypot(p3.x - p2.x, p3.z - p2.z));
    // Tangents (finite differences scaled to the segment length) keep curvature bounded.
    let t1x = i === 0 ? (p2.x - p1.x) : (p2.x - p0.x) * d / (d0 + d);
    let t1z = i === 0 ? (p2.z - p1.z) : (p2.z - p0.z) * d / (d0 + d);
    let t2x = i + 2 >= n ? (p2.x - p1.x) : (p3.x - p1.x) * d / (d + d2);
    let t2z = i + 2 >= n ? (p2.z - p1.z) : (p3.z - p1.z) * d / (d + d2);
    const f1 = fixedTan?.get(i), f2 = fixedTan?.get(i + 1);
    if (f1) { t1x = f1.x * d; t1z = f1.z * d; }
    if (f2) { t2x = f2.x * d; t2z = f2.z * d; }
    for (let k = 1; k <= steps; k++) {
      const t = k / steps, t2 = t * t, t3 = t2 * t;
      const h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t, h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
      out.push({ x: h00 * p1.x + h10 * t1x + h01 * p2.x + h11 * t2x, z: h00 * p1.z + h10 * t1z + h01 * p2.z + h11 * t2z });
    }
  }
}

// ---------------------------------------------------------------------------
// Public plan types
// ---------------------------------------------------------------------------

export type AtomicDeckKind = 'trunk' | 'ring' | 'plaza' | 'avenue' | 'street' | 'lane';

export interface AtomicDeck {
  id: string;
  kind: AtomicDeckKind;
  /** Half width of the whole deck (carriageway + sidewalks). */
  hw: number;
  /** Half width of the asphalt carriageway. */
  road: number;
  /** Half width of a planted central median (0 = none). */
  median: number;
  pts: AtomicPoint[];
  terr: Float32Array;
  closed: boolean;
  /** Per-sample junction flag (no markings, kerbs or medians inside junction boxes). */
  jn: Uint8Array;
  /** Per-sample construction mode. */
  mode: Uint8Array;
  minX: number; maxX: number; minZ: number; maxZ: number;
  tunnelOk: boolean;
  /** Inner edge has no sidewalk (roundabout islands, plaza edge). */
  innerPlaza?: boolean;
  nodeKey?: string;
}

export type AtomicNodeKind = 'town' | 'hamlet' | 'junction' | 'pass';

export interface AtomicNode {
  i: number; j: number; key: string;
  x: number; z: number;
  kind: AtomicNodeKind;
  links: { e: boolean; w: boolean; n: boolean; s: boolean };
  R: number; ringHW: number; ringRoad: number;
  H: number;
  flatR: number; blend: number;
  layout: 'radial' | 'grid' | 'none';
  plazaR: number;
  gridStep: number;
  style: number;
  landmark: number;
  hero: number;
  /** `k` compresses the lake along the town-to-lake direction (1 = round). */
  lake: { x: number; z: number; r: number; k: number } | null;
  /** Formal lakeside park between the ring boulevard and the shore. */
  park: AtomicPark | null;
  hill: { x: number; z: number; r: number; h: number } | null;
  tangent: P2;
  /** Directions (angles) of incident trunk roads. */
  trunkAngles: number[];
  salt: number;
}

/** Rounded-rectangle park: centre, unit axis `u` towards the lake, half depth `d` along u and
 * half length `L` along the shore. */
export interface AtomicPark { x: number; z: number; ux: number; uz: number; d: number; L: number; H: number; style: number; salt: number }

/** Signed distance (m) from a point to a park outline (negative inside). */
export function parkSdf(p: AtomicPark, x: number, z: number): number {
  const dx = x - p.x, dz = z - p.z;
  const du = Math.abs(dx * p.ux + dz * p.uz), dv = Math.abs(-dx * p.uz + dz * p.ux);
  const rr = Math.min(p.d, 9);
  const qx = du - (p.d - rr), qz = dv - (p.L - rr);
  return Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0) - rr;
}

/** Distance metric of an (optionally elongated) lake: < r inside. */
export function lakeDist(lake: { x: number; z: number; r: number; k: number }, ux: number, uz: number, x: number, z: number) {
  const dx = x - lake.x, dz = z - lake.z;
  const du = dx * ux + dz * uz, dv = -dx * uz + dz * ux;
  return Math.hypot(du / lake.k, dv);
}

export type AtomicBuildingShape = 'rect' | 'arc' | 'round';

export const BUILD = {
  STALIN: 0, SLAB: 1, CIVIC: 2, COTTAGE: 3, ROTUNDA: 4, LAB: 5, TOWER: 6, WATER_TOWER: 7, KIOSK: 8,
  BARN: 9, SILO: 10, GREENHOUSE: 11,
} as const;

export interface AtomicBuilding {
  id: string;
  kind: number;
  shape: AtomicBuildingShape;
  x: number; z: number;
  hx: number; hz: number;
  r0: number; r1: number; a0: number; a1: number;
  r: number;
  base: number;
  floors: number;
  height: number;
  palette: number;
  accent: number;
  salt: number;
  /** Outward facing direction of the main facade (towards the street). */
  face: number;
  /** For an arc the street borders either the outer or the inner radius. */
  streetOnOutside?: boolean;
  minX: number; maxX: number; minZ: number; maxZ: number;
}

export const LANDMARK = {
  STATUE: 0, NEEDLE: 1, ARMILLARY: 2, ROCKET: 3, GLOBE: 4,
  SPHERE_PALACE: 10, GEODOME: 11, SAUCER: 12, OBSERVATORY: 13, ROTUNDA_PALACE: 14, HIGHRISE: 15,
  RING_MONUMENT: 20, OBELISK: 21, TELESCOPE: 22,
} as const;

export interface AtomicLandmark {
  id: string;
  type: number;
  x: number; z: number;
  base: number;
  r: number;
  angle: number;
  scale: number;
  palette: number;
  salt: number;
  minX: number; maxX: number; minZ: number; maxZ: number;
}

export interface AtomicSpan {
  id: string;
  /** 0 = east-west line (along a site row), 1 = north-south line (along a column). */
  axis: 0 | 1;
  /** Site of the start town (this copy) and of the end town. */
  i: number; j: number; i1: number; j1: number;
  /** Line colour (station bands, train liveries, signs). */
  color: number;
  pts: AtomicPoint[];
  stations: { s: number; x: number; z: number; y: number; tx: number; tz: number; nodeKey: string }[];
  minX: number; maxX: number; minZ: number; maxZ: number;
}

/** Monorail through-station of a town: platform centre, line direction, platform level and the
 * distance along the line to where it leaves the town. */
export interface RailStation { x: number; z: number; tx: number; tz: number; y: number; exitF: number; exitB: number; nodeKey: string }

/** East-west lines link towns up to this many site cells apart. */
const RAIL_REACH = 3;
export const RAIL_COLORS_EW = [0xc8302c, 0x2f6fb8, 0x3c9a52, 0xe08a26];
export const RAIL_COLORS_NS = [0x8a4fb0, 0x23a3a0, 0xd25a8c];

function shiftSpan(c: AtomicSpan, di: number, dj: number, dx: number, dz: number): AtomicSpan {
  return {
    ...c, i: c.i + di, j: c.j + dj, i1: c.i1 + di, j1: c.j1 + dj,
    pts: c.pts.map(p => ({ ...p, x: p.x + dx, z: p.z + dz })),
    stations: c.stations.map(st => ({ ...st, x: st.x + dx, z: st.z + dz })),
    minX: c.minX + dx, maxX: c.maxX + dx, minZ: c.minZ + dz, maxZ: c.maxZ + dz,
  };
}

export interface AtomicNodePlan {
  node: AtomicNode;
  decks: AtomicDeck[];
  buildings: AtomicBuilding[];
  landmarks: AtomicLandmark[];
  /** Plaza discs / squares (paved, flowerbeds). */
  plazas: { x: number; z: number; r: number; square: number }[];
  /** Formal lakeside parks (drawn with their promenade, quay and flowerbeds). */
  parks: AtomicPark[];
  /** Courtyard yards and roadside props (playgrounds, sports courts, laundry yards, entry steles). */
  props: AtomicProp[];
}

export const PROP = { PLAYGROUND: 0, COURT: 1, LAUNDRY: 2, STELE: 3 } as const;

/** A small planned feature on open ground: centre, footprint radius, facing angle, ground level. */
export interface AtomicProp { id: string; kind: number; x: number; z: number; r: number; angle: number; base: number; salt: number }

const key2 = (i: number, j: number) => (i + 30000) * 60000 + (j + 30000);

function bbox<T extends { minX: number; maxX: number; minZ: number; maxZ: number }>(o: T, pts: P2[], pad: number): T {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }
  o.minX = minX - pad; o.maxX = maxX + pad; o.minZ = minZ - pad; o.maxZ = maxZ + pad;
  return o;
}

function shiftDeck(d: AtomicDeck, dx: number, dz: number): AtomicDeck {
  if (!dx && !dz) return d;
  return {
    ...d,
    pts: d.pts.map(p => ({ ...p, x: p.x + dx, z: p.z + dz })),
    minX: d.minX + dx, maxX: d.maxX + dx, minZ: d.minZ + dz, maxZ: d.maxZ + dz,
  };
}

function shiftBox<T extends { x: number; z: number; minX: number; maxX: number; minZ: number; maxZ: number }>(o: T, dx: number, dz: number): T {
  if (!dx && !dz) return o;
  return { ...o, x: o.x + dx, z: o.z + dz, minX: o.minX + dx, maxX: o.maxX + dx, minZ: o.minZ + dz, maxZ: o.maxZ + dz };
}

export const DECK_SPECS: Record<AtomicDeckKind, { hw: number; road: number; median: number }> = {
  trunk: { hw: 7, road: 5.5, median: 0 },
  ring: { hw: 8.5, road: 6, median: 0 },
  plaza: { hw: 6, road: 5, median: 0 },
  avenue: { hw: 9, road: 6.5, median: 1.5 },
  street: { hw: 6, road: 4, median: 0 },
  lane: { hw: 3.5, road: 3, median: 0 },
};

// ---------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------

interface SiteShape {
  i: number; j: number; x: number; z: number;
  kind: AtomicNodeKind;
  wild: boolean;
  R: number;
  base: number;
}

export type AtomicLayout = 'classic' | 'transit';

export class AtomicWorld {
  readonly layout: AtomicLayout = 'transit';
  readonly seed: number;
  private siteMemo = new Map<number, SiteShape>();
  private nodeMemo = new Map<number, AtomicNode>();
  private levelBaseMemo = new Map<number, number>();
  private relaxMemo = new Map<number, number>();
  private edgeMemo = new Map<number, AtomicDeck | null>();
  private planMemo = new Map<number, AtomicNodePlan>();
  private spanMemo = new Map<number, AtomicSpan | null>();
  private spanNSMemo = new Map<number, AtomicSpan | null>();

  constructor(seed: number) {
    this.seed = Math.floor(seed) | 0;
  }

  // ---- natural landform ------------------------------------------------------------

  private wx = 0;
  private wz = 0;
  private warp(x: number, z: number) {
    const s = this.seed;
    this.wx = x + (pfbm(x, z, 512, 2, 11, s) - 0.5) * 340;
    this.wz = z + (pfbm(x, z, 512, 2, 12, s) - 0.5) * 340;
  }

  /** Massif mask of the last `base` call (0 = valley floor, 1 = high alpine massif). */
  private lastM = 0;

  /** 0 = valley floor, 1 = high alpine massif. */
  massif(x: number, z: number): number {
    this.base(x, z);
    return this.lastM;
  }

  /** Broad landscape regions around the ring (period 2048 m): 0 gentle lowland, 1 high Alps. */
  region(x: number, z: number): number {
    return smooth((pfbm(x, z, 2048, 2, 17, this.seed) - 0.34) / 0.32);
  }

  /** Lake-district strength of the region (independent of the alpine field). */
  lakeRegion(x: number, z: number): number {
    return pnoise(x + 4096, z, 2048, 19, this.seed);
  }

  /** Landform without lakes or settlements (alpine massifs, foothills, rolling meadows). */
  base(x: number, z: number): number {
    const s = this.seed;
    this.warp(x, z);
    const wx = this.wx, wz = this.wz;
    const alp = this.region(x, z);
    const m = pfbm(wx, wz, 1024, 3, 21, s) + (alp - 0.5) * 0.18 + this.backdrop(x, z);
    const M = smooth((m - 0.5) / 0.13);
    this.lastM = M;
    const roll = pfbm(x, z, 256, 3, 41, s);
    const fine = pnoise(x, z, 32, 45, s);
    let h = 17 + (roll - 0.5) * (11 + alp * 9) + (fine - 0.5) * 1.8;
    const foot = smooth((m - 0.38) / 0.14);
    h += foot * (3 + roll * 14 + alp * 6);
    if (M > 0) {
      // Broad main ridgelines with secondary spurs: massive snow-capped ranges with cirques and
      // couloirs instead of isolated blades.
      const main = pridged(wx, wz, 512, 3, 31, s);
      const spur = pridged(wx + 311, wz - 173, 128, 3, 35, s);
      const shape = Math.pow(main, 1.3) * 0.8 + spur * main * 0.3;
      const amp = 92 + 104 * alp;
      h += Math.pow(M, 1.15) * (12 + shape * amp) + (pnoise(wx, wz, 64, 33, s) - 0.5) * 9 * M;
    }
    return Math.min(h, 224);
  }

  /** Massif weight around the spawn: a snowy range rises behind the spawn town (west), while
   * the viewpoint's surroundings stay gentle wooded foothills. */
  private backdrop(x: number, z: number): number {
    const cx = centered(x, ATOMIC_W), cz = centered(z, ATOMIC_D);
    if (cx > 900 || cx < -1900 || Math.abs(cz) > 900) return 0;
    let v = 0;
    if (cx < -500 && Math.abs(cz) < 700) {
      const u = (cx + 1180) / 560, w = cz / 520;
      v += 0.34 * Math.max(0, 1 - u * u - w * w);
    }
    const d = Math.hypot(cx + 120, cz);
    v -= 0.22 * (1 - smooth((d - 300) / 260)) * (1 - smooth((-cx - 560) / 140));
    return v;
  }

  /** Collective-farm belts: 0 wild meadow and forest, 1 open farmland (lowland regions only). */
  farmland(x: number, z: number): number {
    const f = pfbm(x + 2048, z, 1024, 2, 25, this.seed) + (0.5 - this.region(x, z)) * 0.3;
    return smooth((f - 0.5) / 0.08);
  }

  private fieldOut = { crop: -1, edge: 0, u: 0, v: 0, id: 0 };
  /** Field parcel at a point: an irregular Voronoi patchwork on a 64 m lattice (periodic).
   * `edge` is the distance to the parcel border, (u, v) are row coordinates relative to the
   * parcel seed (identical in every wrapped copy), `crop` the parcel's crop. */
  field(x: number, z: number) {
    x = centered(x, ATOMIC_W); z = centered(z, ATOMIC_D);
    const F = 64, ni = ATOMIC_W / F, nj = ATOMIC_D / F;
    const gi = Math.floor(x / F), gj = Math.floor(z / F);
    let b1 = Infinity, b2 = Infinity, p1x = 0, p1z = 0, p2x = 0, p2z = 0, id1 = 0;
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      const ci = gi + di, cj = gj + dj;
      const ca = mod(ci, ni), cb = mod(cj, nj);
      const px = ci * F + (0.15 + ahash(ca, cb, 901, this.seed) * 0.7) * F;
      const pz = cj * F + (0.15 + ahash(ca, cb, 902, this.seed) * 0.7) * F;
      const d = (x - px) ** 2 + (z - pz) ** 2;
      if (d < b1) { b2 = b1; p2x = p1x; p2z = p1z; b1 = d; p1x = px; p1z = pz; id1 = ca * 4096 + cb; }
      else if (d < b2) { b2 = d; p2x = px; p2z = pz; }
    }
    const ex = p2x - p1x, ez = p2z - p1z, el = Math.hypot(ex, ez) || 1;
    const o = this.fieldOut;
    o.edge = ((x - (p1x + p2x) / 2) * -ex + (z - (p1z + p2z) / 2) * -ez) / el;
    const ang = Math.floor(ahash(id1 >> 12, id1 & 4095, 903, this.seed) * 4) * Math.PI / 4 + (ahash(id1 >> 12, id1 & 4095, 906, this.seed) - 0.5) * 0.5;
    const dx = x - p1x, dz = z - p1z;
    o.u = dx * Math.cos(ang) + dz * Math.sin(ang);
    o.v = -dx * Math.sin(ang) + dz * Math.cos(ang);
    o.id = id1;
    const r = ahash(id1 >> 12, id1 & 4095, 904, this.seed);
    o.crop = r < 0.36 ? 0 : r < 0.5 ? 1 : r < 0.66 ? 2 : r < 0.76 ? 3 : r < 0.92 ? 4 : 5;
    return o;
  }

  /** Natural lake coverage (0..1) before settlement adjustments. */
  private lakeField(x: number, z: number, M: number): number {
    if (M > 0.45) return 0;
    const lf = pfbm(x + 1536, z, 512, 3, 51, this.seed);
    const t = 0.37 + (this.lakeRegion(x, z) - 0.5) * 0.07;
    return smooth((t - lf) / 0.05) * (1 - smooth(M / 0.45));
  }

  detail(x: number, z: number, cell: number, salt: number) {
    return pnoise(x, z, cell, salt, this.seed);
  }

  // ---- sites & nodes -----------------------------------------------------------------

  protected canon(i: number, j: number) {
    const a = mod(i, NI), b = mod(j, NJ);
    return { a, b, dx: ((i - a) / NI) * ATOMIC_W, dz: ((j - b) / NJ) * ATOMIC_D };
  }

  /** Whether a north-south trunk links site (i, j) with (i, j + 1). */
  linkS(i: number, j: number): boolean {
    const { a, b } = this.canon(i, j);
    // The spawn town opens south onto its lake and meadow viewpoint.
    if (a === 0 && b === 0) return false;
    if (a === 0 && b === NJ - 1) return true;
    const k0 = this.siteKindRaw(i, j), k1 = this.siteKindRaw(i, j + 1);
    const towns = (k0 === 'town' ? 1 : 0) + (k1 === 'town' ? 1 : 0);
    const p = towns === 2 ? 0.78 : towns === 1 ? 0.56 : 0.3;
    return ahash(a, b, 701, this.seed) < p;
  }

  private rawKindMemo = new Map<number, AtomicNodeKind>();
  private siteKindRaw(i: number, j: number): AtomicNodeKind {
    const { a, b } = this.canon(i, j);
    const k = key2(a, b);
    const old = this.rawKindMemo.get(k);
    if (old) return old;
    let kind: AtomicNodeKind;
    if (a === 0 && b === 0) kind = 'town';
    else {
      const p = this.sitePosRaw(a, b);
      const M = this.massif(p.x, p.z);
      const r = ahash(a, b, 601, this.seed);
      if (M > 0.3) kind = r < 0.12 ? 'hamlet' : 'junction';
      else kind = r < 0.6 ? 'town' : r < 0.82 ? 'hamlet' : 'junction';
    }
    this.rawKindMemo.set(k, kind);
    return kind;
  }

  private sitePosRaw(a: number, b: number): P2 {
    if (a === 0 && b === 0) return { ...SPAWN_TOWN };
    // Neighbours of the spawn town keep a generous distance from it and from the viewpoint.
    if (a === 1 && b === 0) return { x: 560 + ahash(a, b, 501, this.seed) * 60, z: 250 + (ahash(a, b, 502, this.seed) - 0.5) * 80 };
    if (a === NI - 1 && b === 0) return { x: (NI - 1) * CELL - 450 - ahash(a, b, 501, this.seed) * 60, z: 180 + (ahash(a, b, 502, this.seed) - 0.5) * 120 };
    if (a === 0 && b === NJ - 1) return { x: -300 + (ahash(a, b, 501, this.seed) - 0.5) * 160, z: (NJ - 1) * CELL - 160 };
    return {
      x: (a + (ahash(a, b, 501, this.seed) - 0.5) * 0.52) * CELL,
      z: (b + (ahash(a, b, 502, this.seed) - 0.5) * 0.52) * CELL,
    };
  }

  /** Site position, kind and radius (no level). Wild sites settle into the lowest nearby valley. */
  site(i: number, j: number): SiteShape {
    const k = key2(i, j);
    const old = this.siteMemo.get(k);
    if (old) return old;
    const { a, b, dx, dz } = this.canon(i, j);
    let sh: SiteShape;
    if (dx || dz) {
      const c = this.site(a, b);
      sh = { ...c, i, j, x: c.x + dx, z: c.z + dz };
    } else {
      const p = this.sitePosRaw(a, b);
      let kind = this.siteKindRaw(a, b);
      const degree = 2 + (this.linkS(a, b) ? 1 : 0) + (this.linkS(a, b - 1) ? 1 : 0);
      const wild = kind === 'junction';
      if (wild && degree === 2) kind = 'pass';
      let x = p.x, z = p.z;
      if (wild || kind === 'hamlet') {
        // Settle into the lowest gentle ground nearby: valleys and passes.
        let best = Infinity;
        const reach = wild ? 150 : 90;
        for (let u = -reach; u <= reach; u += 15) {
          for (let v = -reach; v <= reach; v += 15) {
            if (u * u + v * v > reach * reach) continue;
            const h = this.base(p.x + u, p.z + v) + Math.hypot(u, v) * 0.02;
            if (h < best) { best = h; x = p.x + u; z = p.z + v; }
          }
        }
      }
      let R = 0;
      if (kind === 'town') {
        R = a === 0 && b === 0 ? 140 : 100 + ahash(a, b, 603, this.seed) * 78;
      } else if (kind === 'hamlet') R = 24 + ahash(a, b, 604, this.seed) * 8;
      else if (kind === 'junction') R = 15;
      sh = { i, j, x, z, kind, wild, R, base: 0 };
      // Keep neighbouring settlements apart so every trunk keeps a real rural stretch.
      if (R > 0 && !(a === 0 && b === 0)) {
        for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) {
          const q = this.sitePosRaw(mod(a + di, NI), mod(b + dj, NJ));
          const qx = q.x + (a + di - mod(a + di, NI)) / NI * ATOMIC_W;
          const qz = q.z + (b + dj - mod(b + dj, NJ)) / NJ * ATOMIC_D;
          const d = Math.hypot(qx - x, qz - z);
          sh.R = Math.min(sh.R, Math.max(kind === 'town' ? 74 : sh.R, (d - 175) / 2));
        }
      }
    }
    this.siteMemo.set(k, sh);
    return sh;
  }

  private coarseMemo = new Map<number, [number, number]>();
  /** Ring exit angles of the trunk from site (i, j) to its east (axis 0) / south (axis 1)
   * neighbour, read off a coarse terrain route (node-free, so settlements can use it). */
  private coarseExits(axis: 0 | 1, i: number, j: number): [number, number] {
    const { a, b } = this.canon(i, j);
    const k = key2(a, b) * 2 + axis;
    const old = this.coarseMemo.get(k);
    if (old) return old;
    const s0 = this.site(a, b), s1 = axis === 0 ? this.site(a + 1, b) : this.site(a, b + 1);
    const others: SiteShape[] = [];
    for (let u = a - 1; u <= a + 2; u++) for (let v = b - 1; v <= b + 2; v++) {
      const o = this.site(u, v);
      if ((o.i === s0.i && o.j === s0.j) || (o.i === s1.i && o.j === s1.j) || o.R <= 0) continue;
      others.push(o);
    }
    const G = 16;
    const len = Math.hypot(s1.x - s0.x, s1.z - s0.z);
    const margin = 120 + len * 0.2;
    const minX = Math.min(s0.x, s1.x) - margin, minZ = Math.min(s0.z, s1.z) - margin;
    const nx = Math.ceil((Math.max(s0.x, s1.x) + margin - minX) / G) + 1, nz = Math.ceil((Math.max(s0.z, s1.z) + margin - minZ) / G) + 1;
    const N = nx * nz;
    const hg = new Float32Array(N), ex = new Float32Array(N);
    for (let q = 0; q < nz; q++) for (let p = 0; p < nx; p++) {
      const x = minX + p * G, z = minZ + q * G, idx = p + q * nx;
      const h = this.base(x, z);
      const M = this.lastM;
      const wet = this.lakeField(x, z, M) > 0.35;
      hg[idx] = wet ? ATOMIC_WATER + 5 : h;
      let e = wet ? 3 : 0;
      for (const o of others) if ((x - o.x) ** 2 + (z - o.z) ** 2 < (o.R + 30) ** 2) e += 40;
      e += spawnViewPenalty(x, z);
      ex[idx] = e;
    }
    const cellOf = (x: number, z: number) => clamp(Math.round((x - minX) / G), 0, nx - 1) + clamp(Math.round((z - minZ) / G), 0, nz - 1) * nx;
    const start = cellOf(s0.x, s0.z), goal = cellOf(s1.x, s1.z);
    const dist = new Float64Array(N).fill(Infinity), from = new Int32Array(N).fill(-1), done = new Uint8Array(N);
    dist[start] = 0;
    const open = [start];
    const D8 = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1], [2, 1], [2, -1], [-2, 1], [-2, -1], [1, 2], [1, -2], [-1, 2], [-1, -2]];
    const gx = goal % nx, gz = (goal / nx) | 0;
    while (open.length) {
      let bi = 0, bf = Infinity;
      for (let q = 0; q < open.length; q++) {
        const u = open[q];
        const f = dist[u] + Math.hypot((u % nx) - gx, ((u / nx) | 0) - gz) * G * 0.9;
        if (f < bf || (f === bf && u < open[bi])) { bf = f; bi = q; }
      }
      const u = open[bi];
      open[bi] = open[open.length - 1]; open.pop();
      if (done[u]) continue;
      done[u] = 1;
      if (u === goal) break;
      const ux = u % nx, uz = (u / nx) | 0;
      for (const [dx, dz] of D8) {
        const vx = ux + dx, vz = uz + dz;
        if (vx < 0 || vz < 0 || vx >= nx || vz >= nz) continue;
        const v = vx + vz * nx;
        if (done[v]) continue;
        const L = Math.hypot(dx, dz) * G;
        const slope = Math.abs(hg[v] - hg[u]) / L;
        const nd = dist[u] + L * (1 + Math.min(5, (slope / 0.07) ** 2 * 0.55) + (ex[u] + ex[v]) * 0.5);
        if (nd < dist[v]) { dist[v] = nd; from[v] = u; open.push(v); }
      }
    }
    const path: P2[] = [];
    for (let c = goal; c >= 0; c = from[c]) { path.push({ x: minX + (c % nx) * G, z: minZ + ((c / nx) | 0) * G }); if (c === start) break; }
    path.reverse();
    // Exits point at the route's far bearing (well beyond the ring), so the straight approaches of
    // the roads meeting at one node keep the same angular order as the roads themselves and never
    // cross just outside the junction.
    const exitAt = (o: SiteShape, pts: P2[], other: SiteShape) => {
      const r = Math.min(o.R + 170, Math.hypot(other.x - o.x, other.z - o.z) * 0.45);
      for (const p of pts) if (Math.hypot(p.x - o.x, p.z - o.z) > r) return Math.atan2(p.z - o.z, p.x - o.x);
      return Math.atan2(other.z - o.z, other.x - o.x);
    };
    const res: [number, number] = path.length > 1 && from[goal] >= 0
      ? [exitAt(s0, path, s1), exitAt(s1, [...path].reverse(), s0)]
      : [Math.atan2(s1.z - s0.z, s1.x - s0.x), Math.atan2(s0.z - s1.z, s0.x - s1.x)];
    this.coarseMemo.set(k, res);
    return res;
  }

  /** Exit angles at a site for each linked neighbour (same order as `neighbors`), spread apart. */
  exitAngles(i: number, j: number): number[] {
    const { a, b } = this.canon(i, j);
    const k = key2(a, b);
    const old = this.exitMemo.get(k);
    if (old) return old;
    const out: number[] = [];
    for (const [ni, nj] of this.neighbors(a, b)) {
      if (ni === a + 1) out.push(this.coarseExits(0, a, b)[0]);
      else if (ni === a - 1) out.push(this.coarseExits(0, a - 1, b)[1]);
      else if (nj === b + 1) out.push(this.coarseExits(1, a, b)[0]);
      else out.push(this.coarseExits(1, a, b - 1)[1]);
    }
    // Keep at least ~40 degrees between exits so ring junctions stay distinct.
    const minSep = 0.7;
    for (let it = 0; it < 12; it++) {
      for (let p = 0; p < out.length; p++) for (let q = p + 1; q < out.length; q++) {
        const d = centered(out[q] - out[p], Math.PI * 2);
        if (Math.abs(d) >= minSep) continue;
        const push = (minSep - Math.abs(d)) / 2 * (d >= 0 ? 1 : -1);
        out[p] -= push; out[q] += push;
      }
    }
    this.exitMemo.set(k, out);
    return out;
  }
  private exitMemo = new Map<number, number[]>();

  /** Free directions (between trunk roads) around a site, widest first. */
  private gaps(a: number, b: number) {
    const angles = [...this.exitAngles(a, b)].map(v => mod(v, Math.PI * 2)).sort((p, q) => p - q);
    const gaps: { mid: number; size: number }[] = [];
    for (let q = 0; q < angles.length; q++) {
      const a0 = angles[q], a1 = q + 1 < angles.length ? angles[q + 1] : angles[0] + Math.PI * 2;
      gaps.push({ mid: (a0 + a1) / 2, size: a1 - a0 });
    }
    gaps.sort((p, q) => q.size - p.size);
    return { angles, gaps };
  }

  /** Lakeside towns sit just above their lake, with a waterfront promenade. */
  lakeside(i: number, j: number): boolean {
    const { a, b } = this.canon(i, j);
    if (this.site(a, b).kind !== 'town') return false;
    if (a === 0 && b === 0) return true;
    if (!(ahash(a, b, 618, this.seed) < 0.5 && this.gaps(a, b).gaps[0].size > 1.1)) return false;
    // Only where the town can sit at the waterline: its own ground is low and every neighbour
    // stays reachable within the trunk grade limit.
    const sh = this.site(a, b);
    const water = ATOMIC_WATER + 5;
    if (this.naturalLevel(a, b) > ATOMIC_WATER + 18) return false;
    for (const [ni, nj] of this.neighbors(a, b)) {
      const m = this.site(ni, nj);
      const reach = Math.max(0, Math.hypot(m.x - sh.x, m.z - sh.z) - sh.R - m.R - 70) * 0.055;
      if (Math.abs(this.naturalLevel(ni, nj) - water) > reach + 4) return false;
    }
    return true;
  }

  private naturalMemo = new Map<number, number>();
  /** Average ground level over a settlement footprint (ignores lakeside adjustments). */
  private naturalLevel(i: number, j: number): number {
    const { a, b } = this.canon(i, j);
    const k = key2(a, b);
    const old = this.naturalMemo.get(k);
    if (old !== undefined) return old;
    const sh = this.site(a, b);
    let sum = 0, cnt = 0;
    const rr = sh.kind === 'town' ? [0, sh.R * 0.45, sh.R * 0.9] : sh.kind === 'pass' ? [0, 20] : [0, sh.R + 10];
    for (const r of rr) {
      const steps = r === 0 ? 1 : 8;
      for (let q = 0; q < steps; q++) {
        const ang = q * Math.PI * 2 / steps;
        sum += Math.max(ATOMIC_WATER + 3, this.base(sh.x + Math.cos(ang) * r, sh.z + Math.sin(ang) * r));
        cnt++;
      }
    }
    const v = sum / cnt;
    this.naturalMemo.set(k, v);
    return v;
  }

  private levelBase(i: number, j: number): number {
    const { a, b } = this.canon(i, j);
    const k = key2(a, b);
    const old = this.levelBaseMemo.get(k);
    if (old !== undefined) return old;
    const sh = this.site(a, b);
    if (this.lakeside(a, b)) {
      const v = ATOMIC_WATER + 4;
      this.levelBaseMemo.set(k, v);
      return v;
    }
    const v = this.naturalLevel(a, b);
    void sh;
    this.levelBaseMemo.set(k, v);
    return v;
  }

  private neighbors(i: number, j: number): [number, number][] {
    const out: [number, number][] = [[i + 1, j], [i - 1, j]];
    if (this.linkS(i, j)) out.push([i, j + 1]);
    if (this.linkS(i, j - 1)) out.push([i, j - 1]);
    return out;
  }

  private relaxed(i: number, j: number, round: number): number {
    const { a, b, } = this.canon(i, j);
    if (round === 0) return this.levelBase(a, b);
    const k = key2(a, b) * 8 + round;
    const old = this.relaxMemo.get(k);
    if (old !== undefined) return old;
    const sh = this.site(a, b);
    const own = this.relaxed(a, b, round - 1);
    let lo = -Infinity, hi = Infinity;
    for (const [ni, nj] of this.neighbors(a, b)) {
      const m = this.site(ni, nj);
      const d = Math.hypot(m.x - sh.x, m.z - sh.z);
      const reach = Math.max(0, d - sh.R - m.R - 70) * 0.06;
      const hn = this.relaxed(ni, nj, round - 1);
      lo = Math.max(lo, hn - reach);
      hi = Math.min(hi, hn + reach);
    }
    let h = lo <= hi ? clamp(own, lo, hi) : (lo + hi) / 2;
    const base = this.levelBase(a, b);
    if (sh.kind === 'town') h = this.lakeside(a, b) ? clamp(h, ATOMIC_WATER + 3, ATOMIC_WATER + 5) : clamp(h, base - 10, base + 10);
    this.relaxMemo.set(k, h);
    return h;
  }

  node(i: number, j: number): AtomicNode {
    const k = key2(i, j);
    const old = this.nodeMemo.get(k);
    if (old) return old;
    const { a, b, dx, dz } = this.canon(i, j);
    let n: AtomicNode;
    if (dx || dz) {
      const c = this.node(a, b);
      n = {
        ...c, i, j, x: c.x + dx, z: c.z + dz,
        lake: c.lake ? { ...c.lake, x: c.lake.x + dx, z: c.lake.z + dz } : null,
        park: c.park ? { ...c.park, x: c.park.x + dx, z: c.park.z + dz } : null,
        hill: c.hill ? { ...c.hill, x: c.hill.x + dx, z: c.hill.z + dz } : null,
      };
    } else {
      n = this.buildNode(a, b);
    }
    this.nodeMemo.set(k, n);
    return n;
  }

  private buildNode(a: number, b: number): AtomicNode {
    const s = this.seed;
    const sh = this.site(a, b);
    const H = Math.max(ATOMIC_WATER + 3, Math.round(this.relaxed(a, b, 4)));
    const links = { e: true, w: true, s: this.linkS(a, b), n: this.linkS(a, b - 1) };
    const nbr: [number, number][] = [[a + 1, b], [a - 1, b]];
    if (links.s) nbr.push([a, b + 1]);
    if (links.n) nbr.push([a, b - 1]);
    const trunkAngles = this.exitAngles(a, b);
    const spec = sh.kind === 'town' ? DECK_SPECS.ring : sh.kind === 'hamlet' ? DECK_SPECS.lane : DECK_SPECS.plaza;
    const ringHW = sh.kind === 'junction' ? 6.5 : spec.hw;
    const ringRoad = sh.kind === 'junction' ? 6.5 : spec.road;
    const e = this.site(a + 1, b), w = this.site(a - 1, b);
    const tl = Math.hypot(e.x - w.x, e.z - w.z) || 1;
    const spawn = a === 0 && b === 0;
    const n: AtomicNode = {
      i: a, j: b, key: `${a}:${b}`, x: sh.x, z: sh.z, kind: sh.kind, links,
      R: sh.R, ringHW, ringRoad, H,
      flatR: sh.kind === 'town' ? sh.R + ringHW + 30 : sh.kind === 'hamlet' ? sh.R + ringHW + 34 : sh.kind === 'junction' ? sh.R + ringHW + 8 : 0,
      blend: sh.kind === 'town' ? 80 : sh.kind === 'hamlet' ? 50 : 45,
      layout: sh.kind !== 'town' ? 'none' : spawn || ahash(a, b, 611, s) < 0.58 ? 'radial' : 'grid',
      plazaR: 0, gridStep: 0,
      style: spawn ? 0 : Math.floor(ahash(a, b, 612, s) * 5),
      landmark: spawn ? LANDMARK.NEEDLE : this.pickDistinct(a, b, 613, 5, 0),
      hero: spawn ? LANDMARK.SPHERE_PALACE : this.pickDistinct(a, b, 614, 6, LANDMARK.SPHERE_PALACE),
      lake: null, park: null, hill: null,
      tangent: { x: (e.x - w.x) / tl, z: (e.z - w.z) / tl },
      trunkAngles,
      salt: hashU(a, b, 615, s) & 0xffff,
    };
    if (n.kind === 'town') {
      n.plazaR = Math.round(24 + ahash(a, b, 616, s) * 10 + (n.R > 150 ? 4 : 0));
      n.gridStep = Math.round(58 + ahash(a, b, 617, s) * 16);
      // Free directions (between trunk roads) host a lake and/or a monument hill.
      const { gaps } = this.gaps(a, b);
      if (this.lakeside(a, b)) {
        const r = spawn ? SPAWN_LAKE.r : 55 + ahash(a, b, 619, s) * 55;
        const k = spawn ? SPAWN_LAKE.k : 0.7 + ahash(a, b, 622, s) * 0.45;
        const dir = spawn ? Math.atan2(SPAWN_LAKE.z - n.z, SPAWN_LAKE.x - n.x) : gaps[0].mid;
        const parkDepth = spawn ? 27 : 9 + Math.round(ahash(a, b, 623, s) * 6);
        const dist = spawn ? Math.hypot(SPAWN_LAKE.z - n.z, SPAWN_LAKE.x - n.x) : n.R + ringHW + 8 + parkDepth * 2 + r * k;
        n.lake = { x: n.x + Math.cos(dir) * dist, z: n.z + Math.sin(dir) * dist, r, k };
        // The park fills the strip between the ring and the shore, within the free gap.
        const ux = Math.cos(dir), uz = Math.sin(dir);
        const pd = n.R + ringHW + 5 + parkDepth;
        const L = Math.max(24, Math.min(spawn ? 82 : 70, pd * Math.tan(Math.max(0.2, gaps[0].size / 2 - 0.42)) - 8, r * 0.9));
        n.park = { x: n.x + ux * pd, z: n.z + uz * pd, ux, uz, d: parkDepth, L, H: H, style: n.style, salt: n.salt + 31 };
      }
      const hillGap = n.lake ? gaps[1] : gaps[0];
      if (hillGap && hillGap.size > 1.0 && (spawn || ahash(a, b, 620, s) < 0.4)) {
        n.landmark = spawn ? LANDMARK.NEEDLE : n.landmark === LANDMARK.STATUE ? LANDMARK.GLOBE : n.landmark;
        const dir = hillGap.mid;
        const dist = n.R + ringHW + 44;
        n.hill = spawn ? { ...SPAWN_HILL }
          : { x: n.x + Math.cos(dir) * dist, z: n.z + Math.sin(dir) * dist, r: 34, h: 15 + Math.round(ahash(a, b, 621, s) * 6) };
      }
    }
    return n;
  }

  /** Hash pick that avoids the raw picks of the four lattice neighbours (no repeated landmarks side by side). */
  private pickDistinct(a: number, b: number, salt: number, count: number, offset: number): number {
    const raw = (i: number, j: number) => {
      const c = this.canon(i, j);
      if (c.a === 0 && c.b === 0) return salt === 613 ? LANDMARK.NEEDLE : LANDMARK.SPHERE_PALACE;
      return offset + Math.floor(ahash(c.a, c.b, salt, this.seed) * count);
    };
    const avoid = [raw(a - 1, b), raw(a + 1, b), raw(a, b - 1), raw(a, b + 1), raw(a - 2, b)];
    const start = raw(a, b) - offset;
    for (let k = 0; k < count; k++) {
      const v = offset + (start + k * 2 + (k > 2 ? 1 : 0)) % count;
      if (!avoid.includes(v)) return v;
    }
    return offset + start;
  }

  private nearNodes(x: number, z: number): AtomicNode[] {
    const i0 = Math.round(x / CELL), j0 = Math.round(z / CELL);
    const ck = key2(i0, j0);
    if (ck === this.nearKey) return this.nearList;
    const out: AtomicNode[] = [];
    for (let i = i0 - 1; i <= i0 + 1; i++) for (let j = j0 - 1; j <= j0 + 1; j++) out.push(this.node(i, j));
    this.nearKey = ck;
    this.nearList = out;
    return out;
  }
  private nearKey = NaN;
  private nearList: AtomicNode[] = [];

  /** Final ground height: landform, settlement plateaus, monument hills and lakes. */
  terrain(x: number, z: number): number {
    return this.sampleGround(x, z).h;
  }

  private ground = { h: 0, lake: 0, M: 0, hill: 0, town: 0 };

  sampleGround(x: number, z: number) {
    // Canonical chart coordinates: every copy of a point evaluates bit-identically.
    x = centered(x, ATOMIC_W);
    z = centered(z, ATOMIC_D);
    let h = this.base(x, z);
    const M = this.lastM;
    let lake = this.lakeField(x, z, M);
    let hillAmt = 0, townAmt = 0;
    // Spawn viewpoint: a gentle meadow knoll, never a natural lake on top of the player.
    const sx = centered(x, ATOMIC_W), sz = centered(z, ATOMIC_D);
    const ds = Math.hypot(sx, sz);
    if (ds < 240) {
      lake *= smooth((ds - 30) / 50);
      // A grassy meadow slope descends from the viewpoint to the lake shore: cap the natural
      // ground with a gentle ramp rising from the water (faded out around the region edge).
      const shore = Math.max(0, Math.hypot((sx - SPAWN_LAKE.x) / SPAWN_LAKE.k, sz - SPAWN_LAKE.z) - SPAWN_LAKE.r) * SPAWN_LAKE.k;
      const ramp = ATOMIC_WATER + 2 + Math.min(shore * 0.32, 21) + (pnoise(x, z, 32, 74, this.seed) - 0.5) * 2;
      h = lerp(ramp, h, smooth((ds - 120) / 110));
      // A low grassy knoll keeps the lake and the town skyline in view.
      h += (1 - smooth(ds / 34)) * 1.5;
    }
    for (const n of this.nearNodes(x, z)) {
      const dx = x - n.x, dz = z - n.z;
      const d2 = dx * dx + dz * dz;
      const reach = n.flatR + n.blend + 300;
      if (d2 > reach * reach) continue;
      const d = Math.sqrt(d2);
      if (n.flatR > 0) {
        const edge = n.flatR + (pnoise(x, z, 64, 71, this.seed) - 0.5) * 22;
        const w = smooth((edge + n.blend - d) / n.blend);
        if (w > 0) {
          h = lerp(h, n.H, w);
          if (n.kind === 'town' || n.kind === 'hamlet') townAmt = Math.max(townAmt, smooth((edge - d) / 30));
        }
        lake *= smooth((d - (n.R + n.ringHW + 8)) / 46);
      }
      if (n.lake) {
        const ux = n.park ? n.park.ux : 1, uz = n.park ? n.park.uz : 0;
        const dl = lakeDist(n.lake, ux, uz, x, z);
        const wob = (pnoise(x, z, 64, 72, this.seed) - 0.5) * 0.42 * n.lake.r * Math.min(1, n.lake.k * 1.3);
        let own = smooth((n.lake.r + wob - dl) / 30) * smooth((d - (n.R + n.ringHW + 7)) / 22);
        if (n.park) own *= smooth((parkSdf(n.park, x, z) + 0.5) / 2);
        lake = Math.max(lake, own);
      }
      if (n.park) {
        // The park is a level terrace at town level, ending in a quay at the water.
        const ps = parkSdf(n.park, x, z);
        if (ps < 14) {
          const w = smooth((14 - ps) / 14);
          h = lerp(h, n.H, w);
          if (ps < 0) h = n.H;
          townAmt = Math.max(townAmt, smooth(-ps / 6));
        }
      }
      if (n.hill) {
        const dh = Math.hypot(x - n.hill.x, z - n.hill.z);
        if (dh < n.hill.r) {
          const t = 1 - dh / n.hill.r;
          const crag = (pnoise(x, z, 8, 73, this.seed) - 0.5) * 1.2 * smooth(t * 2.5) * smooth((1 - t) * 4);
          const top = dh < 11 ? n.hill.h : n.hill.h * smooth((n.hill.r - dh) / (n.hill.r - 11)) + crag;
          if (n.H + top > h) h = n.H + top;
          hillAmt = Math.max(hillAmt, smooth(t * 3));
          lake *= smooth((dh - n.hill.r) / 10);
        }
      }
    }
    if (lake > 0) {
      const bed = ATOMIC_WATER - 1 - 6 * smooth((lake - 0.3) / 0.6);
      h = lerp(h, Math.min(h, bed), smooth(lake * 1.6));
    }
    const g = this.ground;
    g.h = h; g.lake = lake; g.M = M; g.hill = hillAmt; g.town = townAmt;
    return g;
  }

  sampleTerrain(pts: AtomicPoint[]): Float32Array {
    const out = new Float32Array(pts.length);
    for (let k = 0; k < pts.length; k++) out[k] = this.terrain(pts[k].x, pts[k].z);
    return out;
  }

  // ---- trunk roads -------------------------------------------------------------------

  private edgePriority(axis: 0 | 1, i: number, j: number) {
    const { a, b } = this.canon(i, j);
    return (axis === 0 ? 2 : 0) + ahash(a, b, 720 + axis, this.seed);
  }

  edgeExists(axis: 0 | 1, i: number, j: number) {
    return axis === 0 || this.linkS(i, j);
  }

  /** End geometry where a trunk meets a node. */
  private endpoint(n: AtomicNode, other: AtomicNode) {
    if (n.kind === 'pass') {
      let tx = n.tangent.x, tz = n.tangent.z;
      // A pass node with a north-south pair keeps the same through-line.
      if (!n.links.e || !n.links.w) { tx = n.tangent.x; tz = n.tangent.z; }
      const vx = other.x - n.x, vz = other.z - n.z;
      if (tx * vx + tz * vz < 0) { tx = -tx; tz = -tz; }
      return { ring: { x: n.x, z: n.z }, pad: { x: n.x + tx * 14, z: n.z + tz * 14 }, guide: { x: n.x + tx * 28, z: n.z + tz * 28 }, padLen: 6, ux: tx, uz: tz };
    }
    // Exit angle chosen from the coarse terrain route (shared with the town's spokes).
    const nb = this.neighbors(n.i, n.j);
    const idx = nb.findIndex(([ni, nj]) => ni === other.i && nj === other.j);
    const ang = idx >= 0 ? n.trunkAngles[idx] : Math.atan2(other.z - n.z, other.x - n.x);
    const ux = Math.cos(ang), uz = Math.sin(ang);
    const padLen = n.ringHW + 22;
    return {
      ring: { x: n.x + ux * n.R, z: n.z + uz * n.R },
      pad: { x: n.x + ux * (n.R + padLen), z: n.z + uz * (n.R + padLen) },
      guide: { x: n.x + ux * (n.R + padLen + 16), z: n.z + uz * (n.R + padLen + 16) },
      padLen, ux, uz,
    };
  }

  /** A* over an 8 m grid: prefers gentle valleys, short bridges, avoids other settlements. */
  private route(p0: P2, p1: P2, dir0: P2, dir1: P2, H0: number, H1: number, avoid: AtomicNode[], salt: number,
    rays: { x: number; z: number; ux: number; uz: number; r0: number; r1: number }[] = [], obstacles: P2[] = []): P2[] {
    const G = 8;
    const len = Math.hypot(p1.x - p0.x, p1.z - p0.z);
    const margin = 90 + len * 0.22;
    const minX = Math.min(p0.x, p1.x) - margin, minZ = Math.min(p0.z, p1.z) - margin;
    const nx = Math.ceil((Math.max(p0.x, p1.x) + margin - minX) / G) + 1;
    const nz = Math.ceil((Math.max(p0.z, p1.z) + margin - minZ) / G) + 1;
    const N = nx * nz;
    const hgt = new Float32Array(N);
    const extra = new Float32Array(N);
    const hiLevel = Math.max(H0, H1) + 10;
    for (let q = 0; q < nz; q++) {
      for (let p = 0; p < nx; p++) {
        const x = minX + p * G, z = minZ + q * G;
        const g = this.sampleGround(x, z);
        const idx = p + q * nx;
        const wet = g.h < ATOMIC_WATER + 0.5;
        hgt[idx] = wet ? ATOMIC_WATER + 5 : g.h;
        let e = (pnoise(x, z, 64, salt & 1023, this.seed) - 0.5) * 0.5;
        if (wet) e += 3.2;
        e += spawnViewPenalty(x, z);
        if (g.h > hiLevel) e += (g.h - hiLevel) * 0.06;
        // Keep clear of the straight approaches of the other roads meeting at either end node.
        for (const ry of rays) {
          const dx = x - ry.x, dz = z - ry.z;
          const along = dx * ry.ux + dz * ry.uz;
          if (along < ry.r0 || along > ry.r1) continue;
          if (Math.abs(-dx * ry.uz + dz * ry.ux) < 16) e += 6;
        }
        for (const n of avoid) {
          const r = n.kind === 'pass' ? 0 : n.R + n.ringHW + 16;
          if (r && (x - n.x) ** 2 + (z - n.z) ** 2 < r * r) e += 40;
          if (n.hill && (x - n.hill.x) ** 2 + (z - n.hill.z) ** 2 < (n.hill.r + 8) ** 2) e += 40;
          if (n.lake && n.park && lakeDist(n.lake, n.park.ux, n.park.uz, x, z) < n.lake.r * 0.8) e += 1.5;
          if (n.park && parkSdf(n.park, x, z) < 10) e += 40;
        }
        extra[idx] = e;
      }
    }
    // Higher-priority roads sharing an end node are routed first; near that node this road keeps
    // its own side instead of cutting across them (a crossing there could not be grade separated).
    for (const o of obstacles) {
      const p0 = Math.round((o.x - minX) / G), q0 = Math.round((o.z - minZ) / G);
      for (let dq = -2; dq <= 2; dq++) for (let dp = -2; dp <= 2; dp++) {
        const pp = p0 + dp, qq = q0 + dq;
        if (pp >= 0 && qq >= 0 && pp < nx && qq < nz && dp * dp + dq * dq <= 5) extra[pp + qq * nx] = Math.max(extra[pp + qq * nx], 12);
      }
    }
    // Keep a buffer from shorelines: roads skirt lakes on dry land or cross them squarely.
    {
      const wetMask = new Uint8Array(N);
      for (let q = 0; q < N; q++) wetMask[q] = hgt[q] === ATOMIC_WATER + 5 && extra[q] >= 2 ? 1 : 0;
      for (let q = 0; q < nz; q++) for (let p = 0; p < nx; p++) {
        const idx = p + q * nx;
        if (wetMask[idx]) continue;
        let nearWet = false;
        for (let dq = -2; dq <= 2 && !nearWet; dq++) for (let dp = -2; dp <= 2; dp++) {
          const pp = p + dp, qq = q + dq;
          if (pp >= 0 && qq >= 0 && pp < nx && qq < nz && wetMask[pp + qq * nx]) { nearWet = true; break; }
        }
        if (nearWet) extra[idx] += 0.9;
      }
    }
    const cell = (pt: P2) => clamp(Math.round((pt.x - minX) / G), 0, nx - 1) + clamp(Math.round((pt.z - minZ) / G), 0, nz - 1) * nx;
    const path = headingSearch(nx, nz, G, minX, minZ, cell(p0), cell(p1), dir0, dir1, (u, v, L, turned) => {
      const slope = Math.abs(hgt[v] - hgt[u]) / L;
      return L * (1 + Math.min(5, (slope / 0.07) ** 2 * 0.55) + Math.max(0, extra[v] + extra[u]) * 0.5) + (turned ? 22 : 0);
    });
    if (!path) return [p0, p1];
    path[0] = { ...p0 };
    path[path.length - 1] = { ...p1 };
    return path;
  }

  /** Trunk road between node (i, j) and its east (axis 0) or south (axis 1) neighbour. */
  edge(axis: 0 | 1, i: number, j: number): AtomicDeck | null {
    const k = key2(i, j) * 2 + axis;
    if (this.edgeMemo.has(k)) return this.edgeMemo.get(k)!;
    const { a, b, dx, dz } = this.canon(i, j);
    let deck: AtomicDeck | null;
    if (dx || dz) {
      const c = this.edge(axis, a, b);
      deck = c ? shiftDeck(c, dx, dz) : null;
    } else {
      this.edgeMemo.set(k, null);
      deck = this.edgeExists(axis, a, b) ? this.buildEdge(axis, a, b) : null;
    }
    this.edgeMemo.set(k, deck);
    return deck;
  }

  private buildEdge(axis: 0 | 1, a: number, b: number): AtomicDeck {
    const n0 = this.node(a, b);
    const n1 = axis === 0 ? this.node(a + 1, b) : this.node(a, b + 1);
    const e0 = this.endpoint(n0, n1), e1 = this.endpoint(n1, n0);
    const avoid: AtomicNode[] = [];
    for (let i = a - 1; i <= a + 2; i++) for (let j = b - 1; j <= b + 2; j++) avoid.push(this.node(i, j));
    const salt = hashU(a, b, 730 + axis, this.seed) & 0xffff;
    const rays: { x: number; z: number; ux: number; uz: number; r0: number; r1: number }[] = [];
    for (const [n, own] of [[n0, e0], [n1, e1]] as const) {
      if (n.kind === 'pass') continue;
      for (const ang of n.trunkAngles) {
        const ux = Math.cos(ang), uz = Math.sin(ang);
        if (ux * own.ux + uz * own.uz > 0.999) continue;
        rays.push({ x: n.x, z: n.z, ux, uz, r0: n.R, r1: n.R + 190 });
      }
    }
    const own = this.edgePriority(axis, a, b);
    const obstacles: P2[] = [];
    for (const n of [n0, n1]) {
      if (n.kind === 'pass') continue;
      for (const [ax, i, j] of [[0, n.i, n.j], [0, n.i - 1, n.j], [1, n.i, n.j], [1, n.i, n.j - 1]] as [0 | 1, number, number][]) {
        if (ax === axis && i === a && j === b) continue;
        if (!this.edgeExists(ax, i, j) || this.edgePriority(ax, i, j) <= own) continue;
        const o = this.edge(ax, i, j);
        if (!o) continue;
        for (let k = 0; k < o.pts.length; k += 3) {
          const p = o.pts[k];
          const d = Math.hypot(p.x - n.x, p.z - n.z);
          if (d > n.R + 12 && d < n.R + 420) obstacles.push(p);
        }
      }
    }
    const path = this.route(e0.guide, e1.guide, { x: e0.ux, z: e0.uz }, { x: -e1.ux, z: -e1.uz }, n0.H, n1.H, avoid, salt, rays, obstacles);
    const curve = smoothRoute(e0, e1, path, 7, 24, 1 / 75);
    const raw: P2[] = [e0.ring, e0.pad, ...curve, e1.pad, e1.ring];
    const pts = resample(raw, 1);
    const terr = this.sampleTerrain(pts);
    const L = pts[pts.length - 1].s;
    const fixed0 = n0.kind === 'pass' ? 4 : e0.padLen + (n0.R ? 0 : 0);
    const fixed1 = L - (n1.kind === 'pass' ? 4 : e1.padLen);
    const base: ProfileOpts = {
      fixed0, fixed1, level0: n0.H, level1: n1.H, lift: 0.6, window: 34, grade: 0.062, waterMin: ATOMIC_WATER + 6,
    };
    let h = solveProfile(pts, terr, base);
    // Grade separation from higher-priority trunks (they never move for us).
    const crossings: { s: number; oh: number }[] = [];
    const cands: [0 | 1, number, number][] = [];
    for (let i = a - 1; i <= a + 2; i++) for (let j = b - 1; j <= b + 1; j++) for (const ax of [0, 1] as const) cands.push([ax, i, j]);
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of pts) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
    for (const [ax, i, j] of cands) {
      if (ax === axis && i === a && j === b) continue;
      if (!this.edgeExists(ax, i, j) || this.edgePriority(ax, i, j) <= own) continue;
      const o = this.edge(ax, i, j);
      if (!o || o.maxX < minX || o.minX > maxX || o.maxZ < minZ || o.minZ > maxZ) continue;
      intersectPolylines(pts, o.pts, 2, (sa, _sb, _ka, kb) => {
        // Skip shared end junctions at a common node.
        if (sa < fixed0 + 4 || sa > fixed1 - 4) return;
        crossings.push({ s: sa, oh: o.pts[Math.min(o.pts.length - 1, kb)].h });
      });
    }
    if (crossings.length) {
      // Each crossing goes over (pin) or under (cap) the other road. Try every combination
      // (there are only a few) and keep the one that clears all of them closest to the
      // natural profile.
      const h0 = h;
      const k = Math.min(crossings.length, 5);
      let best: Float32Array | null = null, bestBad = Infinity, bestCost = Infinity;
      for (let mask = 0; mask < 1 << k; mask++) {
        const pins = [], caps = [];
        for (let q = 0; q < k; q++) {
          const c = crossings[q];
          if (mask & (1 << q)) pins.push({ s: c.s, min: c.oh + 8.5, r: 18 });
          else caps.push({ s: c.s, max: c.oh - 8.5, r: 18 });
        }
        const hh = solveProfile(pts, terr, { ...base, pins, caps });
        let bad = 0, cost = 0;
        for (const c of crossings) if (Math.abs(hh[Math.min(pts.length - 1, Math.round(c.s))] - c.oh) < 7.8) bad++;
        for (let q = 0; q < hh.length; q += 4) cost += Math.abs(hh[q] - h0[q]);
        if (bad < bestBad || (bad === bestBad && cost < bestCost)) { best = hh; bestBad = bad; bestCost = cost; }
      }
      h = best!;
    }
    for (let q = 0; q < pts.length; q++) pts[q].h = h[q];
    const spec = DECK_SPECS.trunk;
    const deck: AtomicDeck = bbox({
      id: `t${axis}:${a}:${b}`, kind: 'trunk', hw: spec.hw, road: spec.road, median: 0,
      pts, terr, closed: false, jn: new Uint8Array(pts.length), mode: new Uint8Array(pts.length),
      minX: 0, maxX: 0, minZ: 0, maxZ: 0, tunnelOk: true,
    }, pts, spec.hw + 1);
    for (let q = 0; q < pts.length; q++) {
      if (n0.kind !== 'pass' && pts[q].s <= n0.ringHW + 0.5) deck.jn[q] = 1;
      if (n1.kind !== 'pass' && pts[q].s >= L - n1.ringHW - 0.5) deck.jn[q] = 1;
    }
    this.classify(deck);
    return deck;
  }

  /** Per-sample construction mode, smoothed so tunnels and cuts have sensible lengths. */
  private classify(d: AtomicDeck) {
    const n = d.pts.length, m = d.mode;
    for (let k = 0; k < n; k++) {
      const p = d.pts[k];
      const y = Math.round(p.h);
      const rx = -p.tz, rz = p.tx;
      const tc = d.terr[k];
      const tl = this.terrain(p.x - rx * d.hw, p.z - rz * d.hw);
      const tr = this.terrain(p.x + rx * d.hw, p.z + rz * d.hw);
      const lo = Math.min(tc, tl, tr), hi = Math.max(tc, tl, tr);
      if (d.tunnelOk && lo - y >= 9) m[k] = MODE_TUNNEL;
      else if (y - hi >= 3.5 || tc < ATOMIC_WATER + 0.5) m[k] = MODE_ELEV;
      else if (hi - y > 0.5) m[k] = MODE_CUT;
      else m[k] = y - lo > 3.5 ? MODE_ELEV : MODE_GRADE;
    }
    const runs = (pred: (v: number) => boolean, fn: (a: number, b: number) => void) => {
      let k = 0;
      while (k < n) {
        if (!pred(m[k])) { k++; continue; }
        let e = k;
        while (e + 1 < n && pred(m[e + 1])) e++;
        fn(k, e);
        k = e + 1;
      }
    };
    runs(v => v === MODE_TUNNEL, (a, b) => { if (b - a < 24) for (let k = a; k <= b; k++) m[k] = MODE_CUT; });
    runs(v => v !== MODE_TUNNEL, (a, b) => { if (a > 0 && b < n - 1 && b - a < 14) for (let k = a; k <= b; k++) m[k] = MODE_TUNNEL; });
    runs(v => v === MODE_ELEV, (a, b) => {
      // Short elevated blips become embankments; bridges get whole spans.
      if (b - a < 6) for (let k = a; k <= b; k++) m[k] = MODE_GRADE;
    });
    runs(v => v !== MODE_ELEV && v !== MODE_TUNNEL, (a, b) => {
      if (a > 0 && b < n - 1 && b - a < 8 && m[a - 1] === MODE_ELEV && m[b + 1] === MODE_ELEV) for (let k = a; k <= b; k++) m[k] = MODE_ELEV;
    });
  }

  // ---- settlements -------------------------------------------------------------------

  /** Streets, buildings and landmarks of a node (canonical cell computed once, then translated). */
  nodePlan(i: number, j: number): AtomicNodePlan {
    const k = key2(i, j);
    const old = this.planMemo.get(k);
    if (old) return old;
    const { a, b, dx, dz } = this.canon(i, j);
    let plan: AtomicNodePlan;
    if (dx || dz) {
      const c = this.nodePlan(a, b);
      plan = {
        node: this.node(i, j),
        decks: c.decks.map(d => shiftDeck(d, dx, dz)),
        buildings: c.buildings.map(o => shiftBox(o, dx, dz)),
        landmarks: c.landmarks.map(o => shiftBox(o, dx, dz)),
        plazas: c.plazas.map(p => ({ ...p, x: p.x + dx, z: p.z + dz })),
        parks: c.parks.map(p => ({ ...p, x: p.x + dx, z: p.z + dz })),
        props: c.props.map(p => ({ ...p, x: p.x + dx, z: p.z + dz })),
      };
    } else {
      plan = this.buildPlan(a, b);
    }
    this.planMemo.set(k, plan);
    return plan;
  }

  private makeDeck(id: string, kind: AtomicDeckKind, raw: P2[], H: number, closed: boolean, nodeKey: string, spec = DECK_SPECS[kind]): AtomicDeck | null {
    const pts = resample(raw, 1, closed);
    if (pts.length < 4) return null;
    for (const p of pts) p.h = H;
    const terr = this.sampleTerrain(pts);
    const d: AtomicDeck = bbox({
      id, kind, hw: spec.hw, road: spec.road, median: spec.median, pts, terr, closed,
      jn: new Uint8Array(pts.length), mode: new Uint8Array(pts.length),
      minX: 0, maxX: 0, minZ: 0, maxZ: 0, tunnelOk: false, nodeKey,
    }, pts, spec.hw + 1);
    for (let k = 0; k < pts.length; k++) {
      const t = d.terr[k];
      d.mode[k] = t < ATOMIC_WATER + 0.5 || H - t >= 3.5 ? MODE_ELEV : t - H > 0.5 ? MODE_CUT : MODE_GRADE;
    }
    return d;
  }

  private circle(cx: number, cz: number, r: number): P2[] {
    const n = Math.max(16, Math.round(Math.PI * 2 * r / 0.5));
    const out: P2[] = [];
    for (let k = 0; k <= n; k++) {
      const a = k / n * Math.PI * 2;
      out.push({ x: cx + Math.cos(a) * r, z: cz + Math.sin(a) * r });
    }
    return out;
  }

  private buildPlan(a: number, b: number): AtomicNodePlan {
    const n = this.node(a, b);
    const s = this.seed;
    const decks: AtomicDeck[] = [];
    const buildings: AtomicBuilding[] = [];
    const landmarks: AtomicLandmark[] = [];
    const plazas: AtomicNodePlan['plazas'] = [];
    const plan: AtomicNodePlan = { node: n, decks, buildings, landmarks, plazas, parks: [], props: [] };
    if (n.kind === 'pass') return plan;
    const key = n.key;
    const H = n.H;
    const cx = n.x, cz = n.z;
    const rnd = (salt: number, x = 0, z = 0) => ahash(a * 977 + x, b * 613 + z, salt, s);

    // Outer ring boulevard (or hamlet lane / rural roundabout).
    const ringKind: AtomicDeckKind = n.kind === 'town' ? 'ring' : n.kind === 'hamlet' ? 'lane' : 'plaza';
    const ringSpec = n.kind === 'junction' ? { hw: 6.5, road: 6.5, median: 0 } : DECK_SPECS[ringKind];
    const ring = this.makeDeck(`r:${key}`, ringKind, this.circle(cx, cz, n.R), H, true, key, ringSpec);
    if (ring) { if (n.kind === 'junction') ring.innerPlaza = true; decks.push(ring); }

    // Trunk stubs: straight radial approach (identical to the trunk pads) for junction flags.
    const stubs: AtomicDeck[] = [];
    for (const ang of n.trunkAngles) {
      const ux = Math.cos(ang), uz = Math.sin(ang);
      const st = this.makeDeck(`stub:${key}:${ang.toFixed(3)}`, 'trunk',
        [{ x: cx + ux * n.R, z: cz + uz * n.R }, { x: cx + ux * (n.R + n.ringHW + 20), z: cz + uz * (n.R + n.ringHW + 20) }], H, false, key);
      if (st) stubs.push(st);
    }

    const avoidAngles = [...n.trunkAngles];
    if (n.kind === 'town') {
      if (n.layout === 'radial') this.radialTown(n, decks, buildings, landmarks, plazas, rnd);
      else this.gridTown(n, decks, buildings, landmarks, plazas, rnd);
      if (n.park) {
        const pk = n.park;
        plan.parks.push(pk);
        const vx = -pk.uz, vz = pk.ux;
        // A fountain on the park's main axis, and on larger parks a glass winter-garden dome.
        const fr = Math.min(pk.d - 3, 14);
        const fountain = n.landmark === LANDMARK.ARMILLARY ? LANDMARK.GLOBE : LANDMARK.ARMILLARY;
        const fu = pk.d > 20 ? -4 : 0;
        landmarks.push(this.landmark(`pf:${key}`, fountain, pk.x + pk.ux * fu, pk.z + pk.uz * fu, H, fr, Math.atan2(pk.uz, pk.ux), fr / 14, n.style, n.salt + 41));
        if (pk.d >= 14 && pk.L > 56 && (key === '0:0' || rnd(624) < 0.45)) {
          const dr = Math.min(pk.d - 4, 19);
          const side = key === '0:0' ? 1 : rnd(625) < 0.5 ? -1 : 1;
          const off = (pk.L - dr - 6) * side;
          landmarks.push(this.landmark(`pd:${key}`, LANDMARK.GEODOME, pk.x + vx * off, pk.z + vz * off, H, dr + 1, Math.atan2(-pk.uz, -pk.ux), dr / 22, n.style, n.salt + 43));
        }
      }
    } else if (n.kind === 'junction') {
      landmarks.push(this.landmark(`lm:${key}`, LANDMARK.OBELISK, cx, cz, H, 6, 0, 1, n.style, n.salt));
      // Some rural crossroads serve a radio-astronomy station on a nearby level shelf.
      if (rnd(751) < 0.45) this.telescope(n, landmarks, rnd);
    } else if (n.kind === 'hamlet') {
      plazas.push({ x: cx, z: cz, r: n.R - n.ringHW - 1, square: 0 });
      landmarks.push(this.landmark(`lm:${key}`, LANDMARK.RING_MONUMENT, cx, cz, H, 6, rnd(631) * Math.PI * 2, 0.8, n.style, n.salt));
    }

    // Junction flags inside the node (spatial hash of every deck centreline).
    const all = [...decks, ...stubs];
    const G = 4;
    const grid = new Map<number, [number, number][]>();
    all.forEach((d, di) => {
      for (let k = 0; k < d.pts.length; k++) {
        const p = d.pts[k];
        const gk = key2(Math.floor(p.x / G), Math.floor(p.z / G));
        let arr = grid.get(gk);
        if (!arr) { arr = []; grid.set(gk, arr); }
        arr.push([di, k]);
      }
    });
    decks.forEach((d, di) => {
      for (let k = 0; k < d.pts.length; k++) {
        const p = d.pts[k];
        const gx = Math.floor(p.x / G), gz = Math.floor(p.z / G);
        let hit = false;
        for (let u = gx - 3; u <= gx + 3 && !hit; u++) {
          for (let v = gz - 3; v <= gz + 3 && !hit; v++) {
            const arr = grid.get(key2(u, v));
            if (!arr) continue;
            for (const [oi, ok] of arr) {
              if (oi === di) continue;
              const o = all[oi], q = o.pts[ok];
              const lim = o.road + 0.5;
              if ((q.x - p.x) ** 2 + (q.z - p.z) ** 2 < lim * lim) { hit = true; break; }
            }
          }
        }
        if (hit) d.jn[k] = 1;
      }
    });

    // Compact towns have no inner courtyard wide enough: the hero building then stands just
    // outside the ring boulevard, in the widest free direction (never over the lake or hill).
    if (n.kind === 'town' && !landmarks.some(l => l.id.startsWith('hero:'))) {
      const heroR = 17 + Math.round(rnd(658) * 5);
      const dist = n.R + n.ringHW + 9 + heroR;
      const lakeA = n.lake ? Math.atan2(n.lake.z - cz, n.lake.x - cx) : NaN;
      const hillA = n.hill ? Math.atan2(n.hill.z - cz, n.hill.x - cx) : NaN;
      const ad = (p: number, q: number) => Math.abs(centered(p - q, Math.PI * 2));
      for (const gap of this.gaps(a, b).gaps) {
        if (gap.size * dist < heroR * 2 + 2 * DECK_SPECS.trunk.hw + 30) continue;
        for (const off of [0, -0.22, 0.22]) {
          const ang = gap.mid + off * gap.size;
          if (!Number.isNaN(lakeA) && ad(ang, lakeA) < 0.8) continue;
          if (!Number.isNaN(hillA) && ad(ang, hillA) < 0.7) continue;
          const hx = cx + Math.cos(ang) * dist, hz = cz + Math.sin(ang) * dist;
          let dry = true;
          for (let t = 0; t < 9 && dry; t++) {
            const rr = t === 0 ? 0 : heroR;
            if (this.terrain(hx + Math.cos(t * 0.785) * rr, hz + Math.sin(t * 0.785) * rr) < ATOMIC_WATER + 1.5) dry = false;
          }
          if (!dry) continue;
          let clear = true;
          for (const [ax, di, dj] of [[0, 0, 0], [0, -1, 0], [1, 0, 0], [1, 0, -1]] as [0 | 1, number, number][]) {
            const e = this.edge(ax, a + di, b + dj);
            if (!e) continue;
            const lim = heroR + e.hw + 4;
            for (let k = 0; k < e.pts.length && clear; k += 2) if ((e.pts[k].x - hx) ** 2 + (e.pts[k].z - hz) ** 2 < lim * lim) clear = false;
          }
          if (!clear) continue;
          landmarks.push(this.landmark(`hero:${key}`, n.hero, hx, hz, H, heroR, ang + Math.PI, heroR / 25, n.style, n.salt + 3));
          // Paved apron and an access street from the ring boulevard.
          plazas.push({ x: hx, z: hz, r: heroR + 5, square: 2 });
          const ux = Math.cos(ang), uz = Math.sin(ang);
          const access = this.makeDeck(`ax:${key}`, 'street', [{ x: cx + ux * n.R, z: cz + uz * n.R }, { x: cx + ux * (dist - heroR - 3), z: cz + uz * (dist - heroR - 3) }], H, false, key);
          if (access && ring) {
            for (let q = 0; q < access.pts.length; q++) if (access.pts[q].s < ring.road + 0.5) access.jn[q] = 1;
            for (let q = 0; q < ring.pts.length; q++) {
              const p = ring.pts[q];
              const along = (p.x - cx) * ux + (p.z - cz) * uz, across = -(p.x - cx) * uz + (p.z - cz) * ux;
              if (along > 0 && Math.abs(across) < access.road + 0.5) ring.jn[q] = 1;
            }
            decks.push(access);
            all.push(access);
          }
          break;
        }
        if (landmarks.some(l => l.id.startsWith('hero:'))) break;
      }
    }

    // Suburban cottages and hamlet houses around the ring.
    if (n.kind === 'town' || n.kind === 'hamlet') this.suburbs(n, all, buildings, landmarks, avoidAngles, rnd);

    // Keep the monorail corridors (any line passing the town, not only its own) and the stations
    // clear of buildings and secondary landmarks.
    const reachN = n.R + n.ringHW + 110;
    const lines = this.layout === 'classic'
      ? [this.span(a, b), this.span(a - 1, b), this.span(a - 2, b), this.spanNS(a, b), this.spanNS(a, b - 1)]
        .filter((sp): sp is AtomicSpan => !!sp)
      : this.spansIn(cx - reachN, cx + reachN, cz - reachN, cz + reachN);
    let railBlocked: (x: number, z: number, pad: number) => boolean = () => false;
    if (lines.length) {
      const G2 = 6;
      const near = new Map<number, P2[]>();
      for (const sp of lines) {
        for (let k = 0; k < sp.pts.length; k += 2) {
          const p = sp.pts[k];
          const gk = key2(Math.floor(p.x / G2), Math.floor(p.z / G2));
          let arr = near.get(gk);
          if (!arr) { arr = []; near.set(gk, arr); }
          arr.push(p);
        }
      }
      const stations = lines.flatMap(sp => sp.stations);
      const blocked = (x: number, z: number, pad: number) => {
        for (const st of stations) {
          const dx = x - st.x, dz = z - st.z;
          const along = dx * st.tx + dz * st.tz, across = -dx * st.tz + dz * st.tx;
          if (Math.abs(along) < 25 + pad && across > -7 - pad && across < 12 + pad) return true;
        }
        const gx = Math.floor(x / G2), gz = Math.floor(z / G2);
        for (let u = gx - 2; u <= gx + 2; u++) for (let v = gz - 2; v <= gz + 2; v++) {
          for (const p of near.get(key2(u, v)) ?? []) if ((p.x - x) ** 2 + (p.z - z) ** 2 < (6 + pad) ** 2) return true;
        }
        return false;
      };
      const samples = (o: AtomicBuilding): P2[] => {
        const out: P2[] = [];
        if (o.shape === 'rect') {
          for (let x = o.x - o.hx; x <= o.x + o.hx + 0.01; x += Math.max(1, o.hx / 3)) for (let z = o.z - o.hz; z <= o.z + o.hz + 0.01; z += Math.max(1, o.hz / 3)) out.push({ x, z });
        } else if (o.shape === 'round') {
          out.push({ x: o.x, z: o.z });
          for (let q = 0; q < 8; q++) out.push({ x: o.x + Math.cos(q * Math.PI / 4) * o.r, z: o.z + Math.sin(q * Math.PI / 4) * o.r });
        } else {
          for (let t = 0; t <= 6; t++) for (const r of [o.r0, (o.r0 + o.r1) / 2, o.r1]) {
            const ang = o.a0 + (o.a1 - o.a0) * t / 6;
            out.push({ x: o.x + Math.cos(ang) * r, z: o.z + Math.sin(ang) * r });
          }
        }
        return out;
      };
      // Buildings under a line are split around its corridor (perimeter blocks get a gap the beam
      // passes through); pieces too short to stand on their own, and small buildings, are dropped.
      const kept: AtomicBuilding[] = [];
      for (const o of buildings) {
        if (!samples(o).some(p => blocked(p.x, p.z, 1))) kept.push(o);
        else if (this.layout === 'transit') kept.push(...splitAroundRail(o, blocked));
      }
      buildings.length = 0;
      buildings.push(...kept);
      for (let q = landmarks.length - 1; q >= 0; q--) {
        const l = landmarks[q];
        if (l.id.startsWith('lm:')) continue;
        const pts = [{ x: l.x, z: l.z }];
        for (let t = 0; t < 8; t++) pts.push({ x: l.x + Math.cos(t * Math.PI / 4) * l.r, z: l.z + Math.sin(t * Math.PI / 4) * l.r });
        if (pts.some(p => blocked(p.x, p.z, 2))) landmarks.splice(q, 1);
      }
      railBlocked = blocked;
    }
    if (this.layout === 'transit' && n.kind === 'town') this.townProps(n, plan, all, railBlocked, rnd);
    return plan;
  }

  /** Courtyard yards (playgrounds, sports courts, laundry yards) on open lawns inside a town, and
   * entry steles beside each trunk road just outside the ring boulevard. */
  private townProps(n: AtomicNode, plan: AtomicNodePlan, roads: AtomicDeck[], railBlocked: (x: number, z: number, pad: number) => boolean,
    rnd: (salt: number, x?: number, z?: number) => number) {
    const { x: cx, z: cz, H, key } = n;
    const G = 6;
    const grid = new Map<number, { x: number; z: number; hw: number }[]>();
    for (const d of roads) {
      for (let k = 0; k < d.pts.length; k += 2) {
        const p = d.pts[k];
        const gk = key2(Math.floor(p.x / G), Math.floor(p.z / G));
        let arr = grid.get(gk);
        if (!arr) { arr = []; grid.set(gk, arr); }
        arr.push({ x: p.x, z: p.z, hw: d.hw });
      }
    }
    for (const [ax, di, dj] of [[0, 0, 0], [0, -1, 0], [1, 0, 0], [1, 0, -1]] as [0 | 1, number, number][]) {
      const e = this.edge(ax, n.i + di, n.j + dj);
      if (!e) continue;
      for (let k = 0; k < e.pts.length; k += 2) {
        const p = e.pts[k];
        if ((p.x - cx) ** 2 + (p.z - cz) ** 2 > (n.R + 120) ** 2) continue;
        const gk = key2(Math.floor(p.x / G), Math.floor(p.z / G));
        let arr = grid.get(gk);
        if (!arr) { arr = []; grid.set(gk, arr); }
        arr.push({ x: p.x, z: p.z, hw: e.hw });
      }
    }
    const roadClear = (x: number, z: number, r: number) => {
      const gx = Math.floor(x / G), gz = Math.floor(z / G), span = Math.ceil((r + 12) / G);
      for (let u = gx - span; u <= gx + span; u++) for (let v = gz - span; v <= gz + span; v++) {
        for (const p of grid.get(key2(u, v)) ?? []) if ((p.x - x) ** 2 + (p.z - z) ** 2 < (p.hw + r + 0.6) ** 2) return false;
      }
      return true;
    };
    const buildingDist = (b: AtomicBuilding, x: number, z: number) => {
      if (b.shape === 'rect') return Math.hypot(Math.max(0, Math.abs(x - b.x) - b.hx), Math.max(0, Math.abs(z - b.z) - b.hz));
      if (b.shape === 'round') return Math.hypot(x - b.x, z - b.z) - b.r;
      const r = Math.hypot(x - b.x, z - b.z);
      const mid = (b.a0 + b.a1) / 2, half = (b.a1 - b.a0) / 2;
      const da = Math.max(0, Math.abs(centered(Math.atan2(z - b.z, x - b.x) - mid, Math.PI * 2)) - half) * r;
      return Math.hypot(Math.max(0, b.r0 - r, r - b.r1), da);
    };
    const clear = (x: number, z: number, r: number) => {
      if (!roadClear(x, z, r)) return false;
      for (const b of plan.buildings) {
        if (x + r + 3 < b.minX || x - r - 3 > b.maxX || z + r + 3 < b.minZ || z - r - 3 > b.maxZ) continue;
        if (buildingDist(b, x, z) < r + 1.2) return false;
      }
      for (const l of plan.landmarks) if (Math.hypot(x - l.x, z - l.z) < l.r + r + 3) return false;
      for (const p of plan.plazas) if (Math.hypot(x - p.x, z - p.z) < p.r * (p.square === 1 ? 1.42 : 1) + r + 2) return false;
      for (const pk of plan.parks) if (parkSdf(pk, x, z) < r + 4) return false;
      for (const o of plan.props) if (Math.hypot(x - o.x, z - o.z) < o.r + r + 5) return false;
      for (let t = 0; t < 9; t++) {
        const rr = t === 0 ? 0 : r + 1;
        const px = x + Math.cos(t * 0.785) * rr, pz = z + Math.sin(t * 0.785) * rr;
        if (railBlocked(px, pz, 1)) return false;
        if (Math.abs(this.terrain(px, pz) - H) > 0.6) return false;
      }
      return true;
    };
    // Yards: hashed candidates on a lattice over the town interior, most promising first.
    const inner = n.R - n.ringHW - 6;
    const cands: { x: number; z: number; h: number; u: number; v: number }[] = [];
    const step = 8;
    for (let u = -Math.ceil(inner / step); u <= Math.ceil(inner / step); u++) {
      for (let v = -Math.ceil(inner / step); v <= Math.ceil(inner / step); v++) {
        const x = Math.round(cx + (u + (rnd(761, u, v) - 0.5) * 0.6) * step), z = Math.round(cz + (v + (rnd(762, u, v) - 0.5) * 0.6) * step);
        const d = Math.hypot(x - cx, z - cz);
        if (d > inner - 3 || d < n.plazaR + 8) continue;
        cands.push({ x, z, h: rnd(763, u, v), u, v });
      }
    }
    cands.sort((p, q) => p.h - q.h);
    const maxYards = Math.max(3, Math.round(n.R / 14));
    let yards = 0;
    for (const cd of cands) {
      if (yards >= maxYards) break;
      const pick = rnd(764, cd.u, cd.v);
      const first = pick < 0.5 ? PROP.PLAYGROUND : pick < 0.78 ? PROP.COURT : PROP.LAUNDRY;
      // Fall back to smaller yards where the preferred one does not fit.
      const order = first === PROP.COURT ? [PROP.COURT, PROP.PLAYGROUND, PROP.LAUNDRY] : first === PROP.PLAYGROUND ? [PROP.PLAYGROUND, PROP.COURT, PROP.LAUNDRY] : [PROP.LAUNDRY, PROP.PLAYGROUND];
      const kind = order.find(k => clear(cd.x, cd.z, k === PROP.COURT ? 6.8 : k === PROP.PLAYGROUND ? 5.7 : 4.8));
      if (kind === undefined) continue;
      const r = kind === PROP.COURT ? 6.8 : kind === PROP.PLAYGROUND ? 5.7 : 4.8;
      // Courts and laundry lines line up with the nearest street grid / radial direction.
      const radial = Math.atan2(cd.z - cz, cd.x - cx);
      const angle = n.layout === 'grid' ? (rnd(765, cd.u, cd.v) < 0.5 ? 0 : Math.PI / 2) : radial;
      plan.props.push({ id: `y:${key}:${cd.u}:${cd.v}`, kind, x: cd.x, z: cd.z, r, angle, base: H, salt: hashU(cd.u, cd.v, n.salt + 17, this.seed) & 0xffff });
      yards++;
    }
    // Entry steles on the inbound side of every trunk road.
    for (const [q, ang] of n.trunkAngles.entries()) {
      const ux = Math.cos(ang), uz = Math.sin(ang);
      const rx = uz, rz = -ux;
      const along = n.R + n.ringHW + 30, side = DECK_SPECS.trunk.hw + 4;
      const x = cx + ux * along + rx * side, z = cz + uz * along + rz * side;
      const g = this.terrain(x, z);
      if (g < ATOMIC_WATER + 1.5 || Math.abs(g - H) > 4) continue;
      let ok = true;
      for (const b of plan.buildings) if (buildingDist(b, x, z) < 4) { ok = false; break; }
      for (const l of plan.landmarks) if (Math.hypot(x - l.x, z - l.z) < l.r + 4) ok = false;
      if (!ok || railBlocked(x, z, 2)) continue;
      plan.props.push({ id: `st:${key}:${q}`, kind: PROP.STELE, x, z, r: 2.5, angle: ang, base: Math.round(g), salt: n.salt + q });
    }
  }

  private landmark(id: string, type: number, x: number, z: number, base: number, r: number, angle: number, scale: number, palette: number, salt: number): AtomicLandmark {
    return { id, type, x, z, base, r, angle, scale, palette, salt, minX: x - r, maxX: x + r, minZ: z - r, maxZ: z + r };
  }

  private rectBuilding(id: string, kind: number, x: number, z: number, hx: number, hz: number, base: number, floors: number, n: AtomicNode, salt: number, face: number): AtomicBuilding {
    const fh = kind === BUILD.COTTAGE ? 3 : kind === BUILD.CIVIC ? 4.5 : 3;
    return {
      id, kind, shape: 'rect', x, z, hx, hz, r0: 0, r1: 0, a0: 0, a1: 0, r: Math.hypot(hx, hz),
      base, floors, height: Math.round(floors * fh), palette: n.style, accent: (n.salt + salt) % 4, salt, face,
      minX: x - hx - 1, maxX: x + hx + 1, minZ: z - hz - 1, maxZ: z + hz + 1,
    };
  }

  private radialTown(n: AtomicNode, decks: AtomicDeck[], buildings: AtomicBuilding[], landmarks: AtomicLandmark[],
    plazas: AtomicNodePlan['plazas'], rnd: (salt: number, x?: number, z?: number) => number) {
    const { x: cx, z: cz, H, R, key } = n;
    const Rp = n.plazaR;
    const plaza = this.makeDeck(`p:${key}`, 'plaza', this.circle(cx, cz, Rp), H, true, key);
    if (plaza) { plaza.innerPlaza = true; decks.push(plaza); }
    plazas.push({ x: cx, z: cz, r: Rp - DECK_SPECS.plaza.hw, square: 0 });
    // Spokes: every trunk direction continues to the plaza; fill gaps wider than ~70 deg.
    const angles = [...n.trunkAngles].map(a => mod(a, Math.PI * 2)).sort((p, q) => p - q);
    const spokes: { a: number; trunk: boolean }[] = angles.map(a => ({ a, trunk: true }));
    for (let q = 0; q < angles.length; q++) {
      const a0 = angles[q], a1 = q + 1 < angles.length ? angles[q + 1] : angles[0] + Math.PI * 2;
      const gap = a1 - a0;
      const extra = Math.floor(gap / 1.25);
      for (let e = 1; e <= extra; e++) spokes.push({ a: a0 + gap * e / (extra + 1), trunk: false });
    }
    for (const sp of spokes) sp.a = mod(sp.a, Math.PI * 2);
    spokes.sort((p, q) => p.a - q.a);
    const lakeAng = n.lake ? Math.atan2(n.lake.z - cz, n.lake.x - cx) : NaN;
    const hillAng = n.hill ? Math.atan2(n.hill.z - cz, n.hill.x - cx) : NaN;
    const angDiff = (p: number, q: number) => Math.abs(centered(p - q, Math.PI * 2));
    spokes.forEach((sp, q) => {
      const ux = Math.cos(sp.a), uz = Math.sin(sp.a);
      const kind: AtomicDeckKind = sp.trunk ? 'avenue' : 'street';
      const d = this.makeDeck(`sp:${key}:${q}`, kind, [{ x: cx + ux * Rp, z: cz + uz * Rp }, { x: cx + ux * R, z: cz + uz * R }], H, false, key);
      if (d) decks.push(d);
    });
    const hasMid = R - Rp >= 100;
    const Rm = Math.round((R + Rp) / 2 + 4);
    // Central landmark on the plaza island.
    landmarks.push(this.landmark(`lm:${key}`, n.landmark, cx, cz, H, Rp - DECK_SPECS.plaza.hw - 1,
      Number.isNaN(lakeAng) ? rnd(641) * Math.PI * 2 : lakeAng, Rp / 30, n.style, n.salt));
    if (n.hill) landmarks.push(this.landmark(`hill:${key}`, LANDMARK.STATUE, n.hill.x, n.hill.z, H + n.hill.h, key === '0:0' ? 18 : 11,
      key === '0:0' ? Math.atan2(-n.hill.z, -n.hill.x) : Math.atan2(cz - n.hill.z, cx - n.hill.x) + Math.PI, key === '0:0' ? 1.75 : 1, n.style, n.salt + 7));

    // Curved perimeter blocks along the rings (stalinist arcs), split by spokes and passages.
    const rows: { r0: number; r1: number; kind: number; floors: number; streetOnOutside: boolean }[] = [];
    const depth = 13 + Math.round(rnd(651) * 3);
    const set = 3;
    const ringIn = R - DECK_SPECS.ring.hw - set;
    const ringRow = { r0: ringIn - depth, r1: ringIn, streetOnOutside: true, kind: BUILD.STALIN, floors: 5 + Math.floor(rnd(652) * 3) };
    const plazaOut = Rp + DECK_SPECS.plaza.hw + 5;
    const plazaRow = { r0: plazaOut, r1: plazaOut + depth - 2, streetOnOutside: false, kind: BUILD.CIVIC, floors: 3 + Math.floor(rnd(653) * 2) };
    rows.push(ringRow, plazaRow);
    const mhw = DECK_SPECS.street.hw;
    const midRows = hasMid ? [
      { r0: Rm - mhw - set - depth, r1: Rm - mhw - set, streetOnOutside: true, kind: BUILD.STALIN, floors: 6 + Math.floor(rnd(654) * 3) },
      { r0: Rm + mhw + set, r1: Rm + mhw + set + depth, streetOnOutside: false, kind: BUILD.STALIN, floors: 6 + Math.floor(rnd(655) * 3) },
    ] : [];
    rows.push(...midRows);
    const valid = rows.filter((row, q) => rows.every((o, p) => p === q || o.r1 + 6 < row.r0 || row.r1 + 6 < o.r0 || p > q));

    // Hero building: it claims one whole sector (facing the lake when there is one). With a middle
    // ring, that sector's ring arc and its two building rows give way to the hero's forecourt.
    const heroAt = hasMid ? Rm : (plazaRow.r1 + ringRow.r0) / 2;
    const heroR = Math.min(22 + Math.round(rnd(656) * 6), heroAt - plazaRow.r1 - 4, ringRow.r0 - heroAt - 4);
    let heroSpot: P2 | null = null;
    let heroQ = -1;
    if (heroR >= 15) {
      let bestScore = -Infinity;
      for (let q = 0; q < spokes.length; q++) {
        const a0 = spokes[q].a, a1 = q + 1 < spokes.length ? spokes[q + 1].a : spokes[0].a + Math.PI * 2;
        const mid = (a0 + a1) / 2;
        const width = (a1 - a0) * heroAt;
        if (width < heroR * 2 + 2 * DECK_SPECS.avenue.hw + 8) continue;
        let score = width * 0.01 + rnd(657, q);
        if (!Number.isNaN(lakeAng)) score += 2 - angDiff(mid, lakeAng);
        if (this.monorailLineDist(n, cx + Math.cos(mid) * heroAt, cz + Math.sin(mid) * heroAt) < heroR + 14) score -= 6;
        if (!Number.isNaN(hillAng)) score -= angDiff(mid, hillAng) < 0.6 ? 3 : 0;
        if (score > bestScore) { bestScore = score; heroQ = q; }
      }
      if (heroQ >= 0) {
        const a0 = spokes[heroQ].a, a1 = heroQ + 1 < spokes.length ? spokes[heroQ + 1].a : spokes[0].a + Math.PI * 2;
        const mid = (a0 + a1) / 2;
        heroSpot = { x: cx + Math.cos(mid) * heroAt, z: cz + Math.sin(mid) * heroAt };
        landmarks.push(this.landmark(`hero:${key}`, n.hero, heroSpot.x, heroSpot.z, H, heroR,
          Math.atan2(cz - heroSpot.z, cx - heroSpot.x), heroR / 25, n.style, n.salt + 3));
      }
    }
    if (hasMid) {
      if (heroQ < 0) {
        const mid = this.makeDeck(`m:${key}`, 'street', this.circle(cx, cz, Rm), H, true, key);
        if (mid) decks.push(mid);
      } else {
        // Middle ring as spoke-to-spoke arcs, skipping the hero sector.
        for (let q = 0; q < spokes.length; q++) {
          if (q === heroQ) continue;
          const a0 = spokes[q].a, a1 = q + 1 < spokes.length ? spokes[q + 1].a : spokes[0].a + Math.PI * 2;
          const raw: P2[] = [];
          const steps = Math.max(8, Math.ceil((a1 - a0) * Rm / 0.5));
          for (let t = 0; t <= steps; t++) { const aa = a0 + (a1 - a0) * t / steps; raw.push({ x: cx + Math.cos(aa) * Rm, z: cz + Math.sin(aa) * Rm }); }
          const d = this.makeDeck(`m:${key}:${q}`, 'street', raw, H, false, key);
          if (d) decks.push(d);
        }
      }
    }
    for (const [ri, row] of valid.entries()) {
      const rm = (row.r0 + row.r1) / 2;
      for (let q = 0; q < spokes.length; q++) {
        const sa = spokes[q], sb = spokes[(q + 1) % spokes.length];
        let a0 = sa.a, a1 = sb.a;
        if (a1 <= a0) a1 += Math.PI * 2;
        const clrA = (DECK_SPECS[sa.trunk ? 'avenue' : 'street'].hw + 4) / rm;
        const clrB = (DECK_SPECS[sb.trunk ? 'avenue' : 'street'].hw + 4) / rm;
        a0 += clrA; a1 -= clrB;
        const arcLen = (a1 - a0) * rm;
        if (arcLen < 18) continue;
        const pieces = Math.max(1, Math.round(arcLen / (46 + rnd(661, ri, q) * 30)));
        const gapLen = pieces > 1 ? 8 + Math.round(rnd(662, ri, q) * 4) : 0;
        const segLen = (arcLen - gapLen * (pieces - 1)) / pieces;
        for (let p = 0; p < pieces; p++) {
          const b0 = a0 + (p * (segLen + gapLen)) / rm, b1 = b0 + segLen / rm;
          const midA = (b0 + b1) / 2;
          // Keep clear of the hero building, the lake promenade and the monument hill.
          const mx = cx + Math.cos(midA) * rm, mz = cz + Math.sin(midA) * rm;
          if (heroSpot && q === heroQ && row.r1 > heroAt - heroR - 4 && row.r0 < heroAt + heroR + 4) continue;
          if (heroSpot && Math.hypot(mx - heroSpot.x, mz - heroSpot.z) < heroR + 3) continue;
          if (this.terrain(mx, mz) < ATOMIC_WATER + 1) continue;
          const floors = row.floors + (rnd(663, ri * 7 + p, q) < 0.25 ? 2 : 0);
          const kind = row.kind;
          const fh = kind === BUILD.CIVIC ? 4.5 : 3;
          const bld: AtomicBuilding = {
            id: `arc:${key}:${ri}:${q}:${p}`, kind, shape: 'arc', x: cx, z: cz, hx: 0, hz: 0,
            r0: row.r0, r1: row.r1, a0: b0, a1: b1, r: row.r1, base: H, floors, height: Math.round(floors * fh),
            palette: n.style, accent: (n.salt + q + p) % 4, salt: hashU(ri, q * 31 + p, n.salt, this.seed) & 0xffff,
            face: midA, streetOnOutside: row.streetOnOutside, minX: 0, maxX: 0, minZ: 0, maxZ: 0,
          };
          const corners: P2[] = [];
          for (let t = 0; t <= 8; t++) {
            const aa = b0 + (b1 - b0) * t / 8;
            corners.push({ x: cx + Math.cos(aa) * row.r0, z: cz + Math.sin(aa) * row.r0 });
            corners.push({ x: cx + Math.cos(aa) * row.r1, z: cz + Math.sin(aa) * row.r1 });
          }
          bbox(bld, corners, 2);
          buildings.push(bld);
        }
      }
    }
    // Round pavilions / rotundas dot the remaining courtyards.
    const bands = valid.map(r => [r.r0, r.r1]).sort((p, q) => p[0] - q[0]);
    for (let q = 0; q + 1 < bands.length; q++) {
      const g0 = bands[q][1] + 4, g1 = bands[q + 1][0] - 4;
      if (g1 - g0 < 16) continue;
      const rr = (g0 + g1) / 2;
      const rad = Math.min(9, (g1 - g0) / 2 - 1);
      for (let p = 0; p < spokes.length; p++) {
        if (rnd(671, q, p) > 0.55) continue;
        const a0 = spokes[p].a, a1 = p + 1 < spokes.length ? spokes[p + 1].a : spokes[0].a + Math.PI * 2;
        const mid = (a0 + a1) / 2 + (rnd(672, q, p) - 0.5) * (a1 - a0) * 0.3;
        const x = cx + Math.cos(mid) * rr, z = cz + Math.sin(mid) * rr;
        if (heroSpot && Math.hypot(x - heroSpot.x, z - heroSpot.z) < heroR + rad + 8) continue;
        if ((a1 - a0) * rr < rad * 2 + 24) continue;
        if (this.terrain(x, z) < ATOMIC_WATER + 1) continue;
        const kind = rnd(673, q, p) < 0.5 ? BUILD.ROTUNDA : BUILD.TOWER;
        const floors = kind === BUILD.TOWER ? 8 + Math.floor(rnd(674, q, p) * 7) : 2;
        buildings.push({
          id: `rd:${key}:${q}:${p}`, kind, shape: 'round', x, z, hx: rad, hz: rad, r0: 0, r1: 0, a0: 0, a1: 0,
          r: kind === BUILD.TOWER ? Math.min(rad, 7) : rad, base: H, floors, height: floors * 3 + (kind === BUILD.ROTUNDA ? 4 : 0),
          palette: n.style, accent: p % 4, salt: hashU(q, p, n.salt + 5, this.seed) & 0xffff, face: mid,
          minX: x - rad - 1, maxX: x + rad + 1, minZ: z - rad - 1, maxZ: z + rad + 1,
        });
      }
    }
  }

  private gridTown(n: AtomicNode, decks: AtomicDeck[], buildings: AtomicBuilding[], landmarks: AtomicLandmark[],
    plazas: AtomicNodePlan['plazas'], rnd: (salt: number, x?: number, z?: number) => number) {
    const { x: cx, z: cz, H, R, key } = n;
    const g = n.gridStep;
    const K = Math.ceil(R / g) + 1;
    const offs: number[] = [];
    for (let k = -K; k < K; k++) { const o = (k + 0.5) * g; if (Math.abs(o) < R - 34) offs.push(o); }
    const lines: { axis: 0 | 1; o: number; kind: AtomicDeckKind }[] = [];
    for (const o of offs) {
      const main = Math.abs(Math.abs(o) - g / 2) < 1;
      lines.push({ axis: 0, o, kind: main ? 'avenue' : 'street' });
      lines.push({ axis: 1, o, kind: main ? 'avenue' : 'street' });
    }
    for (const [q, ln] of lines.entries()) {
      const half = Math.sqrt(Math.max(0, R * R - ln.o * ln.o));
      const pA = ln.axis === 0 ? { x: cx + ln.o, z: cz - half } : { x: cx - half, z: cz + ln.o };
      const pB = ln.axis === 0 ? { x: cx + ln.o, z: cz + half } : { x: cx + half, z: cz + ln.o };
      const d = this.makeDeck(`g:${key}:${q}`, ln.kind, [pA, pB], H, false, key);
      if (d) decks.push(d);
    }
    // Central square: landmark and parterre.
    const sq = g / 2 - DECK_SPECS.avenue.hw - 1;
    plazas.push({ x: cx, z: cz, r: sq, square: 1 });
    landmarks.push(this.landmark(`lm:${key}`, n.landmark, cx, cz, H, sq, rnd(641) * Math.PI * 2, sq / 26, n.style, n.salt));
    if (n.hill) landmarks.push(this.landmark(`hill:${key}`, LANDMARK.STATUE, n.hill.x, n.hill.z, H + n.hill.h, 11,
      Math.atan2(cz - n.hill.z, cx - n.hill.x) + Math.PI, 1, n.style, n.salt + 7));
    // Blocks.
    const bounds = [-R, ...offs, R];
    const lakeAng = n.lake ? Math.atan2(n.lake.z - cz, n.lake.x - cx) : NaN;
    let heroDone = false;
    const blocks: { x0: number; x1: number; z0: number; z1: number; bx: number; bz: number }[] = [];
    for (let p = 0; p + 1 < bounds.length; p++) {
      for (let q = 0; q + 1 < bounds.length; q++) {
        const hwA = (o: number) => Math.abs(o) >= R - 1 ? DECK_SPECS.ring.hw + 3 : DECK_SPECS[Math.abs(Math.abs(o) - g / 2) < 1 ? 'avenue' : 'street'].hw + 3;
        const x0 = cx + bounds[p] + hwA(bounds[p]), x1 = cx + bounds[p + 1] - hwA(bounds[p + 1]);
        const z0 = cz + bounds[q] + hwA(bounds[q]), z1 = cz + bounds[q + 1] - hwA(bounds[q + 1]);
        if (bounds[p] === -g / 2 && bounds[q] === -g / 2) continue; // central square
        blocks.push({ x0, x1, z0, z1, bx: p, bz: q });
      }
    }
    // Hero building: a block adjacent to the square, facing the lake when there is one.
    let heroBlock = -1, bestScore = -Infinity;
    blocks.forEach((bl, idx) => {
      const mx = (bl.x0 + bl.x1) / 2 - cx, mz = (bl.z0 + bl.z1) / 2 - cz;
      const dc = Math.hypot(mx, mz);
      if (dc > g * 1.6) return;
      let score = rnd(681, bl.bx, bl.bz) - dc * 0.01;
      if (this.monorailLineDist(n, cx + mx, cz + mz) < Math.min(bl.x1 - bl.x0, bl.z1 - bl.z0) / 2 + 12) score -= 6;
      if (!Number.isNaN(lakeAng)) score += 2 - Math.abs(centered(Math.atan2(mz, mx) - lakeAng, Math.PI * 2));
      if (score > bestScore) { bestScore = score; heroBlock = idx; }
    });
    const ringIn = R - DECK_SPECS.ring.hw - 3;
    const inside = (x: number, z: number) => Math.hypot(x - cx, z - cz) <= ringIn;
    blocks.forEach((bl, idx) => {
      const w = bl.x1 - bl.x0, d = bl.z1 - bl.z0;
      if (w < 14 || d < 14) return;
      const mx = (bl.x0 + bl.x1) / 2, mz = (bl.z0 + bl.z1) / 2;
      if (idx === heroBlock && !heroDone && w > 34 && d > 34) {
        const hr = Math.min(w, d) / 2 - 2;
        landmarks.push(this.landmark(`hero:${key}`, n.hero, mx, mz, H, hr, Math.atan2(cz - mz, cx - mx), hr / 25, n.style, n.salt + 3));
        heroDone = true;
        return;
      }
      const dc = Math.hypot(mx - cx, mz - cz) / R;
      const tall = dc < 0.55 && rnd(682, bl.bx, bl.bz) < 0.55;
      const kind = tall ? BUILD.SLAB : BUILD.STALIN;
      const dep = tall ? 12 : 12 + Math.round(rnd(683, bl.bx, bl.bz) * 3);
      const floors = tall ? 9 + Math.floor(rnd(684, bl.bx, bl.bz) * 6) : 4 + Math.floor(rnd(685, bl.bx, bl.bz) * 4) - Math.round(dc * 2);
      const add = (id: string, x0: number, x1: number, z0: number, z1: number, face: number, k: number = kind, fl: number = floors) => {
        // Snap to the 1 m lattice so facades stay crisp; clip strips to the ring by shortening them.
        x0 = Math.round(x0); x1 = Math.round(x1); z0 = Math.round(z0); z1 = Math.round(z1);
        const alongX = x1 - x0 >= z1 - z0;
        const ok = () => [[x0, z0], [x1, z0], [x0, z1], [x1, z1]].every(([px, pz]) => inside(px, pz));
        while (!ok()) {
          if (alongX) { if (Math.abs(x0 - cx) > Math.abs(x1 - cx)) x0 += 2; else x1 -= 2; if (x1 - x0 < 12) return; }
          else { if (Math.abs(z0 - cz) > Math.abs(z1 - cz)) z0 += 2; else z1 -= 2; if (z1 - z0 < 12) return; }
        }
        if (x1 - x0 < 9 || z1 - z0 < 8) return;
        if (this.terrain((x0 + x1) / 2, (z0 + z1) / 2) < ATOMIC_WATER + 1) return;
        buildings.push(this.rectBuilding(id, k, (x0 + x1) / 2, (z0 + z1) / 2, (x1 - x0) / 2, (z1 - z0) / 2, H, Math.max(2, fl), n, hashU(bl.bx, bl.bz, id.length, this.seed) & 0xffff, face));
      };
      const id = `b:${key}:${bl.bx}:${bl.bz}`;
      if (w < 30 || d < 30) {
        add(`${id}:c`, bl.x0 + 1, bl.x1 - 1, bl.z0 + 1, bl.z1 - 1, 0, BUILD.CIVIC, 2 + Math.floor(rnd(686, bl.bx, bl.bz) * 2));
        return;
      }
      if (tall) {
        // Modernist slab pair set in a lawn, ends facing the avenues.
        const horiz = rnd(687, bl.bx, bl.bz) < 0.5;
        if (horiz) { add(`${id}:n`, bl.x0 + 3, bl.x1 - 3, bl.z0, bl.z0 + dep, -Math.PI / 2); add(`${id}:s`, bl.x0 + 3, bl.x1 - 3, bl.z1 - dep, bl.z1, Math.PI / 2, BUILD.CIVIC, 3); }
        else { add(`${id}:w`, bl.x0, bl.x0 + dep, bl.z0 + 3, bl.z1 - 3, Math.PI); add(`${id}:e`, bl.x1 - dep, bl.x1, bl.z0 + 3, bl.z1 - 3, 0, BUILD.CIVIC, 3); }
        return;
      }
      // Perimeter block with a courtyard and two archway passages.
      const gap = 7;
      add(`${id}:n`, bl.x0, bl.x1, bl.z0, bl.z0 + dep, -Math.PI / 2);
      add(`${id}:s`, bl.x0, bl.x1, bl.z1 - dep, bl.z1, Math.PI / 2);
      const midZ0 = bl.z0 + dep + gap, midZ1 = bl.z1 - dep - gap;
      add(`${id}:w`, bl.x0, bl.x0 + dep, midZ0, midZ1, Math.PI);
      add(`${id}:e`, bl.x1 - dep, bl.x1, midZ0, midZ1, 0);
    });
  }

  private suburbs(n: AtomicNode, roads: AtomicDeck[], buildings: AtomicBuilding[], landmarks: AtomicLandmark[], _avoid: number[],
    rnd: (salt: number, x?: number, z?: number) => number) {
    const { x: cx, z: cz, key } = n;
    const town = n.kind === 'town';
    const r0 = n.R + n.ringHW + (town ? 9 : 6), r1 = n.R + n.ringHW + (town ? 70 : 42);
    const step = town ? 15 : 13;
    // Nearby trunk roads (actual geometry) so houses never sit on a carriageway.
    const trunks: AtomicDeck[] = [];
    for (const [ax, di, dj] of [[0, 0, 0], [0, -1, 0], [1, 0, 0], [1, 0, -1]] as [0 | 1, number, number][]) {
      const e = this.edge(ax, n.i + di, n.j + dj);
      if (e) trunks.push(e);
    }
    const nearRoad = (x: number, z: number, pad: number) => {
      for (const d of [...roads, ...trunks]) {
        if (x < d.minX - pad || x > d.maxX + pad || z < d.minZ - pad || z > d.maxZ + pad) continue;
        const lim = d.hw + pad;
        for (let k = 0; k < d.pts.length; k += 2) {
          const p = d.pts[k];
          if ((p.x - x) ** 2 + (p.z - z) ** 2 < lim * lim) return true;
        }
      }
      return false;
    };
    const placed: { x: number; z: number; r: number }[] = [];
    const lim = Math.ceil(r1 / step);
    for (let u = -lim; u <= lim; u++) {
      for (let v = -lim; v <= lim; v++) {
        const x = cx + (u + (rnd(691, u, v) - 0.5) * 0.7) * step;
        const z = cz + (v + (rnd(692, u, v) - 0.5) * 0.7) * step;
        const d = Math.hypot(x - cx, z - cz);
        if (d < r0 || d > r1) continue;
        const dens = town ? 0.78 - (d - r0) / (r1 - r0) * 0.6 : 0.8;
        if (rnd(693, u, v) > dens) continue;
        const hx = 3 + Math.round(rnd(694, u, v) * 2), hz = 3.5 + Math.round(rnd(695, u, v) * 2);
        const rr = Math.hypot(hx, hz);
        if (nearRoad(x, z, rr + 3)) continue;
        if (placed.some(p => Math.hypot(p.x - x, p.z - z) < p.r + rr + 4)) continue;
        if (n.hill && Math.hypot(x - n.hill.x, z - n.hill.z) < n.hill.r + rr + 4) continue;
        if (n.lake && n.park && lakeDist(n.lake, n.park.ux, n.park.uz, x, z) < n.lake.r * 1.15 + rr + 10) continue;
        if (n.park && parkSdf(n.park, x, z) < rr + 8) continue;
        if (landmarks.some(l => Math.hypot(x - l.x, z - l.z) < l.r + rr + 6)) continue;
        // Gentle dry ground only.
        let lo = Infinity, hi = -Infinity;
        for (const [sx, sz] of [[-hx, -hz], [hx, -hz], [-hx, hz], [hx, hz], [0, 0]]) {
          const t = this.terrain(x + sx, z + sz);
          lo = Math.min(lo, t); hi = Math.max(hi, t);
        }
        if (lo < ATOMIC_WATER + 1.5 || hi - lo > 3) continue;
        placed.push({ x, z, r: rr });
        const bx = Math.round(x) + (hx % 1 ? 0.5 : 0), bz = Math.round(z) + (hz % 1 ? 0.5 : 0);
        buildings.push(this.rectBuilding(`c:${key}:${u}:${v}`, BUILD.COTTAGE, bx, bz, hx, hz, Math.round(lo), 1 + (rnd(696, u, v) < 0.35 ? 1 : 0), n,
          hashU(u, v, n.salt + 11, this.seed) & 0xffff, Math.atan2(cz - z, cx - x)));
      }
    }
    // Hamlets among the fields are collective-farm centres: barns, silos and a glasshouse.
    if (!town && this.farmland(cx, cz) > 0.35) this.farmstead(n, nearRoad, placed, buildings, landmarks, rnd);
    // A mushroom water tower stands on the edge of every hamlet and some towns.
    if (!town || rnd(697) < 0.5) {
      for (let t = 0; t < 12; t++) {
        const ang = rnd(698, t) * Math.PI * 2;
        const d = n.R + n.ringHW + (town ? 30 : 16) + rnd(699, t) * 20;
        const x = cx + Math.cos(ang) * d, z = cz + Math.sin(ang) * d;
        if (nearRoad(x, z, 9) || placed.some(p => Math.hypot(p.x - x, p.z - z) < p.r + 10)) continue;
        if (landmarks.some(l => Math.hypot(x - l.x, z - l.z) < l.r + 12)) continue;
        const h = this.terrain(x, z);
        if (h < ATOMIC_WATER + 2) continue;
        if (n.lake && n.park && lakeDist(n.lake, n.park.ux, n.park.uz, x, z) < n.lake.r * 1.15 + 12) continue;
        if (n.park && parkSdf(n.park, x, z) < 14) continue;
        if (n.hill && Math.hypot(x - n.hill.x, z - n.hill.z) < n.hill.r + 10) continue;
        landmarks.push(this.landmark(`wt:${key}`, LANDMARK.SAUCER, Math.round(x), Math.round(z), Math.round(h), 8, ang, 0.42, n.style, n.salt + 21));
        break;
      }
    }
  }

  /** A radio telescope (and sometimes a second dish) on level ground clear of the trunk roads. */
  private telescope(n: AtomicNode, landmarks: AtomicLandmark[], rnd: (salt: number, x?: number, z?: number) => number) {
    const trunks: AtomicDeck[] = [];
    for (const [ax, di, dj] of [[0, 0, 0], [0, -1, 0], [1, 0, 0], [1, 0, -1]] as [0 | 1, number, number][]) {
      const e = this.edge(ax, n.i + di, n.j + dj);
      if (e) trunks.push(e);
    }
    const clear = (x: number, z: number, r: number) => {
      for (const e of trunks) for (let k = 0; k < e.pts.length; k += 2) if ((e.pts[k].x - x) ** 2 + (e.pts[k].z - z) ** 2 < (r + e.hw + 6) ** 2) return false;
      return true;
    };
    let count = 0;
    for (const gap of this.gaps(n.i, n.j).gaps) {
      for (let t = 0; t < 6 && count < (rnd(752) < 0.4 ? 2 : 1); t++) {
        const ang = gap.mid + (rnd(753, t) - 0.5) * gap.size * 0.5;
        const d = 52 + rnd(754, t) * 30 + count * 34;
        const x = Math.round(n.x + Math.cos(ang) * d), z = Math.round(n.z + Math.sin(ang) * d);
        const r = 13;
        let lo = Infinity, hi = -Infinity;
        for (let q = 0; q < 9; q++) {
          const rr = q === 0 ? 0 : r;
          const h = this.terrain(x + Math.cos(q * 0.785) * rr, z + Math.sin(q * 0.785) * rr);
          lo = Math.min(lo, h); hi = Math.max(hi, h);
        }
        if (lo < ATOMIC_WATER + 2 || hi - lo > 5 || !clear(x, z, r)) continue;
        if (landmarks.some(l => Math.hypot(l.x - x, l.z - z) < l.r + r + 6)) continue;
        landmarks.push(this.landmark(`tel:${n.key}:${count}`, LANDMARK.TELESCOPE, x, z, Math.round(hi), r,
          rnd(755, count) * Math.PI * 2, 0.9 + rnd(756, count) * 0.25, n.style, n.salt + 51 + count));
        count++;
      }
      if (count) break;
    }
  }

  /** Kolkhoz yard beside a hamlet: long gabled barns, tall silos and a glasshouse, on level ground. */
  private farmstead(n: AtomicNode, nearRoad: (x: number, z: number, pad: number) => boolean,
    placed: { x: number; z: number; r: number }[], buildings: AtomicBuilding[], landmarks: AtomicLandmark[],
    rnd: (salt: number, x?: number, z?: number) => number) {
    const { x: cx, z: cz, key } = n;
    const gaps = this.gaps(n.i, n.j).gaps;
    for (let gi = 0; gi < Math.min(2, gaps.length); gi++) {
      const ang = gaps[gi].mid + (rnd(741, gi) - 0.5) * 0.3;
      const ux = Math.cos(ang), uz = Math.sin(ang), vx = -uz, vz = ux;
      const d0 = n.R + n.ringHW + 26 + rnd(742, gi) * 8;
      // Yard origin and an axis-aligned frame snapped to the dominant axis of the gap.
      const ax = Math.abs(ux) > Math.abs(uz);
      const items: { kind: number; du: number; dv: number; hx: number; hz: number }[] = [
        { kind: BUILD.BARN, du: 0, dv: -9, hx: 0, hz: 0 },
        { kind: BUILD.BARN, du: 0, dv: 9, hx: 0, hz: 0 },
        { kind: BUILD.SILO, du: 16, dv: -4, hx: 3, hz: 3 },
        { kind: BUILD.SILO, du: 16, dv: 3, hx: 3, hz: 3 },
        { kind: BUILD.GREENHOUSE, du: -15, dv: 0, hx: 0, hz: 0 },
      ];
      let ok = 0;
      for (const [q, it] of items.entries()) {
        if (it.kind === BUILD.GREENHOUSE && rnd(743, gi) < 0.4) continue;
        if (it.kind === BUILD.SILO && q === 3 && rnd(744, gi) < 0.5) continue;
        const x = Math.round(cx + ux * (d0 + it.du) + vx * it.dv), z = Math.round(cz + uz * (d0 + it.du) + vz * it.dv);
        // Barns lie along the gap axis; glasshouses across it.
        const longU = it.kind === BUILD.BARN ? true : false;
        let hx = it.hx, hz = it.hz;
        if (it.kind === BUILD.BARN) { const L = 11 + Math.round(rnd(745, gi, q) * 4), W = 4.5; hx = (ax === longU) ? L : W; hz = (ax === longU) ? W : L; }
        if (it.kind === BUILD.GREENHOUSE) { const L = 8, W = 5; hx = ax ? W : L; hz = ax ? L : W; }
        const rr = Math.hypot(hx, hz);
        if (nearRoad(x, z, rr + 3)) continue;
        if (placed.some(p => Math.hypot(p.x - x, p.z - z) < p.r + rr + 3)) continue;
        if (landmarks.some(l => Math.hypot(x - l.x, z - l.z) < l.r + rr + 4)) continue;
        let lo = Infinity, hi = -Infinity;
        for (const [sx, sz] of [[-hx, -hz], [hx, -hz], [-hx, hz], [hx, hz], [0, 0]]) {
          const t = this.terrain(x + sx, z + sz);
          lo = Math.min(lo, t); hi = Math.max(hi, t);
        }
        if (lo < ATOMIC_WATER + 1.5 || hi - lo > 3.5) continue;
        placed.push({ x, z, r: rr });
        const b = this.rectBuilding(`f:${key}:${gi}:${q}`, it.kind, x, z, hx, hz, Math.round(hi), it.kind === BUILD.SILO ? 6 : 1, n,
          hashU(gi, q, n.salt + 13, this.seed) & 0xffff, ang);
        if (it.kind === BUILD.SILO) { b.shape = 'round'; b.r = 2.6; }
        buildings.push(b);
        ok++;
      }
      if (ok >= 3) break;
    }
  }

  // ---- monorail ----------------------------------------------------------------------
  //
  // The elevated monorail is planned as a network of lines rather than isolated town pairs:
  //   - every planned town is served; an east-west line runs along each site row, linking each
  //     town with the next town eastwards (up to RAIL_REACH cells away), so rows form long lines
  //     (whole loops round the torus where every link is buildable);
  //   - north-south lines link towns of neighbouring rows in selected, well-spaced columns and
  //     meet the east-west lines at two-level interchange stations;
  //   - each town has one straight through-station per line, aligned with the line's direction
  //     through the town and set off the central plaza; outside the towns links are routed with a
  //     heading-aware A* (valleys, lakes and passes; around massifs and other towns), smoothed to a
  //     150 m minimum radius and given grade-limited profiles that clear roads and other lines;
  //   - links that would have to climb over a massif are not built, so lines end at termini there.

  /** Monorail viaduct of the east-west line from town (i, j) to the next rail town eastwards. */
  span(i: number, j: number): AtomicSpan | null {
    const k = key2(i, j);
    if (this.spanMemo.has(k)) return this.spanMemo.get(k)!;
    const { a, b, dx, dz } = this.canon(i, j);
    let sp: AtomicSpan | null;
    if (dx || dz) {
      const c = this.span(a, b);
      sp = c ? shiftSpan(c, i - a, j - b, dx, dz) : null;
    } else {
      this.spanMemo.set(k, null);
      sp = this.buildSpan(a, b);
    }
    this.spanMemo.set(k, sp);
    return sp;
  }

  /** North-south monorail viaduct linking town (i, j) with town (i, j + 1) (selected columns only). */
  spanNS(i: number, j: number): AtomicSpan | null {
    const k = key2(i, j);
    if (this.spanNSMemo.has(k)) return this.spanNSMemo.get(k)!;
    const { a, b, dx, dz } = this.canon(i, j);
    let sp: AtomicSpan | null;
    if (dx || dz) {
      const c = this.spanNS(a, b);
      sp = c ? shiftSpan(c, i - a, j - b, dx, dz) : null;
    } else {
      this.spanNSMemo.set(k, null);
      sp = this.buildSpanNS(a, b);
    }
    this.spanNSMemo.set(k, sp);
    return sp;
  }

  /** Every planned town is served by the monorail. */
  monorailAt(i: number, j: number): boolean {
    return this.node(i, j).kind === 'town';
  }

  /** Cell offset of the nearest rail town along row j in direction `dir` (0 when none within reach). */
  railStep(i: number, j: number, dir: 1 | -1): number {
    for (let q = 1; q <= RAIL_REACH; q++) if (this.monorailAt(i + dir * q, j)) return q;
    return 0;
  }

  /** Hash score of a north-south candidate link (i, j)-(i, j + 1), or -1 when not a candidate. */
  private nsScore(i: number, j: number): number {
    const { a, b } = this.canon(i, j);
    if (!this.monorailAt(a, b) || !this.monorailAt(a, b + 1)) return -1;
    const h = ahash(a, b, 803, this.seed);
    return h < 0.66 ? h : -1;
  }

  /** Whether column link (i, j)-(i, j + 1) carries a north-south line: candidates that score
   * lowest among their row neighbours, so north-south lines stay at least two columns apart. */
  railNS(i: number, j: number): boolean {
    const h = this.nsScore(i, j);
    if (h < 0) return false;
    for (const d of [-1, 1]) {
      const o = this.nsScore(i + d, j);
      if (o >= 0 && (o < h || (o === h && d < 0))) return false;
    }
    return true;
  }

  /** Whether town (i, j) has an east-west monorail station (a built link on either side). */
  hasEWSpan(i: number, j: number): boolean {
    if (this.span(i, j)) return true;
    const q = this.railStep(i, j, -1);
    return q > 0 && !!this.span(i - q, j);
  }

  /** Whether town (i, j) has a north-south monorail station. */
  hasNSSpan(i: number, j: number): boolean {
    return !!this.spanNS(i, j) || !!this.spanNS(i, j - 1);
  }

  private stationMemo = new Map<number, RailStation>();

  /** Through-station of a town on its east-west (axis 0) or north-south (axis 1) line. Placed from
   * the line topology only (neighbouring rail towns), never from routed geometry. */
  station(axis: 0 | 1, i: number, j: number): RailStation {
    const { a, b, dx, dz } = this.canon(i, j);
    const k = key2(a, b) * 2 + axis;
    let st = this.stationMemo.get(k);
    if (!st) {
      st = this.buildStation(axis, a, b);
      this.stationMemo.set(k, st);
    }
    return dx || dz ? { ...st, x: st.x + dx, z: st.z + dz } : st;
  }

  private buildStation(axis: 0 | 1, a: number, b: number): RailStation {
    const n = this.node(a, b);
    let p: P2 = n, q: P2 = n;
    if (axis === 0) {
      const qp = this.railStep(a, b, -1), qn = this.railStep(a, b, 1);
      if (qp) p = this.node(a - qp, b);
      if (qn) q = this.node(a + qn, b);
    } else {
      if (this.railNS(a, b - 1)) p = this.node(a, b - 1);
      if (this.railNS(a, b)) q = this.node(a, b + 1);
      if (p === n && q === n) { p = this.node(a, b - 1); q = this.node(a, b + 1); }
    }
    // Line direction through the station: the bisector of the directions to the previous and next
    // stops (each weighted equally, so a far neighbour cannot swamp a near one).
    let tx = 0, tz = 0;
    for (const [o, sg] of [[p, -1], [q, 1]] as const) {
      if (o === n) continue;
      const dx = (o.x - n.x) * sg, dz = (o.z - n.z) * sg, l = Math.hypot(dx, dz) || 1;
      tx += dx / l; tz += dz / l;
    }
    const tl = Math.hypot(tx, tz);
    if (tl < 1) { tx = axis === 0 ? n.tangent.x : 0; tz = axis === 0 ? n.tangent.z : 1; }
    else { tx /= tl; tz /= tl; }
    // East-west lines run eastwards, north-south lines southwards.
    if (axis === 0 ? tx < 0 : tz < 0) { tx = -tx; tz = -tz; }
    const nx = -tz, nz = tx;
    const frac = axis === 0 ? 0.42 : 0.5;
    const off = n.layout === 'grid' ? n.gridStep : n.plazaR + (n.R - n.plazaR) * frac;
    const ew = axis === 1 && this.monorailAt(a, b) ? this.station(0, a, b) : null;
    let best = 1, bestShift = 0, bestScore = -Infinity;
    const inner = n.R - n.ringHW - 26;
    for (const side of [1, -1]) for (const shift of [0, 36, -36]) {
      const x = n.x + nx * off * side + tx * shift, z = n.z + nz * off * side + tz * shift;
      // Stations keep the same side of every town along a line, so the line runs parallel to the
      // chain of towns instead of zig-zagging across it; they slide along the line before flipping.
      let score = (side > 0 ? 1.2 : 0) - Math.abs(shift) / 36 * 0.5;
      if (Math.hypot(x - n.x, z - n.z) > inner) score -= 10;
      if (n.hill && Math.hypot(x - n.hill.x, z - n.hill.z) < n.hill.r + 30) score -= 4;
      if (n.lake) {
        const lx = n.lake.x - n.x, lz = n.lake.z - n.z, ll = Math.hypot(lx, lz) || 1;
        // Mildly prefer the inland side, away from the lakeside park promenade.
        score -= Math.max(0, ((x - n.x) * lx + (z - n.z) * lz) / ll) / off * 0.5;
      }
      if (ew && Math.hypot(x - ew.x, z - ew.z) < 58) score -= 6;
      if (score > bestScore) { bestScore = score; best = side; bestShift = shift; }
    }
    const x = n.x + nx * off * best + tx * bestShift, z = n.z + nz * off * best + tz * bestShift;
    // Interchanges stack the north-south platforms a full level above the east-west line.
    const y = n.H + 27 + (axis === 1 && this.monorailAt(a, b) && (this.railStep(a, b, 1) || this.railStep(a, b, -1)) ? 12 : 0);
    // Distance along the line from the station to where it leaves the town (past the ring boulevard).
    const rOut = n.R + n.ringHW + 24;
    const exit = Math.sqrt(Math.max(0, rOut * rOut - off * off));
    return { x, z, tx, tz, y, exitF: exit - bestShift, exitB: exit + bestShift, nodeKey: n.key };
  }

  /** Distance from a point to the town's monorail through-lines (Infinity without a line). */
  monorailLineDist(n: AtomicNode, x: number, z: number): number {
    if (!this.monorailAt(n.i, n.j)) return Infinity;
    let d = Infinity;
    const lineDist = (st: RailStation) => Math.abs(-(x - st.x) * st.tz + (z - st.z) * st.tx);
    if (this.hasEWSpan(n.i, n.j)) d = Math.min(d, lineDist(this.station(0, n.i, n.j)));
    if (this.hasNSSpan(n.i, n.j)) d = Math.min(d, lineDist(this.station(1, n.i, n.j)));
    return d;
  }

  /** Neighbouring spans of the same line sharing this span's start (inbound) and end (outbound) station. */
  spanNeighbours(sp: AtomicSpan): { inbound: AtomicSpan | null; outbound: AtomicSpan | null } {
    if (sp.axis === 0) {
      const q = this.railStep(sp.i, sp.j, -1);
      return { inbound: q ? this.span(sp.i - q, sp.j) : null, outbound: this.span(sp.i1, sp.j1) };
    }
    return { inbound: this.spanNS(sp.i, sp.j - 1), outbound: this.spanNS(sp.i, sp.j + 1) };
  }

  /** Spans whose bounding boxes overlap a region (east-west and north-south lines). */
  spansIn(x0: number, x1: number, z0: number, z1: number): AtomicSpan[] {
    const out: AtomicSpan[] = [];
    const i0 = Math.floor(x0 / CELL) - 1, i1 = Math.ceil(x1 / CELL) + 1;
    const j0 = Math.floor(z0 / CELL) - 1, j1 = Math.ceil(z1 / CELL) + 1;
    const ov = (d: AtomicSpan) => d.maxX >= x0 && d.minX <= x1 && d.maxZ >= z0 && d.minZ <= z1;
    const reach = this.layout === 'classic' ? 2 : RAIL_REACH;
    const lastRow = this.layout === 'classic' ? j1 + 1 : j1;
    for (let i = i0 - reach; i <= i1; i++) {
      for (let j = j0 - 1; j <= lastRow; j++) {
        const sp = this.span(i, j);
        if (sp && ov(sp)) out.push(sp);
        const ns = this.spanNS(i, j);
        if (ns && ov(ns)) out.push(ns);
      }
    }
    return out;
  }

  protected buildSpan(a: number, b: number): AtomicSpan | null {
    if (!this.monorailAt(a, b)) return null;
    const q = this.railStep(a, b, 1);
    if (!q) return null;
    return this.buildSpanGeometry(`mono:${a}:${b}`, 0, a, b, a + q, b);
  }

  protected buildSpanNS(a: number, b: number): AtomicSpan | null {
    if (!this.railNS(a, b)) return null;
    return this.buildSpanGeometry(`monoNS:${a}:${b}`, 1, a, b, a, b + 1);
  }

  /** Grid route of a monorail link between two guide points (null when unreachable). */
  private railRoute(p0: P2, p1: P2, dir0: P2, dir1: P2, level: number, ends: AtomicNode[], salt: number): P2[] | null {
    const G = 12;
    const len = Math.hypot(p1.x - p0.x, p1.z - p0.z);
    const margin = 150 + len * 0.25;
    const minX = Math.min(p0.x, p1.x) - margin, minZ = Math.min(p0.z, p1.z) - margin;
    const nx = Math.ceil((Math.max(p0.x, p1.x) + margin - minX) / G) + 1;
    const nz = Math.ceil((Math.max(p0.z, p1.z) + margin - minZ) / G) + 1;
    const extra = new Float32Array(nx * nz);
    const others: AtomicNode[] = [];
    for (let i = Math.floor(minX / CELL) - 1; i <= Math.ceil((minX + nx * G) / CELL) + 1; i++) {
      for (let j = Math.floor(minZ / CELL) - 1; j <= Math.ceil((minZ + nz * G) / CELL) + 1; j++) {
        const o = this.node(i, j);
        if (o.kind === 'pass' || ends.some(e => e.i === o.i && e.j === o.j)) continue;
        others.push(o);
      }
    }
    for (let q = 0; q < nz; q++) {
      for (let p = 0; p < nx; p++) {
        const x = minX + p * G, z = minZ + q * G;
        const g = this.sampleGround(x, z);
        // The beam glides over meadows, valleys and lakes; climbing above the stations is costly.
        const over = g.h - level - 4;
        let e = over > 0 ? Math.min(40, (over / 7) ** 2 * 1.4) : 0;
        e += (pnoise(x, z, 128, salt & 1023, this.seed) - 0.5) * 0.3;
        e += spawnViewPenalty(x, z) * 0.6;
        for (const o of others) {
          const d2 = (x - o.x) ** 2 + (z - o.z) ** 2;
          const r = o.kind === 'town' ? o.R + o.ringHW + 30 : o.R + 22;
          if (d2 < r * r) e += o.kind === 'town' ? 40 : 5;
          if (o.hill && (x - o.hill.x) ** 2 + (z - o.hill.z) ** 2 < (o.hill.r + 14) ** 2) e += 40;
          if (o.park && parkSdf(o.park, x, z) < 12) e += 12;
        }
        for (const o of ends) if (o.hill && (x - o.hill.x) ** 2 + (z - o.hill.z) ** 2 < (o.hill.r + 14) ** 2) e += 40;
        extra[p + q * nx] = e;
      }
    }
    const cell = (pt: P2) => clamp(Math.round((pt.x - minX) / G), 0, nx - 1) + clamp(Math.round((pt.z - minZ) / G), 0, nz - 1) * nx;
    const path = headingSearch(nx, nz, G, minX, minZ, cell(p0), cell(p1), dir0, dir1,
      (u, v, L, turned) => L * (1 + Math.max(-0.5, extra[u] + extra[v]) * 0.5) + (turned ? 34 : 0));
    if (!path) return null;
    path[0] = { ...p0 };
    path[path.length - 1] = { ...p1 };
    return path;
  }

  private buildSpanGeometry(id: string, axis: 0 | 1, i0: number, j0: number, i1: number, j1: number): AtomicSpan | null {
    const n0 = this.node(i0, j0), n1 = this.node(i1, j1);
    const s0 = this.station(axis, i0, j0), s1 = this.station(axis, i1, j1);
    const L0 = Math.hypot(s1.x - s0.x, s1.z - s0.z);
    if (L0 < 150) return null;
    // Straight through the towns: from each station along the line until past the ring boulevard.
    // Where the stations are offset too far sideways for a 150 m curve between the town edges,
    // the straights shrink to the platforms and the line curves inside the towns instead.
    const fits = (e0: number, e1: number) => {
      const dx = (s1.x - s1.tx * (e1 + 16)) - (s0.x + s0.tx * (e0 + 16)), dz = (s1.z - s1.tz * (e1 + 16)) - (s0.z + s0.tz * (e0 + 16));
      const along = dx * s0.tx + dz * s0.tz, lat = Math.abs(dx * s0.tz - dz * s0.tx);
      const turn = Math.abs(centered(Math.atan2(s1.tz, s1.tx) - Math.atan2(s0.tz, s0.tx), Math.PI * 2));
      return along > 2 * Math.sqrt(Math.max(0, 150 * lat - lat * lat / 4)) + 150 * turn + 30;
    };
    let ex0 = Math.max(26, s0.exitF), ex1 = Math.max(26, s1.exitB);
    if (!fits(ex0, ex1)) { ex0 = 26; ex1 = 26; }
    const pad0 = { x: s0.x + s0.tx * ex0, z: s0.z + s0.tz * ex0 };
    const pad1 = { x: s1.x - s1.tx * ex1, z: s1.z - s1.tz * ex1 };
    const g0 = { x: s0.x + s0.tx * (ex0 + 16), z: s0.z + s0.tz * (ex0 + 16) };
    const g1 = { x: s1.x - s1.tx * (ex1 + 16), z: s1.z - s1.tz * (ex1 + 16) };
    const gap = Math.hypot(g1.x - g0.x, g1.z - g0.z);
    const ahead0 = (g1.x - g0.x) * s0.tx + (g1.z - g0.z) * s0.tz, ahead1 = (g1.x - g0.x) * s1.tx + (g1.z - g0.z) * s1.tz;
    let raw: P2[];
    if (gap > 140 && ahead0 > gap * 0.3 && ahead1 > gap * 0.3) {
      const level = Math.max(n0.H, n1.H);
      const salt = hashU(i0, j0, 840 + axis, this.seed) & 0xffff;
      const path = this.railRoute(g0, g1, { x: s0.tx, z: s0.tz }, { x: s1.tx, z: s1.tz }, level, [n0, n1], salt);
      if (!path) return null;
      const e0 = { pad: pad0, guide: g0, ux: s0.tx, uz: s0.tz }, e1 = { pad: pad1, guide: g1, ux: -s1.tx, uz: -s1.tz };
      const curve = smoothRoute(e0, e1, path, 10, 30, 1 / 150);
      raw = [{ x: s0.x, z: s0.z }, pad0, ...curve, pad1, { x: s1.x, z: s1.z }];
    } else {
      // Neighbouring towns close together: a cubic Bezier keeps both station tangents exact.
      const lead = Math.min(ex0 + 40, L0 * 0.35);
      const c1 = { x: s0.x + s0.tx * lead, z: s0.z + s0.tz * lead }, c2 = { x: s1.x - s1.tx * lead, z: s1.z - s1.tz * lead };
      raw = [];
      for (let q = 0; q <= 600; q++) {
        const t = q / 600, m = 1 - t;
        raw.push({
          x: m * m * m * s0.x + 3 * m * m * t * c1.x + 3 * m * t * t * c2.x + t * t * t * s1.x,
          z: m * m * m * s0.z + 3 * m * m * t * c1.z + 3 * m * t * t * c2.z + t * t * t * s1.z,
        });
      }
    }
    let pts = resample(raw, 1);
    // Round off any residual kink (a splice or a tight approach) outside the station platforms.
    pts = relaxKinks(pts, 24, 1 / 80);
    const n = pts.length;
    if (n < 40) return null;
    const L = pts[n - 1].s;
    // Reject detours and links that would have to climb over a massif (the line ends there).
    if (L > L0 * 2.4) return null;
    const H0 = s0.y, H1 = s1.y;
    const req = new Float32Array(n);
    let peak = -Infinity;
    for (let q = 0; q < n; q += 3) {
      const p = pts[q];
      let mx = -Infinity;
      for (const [ox, oz] of [[0, 0], [6, 0], [-6, 0], [0, 6], [0, -6]]) mx = Math.max(mx, this.terrain(p.x + ox, p.z + oz));
      peak = Math.max(peak, mx);
      req[q] = Math.max(mx, ATOMIC_WATER) + 17;
    }
    if (peak > Math.max(n0.H, n1.H) + 42) return null;
    for (let q = 0; q < n; q++) if (q % 3) req[q] = req[q - (q % 3)];
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of pts) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
    const ci0 = Math.floor(minX / CELL) - 1, ci1 = Math.ceil(maxX / CELL) + 1, cj0 = Math.floor(minZ / CELL) - 1, cj1 = Math.ceil(maxZ / CELL) + 1;
    // Clear every trunk road deck underneath by a full storey.
    for (let i = ci0; i <= ci1; i++) for (let j = cj0; j <= cj1; j++) for (const ax of [0, 1] as const) {
      const e = this.edge(ax, i, j);
      if (!e || e.maxX < minX || e.minX > maxX || e.maxZ < minZ || e.minZ > maxZ) continue;
      intersectPolylines(pts, e.pts, 2, (sa, _sb, _ka, kb) => {
        const need = e.pts[Math.min(e.pts.length - 1, kb)].h + 14;
        for (let q = Math.max(0, Math.floor(sa - 20)); q <= Math.min(n - 1, Math.ceil(sa + 20)); q++) req[q] = Math.max(req[q], need);
      });
    }
    // North-south lines fly cleanly over the east-west lines they cross.
    if (axis === 1) {
      for (let i = ci0 - RAIL_REACH; i <= ci1; i++) for (let j = cj0; j <= cj1; j++) {
        const ew = this.span(i, j);
        if (!ew || ew.maxX < minX || ew.minX > maxX || ew.maxZ < minZ || ew.minZ > maxZ) continue;
        intersectPolylines(pts, ew.pts, 2, (sa, _sb, _ka, kb) => {
          const need = ew.pts[Math.min(ew.pts.length - 1, kb)].h + 10;
          for (let q = Math.max(0, Math.floor(sa - 24)); q <= Math.min(n - 1, Math.ceil(sa + 24)); q++) req[q] = Math.max(req[q], need);
        });
      }
    }
    // Level through each station platform, then grade-limited (normally 3.5% down, 5.6% up) and
    // smoothed. Links between towns at very different levels get a steeper ramp (at most 5.8%);
    // links that would need more are not built.
    const flat = 32;
    const need = Math.abs(H1 - H0) / Math.max(1, L - 2 * flat) * 1.12;
    if (need > 0.058) return null;
    const Gd = Math.max(0.035, need), Gc = Math.min(0.058, Math.max(0.056, need * 1.05));
    const h = new Float32Array(n);
    for (let q = 0; q < n; q++) {
      const s = pts[q].s;
      if (s < flat) h[q] = H0;
      else if (s > L - flat) h[q] = H1;
      else {
        let mx = req[q];
        for (let r = Math.max(0, q - 40); r <= Math.min(n - 1, q + 40); r += 4) mx = Math.max(mx, req[r]);
        h[q] = Math.max(mx, lerp(H0, H1, verticalCurve((s - flat) / (L - 2 * flat), 0.3)));
      }
    }
    for (let pass = 0; pass < 3; pass++) {
      for (let q = 1; q < n; q++) if (pts[q].s > flat && pts[q].s < L - flat) h[q] = Math.max(h[q], h[q - 1] - Gd);
      for (let q = n - 2; q >= 0; q--) if (pts[q].s < L - flat && pts[q].s > flat) h[q] = Math.max(h[q], h[q + 1] - Gd);
      const sm = Float32Array.from(h);
      for (let q = 0; q < n; q++) {
        const s = pts[q].s;
        if (s < flat || s > L - flat) continue;
        let sum = 0, cnt = 0;
        for (let r = Math.max(0, q - 18); r <= Math.min(n - 1, q + 18); r++) { sum += h[r]; cnt++; }
        sm[q] = Math.max(sum / cnt, req[q]);
      }
      h.set(sm);
    }
    for (let q = 1; q < n; q++) if (pts[q].s > flat && pts[q].s < L - flat) h[q] = Math.min(h[q], h[q - 1] + Gc);
    for (let q = n - 2; q >= 0; q--) if (pts[q].s > flat && pts[q].s < L - flat) h[q] = Math.min(h[q], h[q + 1] + Gc);
    // Clearance raises are capped by what the platforms can reach at the climbing grade, so a bump
    // close to a station never leaves a step (the beam passes a little lower there instead).
    const reach = (s: number) => Math.min(H0 + Gc * (s - flat), H1 + Gc * (L - flat - s));
    for (let q = 0; q < n; q++) if (pts[q].s >= flat && pts[q].s <= L - flat) h[q] = Math.max(h[q], Math.min(req[q] - 3, reach(pts[q].s)));
    // Ease the clearance bumps out at the climbing grade (raising only).
    for (let q = 1; q < n; q++) if (pts[q].s > flat && pts[q].s < L - flat) h[q] = Math.max(h[q], h[q - 1] - Gc);
    for (let q = n - 2; q >= 0; q--) if (pts[q].s > flat && pts[q].s < L - flat) h[q] = Math.max(h[q], h[q + 1] - Gc);
    for (let q = 0; q < n; q++) pts[q].h = h[q];
    const { a: ca, b: cb } = this.canon(i0, j0);
    const color = axis === 0 ? RAIL_COLORS_EW[cb % RAIL_COLORS_EW.length] : RAIL_COLORS_NS[Math.floor(ahash(ca, 0, 804, this.seed) * RAIL_COLORS_NS.length)];
    return bbox<AtomicSpan>({
      id, axis, i: i0, j: j0, i1, j1, color, pts,
      stations: [
        { s: 0, x: s0.x, z: s0.z, y: H0, tx: s0.tx, tz: s0.tz, nodeKey: n0.key },
        { s: L, x: s1.x, z: s1.z, y: H1, tx: s1.tx, tz: s1.tz, nodeKey: n1.key },
      ],
      minX: 0, maxX: 0, minZ: 0, maxZ: 0,
    }, pts, 6);
  }

  // ---- region collection -------------------------------------------------------------

  collect(x0: number, x1: number, z0: number, z1: number) {
    const decks: AtomicDeck[] = [];
    const plans: AtomicNodePlan[] = [];
    const spans: AtomicSpan[] = [];
    const ov = (d: { minX: number; maxX: number; minZ: number; maxZ: number }) => d.maxX >= x0 && d.minX <= x1 && d.maxZ >= z0 && d.minZ <= z1;
    const i0 = Math.floor(x0 / CELL) - 1, i1 = Math.ceil(x1 / CELL) + 1;
    const j0 = Math.floor(z0 / CELL) - 1, j1 = Math.ceil(z1 / CELL) + 1;
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        for (const ax of [0, 1] as const) {
          const e = this.edge(ax, i, j);
          if (e && ov(e)) decks.push(e);
        }
        const n = this.node(i, j);
        if (n.kind === 'pass') continue;
        const lakeReach = n.lake ? Math.hypot(n.lake.x - n.x, n.lake.z - n.z) + n.lake.r + 24 : 0;
        const reach = Math.max(n.R + n.ringHW + 110, lakeReach);
        if (n.x + reach < x0 || n.x - reach > x1 || n.z + reach < z0 || n.z - reach > z1) continue;
        const plan = this.nodePlan(i, j);
        plans.push(plan);
        for (const d of plan.decks) if (ov(d)) decks.push(d);
      }
    }
    spans.push(...this.spansIn(x0, x1, z0, z1));
    return { decks, plans, spans };
  }
}

/** Heading-aware A* on a grid: state = cell * 16 + heading. Each step may turn by at most one heading
 * (22.5 deg on average), so routes leave and enter their end pads straight and bend with a gentle
 * radius by construction. Returns grid points from start to goal, or null when unreachable. */
function headingSearch(nx: number, nz: number, G: number, minX: number, minZ: number, start: number, goal: number,
  dir0: P2, dir1: P2, stepCost: (u: number, v: number, L: number, turned: boolean) => number): P2[] | null {
  const N = nx * nz;
  const gx = goal % nx, gz = Math.floor(goal / nx);
  const HD = 16;
  const DIRS: [number, number][] = [[1, 0], [2, 1], [1, 1], [1, 2], [0, 1], [-1, 2], [-1, 1], [-2, 1], [-1, 0], [-2, -1], [-1, -1], [-1, -2], [0, -1], [1, -2], [1, -1], [2, -1]];
  const headingOf = (dx: number, dz: number) => {
    let best = 0, bd = -Infinity;
    for (let h = 0; h < HD; h++) {
      const l = Math.hypot(DIRS[h][0], DIRS[h][1]);
      const d = (DIRS[h][0] * dx + DIRS[h][1] * dz) / l;
      if (d > bd) { bd = d; best = h; }
    }
    return best;
  };
  const S = N * HD;
  const dist = new Float64Array(S).fill(Infinity);
  const from = new Int32Array(S).fill(-1);
  const closed = new Uint8Array(S);
  // Binary heap of (f, state).
  const heapF: number[] = [], heapI: number[] = [];
  const push = (f: number, i: number) => {
    let c = heapF.length;
    heapF.push(f); heapI.push(i);
    while (c > 0) {
      const p = (c - 1) >> 1;
      if (heapF[p] < f || (heapF[p] === f && heapI[p] <= i)) break;
      heapF[c] = heapF[p]; heapI[c] = heapI[p];
      c = p;
    }
    heapF[c] = f; heapI[c] = i;
  };
  const pop = () => {
    const top = heapI[0];
    const lf = heapF.pop()!, li = heapI.pop()!;
    if (heapF.length) {
      let c = 0;
      const n = heapF.length;
      for (;;) {
        let m = c * 2 + 1;
        if (m >= n) break;
        if (m + 1 < n && (heapF[m + 1] < heapF[m] || (heapF[m + 1] === heapF[m] && heapI[m + 1] < heapI[m]))) m++;
        if (heapF[m] > lf || (heapF[m] === lf && heapI[m] > li)) break;
        heapF[c] = heapF[m]; heapI[c] = heapI[m];
        c = m;
      }
      heapF[c] = lf; heapI[c] = li;
    }
    return top;
  };
  const hEst = (i: number) => Math.hypot((i % nx) - gx, Math.floor(i / nx) - gz) * G * 0.8;
  const h0 = headingOf(dir0.x, dir0.z), h1 = headingOf(dir1.x, dir1.z);
  const s0 = start * HD + h0;
  dist[s0] = 0;
  push(hEst(start), s0);
  let goalState = -1;
  while (heapF.length) {
    const st = pop();
    if (closed[st]) continue;
    closed[st] = 1;
    const u = (st / HD) | 0, h = st % HD;
    if (u === goal) {
      const dh = Math.min(Math.abs(h - h1), HD - Math.abs(h - h1));
      if (dh <= 1) { goalState = st; break; }
    }
    const ux = u % nx, uz = (u / nx) | 0;
    for (let t = -1; t <= 1; t++) {
      const h2 = (h + t + HD) % HD;
      const [ddx, ddz] = DIRS[h2];
      const vx = ux + ddx, vz = uz + ddz;
      if (vx < 0 || vz < 0 || vx >= nx || vz >= nz) continue;
      const v = vx + vz * nx;
      const s2 = v * HD + h2;
      if (closed[s2]) continue;
      const nd = dist[st] + stepCost(u, v, Math.hypot(ddx, ddz) * G, t !== 0);
      if (nd < dist[s2]) {
        dist[s2] = nd;
        from[s2] = st;
        push(nd + hEst(v), s2);
      }
    }
  }
  if (goalState < 0) return null;
  const path: P2[] = [];
  let c = goalState;
  while (c >= 0) {
    const u = (c / HD) | 0;
    path.push({ x: minX + (u % nx) * G, z: minZ + ((u / nx) | 0) * G });
    if (c === s0) break;
    c = from[c];
  }
  path.reverse();
  return path;
}

interface RouteEnd { pad: P2; guide: P2; ux: number; uz: number }

/** Turns a grid route between two end guides into a curvature-bounded centreline (guide to guide):
 * Douglas-Peucker, Taubin smoothing with fixed pads, then two pure-pursuit traces (one from each
 * end, minimum turning radius 1 / kMax) spliced where they agree in position and heading. */
function smoothRoute(e0: RouteEnd, e1: RouteEnd, path: P2[], tol: number, ctrlStep: number, kMax: number): P2[] {
  // Grid snapping near the guides causes lateral jogs: let the spline span the first metres.
  const trimmed = path.filter((pt, q) => q === 0 || q === path.length - 1
    || (Math.hypot(pt.x - path[0].x, pt.z - path[0].z) > 34 && Math.hypot(pt.x - path[path.length - 1].x, pt.z - path[path.length - 1].z) > 34));
  const simplified = douglasPeucker(trimmed.length >= 2 ? trimmed : path, tol);
  let ctrl: P2[] = [];
  for (let q = 0; q + 1 < simplified.length; q++) {
    const p = simplified[q], r = simplified[q + 1];
    const L = Math.hypot(r.x - p.x, r.z - p.z);
    const steps = Math.max(1, Math.round(L / ctrlStep));
    for (let t = 0; t < steps; t++) ctrl.push({ x: lerp(p.x, r.x, t / steps), z: lerp(p.z, r.z, t / steps) });
  }
  ctrl.push(simplified[simplified.length - 1]);
  // Taubin (lambda/mu) smoothing rounds corners without shrinking curves into lakes.
  // The pads and guides are fixed so the route leaves each end along its pad.
  ctrl = [e0.pad, ...ctrl, e1.pad];
  const fixedN = 2;
  for (let it = 0; it < 40; it++) {
    const f = it % 2 === 0 ? 0.5 : -0.53;
    const next = ctrl.map(p => ({ ...p }));
    for (let q = fixedN; q + fixedN < ctrl.length; q++) {
      next[q].x = ctrl[q].x + f * ((ctrl[q - 1].x + ctrl[q + 1].x) * 0.5 - ctrl[q].x);
      next[q].z = ctrl[q].z + f * ((ctrl[q - 1].z + ctrl[q + 1].z) * 0.5 - ctrl[q].z);
    }
    ctrl = next;
  }
  // Curvature-bounded geometry: trace a vehicle with a minimum turning radius from each end
  // along the smoothed route (pure pursuit), then splice the two traces where they meet.
  const poly = resample(ctrl, 2).map(p => ({ x: p.x, z: p.z }));
  const fwd = pursue(e0.guide, Math.atan2(e0.uz, e0.ux), poly, kMax);
  const fpts = fwd.map(e => e.p);
  const bwd = pursue(e1.guide, Math.atan2(e1.uz, e1.ux), [...fpts].reverse(), kMax);
  let bestM = -1, bestI = -1, bestScore = Infinity;
  // Splice in the middle half, away from both ends, so each end keeps its exact exit.
  for (let m = Math.max(12, Math.floor(bwd.length * 0.3)); m < Math.min(bwd.length - 2, Math.ceil(bwd.length * 0.7)); m++) {
    const q = bwd[m].p;
    let bi = -1, bd = Infinity;
    const lo = Math.max(10, fpts.length - m - 80), hi = Math.min(fpts.length - 2, fpts.length - m + 80);
    for (let f = lo; f <= hi; f++) { const d = (fpts[f].x - q.x) ** 2 + (fpts[f].z - q.z) ** 2; if (d < bd) { bd = d; bi = f; } }
    if (bi < 0) continue;
    const qp = bwd[m + 2].p, fp = fpts[Math.max(0, bi - 2)];
    const hb = Math.atan2(q.z - qp.z, q.x - qp.x), hf = Math.atan2(fpts[bi].z - fp.z, fpts[bi].x - fp.x);
    const score = Math.sqrt(bd) + 12 * Math.abs(centered(hb - hf, Math.PI * 2));
    if (score < bestScore) { bestScore = score; bestM = m; bestI = bi; }
  }
  if (bestM < 0) return fpts;
  const curve = fpts.slice(0, bestI).concat(bwd.slice(0, bestM + 1).map(e => e.p).reverse());
  // Ease any residual offset around the splice (wider for larger mismatches).
  const j = bestI;
  const win = Math.round(clamp(24 + bestScore * 10, 24, 80));
  for (let it = 0; it < 30 + win; it++) {
    for (let q = Math.max(1, j - win); q < Math.min(curve.length - 1, j + win); q++) {
      curve[q] = { x: (curve[q - 1].x + curve[q + 1].x) * 0.5 * 0.6 + curve[q].x * 0.4, z: (curve[q - 1].z + curve[q + 1].z) * 0.5 * 0.6 + curve[q].z * 0.4 };
    }
  }
  return curve;
}

/** Pieces of a perimeter block left standing either side of a monorail corridor (`blocked`). */
function splitAroundRail(o: AtomicBuilding, blocked: (x: number, z: number, pad: number) => boolean): AtomicBuilding[] {
  if (o.kind !== BUILD.STALIN && o.kind !== BUILD.CIVIC && o.kind !== BUILD.SLAB) return [];
  const out: AtomicBuilding[] = [];
  if (o.shape === 'arc') {
    const rm = (o.r0 + o.r1) / 2;
    const n = Math.max(2, Math.ceil((o.a1 - o.a0) * rm));
    const ok: boolean[] = [];
    for (let t = 0; t <= n; t++) {
      const ang = o.a0 + (o.a1 - o.a0) * t / n;
      ok.push(![o.r0, rm, o.r1].some(r => blocked(o.x + Math.cos(ang) * r, o.z + Math.sin(ang) * r, 1.5)));
    }
    let t = 0;
    while (t <= n) {
      if (!ok[t]) { t++; continue; }
      let e = t;
      while (e + 1 <= n && ok[e + 1]) e++;
      const b0 = o.a0 + (o.a1 - o.a0) * t / n, b1 = o.a0 + (o.a1 - o.a0) * e / n;
      if ((b1 - b0) * rm >= 16) {
        const piece: AtomicBuilding = { ...o, id: `${o.id}:${out.length}`, a0: b0, a1: b1, face: (b0 + b1) / 2 };
        const corners: P2[] = [];
        for (let q = 0; q <= 8; q++) {
          const aa = b0 + (b1 - b0) * q / 8;
          corners.push({ x: o.x + Math.cos(aa) * o.r0, z: o.z + Math.sin(aa) * o.r0 });
          corners.push({ x: o.x + Math.cos(aa) * o.r1, z: o.z + Math.sin(aa) * o.r1 });
        }
        out.push(bbox(piece, corners, 2));
      }
      t = e + 1;
    }
    return out;
  }
  if (o.shape !== 'rect') return [];
  const alongX = o.hx >= o.hz;
  const x0 = Math.round(o.x - o.hx), x1 = Math.round(o.x + o.hx), z0 = Math.round(o.z - o.hz), z1 = Math.round(o.z + o.hz);
  const a0 = alongX ? x0 : z0, a1 = alongX ? x1 : z1, c0 = alongX ? z0 : x0, c1 = alongX ? z1 : x1;
  const ok: boolean[] = [];
  for (let s = a0; s <= a1; s++) ok.push(![c0, (c0 + c1) / 2, c1].some(cv => blocked(alongX ? s : cv, alongX ? cv : s, 1.5)));
  let t = 0;
  while (t < ok.length) {
    if (!ok[t]) { t++; continue; }
    let e = t;
    while (e + 1 < ok.length && ok[e + 1]) e++;
    const s0 = a0 + t, s1 = a0 + e;
    if (s1 - s0 >= 12) {
      const nx0 = alongX ? s0 : x0, nx1 = alongX ? s1 : x1, nz0 = alongX ? z0 : s0, nz1 = alongX ? z1 : s1;
      const hx = (nx1 - nx0) / 2, hz = (nz1 - nz0) / 2, x = (nx0 + nx1) / 2, z = (nz0 + nz1) / 2;
      out.push({ ...o, id: `${o.id}:${out.length}`, x, z, hx, hz, r: Math.hypot(hx, hz), minX: x - hx - 1, maxX: x + hx + 1, minZ: z - hz - 1, maxZ: z + hz + 1 });
    }
    t = e + 1;
  }
  return out;
}

/** Relaxes any vertex turning faster than kMax per metre (the first and last `keep` samples stay
 * fixed) by local Laplacian smoothing, then resamples at 1 m. */
function relaxKinks(pts: AtomicPoint[], keep: number, kMax: number): AtomicPoint[] {
  const n = pts.length;
  if (n < 2 * keep + 8) return pts;
  const xs = Float64Array.from(pts, p => p.x), zs = Float64Array.from(pts, p => p.z);
  let changed = false;
  for (let pass = 0; pass < 800; pass++) {
    let bad = false;
    for (let k = keep; k < n - keep; k++) {
      const ax = xs[k] - xs[k - 1], az = zs[k] - zs[k - 1], bx = xs[k + 1] - xs[k], bz = zs[k + 1] - zs[k];
      const d = Math.abs(centered(Math.atan2(bz, bx) - Math.atan2(az, ax), Math.PI * 2));
      if (d <= kMax * (Math.hypot(ax, az) + Math.hypot(bx, bz)) * 0.5 * 1.05) continue;
      bad = true;
      for (let q = Math.max(keep + 1, k - 4); q <= Math.min(n - keep - 2, k + 4); q++) {
        xs[q] += 0.5 * ((xs[q - 1] + xs[q + 1]) * 0.5 - xs[q]);
        zs[q] += 0.5 * ((zs[q - 1] + zs[q + 1]) * 0.5 - zs[q]);
      }
    }
    if (!bad) break;
    changed = true;
  }
  if (!changed) return pts;
  return resample(Array.from(xs, (x, i) => ({ x, z: zs[i] })), 1);
}

/** Pure pursuit with a curvature bound: returns 1 m samples from `start` following `poly`. */
function pursue(start: P2, heading: number, poly: P2[], kMax: number): { p: P2; s: number }[] {
  const out: { p: P2; s: number }[] = [];
  const cum = [0];
  for (let i = 1; i < poly.length; i++) cum.push(cum[i - 1] + Math.hypot(poly[i].x - poly[i - 1].x, poly[i].z - poly[i - 1].z));
  const total = cum[cum.length - 1];
  let x = start.x, z = start.z, h = heading, idx = 0;
  const look = 34;
  for (let step = 0; step < total * 1.6 + 50; step++) {
    // Closest polyline vertex ahead of the current index.
    let best = Infinity;
    for (let q = idx; q < Math.min(poly.length, idx + 40); q++) {
      const d = (poly[q].x - x) ** 2 + (poly[q].z - z) ** 2;
      if (d < best) { best = d; idx = q; }
    }
    out.push({ p: { x, z }, s: cum[idx] });
    if (cum[idx] >= total - 1) break;
    let t = idx;
    while (t < poly.length - 1 && cum[t] - cum[idx] < look) t++;
    const want = Math.atan2(poly[t].z - z, poly[t].x - x);
    let dh = want - h;
    dh -= Math.round(dh / (Math.PI * 2)) * Math.PI * 2;
    h += clamp(dh, -kMax, kMax);
    x += Math.cos(h);
    z += Math.sin(h);
  }
  return out;
}

/** Joins forward and backward traces, cross-fading around the middle of the route. */
function blendTraces(fwd: { p: P2; s: number }[], bwd: { p: P2; s: number }[], poly: P2[]): P2[] {
  let total = 0;
  for (let i = 1; i < poly.length; i++) total += Math.hypot(poly[i].x - poly[i - 1].x, poly[i].z - poly[i - 1].z);
  const mid = total / 2, win = Math.min(90, total * 0.4);
  // Sample both traces as functions of route arc length (from the start).
  const at = (tr: { p: P2; s: number }[], s: number, rev: boolean) => {
    let best = tr[0].p, bd = Infinity;
    for (const e of tr) { const es = rev ? total - e.s : e.s; const d = Math.abs(es - s); if (d < bd) { bd = d; best = e.p; } }
    return best;
  };
  const out: P2[] = [];
  for (const e of fwd) { if (e.s >= mid - win / 2) break; out.push(e.p); }
  for (let s = mid - win / 2; s <= mid + win / 2; s += 1) {
    const w = smooth((s - (mid - win / 2)) / win);
    const a = at(fwd, s, false), b = at(bwd, s, true);
    out.push({ x: lerp(a.x, b.x, w), z: lerp(a.z, b.z, w) });
  }
  const tail: P2[] = [];
  for (const e of bwd) { if (total - e.s <= mid + win / 2) break; tail.push(e.p); }
  // Drop duplicates and back-steps at the seams between the traces.
  const all = out.concat(tail.reverse());
  const clean: P2[] = [all[0]];
  for (let i = 1; i < all.length; i++) {
    const p = all[i], q = clean[clean.length - 1];
    const dx = p.x - q.x, dz = p.z - q.z;
    if (dx * dx + dz * dz < 0.36) continue;
    if (clean.length >= 2) {
      const r = clean[clean.length - 2];
      if ((q.x - r.x) * dx + (q.z - r.z) * dz <= 0) continue;
    }
    clean.push(p);
  }
  return clean;
}

function douglasPeucker(pts: P2[], tol: number): P2[] {
  if (pts.length <= 2) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const A = pts[a], B = pts[b];
    const dx = B.x - A.x, dz = B.z - A.z, L = Math.hypot(dx, dz) || 1;
    let best = -1, bi = -1;
    for (let k = a + 1; k < b; k++) {
      const d = Math.abs((pts[k].x - A.x) * dz - (pts[k].z - A.z) * dx) / L;
      if (d > best) { best = d; bi = k; }
    }
    if (best > tol) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  return pts.filter((_, k) => keep[k]);
}

/** Persisted v16 worlds use the original station selection, cubic viaducts
 * and line termini. Keep their plan caches separate from the transit network. */
class AtomicWorldV16 extends AtomicWorld {
  override readonly layout = 'classic';

  override spanNeighbours(sp: AtomicSpan) {
    if (sp.axis === 1) return { inbound: this.spanNS(sp.i, sp.j - 1), outbound: this.spanNS(sp.i, sp.j + 1) };
    const inbound = [this.span(sp.i - 1, sp.j), this.span(sp.i - 2, sp.j)]
      .find(o => o && o.stations[o.stations.length - 1].nodeKey === sp.stations[0].nodeKey) ?? null;
    return { inbound, outbound: this.span(sp.i1, sp.j1) };
  }

  /** Whether town (i, j) already has an east-west monorail station. */
  override hasEWSpan(i: number, j: number): boolean {
    const key = this.node(i, j).key;
    for (const sp of [this.span(i, j), this.span(i - 1, j), this.span(i - 2, j)]) {
      if (sp && sp.stations.some(st => st.nodeKey === key)) return true;
    }
    return false;
  }

  /** Station point of a town on its east-west monorail: halfway between plaza and ring, off-centre. */
  private stationOf(n: AtomicNode) {
    const side = (n.salt & 1) ? 1 : -1;
    const ox = -n.tangent.z * side, oz = n.tangent.x * side;
    const off = n.layout === 'grid' ? n.gridStep : n.plazaR + (n.R - n.plazaR) * 0.42;
    return { x: n.x + ox * off, z: n.z + oz * off, tx: n.tangent.x, tz: n.tangent.z };
  }

  /** Station point of a town on a north-south valley monorail. */
  private stationOfNS(n: AtomicNode) {
    const prev = this.site(n.i, n.j - 1), next = this.site(n.i, n.j + 1);
    const dx = next.x - prev.x, dz = next.z - prev.z;
    const tl = Math.hypot(dx, dz) || 1;
    const tx = dx / tl, tz = dz / tl;
    // Normal pointing eastwards when travelling south (+z).
    const ex = tz, ez = -tx;
    const off = n.layout === 'grid' ? n.gridStep : n.plazaR + (n.R - n.plazaR) * 0.48;
    const spawn = n.key === '0:0';
    let side = spawn ? 1 : ((n.salt & 1) ? 1 : -1);
    if (n.hill && Math.hypot(n.x + ex * side * off - n.hill.x, n.z + ez * side * off - n.hill.z) < n.hill.r + 22) side = -side;
    return { x: n.x + ex * side * off, z: n.z + ez * side * off, tx, tz };
  }

  /** Distance from a point to the town's monorail through-line (Infinity without a line). */
  override monorailLineDist(n: AtomicNode, x: number, z: number): number {
    if (!this.monorailAt(n.i, n.j)) return Infinity;
    if (this.hasEWSpan(n.i, n.j)) {
      const st = this.stationOf(n);
      return Math.abs(-(x - st.x) * st.tz + (z - st.z) * st.tx);
    }
    if (this.spanNS(n.i, n.j) || this.spanNS(n.i, n.j - 1)) {
      const st = this.stationOfNS(n);
      return Math.abs(-(x - st.x) * st.tz + (z - st.z) * st.tx);
    }
    return Infinity;
  }

  override monorailAt(i: number, j: number): boolean {
    const n = this.node(i, j);
    if (n.kind !== 'town') return false;
    const { a, b } = this.canon(i, j);
    return (a === 0 && b === 0) || ahash(a, b, 801, this.seed) < 0.82;
  }

  protected override buildSpan(a: number, b: number): AtomicSpan | null {
    if (!this.monorailAt(a, b)) return null;
    let next = -1;
    for (let q = 1; q <= 2; q++) if (this.monorailAt(a + q, b)) { next = a + q; break; }
    if (next < 0) return null;
    // Lines end now and then (terminus towns), so the network forms separate lines rather than one
    // endless ring, and isolated towns can join a north-south valley line instead.
    const { a: ca, b: cb } = this.canon(a, b);
    if (!(ca === 0 && cb === 0) && !(mod(next, NI) === 0 && cb === 0) && ahash(ca, cb, 802, this.seed) < 0.26) return null;
    const n0 = this.node(a, b), n1 = this.node(next, b);
    const s0 = this.stationOf(n0), s1 = this.stationOf(n1);
    return this.buildClassicSpanGeometry(`mono:${a}:${b}`, n0, n1, s0, s1, Math.min(a, next) - 1, Math.max(a, next) + 1, b - 1, b + 1, false);
  }

  protected override buildSpanNS(a: number, b: number): AtomicSpan | null {
    if (!this.monorailAt(a, b) || !this.monorailAt(a, b + 1)) return null;
    if (this.hasEWSpan(a, b) || this.hasEWSpan(a, b + 1)) return null;
    const n0 = this.node(a, b), n1 = this.node(a, b + 1);
    const s0 = this.stationOfNS(n0), s1 = this.stationOfNS(n1);
    return this.buildClassicSpanGeometry(`monoNS:${a}:${b}`, n0, n1, s0, s1, a - 1, a + 1, b - 1, b + 2, true);
  }

  private buildClassicSpanGeometry(
    id: string, n0: AtomicNode, n1: AtomicNode,
    s0: { x: number; z: number; tx: number; tz: number }, s1: { x: number; z: number; tx: number; tz: number },
    i0: number, i1: number, j0: number, j1: number, clearEWSpans: boolean,
  ): AtomicSpan | null {
    const L0 = Math.hypot(s1.x - s0.x, s1.z - s0.z);
    // Skip high massifs: the line is meant to glide over meadows and lakes.
    let maxT = -Infinity;
    for (let t = 0; t <= 1; t += 0.02) maxT = Math.max(maxT, this.terrain(lerp(s0.x, s1.x, t), lerp(s0.z, s1.z, t)));
    if (maxT > Math.max(n0.H, n1.H) + 34) return null;
    const lead = Math.min(70, L0 * 0.28);
    const ctrl: P2[] = [
      { x: s0.x, z: s0.z },
      { x: s0.x + s0.tx * lead, z: s0.z + s0.tz * lead },
      { x: s1.x - s1.tx * lead, z: s1.z - s1.tz * lead },
      { x: s1.x, z: s1.z },
    ];
    if (L0 < 150) return null;
    const raw: P2[] = [];
    // Cubic Bezier keeps both station tangents exact.
    for (let q = 0; q <= 600; q++) {
      const t = q / 600, m = 1 - t;
      raw.push({
        x: m * m * m * ctrl[0].x + 3 * m * m * t * ctrl[1].x + 3 * m * t * t * ctrl[2].x + t * t * t * ctrl[3].x,
        z: m * m * m * ctrl[0].z + 3 * m * m * t * ctrl[1].z + 3 * m * t * t * ctrl[2].z + t * t * t * ctrl[3].z,
      });
    }
    const pts = resample(raw, 1);
    const n = pts.length;
    const L = pts[n - 1].s;
    const H0 = n0.H + 27, H1 = n1.H + 27;
    const req = new Float32Array(n);
    for (let q = 0; q < n; q += 3) {
      const p = pts[q];
      let mx = -Infinity;
      for (const [ox, oz] of [[0, 0], [6, 0], [-6, 0], [0, 6], [0, -6]]) mx = Math.max(mx, this.terrain(p.x + ox, p.z + oz));
      req[q] = Math.max(mx, ATOMIC_WATER) + 17;
    }
    for (let q = 0; q < n; q++) if (q % 3) req[q] = req[q - (q % 3)];
    // Clear every trunk road deck underneath by a full storey.
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) for (const ax of [0, 1] as const) {
      const e = this.edge(ax, i, j);
      if (!e) continue;
      intersectPolylines(pts, e.pts, 2, (sa, _sb, _ka, kb) => {
        const need = e.pts[Math.min(e.pts.length - 1, kb)].h + 14;
        for (let q = Math.max(0, Math.floor(sa - 20)); q <= Math.min(n - 1, Math.ceil(sa + 20)); q++) req[q] = Math.max(req[q], need);
      });
    }
    // Fly cleanly over any crossing east-west monorail span.
    if (clearEWSpans) {
      for (let i = i0 - 1; i <= i1; i++) for (let j = j0; j <= j1; j++) {
        const ew = this.span(i, j);
        if (!ew) continue;
        intersectPolylines(pts, ew.pts, 2, (sa, _sb, _ka, kb) => {
          const need = ew.pts[Math.min(ew.pts.length - 1, kb)].h + 10;
          for (let q = Math.max(0, Math.floor(sa - 24)); q <= Math.min(n - 1, Math.ceil(sa + 24)); q++) req[q] = Math.max(req[q], need);
        });
      }
    }
    const G = 0.035;
    const h = new Float32Array(n);
    const flat = 40;
    for (let q = 0; q < n; q++) {
      const s = pts[q].s;
      if (s < flat) h[q] = H0;
      else if (s > L - flat) h[q] = H1;
      else {
        let mx = req[q];
        for (let r = Math.max(0, q - 40); r <= Math.min(n - 1, q + 40); r += 4) mx = Math.max(mx, req[r]);
        h[q] = Math.max(mx, lerp(H0, H1, verticalCurve((s - flat) / (L - 2 * flat), 0.3)));
      }
    }
    for (let pass = 0; pass < 3; pass++) {
      for (let q = 1; q < n; q++) if (pts[q].s > flat) h[q] = Math.max(h[q], h[q - 1] - G);
      for (let q = n - 2; q >= 0; q--) if (pts[q].s < L - flat) h[q] = Math.max(h[q], h[q + 1] - G);
      const sm = Float32Array.from(h);
      for (let q = 0; q < n; q++) {
        const s = pts[q].s;
        if (s < flat || s > L - flat) continue;
        let sum = 0, cnt = 0;
        for (let r = Math.max(0, q - 18); r <= Math.min(n - 1, q + 18); r++) { sum += h[r]; cnt++; }
        sm[q] = Math.max(sum / cnt, req[q]);
      }
      h.set(sm);
    }
    // Climbing is bounded too (a stiff ramp up to the station would look wrong).
    for (let q = 1; q < n; q++) h[q] = Math.min(h[q], h[q - 1] + G * 1.6);
    for (let q = n - 2; q >= 0; q--) h[q] = Math.min(h[q], h[q + 1] + G * 1.6);
    for (let q = 0; q < n; q++) h[q] = Math.max(h[q], req[q] - 3);
    for (let q = 0; q < n; q++) pts[q].h = h[q];
    return bbox<AtomicSpan>({
      id, pts, axis: clearEWSpans ? 1 : 0, color: 0xc0282a,
      i: n0.i, j: n0.j, i1: n1.i, j1: n1.j,
      stations: [
        { s: 0, x: s0.x, z: s0.z, y: H0, tx: s0.tx, tz: s0.tz, nodeKey: n0.key },
        { s: L, x: s1.x, z: s1.z, y: H1, tx: s1.tx, tz: s1.tz, nodeKey: n1.key },
      ],
      minX: 0, maxX: 0, minZ: 0, maxZ: 0,
    }, pts, 6);
  }

  // ---- region collection -------------------------------------------------------------
}

const worldCache = new Map<AtomicLayout, AtomicWorld>();

export function getAtomicWorld(seed: number, layout: AtomicLayout = 'transit'): AtomicWorld {
  let world = worldCache.get(layout);
  if (!world || world.seed !== (Math.floor(seed) | 0)) {
    world = layout === 'classic' ? new AtomicWorldV16(seed) : new AtomicWorld(seed);
    worldCache.set(layout, world);
  }
  return world;
}

export function atomicTerrainHeight(x: number, z: number, seed: number): number {
  return getAtomicWorld(seed).terrain(x, z);
}

export function planAtomicRoads(seed: number, x0: number, x1: number, z0: number, z1: number) {
  return getAtomicWorld(seed).collect(x0, x1, z0, z1);
}
