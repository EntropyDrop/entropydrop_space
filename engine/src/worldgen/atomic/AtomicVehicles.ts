/** Atomic - static vehicles, trains and aircraft (terrain voxels, not entities).
 *
 * Everything here is a pure function of world-addressed plan data, so every tile redraws the
 * same objects voxel-for-voxel (tile seams and the torus wrap included):
 *   - road traffic and kerbside parking: hash sequences per (deck id, lane) along arc length,
 *     wheels seated on the 1/8 m asphalt surface, bodies yawed along the lane chord and pitched
 *     with the grade, never inside junction boxes;
 *   - monorail: a slim white box beam on Y-pylons, stations, and streamlined trains that follow
 *     the beam (dwell trains at stations, trains out on the line);
 *   - aircraft: silver and white zeppelins high above towns, small white drones over streets;
 *   - boats: lake steamers and motor launches on town lakes.
 * Models are voxelised once into 0.125 m templates (outer shell only) and stamped with
 * nearest-neighbour inverse mapping, so drawing a model costs O(footprint) per tile.
 */

import {
  ATOMIC_D, ATOMIC_W, ATOMIC_WATER, MODE_TUNNEL, ahash, clamp, lerp, mod, smooth,
  type AtomicDeck, type AtomicDeckKind, type AtomicNode, type AtomicNodePlan, type AtomicSpan, type AtomicWorld,
} from './AtomicPlan.ts';
import { AC, M, sdBox, sdCapsule, sdCylY, smin, type AtomicCanvas } from './AtomicCanvas.ts';
import { metalVoxelMaterialId } from '../../voxel/VoxelMaterials.ts';

const TAU = Math.PI * 2;
const CELL = 512;
const NI = ATOMIC_W / CELL, NJ = ATOMIC_D / CELL;

/** Mask bits of the raster's plan mask (see AtomicRaster step 1). */
export interface VehicleMaskBits { road: number; buffer: number; build: number; plaza: number; rail: number }

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type Kind = 'normal' | 'translucent' | 'emissive' | 'metal';

/** Packs a micro-voxel value exactly like AtomicCanvas.pack (module level, canvas independent). */
export function pk(color: number, kind: Kind = 'normal', level = 0): number {
  const mid = kind === 'normal' ? 0
    : kind === 'metal' ? metalVoxelMaterialId(level)
    : kind === 'translucent' ? clamp(Math.round(level), 1, 100) + 1 : clamp(Math.round(level), 1, 100) + 101;
  return (((color & 0xffffff) << 8) | ((mid + 1) & 0xff)) >>> 0;
}

export function strHash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h | 0;
}

/** Inset of a rounded end of radius r at distance d from the end (0 beyond r). */
const roundIn = (d: number, r: number) => (r <= 0 || d >= r ? 0 : r - Math.sqrt(Math.max(0, r * r - (r - d) * (r - d))));

/** Rounded convex intersection from face distances (all > 0 inside): edges rounded by radius r. */
function roundedInside(r: number, a: number, b: number, c = 1e9, d = 1e9): boolean {
  if (a <= 0 || b <= 0 || c <= 0 || d <= 0) return false;
  const qa = Math.max(0, r - a), qb = Math.max(0, r - b), qc = Math.max(0, r - c), qd = Math.max(0, r - d);
  return qa * qa + qb * qb + qc * qc + qd * qd < r * r;
}

export type MicroPut = (ix: number, iy: number, iz: number, val: number) => void;

/** Fast micro writer (brick cache); skips cells that are already full 1 m voxels. */
export function microWriter(c: AtomicCanvas): MicroPut {
  const { mBricks, cells, width, layer } = c;
  const mw = c.width * 8, md = c.depth * 8, mh = c.ceiling * 8;
  let lastKey = -1;
  let last: Uint32Array | null = null;
  return (ix, iy, iz, val) => {
    if (ix < 0 || iz < 0 || iy < 0 || ix >= mw || iz >= md || iy >= mh) return;
    const key = (ix >> 3) + (iz >> 3) * width + (iy >> 3) * layer;
    if (key !== lastKey) {
      lastKey = key;
      if (cells[key]) last = null;
      else {
        last = mBricks.get(key) ?? null;
        if (!last) { last = new Uint32Array(512); mBricks.set(key, last); }
      }
    }
    if (last) last[((iy & 7) << 6) | ((iz & 7) << 3) | (ix & 7)] = val;
  };
}

// ---------------------------------------------------------------------------
// Material slots and palettes
// ---------------------------------------------------------------------------

export const SL = {
  PAINT: 1, PAINT2: 2, PAINT3: 3, CHROME: 4, GLASS: 5, TYRE: 6, HUB: 7, WALL: 8, HEAD: 9, TAIL: 10,
  INTERIOR: 11, GRILLE: 12, UNDER: 13, ACCENT: 14, PLATE: 15, WOOD: 16, WOOD2: 17, TARP: 18, TANK: 19,
  POLE: 20, TRIM: 21, AMBER: 22, ROOF: 23, STRIPE: 24, CHECK: 25, SIGN: 26, LAMP: 27, DARK: 28,
  LIGHT: 29, RED: 30, WHITE: 31, PROP: 32, GLOW: 33, DECK: 34, GOLD: 35, METAL: 36, FLAG: 37, BLUE: 38,
} as const;

/** Slots that let the model's inner layer show through (glass, spinning rotors). */
const SEE_THROUGH = new Uint8Array(64);
SEE_THROUGH[SL.GLASS] = 1;
SEE_THROUGH[SL.PROP] = 1;

const BASE_PAL: [number, number][] = [
  [SL.CHROME, pk(0xe6ecf2, 'metal', 90)], [SL.GLASS, pk(0x4f6f84, 'translucent', 46)],
  [SL.TYRE, pk(0x1f2023)], [SL.HUB, pk(0xd8dee5, 'metal', 80)], [SL.WALL, pk(0xefebe2)],
  [SL.HEAD, pk(0xfff4da, 'emissive', 28)], [SL.TAIL, pk(0xc9252b, 'emissive', 30)],
  [SL.INTERIOR, pk(0x2e2a28)], [SL.GRILLE, pk(0x23252a)], [SL.UNDER, pk(0x2a2d31)],
  [SL.ACCENT, pk(AC.crimson)], [SL.PLATE, pk(0x26282c)], [SL.WOOD, pk(0xa07b52)], [SL.WOOD2, pk(0x7c5c3d)],
  [SL.TARP, pk(0x5f6b49)], [SL.TANK, pk(0xd4dae0, 'metal', 70)], [SL.POLE, pk(0x30343a)],
  [SL.TRIM, pk(0x36393e)], [SL.AMBER, pk(0xf3a63c, 'emissive', 24)], [SL.ROOF, pk(0xdcdedb)],
  [SL.STRIPE, pk(AC.crimson)], [SL.SIGN, pk(0xffe4a6, 'emissive', 26)], [SL.LAMP, pk(0x2e2a28)],
  [SL.DARK, pk(0x1d2024)], [SL.LIGHT, pk(0xc9ced3)], [SL.RED, pk(AC.crimson)], [SL.WHITE, pk(0xf4f5f2)],
  [SL.PROP, pk(0x9aa3ab, 'translucent', 72)], [SL.GLOW, pk(0x9fe8ff, 'emissive', 55)], [SL.DECK, pk(0xb08657)],
  [SL.GOLD, pk(AC.gold, 'metal', 90)], [SL.METAL, pk(0xb9c3cd, 'metal', 70)], [SL.FLAG, pk(AC.crimson)],
  [SL.BLUE, pk(0x2f5f9e)],
];

export function palette(over: [number, number][]): Uint32Array {
  const p = new Uint32Array(64);
  for (const [s, v] of BASE_PAL) p[s] = v;
  for (const [s, v] of over) p[s] = v;
  return p;
}

// ---------------------------------------------------------------------------
// Voxel model templates
// ---------------------------------------------------------------------------

export type SlotFn = (u: number, v: number, w: number) => number;

/** A model voxelised at 0.125 m in its local frame (u forward, v right, w up). */
export interface VoxModel {
  nu: number; nv: number; nw: number;
  u0: number; v0: number; w0: number;
  /** Slot per voxel (index iu + nu * (iv + nv * iw)), used for coarse sampling. */
  grid: Uint8Array;
  /** Shell voxels per (iu, iv) column: colData[colStart[col] .. colStart[col + 1]) = (iw << 6) | slot. */
  colStart: Int32Array;
  colData: Uint16Array;
}

const snap8 = (x: number, up: boolean) => (up ? Math.ceil(x * 8 - 1e-6) : Math.floor(x * 8 + 1e-6)) / 8;

export function buildModel(u0: number, u1: number, v0: number, v1: number, w0: number, w1: number, fn: SlotFn): VoxModel {
  u0 = snap8(u0, false); v0 = snap8(v0, false); w0 = snap8(w0, false);
  const nu = Math.round((snap8(u1, true) - u0) * 8), nv = Math.round((snap8(v1, true) - v0) * 8), nw = Math.round((snap8(w1, true) - w0) * 8);
  const NV = nu * nv, N = NV * nw;
  const grid = new Uint8Array(N);
  for (let iw = 0; iw < nw; iw++) {
    const w = w0 + (iw + 0.5) * M;
    for (let iv = 0; iv < nv; iv++) {
      const v = v0 + (iv + 0.5) * M, base = nu * (iv + nv * iw);
      for (let iu = 0; iu < nu; iu++) grid[base + iu] = fn(u0 + (iu + 0.5) * M, v, w);
    }
  }
  // See-through flags (bit 0 empty, bit 1 empty or glass), dilated over the 26-neighbourhood.
  // A voxel is drawn when a neighbour lets light through, which keeps the stamped shell
  // watertight under any yaw (a world step moves at most one template voxel per axis).
  let a = new Uint8Array(N), b = new Uint8Array(N);
  for (let i = 0; i < N; i++) { const s = grid[i]; a[i] = s === 0 ? 3 : SEE_THROUGH[s] ? 2 : 0; }
  const pass = (stride: number, n: number, src: Uint8Array, dst: Uint8Array) => {
    for (let i = 0; i < N; i++) {
      const k = Math.floor(i / stride) % n;
      let m = src[i];
      m |= k > 0 ? src[i - stride] : 3;
      m |= k < n - 1 ? src[i + stride] : 3;
      dst[i] = m;
    }
  };
  pass(1, nu, a, b);
  pass(nu, nv, b, a);
  pass(NV, nw, a, b);
  const drawn = (i: number) => {
    const s = grid[i];
    return s !== 0 && (b[i] & (SEE_THROUGH[s] ? 1 : 2)) !== 0;
  };
  const colStart = new Int32Array(NV + 1);
  let total = 0;
  for (let col = 0; col < NV; col++) {
    colStart[col] = total;
    for (let iw = 0; iw < nw; iw++) if (drawn(col + NV * iw)) total++;
  }
  colStart[NV] = total;
  const colData = new Uint16Array(total);
  let q = 0;
  for (let col = 0; col < NV; col++) for (let iw = 0; iw < nw; iw++) {
    const i = col + NV * iw;
    if (drawn(i)) colData[q++] = (iw << 6) | grid[i];
  }
  return { nu, nv, nw, u0, v0, w0, grid, colStart, colData };
}

const MODEL_CACHE = new Map<string, VoxModel>();
export function model(key: string, make: () => VoxModel): VoxModel {
  let m = MODEL_CACHE.get(key);
  if (!m) { m = make(); MODEL_CACHE.set(key, m); }
  return m;
}

/** Rigid placement: local u along (fx, fz), v along (-fz, fx); local w = 0 at y + u * grade. */
export interface Pose { x: number; z: number; fx: number; fz: number; y: number; grade: number }

function poseBox(m: VoxModel, p: Pose) {
  const rx = -p.fz, rz = p.fx;
  const ua = m.u0, ub = m.u0 + m.nu * M, va = m.v0, vb = m.v0 + m.nv * M;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const u of [ua, ub]) for (const v of [va, vb]) {
    const x = p.x + p.fx * u + rx * v, z = p.z + p.fz * u + rz * v;
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
  }
  return { minX, maxX, minZ, maxZ };
}

export function stampModel(c: AtomicCanvas, put: MicroPut, m: VoxModel, p: Pose, pal: Uint32Array) {
  const bb = poseBox(m, p);
  const mw = c.width * 8, md = c.depth * 8;
  const ix0 = Math.max(0, Math.floor((bb.minX - c.ox) * 8)), ix1 = Math.min(mw - 1, Math.floor((bb.maxX - c.ox) * 8));
  const iz0 = Math.max(0, Math.floor((bb.minZ - c.oz) * 8)), iz1 = Math.min(md - 1, Math.floor((bb.maxZ - c.oz) * 8));
  if (ix0 > ix1 || iz0 > iz1) return;
  const { fx, fz } = p, rx = -fz, rz = fx;
  const { nu, nv, u0, v0, colStart, colData } = m;
  const yw = p.y + m.w0;
  for (let iz = iz0; iz <= iz1; iz++) {
    const dz = c.oz + (iz + 0.5) * M - p.z;
    for (let ix = ix0; ix <= ix1; ix++) {
      const dx = c.ox + (ix + 0.5) * M - p.x;
      const u = dx * fx + dz * fz;
      const iu = Math.floor((u - u0) * 8);
      if (iu < 0 || iu >= nu) continue;
      const iv = Math.floor((dx * rx + dz * rz - v0) * 8);
      if (iv < 0 || iv >= nv) continue;
      const col = iu + nu * iv;
      const qa = colStart[col], qb = colStart[col + 1];
      if (qa === qb) continue;
      const shift = Math.round((yw + u * p.grade) * 8);
      for (let q = qa; q < qb; q++) { const e = colData[q]; put(ix, shift + (e >> 6), iz, pal[e & 63]); }
    }
  }
}

// ---------------------------------------------------------------------------
// Road vehicle models (1950s-60s Soviet classics, slightly streamlined)
// ---------------------------------------------------------------------------

/** Tyre with chrome hub cap and optional whitewall; av = |v|, vc = tyre centre |v|. */
function wheel(u: number, av: number, w: number, ua: number, vc: number, R: number, tw: number, white: boolean): number {
  const dv = av - vc;
  if (dv > tw || dv < -tw) return 0;
  const r = Math.hypot(u - ua, w - R);
  if (r > R) return 0;
  if (dv > tw - 0.07) {
    if (r < R * 0.42) return r < R * 0.16 ? SL.CHROME : SL.HUB;
    if (white && r > R * 0.6 && r < R * 0.82) return SL.WALL;
  }
  return SL.TYRE;
}

interface CarSpec {
  fo: number; ro: number; wb: number; hw: number;
  R: number; tw: number; track: number; white: boolean;
  sill: number; belt: number; hoodF: number; deckR: number; roof: number;
  /** Windscreen base/top u, rear window top/base u. */
  wsB: number; wsT: number; rwT: number; rwB: number;
  cabW: number; roofW: number;
  /** Plan-view corner radii (front, rear) and top-edge radii of nose and tail. */
  rcF: number; rcR: number; rvF: number; rvR: number;
  winLow: number; winTop: number; wsTop: number;
  pillars: number[]; pw: number; cFrom: number;
  /** Rear glass only above this height (fastbacks); 0 = whole rear window. */
  rearGlassLo: number;
  grille: 'vbar' | 'hbar' | 'fine' | 'mous' | 'none'; gHW: number; gLo: number; gHi: number;
  heads: number[]; headW: number; headR: number;
  bumpLo: number; bumpHi: number;
  tailV: number; tailLo: number; tailHi: number;
  moulding: number; fins: number; checker: boolean;
  /** Post-process / add geometry: receives the base slot (0 outside) and the face class. */
  decorate?: (u: number, v: number, w: number, base: number, face: number) => number;
}

const FACE_LOWER = 1, FACE_TOP = 2, FACE_FRONT = 3, FACE_REAR = 4, FACE_SIDE = 5, FACE_IN = 6;

function carSlots(p: CarSpec): SlotFn {
  const uF = p.wb / 2 + p.fo, uR = -(p.wb / 2 + p.ro);
  const axles = [p.wb / 2, -p.wb / 2];
  const cabH = p.roof - p.belt;
  const wsK = cabH / Math.hypot(p.wsB - p.wsT, cabH), rwK = cabH / Math.hypot(p.rwT - p.rwB, cabH);
  const body = (u: number, v: number, w: number): [number, number] => {
    const av = Math.abs(v);
    for (const a of axles) { const s = wheel(u, av, w, a, p.track, p.R, p.tw, p.white); if (s) return [s, 0]; }
    if (u > uF || u < uR || w < p.sill - 0.13) return [0, 0];
    let arch = false;
    for (const a of axles) if (Math.hypot(u - a, w - p.R) < p.R + 0.09 && w < p.belt - 0.1) arch = true;
    if (arch && av > p.track - p.tw - 0.05) return [0, 0];
    const hwU = p.hw - roundIn(uF - u, p.rcF) - roundIn(u - uR, p.rcR);
    // Lower body: hood, belt, deck; crowned panels and rounded nose / tail.
    let top = p.belt;
    if (u > p.wsB) top = p.belt - (p.belt - p.hoodF) * Math.pow((u - p.wsB) / (uF - p.wsB), 1.6);
    else if (u < p.rwB) top = p.belt - (p.belt - p.deckR) * Math.pow((p.rwB - u) / Math.max(0.05, p.rwB - uR), 1.6);
    top -= roundIn(uF - u, p.rvF) + roundIn(u - uR, p.rvR) + 0.06 * Math.pow(av / p.hw, 4);
    if (p.fins && u < p.rwB && av > p.hw - 0.32) top += p.fins * smooth((p.rwB - u) / Math.max(0.05, p.rwB - uR) * 1.4);
    const bot = p.sill + roundIn(uF - u, 0.24) + roundIn(u - uR, 0.24);
    const mid = (top + bot) / 2, hh = Math.max(0.05, (top - bot) / 2);
    const hwW = hwU * (1 - 0.055 * ((w - mid) / hh) ** 2);
    if (w >= bot && roundedInside(0.07, top - w, hwW - av)) {
      if (arch) return [SL.UNDER, FACE_LOWER];
      return [lowerSlot(u, av, w, hwW, bot), FACE_LOWER];
    }
    // Cabin (greenhouse).
    if (w < p.belt - 0.13) return [0, 0];
    const f = clamp((w - p.belt) / cabH);
    const front = p.wsB + (p.wsT - p.wsB) * f, rear = p.rwB + (p.rwT - p.rwB) * f;
    const cw = p.cabW + (p.roofW - p.cabW) * Math.pow(f, 1.4);
    const dTop = p.roof - 0.08 * (av / p.roofW) ** 2 - w, dSide = cw - av;
    const dFront = (front - u) * wsK, dRear = (u - rear) * rwK;
    if (!roundedInside(0.11, dTop, dSide, dFront, dRear)) return [0, 0];
    const dmin = Math.min(dTop, dSide, dFront, dRear);
    if (dmin > 0.14) {
      if (av > 0.3 && av < 0.5 && v > 0 && dFront < 0.4 && w < p.belt + 0.25) return [SL.LAMP, FACE_IN];
      return [SL.INTERIOR, FACE_IN];
    }
    if (dTop === dmin) return [SL.PAINT2, FACE_TOP];
    if (dFront === dmin) return [w < p.wsTop && dSide > 0.09 && dTop > 0.08 && w > p.belt + 0.04 ? SL.GLASS : SL.PAINT2, FACE_FRONT];
    if (dRear === dmin) return [w > Math.max(p.belt + 0.04, p.rearGlassLo) && dSide > 0.09 && dTop > 0.08 ? SL.GLASS : SL.PAINT2, FACE_REAR];
    // Side: window band between pillars, chrome sill line, painted below.
    if (w < p.winLow) return [w > p.winLow - 0.07 ? SL.CHROME : SL.PAINT, FACE_SIDE];
    if (w > p.winTop || dFront < 0.1 || dRear < 0.1 || u < p.cFrom) return [SL.PAINT2, FACE_SIDE];
    for (const pu of p.pillars) if (Math.abs(u - pu) < p.pw) return [SL.PAINT2, FACE_SIDE];
    return [SL.GLASS, FACE_SIDE];
  };
  const lowerSlot = (u: number, av: number, w: number, hwW: number, bot: number): number => {
    if (w < bot + 0.1) return SL.UNDER;
    // Distance band behind the (corner-rounded) front and rear faces.
    const nearF = u > uF - 0.17 - roundIn(p.hw - av, p.rcF);
    const nearR = u < uR + 0.17 + roundIn(p.hw - av, p.rcR);
    if (nearF) {
      if (w >= p.bumpLo && w <= p.bumpHi) return SL.CHROME;
      for (const hv of p.heads) {
        const r = Math.hypot(av - hv, w - p.headW);
        if (r < p.headR) return SL.HEAD;
        if (r < p.headR + 0.05) return SL.CHROME;
      }
      if (av < p.gHW && w > p.gLo && w < p.gHi) {
        const iv = Math.floor(av * 8), iw = Math.floor(w * 8);
        if (p.grille === 'vbar') return iv % 2 === 0 ? SL.CHROME : SL.GRILLE;
        if (p.grille === 'hbar') return iw % 2 === 0 ? SL.CHROME : SL.GRILLE;
        if (p.grille === 'fine') return (iw + (w > p.gHi - 0.13 || w < p.gLo + 0.13 ? 1 : 0)) % 2 === 0 ? SL.CHROME : SL.GRILLE;
        if (p.grille === 'mous') return w < p.gLo + 0.13 ? SL.CHROME : SL.PAINT;
      }
      if (Math.abs(av - (p.heads[0] - 0.04)) < 0.06 && Math.abs(w - (p.bumpHi + 0.09)) < 0.05) return SL.AMBER;
    }
    if (nearR) {
      if (w >= p.bumpLo && w <= p.bumpHi) return SL.CHROME;
      if (Math.abs(av - p.tailV) < 0.09 && w >= p.tailLo && w <= p.tailHi) return SL.TAIL;
      if (av < 0.22 && w > p.bumpHi + 0.03 && w < p.bumpHi + 0.17) return SL.PLATE;
    }
    if (av > hwW - 0.14) {
      if (p.moulding && Math.abs(w - p.moulding) < 0.0625) return SL.CHROME;
      if (p.checker && w > p.moulding + 0.06 && w < p.moulding + 0.32) return ((Math.floor(u * 4) + Math.floor(w * 8)) & 1) ? SL.CHECK : SL.PAINT;
    }
    return SL.PAINT;
  };
  return (u, v, w) => {
    const [s, face] = body(u, v, w);
    return p.decorate ? p.decorate(u, v, w, s, face) : s;
  };
}

function carModel(key: string, p: CarSpec): VoxModel {
  return model(key, () => buildModel(-(p.wb / 2 + p.ro) - 0.05, p.wb / 2 + p.fo + 0.05, -p.hw - 0.1, p.hw + 0.1, 0, p.roof + 1.2, carSlots(p)));
}

const VOLGA: CarSpec = {
  fo: 0.98, ro: 1.12, wb: 2.7, hw: 0.9, R: 0.355, tw: 0.1, track: 0.73, white: true,
  sill: 0.27, belt: 0.95, hoodF: 0.83, deckR: 0.88, roof: 1.62,
  wsB: 0.74, wsT: 0.22, rwT: -1.02, rwB: -1.58, cabW: 0.85, roofW: 0.76,
  rcF: 0.3, rcR: 0.26, rvF: 0.2, rvR: 0.18, winLow: 1.0, winTop: 1.5, wsTop: 9,
  pillars: [-0.38], pw: 0.09, cFrom: -1.0, rearGlassLo: 0,
  grille: 'vbar', gHW: 0.47, gLo: 0.5, gHi: 0.77, heads: [0.66], headW: 0.69, headR: 0.115,
  bumpLo: 0.32, bumpHi: 0.45, tailV: 0.73, tailLo: 0.6, tailHi: 0.82, moulding: 0.69, fins: 0, checker: true,
};
const POBEDA: CarSpec = {
  fo: 0.9, ro: 1.06, wb: 2.7, hw: 0.86, R: 0.35, tw: 0.1, track: 0.7, white: false,
  sill: 0.26, belt: 0.94, hoodF: 0.82, deckR: 0.56, roof: 1.62,
  wsB: 0.66, wsT: 0.14, rwT: -0.66, rwB: -2.2, cabW: 0.82, roofW: 0.7,
  rcF: 0.32, rcR: 0.36, rvF: 0.22, rvR: 0.3, winLow: 1.0, winTop: 1.5, wsTop: 9,
  pillars: [-0.3], pw: 0.09, cFrom: -1.06, rearGlassLo: 1.26,
  grille: 'hbar', gHW: 0.4, gLo: 0.46, gHi: 0.74, heads: [0.6], headW: 0.7, headR: 0.11,
  bumpLo: 0.3, bumpHi: 0.43, tailV: 0.66, tailLo: 0.52, tailHi: 0.66, moulding: 0, fins: 0, checker: false,
};
const ZAZ: CarSpec = {
  fo: 0.62, ro: 0.68, wb: 2.02, hw: 0.7, R: 0.31, tw: 0.085, track: 0.58, white: false,
  sill: 0.23, belt: 0.84, hoodF: 0.6, deckR: 0.6, roof: 1.45,
  wsB: 0.5, wsT: 0.08, rwT: -0.5, rwB: -1.4, cabW: 0.68, roofW: 0.6,
  rcF: 0.36, rcR: 0.34, rvF: 0.3, rvR: 0.3, winLow: 0.9, winTop: 1.36, wsTop: 9,
  pillars: [-0.24], pw: 0.09, cFrom: -0.72, rearGlassLo: 1.12,
  grille: 'mous', gHW: 0.36, gLo: 0.5, gHi: 0.66, heads: [0.47], headW: 0.6, headR: 0.1,
  bumpLo: 0.28, bumpHi: 0.39, tailV: 0.56, tailLo: 0.52, tailHi: 0.66, moulding: 0, fins: 0, checker: false,
  decorate: (u, v, w, s, face) => {
    // Engine-lid louvres over the rear engine.
    if (s === SL.PAINT2 && face === FACE_REAR && u < -1.0 && u > -1.32 && Math.abs(v) < 0.34 && w < 1.0) return Math.floor(w * 8) % 2 ? SL.GRILLE : SL.PAINT2;
    return s;
  },
};
const CHAIKA: CarSpec = {
  fo: 1.15, ro: 1.3, wb: 3.25, hw: 1.0, R: 0.38, tw: 0.11, track: 0.8, white: true,
  sill: 0.26, belt: 1.0, hoodF: 0.9, deckR: 0.93, roof: 1.62,
  wsB: 0.66, wsT: 0.08, rwT: -1.28, rwB: -1.86, cabW: 0.95, roofW: 0.82,
  rcF: 0.26, rcR: 0.22, rvF: 0.16, rvR: 0.14, winLow: 1.05, winTop: 1.5, wsTop: 9,
  pillars: [-0.42], pw: 0.09, cFrom: -1.18, rearGlassLo: 0,
  grille: 'fine', gHW: 0.6, gLo: 0.47, gHi: 0.8, heads: [0.71, 0.87], headW: 0.72, headR: 0.075,
  bumpLo: 0.33, bumpHi: 0.46, tailV: 0.86, tailLo: 0.62, tailHi: 0.92, moulding: 0.66, fins: 0.09, checker: false,
};
const RAF: CarSpec = {
  fo: 0.55, ro: 1.05, wb: 2.3, hw: 0.9, R: 0.34, tw: 0.1, track: 0.74, white: false,
  sill: 0.3, belt: 0.98, hoodF: 0.78, deckR: 0.96, roof: 2.0,
  wsB: 1.36, wsT: 0.98, rwT: -2.16, rwB: -2.2, cabW: 0.88, roofW: 0.8,
  rcF: 0.3, rcR: 0.16, rvF: 0.3, rvR: 0.1, winLow: 1.1, winTop: 1.74, wsTop: 1.86,
  pillars: [0.52, -0.42, -1.32], pw: 0.08, cFrom: -2.05, rearGlassLo: 1.12,
  grille: 'hbar', gHW: 0.34, gLo: 0.5, gHi: 0.72, heads: [0.64], headW: 0.66, headR: 0.1,
  bumpLo: 0.34, bumpHi: 0.46, tailV: 0.78, tailLo: 0.58, tailHi: 0.86, moulding: 0.98, fins: 0, checker: false,
  decorate: (u, v, w, s, face) => {
    // Sliding side door outline on the kerb side.
    if (v > 0 && (face === FACE_LOWER || face === FACE_SIDE) && w > 0.34 && (Math.abs(u - 0.98) < 0.04 || Math.abs(u - 0.06) < 0.04)) return SL.TRIM;
    return s;
  },
};

/** Long buses and trolleybuses: generic body plus doors, sign box, skylights, poles. */
function busSpec(trolley: boolean): CarSpec {
  const wb = trolley ? 5.8 : 4.2, fo = trolley ? 2.5 : 2.15, ro = trolley ? 3.0 : 2.68;
  const uF = wb / 2 + fo, uR = -(wb / 2 + ro);
  const pitch = trolley ? 1.32 : 1.16;
  const pillars: number[] = [];
  for (let u = uF - 0.95; u > uR + 0.6; u -= pitch) pillars.push(u);
  const doors: [number, number][] = trolley
    ? [[uF - 1.55, uF - 0.45], [-0.55, 0.65], [uR + 0.6, uR + 1.75]]
    : [[uF - 1.65, uF - 0.6], [uR + 0.55, uR + 1.55]];
  const roof = trolley ? 3.0 : 2.88;
  return {
    fo, ro, wb, hw: 1.25, R: 0.5, tw: 0.14, track: 0.98, white: false,
    sill: 0.4, belt: 1.22, hoodF: 1.12, deckR: 1.12, roof,
    wsB: uF - 0.03, wsT: uF - (trolley ? 0.38 : 0.3), rwT: uR + 0.06, rwB: uR + 0.03,
    cabW: 1.24, roofW: trolley ? 1.12 : 1.04,
    rcF: trolley ? 0.5 : 0.85, rcR: trolley ? 0.5 : 0.8, rvF: 0.25, rvR: 0.25,
    winLow: 1.34, winTop: 2.34, wsTop: 2.4,
    pillars, pw: 0.11, cFrom: -99, rearGlassLo: 1.55,
    grille: trolley ? 'hbar' : 'fine', gHW: trolley ? 0.5 : 0.7, gLo: 0.5, gHi: 0.82, heads: [0.86], headW: 0.72, headR: 0.13,
    bumpLo: 0.38, bumpHi: 0.5, tailV: 1.0, tailLo: 0.62, tailHi: 0.92, moulding: 1.22, fins: 0, checker: false,
    decorate: (u, v, w, s, face) => {
      const av = Math.abs(v);
      if (s) {
        // Folding doors on the kerb side (right): glazed leaves with dark frames.
        if (v > 0 && (face === FACE_LOWER || face === FACE_SIDE) && w > 0.45) {
          for (const [a, b] of doors) {
            if (u < a || u > b) continue;
            if (u - a < 0.07 || b - u < 0.07 || Math.abs(u - (a + b) / 2) < 0.03 || w > 2.38) return SL.TRIM;
            return w > 0.85 ? SL.GLASS : SL.PAINT3;
          }
        }
        // Destination sign above the windscreen, roof skylights along the shoulders.
        if (face === FACE_FRONT && w > 2.44 && w < roof - 0.16 && av < 0.75) return SL.SIGN;
        if (!trolley && face === FACE_TOP && av > 0.78 && w < roof - 0.06) {
          for (const pu of pillars) if (Math.abs(u - pu) < 0.1) return s;
          return u > uR + 0.5 && u < uF - 0.7 ? SL.GLASS : s;
        }
        if (face === FACE_FRONT && av < 0.05 && w > 1.25 && w < 2.44) return SL.PAINT2;
        return s;
      }
      if (!trolley) return 0;
      // Roof equipment fairing, pole bases and two stowed current-collector poles.
      if (u > -1.6 && u < 1.7 && av < 0.78 && w >= roof - 0.05 && w < roof + 0.3) return SL.LIGHT;
      if (u > -2.2 && u < -1.5 && av < 0.5 && w >= roof - 0.05 && w < roof + 0.42) return SL.POLE;
      for (const sv of [-0.3, 0.3]) {
        if (sdCapsule(u, w, v, -1.85, roof + 0.42, sv, uR + 0.1, roof + 0.62, sv, 0.085, 0.07) < 0) return SL.POLE;
        if (Math.hypot(u - (uR + 0.1), w - (roof + 0.64), v - sv) < 0.13) return SL.TRIM;
      }
      if (u < uR + 0.75 && u > uR + 0.5 && av < 0.45 && w >= roof - 0.05 && w < roof + 0.6) return Math.abs(av - 0.3) < 0.07 || w > roof + 0.48 ? SL.POLE : 0;
      return 0;
    },
  };
}
const LIAZ = busSpec(false);
const ZIU = busSpec(true);

/** Bonneted ZiL-style lorry: hood between round fenders, two-pane cab, three cargo bodies. */
type Cargo = 'flat' | 'box' | 'tank';
function truckSlots(cargo: Cargo): SlotFn {
  const R = 0.48, uF = 3.15, uR = -3.95, uC = 1.42;
  return (u, v, w) => {
    const av = Math.abs(v);
    let s = wheel(u, av, w, 2.0, 0.84, R, 0.14, false);
    if (s) return s;
    for (const vc of [0.66, 0.92]) { s = wheel(u, av, w, -2.0, vc, R, 0.12, false); if (s) return s; }
    if (u > uF || u < uR) return 0;
    // Chassis rails, bumper, running boards, fuel tank.
    if (av > 0.34 && av < 0.5 && w > 0.62 && w < 0.86 && u < 3.0) return SL.UNDER;
    if (u > 2.98 && w > 0.56 && w < 0.74 && av < 1.1) return SL.TRIM;
    if (u > 0.05 && u < 1.42 && av > 0.92 && av < 1.1 && w > 0.56 && w < 0.64) return SL.TRIM;
    if (u > -0.85 && u < 0.0 && v < 0 && av > 0.62 && av < 0.96 && Math.abs(w - 0.86) < 0.2) return SL.METAL;
    // Front fenders over the front wheels.
    if (u > 1.22 && u < 2.95 && av > 0.5 && av < 1.08) {
      const t = (u - 2.08) / 0.88;
      const ft = 0.7 + 0.5 * Math.sqrt(Math.max(0, 1 - t * t));
      const inner = Math.hypot(u - 2.0, w - R) < R + 0.08;
      if (w < ft && w > 0.55 && !inner) {
        if (u > 2.62 && Math.hypot(av - 0.8, w - 1.0) < 0.12) return SL.HEAD;
        if (u > 2.62 && Math.hypot(av - 0.8, w - 1.0) < 0.16) return SL.CHROME;
        return SL.PAINT;
      }
    }
    // Hood and grille.
    if (u > uC - 0.05 && av < 0.55) {
      const ht = 1.42 - 0.12 * ((u - uC) / (uF - uC)) - roundIn(uF - u, 0.2);
      if (w > 0.72 && roundedInside(0.08, ht - w, 0.55 - av, uF - u)) {
        if (u > uF - 0.13 && w < ht - 0.08 && av < 0.47) return Math.floor(av * 8) % 2 === 0 ? SL.CHROME : SL.GRILLE;
        return SL.PAINT;
      }
    }
    // Cab.
    if (u > 0.0 && u <= uC + 0.1 && av < 1.06 && w > 0.72) {
      const front = uC + 0.08 - (w > 1.5 ? (w - 1.5) * 0.12 : 0);
      const dTop = 2.36 - w, dSide = 1.06 - av, dF = front - u, dR = u;
      if (roundedInside(0.18, dTop, dSide, dF, dR)) {
        const dmin = Math.min(dTop, dSide, dF, dR);
        if (dmin > 0.14) return SL.INTERIOR;
        if (dmin === dF && w > 1.58 && w < 2.18 && av > 0.06 && av < 0.9) return SL.GLASS;
        if (dmin === dSide && w > 1.58 && w < 2.12 && u > 0.25 && u < 1.18) return SL.GLASS;
        if (dmin === dSide && (Math.abs(u - 0.18) < 0.04 || Math.abs(u - 1.3) < 0.04) && w < 2.15) return SL.TRIM;
        if (dmin === dR && w > 1.7 && w < 2.05 && av < 0.4) return SL.GLASS;
        return SL.PAINT;
      }
    }
    // Cargo bodies.
    const c0 = uR + 0.05, c1 = -0.12;
    if (u < c1 && u > c0) {
      if (cargo === 'flat') {
        if (w > 0.98 && w < 1.12 && av < 1.18) return SL.WOOD2;
        if (w >= 1.12 && w < 1.78 && av < 1.18 && (av > 1.06 || u > c1 - 0.12 || u < c0 + 0.12)) return Math.floor(w * 8) % 3 === 0 ? SL.WOOD2 : SL.PAINT3;
        if (u > c1 - 0.12 && w >= 1.12 && w < 2.25 && av < 1.0) return (av > 0.9 || w > 2.13 || Math.floor(u * 8) % 3 === 0) ? SL.PAINT3 : 0;
        // A load of crates and a tarpaulin-covered pile.
        const crate = (cu: number, cv: number, sz: number, h: number) => Math.abs(u - cu) < sz && Math.abs(v - cv) < sz && w < 1.12 + h;
        if (w >= 1.12) {
          if (crate(-0.9, -0.45, 0.48, 0.86) || crate(-0.9, 0.5, 0.48, 0.86) || crate(-1.95, 0.48, 0.45, 0.82) || crate(-1.0, 0.0, 0.42, 1.68)) {
            return Math.floor(w * 8) % 3 === 0 ? SL.WOOD2 : SL.WOOD;
          }
          const tu = (u + 2.75) / 1.05, tv = (v + 0.25) / 0.85;
          if (tu * tu + tv * tv < 1 && w < 1.12 + 0.75 * Math.sqrt(Math.max(0, 1 - tu * tu - tv * tv))) return SL.TARP;
        }
        return 0;
      }
      if (cargo === 'box') {
        const dTop = 2.92 - w, dSide = 1.2 - av, dF = c1 - u, dR = u - c0;
        if (w > 0.98 && roundedInside(0.12, dTop, dSide, dF, dR)) {
          if (w < 1.12) return SL.UNDER;
          if (Math.abs(w - 2.02) < 0.13) return SL.STRIPE;
          if (dR < 0.12 && (av < 0.04 || av > 1.08)) return SL.TRIM;
          if (dR < 0.12 && Math.abs(w - 1.6) < 0.06 && av < 0.5) return SL.CHROME;
          return SL.PAINT3;
        }
        return 0;
      }
      // Tanker: elliptical barrel with domed ends, manhole, catwalk and chrome hoops.
      if (w > 0.98 && w < 1.12 && av < 0.9) return SL.UNDER;
      const ru = Math.max(0, Math.abs(u - (c0 + c1) / 2) - ((c1 - c0) / 2 - 0.45)) / 0.45;
      const e = (av / 1.12) ** 2 + ((w - 1.98) / 0.86) ** 2 + ru * ru;
      if (e < 1) {
        if (Math.abs(u + 1.0) < 0.07 || Math.abs(u + 2.8) < 0.07) return SL.CHROME;
        return SL.TANK;
      }
      if (Math.hypot(u + 1.9, v) < 0.32 && w < 2.98 && w > 2.6) return SL.CHROME;
      if (av < 0.32 && w > 2.84 && w < 2.94 && u > c0 + 0.6 && u < c1 - 0.4) return SL.TRIM;
      if (u < c0 + 0.2 && Math.abs(v - 0.55) < 0.06 && w > 1.1 && w < 2.9) return SL.TRIM;
      return 0;
    }
    return 0;
  };
}
const truckModel = (cargo: Cargo) => model(`truck:${cargo}`, () => buildModel(-3.95 - 0.05, 3.2, -1.25, 1.25, 0, 3.05, truckSlots(cargo)));

// ---------------------------------------------------------------------------
// Road traffic and kerbside parking
// ---------------------------------------------------------------------------

const carPal = (main: number, roof = main, lower = main, taxi = false) => palette([
  [SL.PAINT, pk(main)], [SL.PAINT2, pk(roof)], [SL.PAINT3, pk(lower)], [SL.CHECK, pk(taxi ? 0x1b1d20 : main)],
  ...(taxi ? [[SL.LAMP, pk(0x72e08c, 'emissive', 60)] as [number, number]] : []),
]);
const IVORY = 0xeee6cf, WHITE = 0xf1f1ec;

interface VehicleType { key: string; hw: number; fo: number; ro: number; wb: number; make: () => VoxModel; pals: Uint32Array[] }

const truckPals = (cargo: Cargo) => {
  const cabs = [0x3d6c9e, 0x56693f, 0xa52b28, 0xd2702e, 0x7d8a96, 0xd9cfae];
  const loads: [number, number][] = cargo === 'flat' ? [[0x6f7d55, 0], [0x8a6a45, 0], [0x4f6f8f, 0], [0x9a8f6a, 0]]
    : cargo === 'box' ? [[WHITE, AC.crimson], [0xe9e2cc, 0x2f64a3], [0x9fc4df, WHITE], [0xd9c49a, 0x6e4a2a]]
    : [[0, 0], [0xe0782e, WHITE], [0xece6d2, 0x2f64a3], [0xd8c34a, AC.crimson]];
  const out: Uint32Array[] = [];
  for (const cab of cabs) for (const [load, stripe] of loads) out.push(palette([
    [SL.PAINT, pk(cab)], [SL.PAINT2, pk(cab)], [SL.PAINT3, pk(load || 0xcccccc)], [SL.STRIPE, pk(stripe || AC.crimson)],
    ...(cargo === 'tank' && load ? [[SL.TANK, pk(load)] as [number, number]] : []),
  ]));
  return out;
};

const TYPES: VehicleType[] = [
  { key: 'volga', hw: 0.9, fo: VOLGA.fo, ro: VOLGA.ro, wb: VOLGA.wb, make: () => carModel('volga', VOLGA), pals: [
    carPal(0xe7dcc0), carPal(0x1c1f23), carPal(0x8fcab4, IVORY), carPal(0x93bfe0, WHITE), carPal(0x9e2229, IVORY),
    carPal(0xd4c09a), carPal(0x7f95aa, WHITE), carPal(0x4f8f80), carPal(0xd8735a, 0xefe3c2), carPal(0xe5c04a, 0xe5c04a, 0xe5c04a, true),
    carPal(WHITE, 0x9e2229), carPal(0x2f4a6e, IVORY)] },
  { key: 'pobeda', hw: 0.86, fo: POBEDA.fo, ro: POBEDA.ro, wb: POBEDA.wb, make: () => carModel('pobeda', POBEDA), pals: [
    carPal(0x5d8f7c), carPal(0x6f8599), carPal(0x1c1f23), carPal(0xcdb88e), carPal(0x8e2328), carPal(IVORY), carPal(0x7e8a5c), carPal(0x2f4a6e)] },
  { key: 'zaz', hw: 0.7, fo: ZAZ.fo, ro: ZAZ.ro, wb: ZAZ.wb, make: () => carModel('zaz', ZAZ), pals: [
    carPal(0xe07b5f), carPal(0x9fd3bf), carPal(0xa3cbe8), carPal(0xe9c75a), carPal(0xa82a2e), carPal(WHITE), carPal(0xb9a7cc),
    carPal(0x8c9a62), carPal(0xe08a3a), carPal(0x9fd3bf, WHITE)] },
  { key: 'chaika', hw: 1.0, fo: CHAIKA.fo, ro: CHAIKA.ro, wb: CHAIKA.wb, make: () => carModel('chaika', CHAIKA), pals: [
    carPal(0x15171a), carPal(0x15171a), carPal(0x5c1d26), carPal(0xeeeeea), carPal(0x22304a), carPal(0x26453a), carPal(0x15171a, IVORY)] },
  { key: 'raf', hw: 0.9, fo: RAF.fo, ro: RAF.ro, wb: RAF.wb, make: () => carModel('raf', RAF), pals: [
    carPal(0xa8262c, 0xefe6cd), carPal(0x2f6aa0, WHITE), carPal(0x3f8f84, 0xeee8d4), carPal(0xe3b94a, 0xf2efe4), carPal(0x6b7f4a, 0xe9e4cf), carPal(WHITE, WHITE)] },
  { key: 'liaz', hw: 1.25, fo: LIAZ.fo, ro: LIAZ.ro, wb: LIAZ.wb, make: () => carModel('liaz', LIAZ), pals: [
    carPal(0xb02a2b, 0xeee3c4), carPal(0xc8372f, 0xe8c34f), carPal(0x2f64a3, WHITE), carPal(0x3f7f5a, 0xeee6cf), carPal(0x6aa8d8, 0xf4f4f0)] },
  { key: 'ziu', hw: 1.25, fo: ZIU.fo, ro: ZIU.ro, wb: ZIU.wb, make: () => carModel('ziu', ZIU), pals: [
    carPal(0x2b5d9a, WHITE), carPal(0x7a2430, 0xefe5c9), carPal(0x2f8a84, 0xf1f1ea), carPal(0xe2b33c, 0xf3f0e4), carPal(0xc23b30, 0xf0ebe0)] },
  { key: 'flat', hw: 1.2, fo: 1.15, ro: 1.95, wb: 4.0, make: () => truckModel('flat'), pals: truckPals('flat') },
  { key: 'box', hw: 1.2, fo: 1.15, ro: 1.95, wb: 4.0, make: () => truckModel('box'), pals: truckPals('box') },
  { key: 'tank', hw: 1.2, fo: 1.15, ro: 1.95, wb: 4.0, make: () => truckModel('tank'), pals: truckPals('tank') },
];
const typeLen = (t: VehicleType) => t.fo + t.ro + t.wb;

//                    volga pobeda zaz chaika raf liaz ziu flat box tank
const MIX = {
  trunkOut: [18, 10, 6, 2, 10, 7, 0, 17, 16, 14],
  trunkIn: [40, 22, 12, 8, 18, 0, 0, 0, 0, 0],
  ringOut: [20, 12, 14, 4, 9, 16, 13, 3, 7, 2],
  ringIn: [34, 22, 22, 8, 14, 0, 0, 0, 0, 0],
  aveOut: [18, 10, 12, 6, 8, 14, 24, 2, 6, 0],
  aveIn: [34, 20, 24, 10, 12, 0, 0, 0, 0, 0],
  street: [30, 18, 30, 2, 12, 0, 0, 0, 8, 0],
  park: [34, 22, 32, 2, 10, 0, 0, 0, 0, 0],
  plaza: [32, 20, 24, 10, 14, 0, 0, 0, 0, 0],
  junction: [24, 14, 12, 4, 12, 6, 0, 10, 10, 8],
  hamlet: [14, 18, 34, 0, 16, 0, 0, 18, 0, 0],
};

interface LaneDef { w: number; dir: number; park: boolean; mean: number; mix: number[] }

function lanesFor(d: AtomicDeck): LaneDef[] {
  const pair = (w: number, mean: number, mix: number[], park = false): LaneDef[] => [
    { w, dir: 1, park, mean, mix }, { w: -w, dir: -1, park, mean, mix }];
  switch (d.kind) {
    case 'trunk': return [...pair(3.97, 135, MIX.trunkOut), ...pair(1.45, 340, MIX.trunkIn)];
    case 'ring': return [...pair(4.45, 42, MIX.ringOut), ...pair(1.65, 58, MIX.ringIn)];
    case 'avenue': return [...pair(5.15, 36, MIX.aveOut), ...pair(2.85, 48, MIX.aveIn)];
    case 'street': return [...pair(1.55, 75, MIX.street), ...pair(2.98, 0, MIX.park, true)];
    case 'lane': return pair(1.5, 140, MIX.hamlet);
    default:
      // Roundabouts circulate counter-clockwise (towards decreasing s), outer lane first.
      return d.road >= 6
        ? [{ w: -3.3, dir: -1, park: false, mean: 45, mix: MIX.junction }, { w: 3.0, dir: -1, park: false, mean: 70, mix: MIX.ringIn }]
        : [{ w: -2.55, dir: -1, park: false, mean: 26, mix: MIX.plaza }, { w: 2.35, dir: -1, park: false, mean: 34, mix: MIX.plaza }];
  }
}

function pickWeighted(mix: number[], r: number): number {
  let sum = 0;
  for (const m of mix) sum += m;
  let acc = 0;
  for (let i = 0; i < mix.length; i++) { acc += mix[i]; if (r * sum < acc) return i; }
  return 0;
}

export interface DeckPt { x: number; z: number; h: number; tx: number; tz: number }

/** Point on a deck at arc length s and lateral offset w (positive = right of +s). */
export function deckPoint(d: AtomicDeck, s: number, w: number, out: DeckPt) {
  const pts = d.pts, n = pts.length;
  const ds = pts[1].s - pts[0].s;
  const total = d.closed ? n * ds : (n - 1) * ds;
  s = d.closed ? mod(s, total) : clamp(s, 0, total);
  let k = Math.floor(s / ds);
  if (k >= (d.closed ? n : n - 1)) k = d.closed ? n - 1 : n - 2;
  const t = s / ds - k;
  const p = pts[k], q = pts[(k + 1) % n];
  let tx = p.tx + (q.tx - p.tx) * t, tz = p.tz + (q.tz - p.tz) * t;
  const l = Math.hypot(tx, tz) || 1;
  tx /= l; tz /= l;
  out.x = p.x + (q.x - p.x) * t - tz * w;
  out.z = p.z + (q.z - p.z) * t + tx * w;
  out.h = p.h + (q.h - p.h) * t;
  out.tx = tx; out.tz = tz;
}

export const deckLength = (d: AtomicDeck) => (d.pts[1].s - d.pts[0].s) * (d.closed ? d.pts.length : d.pts.length - 1);
/** Top of the drivable asphalt (wheel contact) for a deck height h: the 1/8 m surface step. */
export const surfaceY = (h: number) => Math.round(h * 8) / 8 + 1;

interface Placed { s0: number; s1: number; type: number; pal: number; jit: number }

/** Deterministic vehicle sequence of one lane (pure function of deck id, lane index and seed). */
function laneSequence(d: AtomicDeck, hash: number, li: number, lane: LaneDef, seed: number): Placed[] {
  const L = deckLength(d);
  const r = (idx: number, salt: number) => ahash(hash, li * 4096 + idx, salt, seed);
  const out: Placed[] = [];
  const first = r(4095, 501) * (lane.park ? 30 : lane.mean);
  let s = first;
  for (let idx = 0; idx < 512; idx++) {
    const type = pickWeighted(lane.mix, r(idx, 502));
    const t = TYPES[type];
    const len = typeLen(t);
    if (s + len > (d.closed ? L + first - 3 : L - 2)) break;
    out.push({ s0: s, s1: s + len, type, pal: Math.floor(r(idx, 503) * t.pals.length), jit: lane.park ? 0 : (r(idx, 506) - 0.5) * (t.hw < 1 ? 0.24 : 0.06) });
    const g1 = r(idx, 504), g2 = r(idx, 505);
    let gap: number;
    if (lane.park) gap = g1 < 0.7 ? 0.7 + g2 * 0.9 : 6 + g2 * 36;
    else if (g1 < 0.17) gap = 2.5 + g2 * 8;
    else if (g1 > 0.93) gap = lane.mean * (2.5 + g2 * 3);
    else gap = lane.mean * (0.3 - Math.log(1 - g2 * 0.95) * 0.7);
    s += len + gap;
  }
  return out;
}

function rangeFlags(d: AtomicDeck, s0: number, s1: number, margin: number) {
  const n = d.pts.length, ds = d.pts[1].s - d.pts[0].s;
  let jn = false, tunnel = false, elev = false;
  for (let k = Math.floor((s0 - margin) / ds); k <= Math.ceil((s1 + margin) / ds); k++) {
    let q = k;
    if (d.closed) q = mod(k, n);
    else if (k < 0 || k >= n) { jn = true; continue; }
    if (d.jn[q]) jn = true;
    if (d.mode[q] === MODE_TUNNEL) tunnel = true;
    if (d.mode[q] === 1) elev = true;
  }
  return { jn, tunnel, elev };
}

/** A placed road vehicle: model type, palette, lane data and rigid pose (wheel contact at y). */
export interface AtomicVehicle {
  type: string; pal: number; park: boolean; s0: number; s1: number; w: number; hw: number; dir: number;
  x: number; z: number; fx: number; fz: number; y: number; grade: number; yFront: number; yRear: number;
}

const TRAFFIC_CACHE = new WeakMap<AtomicDeck, AtomicVehicle[]>();

/**
 * Road vehicles of one deck: a pure function of the deck (id, centreline, junction and
 * construction flags) and the seed, cached per deck object (wrapped copies are separate objects).
 */
export function planDeckTraffic(d: AtomicDeck, seed: number): AtomicVehicle[] {
  const old = TRAFFIC_CACHE.get(d);
  if (old) return old;
  const out: AtomicVehicle[] = [];
  TRAFFIC_CACHE.set(d, out);
  if (d.pts.length < 4) return out;
  const A: DeckPt = { x: 0, z: 0, h: 0, tx: 1, tz: 0 }, B: DeckPt = { x: 0, z: 0, h: 0, tx: 1, tz: 0 };
  const hash = strHash(d.id);
  const lanes = lanesFor(d);
  const seqs = lanes.map((lane, li) => laneSequence(d, hash, li, lane, seed).filter(v => {
    const f = rangeFlags(d, v.s0, v.s1, lane.park ? 7 : 3);
    if (f.jn || ((f.tunnel || f.elev) && lane.park)) return false;
    return !f.tunnel || ahash(hash, li * 4096 + Math.floor(v.s0), 507, seed) < 0.4;
  }));
  lanes.forEach((lane, li) => {
    const parked = lane.park ? -1 : lanes.findIndex(o => o.park && o.dir === lane.dir);
    for (const v of seqs[li]) {
      // Moving cars give way to the kerbside queue on streets.
      if (parked >= 0 && seqs[parked].some(p => p.s1 + 1 > v.s0 && p.s0 - 1 < v.s1)) continue;
      const t = TYPES[v.type];
      const sMid = lane.dir > 0 ? v.s0 + t.ro + t.wb / 2 : v.s1 - t.ro - t.wb / 2;
      const w = lane.w + v.jit;
      deckPoint(d, sMid + lane.dir * t.wb / 2, w, A);
      deckPoint(d, sMid - lane.dir * t.wb / 2, w, B);
      let fx = A.x - B.x, fz = A.z - B.z;
      const ch = Math.hypot(fx, fz) || 1;
      fx /= ch; fz /= ch;
      const yF = surfaceY(A.h), yR = surfaceY(B.h);
      out.push({
        type: t.key, pal: v.pal, park: lane.park, s0: v.s0, s1: v.s1, w, hw: t.hw, dir: lane.dir,
        x: (A.x + B.x) / 2, z: (A.z + B.z) / 2, fx, fz, y: (yF + yR) / 2, grade: (yF - yR) / ch, yFront: yF, yRear: yR,
      });
    }
  });
  return out;
}

const TYPE_BY_KEY = new Map(TYPES.map(t => [t.key, t]));

function drawTraffic(c: AtomicCanvas, put: MicroPut, decks: AtomicDeck[]) {
  const sorted = [...decks].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const d of sorted) {
    if (!c.near((d.minX + d.maxX) / 2, (d.minZ + d.maxZ) / 2, (d.maxX - d.minX) / 2 + 8, (d.maxZ - d.minZ) / 2 + 8)) continue;
    for (const v of planDeckTraffic(d, c.seed)) {
      if (!c.near(v.x, v.z, (v.s1 - v.s0) / 2 + 2)) continue;
      const t = TYPE_BY_KEY.get(v.type)!;
      stampModel(c, put, model(t.key, t.make), v, t.pals[v.pal]);
    }
  }
}

// ---------------------------------------------------------------------------
// Monorail: slim box beam, Y-pylons, stations and streamlined trains
// ---------------------------------------------------------------------------

const BEAM_HW = 0.6, BEAM_D = 13, STUB = 22;

interface SpanVertex { x: number; z: number; h: number; s: number; tx: number; tz: number }

/** Vertex k of a span centreline; beyond the ends the line continues straight and level. */
function spanVertex(sp: AtomicSpan, k: number): SpanVertex {
  const pts = sp.pts, n = pts.length;
  if (k >= 0 && k < n) return pts[k];
  const ds = pts[1].s - pts[0].s;
  const p = k < 0 ? pts[0] : pts[n - 1];
  const e = k < 0 ? k * ds : (k - n + 1) * ds;
  return { x: p.x + p.tx * e, z: p.z + p.tz * e, h: p.h, s: p.s + e, tx: p.tx, tz: p.tz };
}

/**
 * Visits the micro columns within `reach` of span segments k0..k1. Columns are partitioned
 * between segments by the bisector planes at the vertices (no gaps, no double visits).
 * The callback receives arc length s, lateral offset w and the beam-top micro index.
 */
function sweepSpan(c: AtomicCanvas, sp: AtomicSpan, k0: number, k1: number, reach: number, cell: boolean,
  cb: (ix: number, iz: number, s: number, w: number, top8: number) => void) {
  const res = cell ? 1 : 8, step = 1 / res;
  const nx = c.width * res, nz = c.depth * res;
  let p = spanVertex(sp, k0);
  for (let k = k0; k <= k1; k++) {
    const q = spanVertex(sp, k + 1);
    if (c.near((p.x + q.x) / 2, (p.z + q.z) / 2, reach + 1.5)) {
      const dx = q.x - p.x, dz = q.z - p.z, len2 = dx * dx + dz * dz || 1, len = Math.sqrt(len2);
      const rx = -dz / len, rz = dx / len;
      const ix0 = Math.max(0, Math.floor((Math.min(p.x, q.x) - reach - c.ox) * res));
      const ix1 = Math.min(nx - 1, Math.floor((Math.max(p.x, q.x) + reach - c.ox) * res));
      const iz0 = Math.max(0, Math.floor((Math.min(p.z, q.z) - reach - c.oz) * res));
      const iz1 = Math.min(nz - 1, Math.floor((Math.max(p.z, q.z) + reach - c.oz) * res));
      for (let iz = iz0; iz <= iz1; iz++) {
        const wz = c.oz + (iz + 0.5) * step;
        for (let ix = ix0; ix <= ix1; ix++) {
          const wx = c.ox + (ix + 0.5) * step;
          if ((wx - p.x) * p.tx + (wz - p.z) * p.tz < 0 || (wx - q.x) * q.tx + (wz - q.z) * q.tz >= 0) continue;
          const ex = wx - p.x, ez = wz - p.z;
          const w = ex * rx + ez * rz;
          if (w > reach || w < -reach) continue;
          const t = clamp((ex * dx + ez * dz) / len2);
          cb(ix, iz, p.s + (q.s - p.s) * t, w, Math.round((p.h + (q.h - p.h) * t) * 8) + 8);
        }
      }
    }
    p = q;
  }
}

interface SpanLinks { inbound: AtomicSpan | null; outbound: AtomicSpan | null }
const LINK_CACHE = new WeakMap<AtomicWorld, Map<string, SpanLinks>>();

/** Neighbouring spans of the same line sharing this span's start (inbound) and end (outbound) station. */
function spanLinks(world: AtomicWorld, sp: AtomicSpan): SpanLinks {
  let memo = LINK_CACHE.get(world);
  if (!memo) { memo = new Map(); LINK_CACHE.set(world, memo); }
  // Canonical id: the topology is identical in every wrapped copy.
  const old = memo.get(sp.id);
  if (old) return old;
  const res = world.spanNeighbours(sp);
  memo.set(sp.id, res);
  return res;
}

/** Whether the line continues through the start / end station of a span (else it is a terminus). */
function spanThrough(world: AtomicWorld, sp: AtomicSpan): [boolean, boolean] {
  const l = spanLinks(world, sp);
  return [!!l.inbound, !!l.outbound];
}

/** The beam runs level at platform height for `len` metres from a station end of a span. */
function levelAtStation(sp: AtomicSpan, end: number, len: number): boolean {
  const pts = sp.pts, n = pts.length, st = sp.stations[end === 0 ? 0 : sp.stations.length - 1];
  for (let q = 0; q <= Math.min(n - 1, Math.ceil(len)); q++) if (Math.abs(pts[end === 0 ? q : n - 1 - q].h - st.y) > 0.3) return false;
  return true;
}

/** Arc lengths of the pylons along a span (deterministic sliding off roads and buildings). */
function pylonSites(sp: AtomicSpan, maskAt: (x: number, z: number) => number, avoid: number, through: [boolean, boolean]): number[] {
  const pts = sp.pts, n = pts.length, L = pts[n - 1].s;
  const want: number[] = [];
  want.push(14);
  if (!through[0]) want.push(-14);
  const inner = Math.max(1, Math.round((L - 72) / 32));
  for (let q = 0; q <= inner; q++) want.push(36 + (L - 72) * q / inner);
  if (!through[1]) want.push(L + 14);
  want.push(L - 14);
  const out: number[] = [];
  const clear = (v: SpanVertex) => {
    for (const [a, l] of [[0, 0], [1.4, 0], [-1.4, 0], [0, 1.5], [0, -1.5]]) {
      if (maskAt(v.x + v.tx * a - v.tz * l, v.z + v.tz * a + v.tx * l) & avoid) return false;
    }
    return true;
  };
  for (const s of want) {
    const k = Math.round(s / (pts[1].s - pts[0].s));
    for (let tries = 0; tries < 9; tries++) {
      const kk = k + (tries % 2 ? 1 : -1) * Math.ceil(tries / 2) * 2;
      const v = spanVertex(sp, kk);
      if (kk > n - 1 + (through[1] ? -12 : STUB - 3) || kk < (through[0] ? 12 : -STUB + 3)) continue;
      if (clear(v)) { out.push(v.s); break; }
    }
  }
  return out;
}

function drawPylon(c: AtomicCanvas, world: AtomicWorld, sp: AtomicSpan, s: number) {
  const v = spanVertex(sp, Math.round(s / (sp.pts[1].s - sp.pts[0].s)));
  if (!c.near(v.x, v.z, 3)) return;
  const tx = v.tx, tz = v.tz;
  const g = Math.round(world.terrain(Math.floor(v.x) + 0.5, Math.floor(v.z) + 0.5)) - 1;
  const yB = (Math.round(v.h * 8) + 8 - BEAM_D) / 8;
  const H = yB - g;
  if (H < 4) return;
  const fork = H - 3.4;
  const white = pk(0xf3f4f1), crown = pk(0xe5e8e6), foot = pk(0xd3d7d5), red = pk(AC.crimson);
  c.solid(v.x - 2.4, g - 1, v.z - 2.4, v.x + 2.4, yB + 0.3, v.z + 2.4, (x, y, z) => {
    const dx = x - v.x, dz = z - v.z;
    const a = dx * tx + dz * tz, l = -dx * tz + dz * tx, h = y - g;
    const t = clamp(h / fork);
    const ra = lerp(0.62, 0.42, t), rl = lerp(0.86, 0.5, t);
    const stem = Math.max((Math.hypot(a / ra, l / rl) - 1) * Math.min(ra, rl), h - fork - 0.6, -h - 1);
    const arms = Math.min(
      sdCapsule(a, h, l, 0, fork - 0.5, 0, 0, H - 0.3, 1.02, 0.42, 0.26),
      sdCapsule(a, h, l, 0, fork - 0.5, 0, 0, H - 0.3, -1.02, 0.42, 0.26));
    const saddle = sdBox(a, h - (H - 0.24), l, 0.5, 0.22, 1.1) - 0.04;
    const plinth = sdCylY(a, h, l, 1.15, -1, 0.32);
    return Math.min(smin(smin(stem, arms, 0.55), saddle, 0.25), plinth);
  }, (_x, y) => {
    const h = y - g;
    if (h < 0.36) return foot;
    if (Math.abs(h - (fork - 1.1)) < 0.14) return red;
    return h > H - 0.5 ? crown : white;
  }, 0.24);
}

/** Use the same plan for viaducts, station links and trains, including v16 worlds. */
export function drawMonorail(c: AtomicCanvas, world: AtomicWorld, sp: AtomicSpan,
  maskAt: (x: number, z: number) => number, avoid: number) {
  const pts = sp.pts, n = pts.length;
  if (n < 4) return;
  const through = spanThrough(world, sp);
  const k0 = through[0] ? 0 : -STUB, k1 = through[1] ? n - 2 : n - 2 + STUB;
  // Box beam: white sides with a thin stripe in the line colour, light running surface, steel guide rail.
  if (c.includeDetails) {
    const put = microWriter(c);
    const white = pk(0xf3f4f1), top = pk(0xe2e5e3), shade = pk(0xcdd1d2), red = pk(sp.color), steel = pk(0x9ba7b2, 'metal', 70);
    sweepSpan(c, sp, k0, k1, BEAM_HW, false, (ix, iz, _s, w, top8) => {
      const aw = Math.abs(w);
      if (aw > BEAM_HW - M) {
        for (let q = 1; q <= BEAM_D; q++) put(ix, top8 - q, iz, q === 1 ? top : q === BEAM_D ? shade : q === 3 || q === 4 ? red : white);
      } else {
        const rail = aw < 0.13;
        put(ix, top8 - 1, iz, rail ? steel : top);
        if (rail) put(ix, top8, iz, steel);
        put(ix, top8 - BEAM_D, iz, shade);
      }
    });
  } else {
    const white = c.normalMat(0xf2f3f0), shade = c.normalMat(0xd2d6d6);
    sweepSpan(c, sp, k0, k1, 0.55, true, (ix, iz, _s, _w, top8) => {
      c.put(c.ox + ix, (top8 - 1) >> 3, c.oz + iz, white);
      c.put(c.ox + ix, (top8 - BEAM_D) >> 3, c.oz + iz, shade);
    });
  }
  for (const s of pylonSites(sp, maskAt, avoid, through)) drawPylon(c, world, sp, s);
  if (world.layout === 'classic') return drawStationsV16(c, world, sp, maskAt, avoid);
  for (const st of sp.stations) drawStation(c, world, st, sp.color, maskAt, avoid);
}

function drawStationsV16(c: AtomicCanvas, world: AtomicWorld, sp: AtomicSpan,
  maskAt: (x: number, z: number) => number, avoid: number) {
  // Stations: platforms either side of the beam under a vaulted canopy, lift tower to the street.
  for (const st of sp.stations) {
    if (!c.near(st.x, st.z, 30)) continue;
    const y = Math.floor(st.y);
    const plat = c.normalMat(AC.paving), canopy = c.normalMat(0xf2f3f0), glass = c.glassMat(AC.glass, 55), red = c.normalMat(AC.crimson);
    for (let a = -22; a <= 22; a += 0.5) {
      for (let w = -5; w <= 5; w += 0.5) {
        const x = st.x + st.tx * a - st.tz * w, z = st.z + st.tz * a + st.tx * w;
        if (!c.inCrop(x, z)) continue;
        const aw = Math.abs(w);
        if (aw >= 1.75) c.put(x, y, z, plat);
        if (aw > 4.5) { c.put(x, y + 1, z, glass); c.put(x, y + 2, z, glass); }
        if (Math.abs(a) > 21.5 && aw >= 1.75) for (let q = 1; q <= 4; q++) c.put(x, y + q, z, glass);
        const roofY = y + 5 + Math.round(Math.cos(w / 5.5 * Math.PI / 2) * 1.5);
        c.put(x, roofY, z, aw > 4.6 ? red : canopy);
        if (aw > 4.6 && mod(a + 22, 7.33) < 0.6) for (let q = 1; q < roofY - y; q++) c.put(x, y + q, z, canopy);
      }
    }
    if (c.includeDetails) {
      const put = microWriter(c);
      const edge = pk(AC.paintYellow);
      for (let a = -21.4; a <= 21.4; a += M) for (const sg of [-1, 1]) for (let w = 1.75; w < 2.0; w += M) {
        const x = st.x + st.tx * a - st.tz * w * sg, z = st.z + st.tz * a + st.tx * w * sg;
        put(Math.floor((x - c.ox) * 8), (y + 1) * 8, Math.floor((z - c.oz) * 8), edge);
      }
    }
    // Lift & stair tower on whichever side stands clear of streets and buildings.
    let side = 0;
    for (const sg of [1, -1]) {
      let ok = true;
      for (let u = -3; u <= 3 && ok; u += 1.5) for (let v = -3; v <= 3 && ok; v += 1.5) {
        if (maskAt(st.x - st.tz * 8 * sg + u, st.z + st.tx * 8 * sg + v) & avoid) ok = false;
      }
      if (ok) { side = sg; break; }
    }
    if (!side) continue;
    const lx = st.x - st.tz * 8 * side, lz = st.z + st.tx * 8 * side;
    if (!c.near(lx, lz, 4)) continue;
    const ground = Math.round(world.terrain(Math.floor(lx) + 0.5, Math.floor(lz) + 0.5));
    for (let yy = ground + 1; yy <= y + 6; yy++) {
      for (let u = -2; u <= 2; u++) for (let v = -2; v <= 2; v++) {
        if (Math.abs(u) !== 2 && Math.abs(v) !== 2) continue;
        const corner = Math.abs(u) === 2 && Math.abs(v) === 2;
        c.put(lx + u, yy, lz + v, corner || yy % 4 === 0 ? canopy : glass);
      }
    }
    for (let w = 5; w <= 6.5; w += 0.5) {
      const x = st.x - st.tz * w * side, z = st.z + st.tx * w * side;
      c.put(x, y, z, plat);
      c.put(x, y + 4, z, canopy);
    }
  }
}

/** Station: platforms either side of the beam under a vaulted canopy with a line-coloured fascia,
 * name boards, lamps and benches; a glazed lift & stair tower down to a street pavilion. */
function drawStation(c: AtomicCanvas, world: AtomicWorld, st: AtomicSpan['stations'][number], color: number,
  maskAt: (x: number, z: number) => number, avoid: number) {
  if (!c.near(st.x, st.z, 30)) return;
  const y = Math.floor(st.y);
  const plat = c.normalMat(AC.paving), canopy = c.normalMat(0xf2f3f0), glass = c.glassMat(AC.glass, 55), band = c.normalMat(color);
  const lamp = c.glowMat(0xfff1d0, 40);
  const at = (a: number, w: number) => ({ x: st.x + st.tx * a - st.tz * w, z: st.z + st.tz * a + st.tx * w });
  for (let a = -22; a <= 22; a += 0.5) {
    for (let w = -5; w <= 5; w += 0.5) {
      const { x, z } = at(a, w);
      if (!c.inCrop(x, z)) continue;
      const aw = Math.abs(w);
      if (aw >= 1.75) c.put(x, y, z, plat);
      if (aw > 4.5) { c.put(x, y + 1, z, glass); c.put(x, y + 2, z, glass); }
      if (Math.abs(a) > 21.5 && aw >= 1.75) for (let q = 1; q <= 4; q++) c.put(x, y + q, z, glass);
      const roofY = y + 5 + Math.round(Math.cos(w / 5.5 * Math.PI / 2) * 1.5);
      c.put(x, roofY, z, aw > 4.6 ? band : canopy);
      if (aw > 4.6 && mod(a + 22, 7.33) < 0.6) for (let q = 1; q < roofY - y; q++) c.put(x, y + q, z, canopy);
      // Pendant lamps over both platforms.
      if (Math.abs(aw - 3.25) < 0.3 && mod(a + 3, 6) < 0.5 && Math.abs(a) < 20) c.put(x, roofY - 1, z, lamp);
    }
  }
  if (c.includeDetails) {
    const put = microWriter(c);
    const P = (x: number, yy: number, z: number, v: number) => put(Math.floor((x - c.ox) * 8), Math.floor(yy * 8), Math.floor((z - c.oz) * 8), v);
    const edge = pk(AC.paintYellow), wood = pk(AC.wood), iron = pk(AC.iron);
    for (let a = -21.4; a <= 21.4; a += M) for (const sg of [-1, 1]) for (let w = 1.75; w < 2.0; w += M) {
      const { x, z } = at(a, w * sg);
      P(x, y + 1, z, edge);
    }
    // Benches along the back of each platform, between the canopy columns.
    for (const sg of [-1, 1]) for (let a = -18; a <= 18; a += 7.33) {
      for (let t = -0.9; t <= 0.9; t += M) for (let d = 0; d < 0.5; d += M) {
        const p = at(a + 3.6 + t, sg * (4.0 - d));
        P(p.x, y + 1.375, p.z, wood);
        if (d < M) { const q = at(a + 3.6 + t, sg * 4.25); P(q.x, y + 1.625, q.z, wood); P(q.x, y + 1.75, q.z, wood); }
      }
      for (const t of [-0.8, 0.8]) for (let h = 0; h < 3; h++) { const p = at(a + 3.6 + t, sg * 3.8); P(p.x, y + 1 + h * M, p.z, iron); }
    }
    // Illuminated name boards hanging under the canopy at both ends, with a roundel in the line colour.
    const board = pk(0xf6f3e8, 'emissive', 20), letters = pk(0x24303a), ring = pk(color), ringIn = pk(0xffffff);
    for (const end of [-1, 1]) for (const sg of [-1, 1]) {
      const a0 = end * 15;
      for (let t = -2.2; t <= 2.2; t += M) for (let h = 0; h < 0.75; h += M) {
        const p = at(a0 + t, sg * 3.1);
        const rr = Math.hypot(t + 1.7, h - 0.375);
        const v = rr < 0.32 ? (rr < 0.18 ? ringIn : ring) : t > -1.2 && t < 2.0 && h > 0.2 && h < 0.55 && (Math.floor((t + 3) * 4) % 3 !== 0) ? letters : board;
        P(p.x, y + 3.25 + h, p.z, v);
      }
    }
  }
  // Lift & stair tower on whichever side stands clear of streets and buildings.
  let side = 0;
  for (const sg of [1, -1]) {
    let ok = true;
    for (let u = -3; u <= 3 && ok; u += 1.5) for (let v = -3; v <= 3 && ok; v += 1.5) {
      if (maskAt(st.x - st.tz * 8 * sg + u, st.z + st.tx * 8 * sg + v) & avoid) ok = false;
    }
    if (ok) { side = sg; break; }
  }
  if (!side) return;
  const lx = st.x - st.tz * 8 * side, lz = st.z + st.tx * 8 * side;
  if (!c.near(lx, lz, 6)) return;
  const ground = Math.round(world.terrain(Math.floor(lx) + 0.5, Math.floor(lz) + 0.5));
  // Street door on the tower face turned away from the platforms.
  const ox = -st.tz * side, oz = st.tx * side;
  const doorU = Math.abs(ox) >= Math.abs(oz) ? 2 * Math.sign(ox) : 99, doorV = Math.abs(ox) < Math.abs(oz) ? 2 * Math.sign(oz) : 99;
  for (let yy = ground + 1; yy <= y + 6; yy++) {
    for (let u = -2; u <= 2; u++) for (let v = -2; v <= 2; v++) {
      if (Math.abs(u) !== 2 && Math.abs(v) !== 2) continue;
      const corner = Math.abs(u) === 2 && Math.abs(v) === 2;
      const entry = yy <= ground + 3 && ((u === doorU && Math.abs(v) <= 1) || (v === doorV && Math.abs(u) <= 1));
      c.put(lx + u, yy, lz + v, entry ? 0 : yy === y + 6 ? band : corner || yy % 4 === 0 ? canopy : glass);
    }
  }
  for (let w = 5; w <= 6.5; w += 0.5) {
    const { x, z } = at(0, w * side);
    c.put(x, y, z, plat);
    c.put(x, y + 4, z, canopy);
  }
  // Street pavilion: a flat canopy on slim columns around the tower foot, line-coloured fascia.
  for (let u = -4; u <= 4; u++) for (let v = -4; v <= 4; v++) {
    const edgeU = Math.abs(u) === 4, edgeV = Math.abs(v) === 4;
    c.putIfAir(lx + u, ground + 4, lz + v, edgeU || edgeV ? band : canopy);
    if (edgeU && edgeV) for (let yy = ground + 1; yy < ground + 4; yy++) c.putIfAir(lx + u, yy, lz + v, canopy);
  }
  // Roundel sign on a mast over the tower roof.
  if (c.includeDetails) {
    const put = microWriter(c);
    const ring = pk(color), inner = pk(0xffffff, 'emissive', 25), mast = pk(0xd8dde2, 'metal', 70);
    const top = y + 7;
    for (let h = 0; h < 2; h += M) put(Math.floor((lx + 0.5 - c.ox) * 8), Math.floor((top + h) * 8), Math.floor((lz + 0.5 - c.oz) * 8), mast);
    for (let a = -1; a <= 1; a += M) for (let h = -1; h <= 1; h += M) {
      const r = Math.hypot(a, h);
      if (r > 1) continue;
      const v = r > 0.62 ? ring : r > 0.42 ? inner : Math.abs(h) < 0.14 ? ring : inner;
      const x = lx + 0.5 + st.tx * a, z = lz + 0.5 + st.tz * a;
      put(Math.floor((x - c.ox) * 8), Math.floor((top + 3 + h) * 8), Math.floor((z - c.oz) * 8), v);
    }
  }
}

// Streamlined straddle-beam cars (local w = 0 at the beam top; nose towards +u on head cars).
const CAR_HALF_HEAD = 6.8, CAR_HALF_MID = 6.2, CAR_GAP = 0.84;

function trainSlots(head: boolean): SlotFn {
  const half = head ? CAR_HALF_HEAD : CAR_HALF_MID;
  const nose = 3.6, uN = half - nose;
  const doors = head ? [-half + 2.3, uN - 1.6] : [-half / 2, half / 2];
  return (u, v, w) => {
    const av = Math.abs(v);
    if (u < -half || u > half) {
      // Gangway bellows towards coupled neighbours.
      if ((head && u > half) || Math.abs(u) > half + 0.42 || av > 1.0 || w < 0.5 || w > 2.7) return 0;
      return Math.floor(Math.abs(u) * 16) % 2 ? SL.TRIM : SL.DARK;
    }
    if (av < 0.8 && w < 0.32) return 0;
    const t = head && u > uN ? (u - uN) / nose : 0;
    const top = 0.85 + 2.2 * Math.sqrt(Math.max(0, 1 - t * t));
    const bot = -0.95 + 0.45 * t * t * t;
    const hw = 1.5 * Math.pow(Math.max(0, 1 - Math.pow(t, 2.6)), 1 / 2.6) - (!head || u < 0 ? roundIn(half - Math.abs(u), 0.3) : 0);
    if (hw <= 0.02) return 0;
    const wc = (top + bot) / 2, hh = (top - bot) / 2;
    const ex = av / hw, ey = (w - wc) / hh;
    const e = ex ** 4 + ey ** 4;
    if (e > 1) return 0;
    if ((1 - Math.pow(e, 0.25)) * Math.min(hw, hh) > 0.16) return SL.INTERIOR;
    if (av < 0.95 && w < 0.45) return SL.UNDER;
    if (t > 0) {
      // Nose: wrap-around windscreen, red chin sweeping forward, lamps and a gilded emblem.
      if (t > 0.95 && Math.hypot(av, w - 1.0) < 0.2) return SL.GOLD;
      if (Math.hypot(av - 0.44, w - 0.7) < 0.14 && t > 0.7) return SL.HEAD;
      const chin = 1.12 + 0.55 * t;
      if (w < chin) return SL.PAINT2;
      if (w < chin + 0.12) return SL.STRIPE;
      if (t < 0.62 && t > 0.06 && w > 1.45 && w < top - 0.12) return SL.GLASS;
      return w > 2.78 ? SL.ROOF : SL.PAINT;
    }
    if (w > 2.78) return Math.abs(u) < 2.1 && av < 0.62 ? SL.LIGHT : SL.ROOF;
    if (w < 1.12) return SL.PAINT2;
    if (w < 1.24) return SL.STRIPE;
    const band = w > 1.42 && w < 2.32;
    for (const du of doors) {
      const d = Math.abs(u - du);
      if (d < 0.66) {
        if (d > 0.6 || w > 2.42) return SL.TRIM;
        return band && d < 0.52 ? SL.GLASS : SL.PAINT;
      }
    }
    if (band) {
      if (w < 1.48 || w > 2.26) return SL.TRIM;
      if (head && u > uN - 0.35) return SL.PAINT;
      return mod(u + 0.3, 1.3) < 0.24 || Math.abs(u) > half - 0.4 ? SL.PAINT : SL.GLASS;
    }
    return SL.PAINT;
  };
}

const trainModel = (head: boolean) => model(head ? 'train:head' : 'train:mid', () => buildModel(
  -(head ? CAR_HALF_HEAD : CAR_HALF_MID) - 0.45, (head ? CAR_HALF_HEAD : CAR_HALF_MID + 0.45), -1.6, 1.6, -1.0, 3.3, trainSlots(head)));

const TRAIN_LIVERIES_V16 = [
  palette([[SL.PAINT, pk(0xf4f5f2)], [SL.PAINT2, pk(0xc22a2d)], [SL.STRIPE, pk(0xe6ecf2, 'metal', 90)], [SL.ROOF, pk(0xe2e5e3)]]),
  palette([[SL.PAINT, pk(0xf4f5f2)], [SL.PAINT2, pk(0x2d6cae)], [SL.STRIPE, pk(0x9cc9ea)], [SL.ROOF, pk(0xe2e5e3)]]),
  palette([[SL.PAINT, pk(0xdfe5ea, 'metal', 70)], [SL.PAINT2, pk(0xb8282c)], [SL.STRIPE, pk(0xf4f5f2)], [SL.ROOF, pk(0xcfd6dc, 'metal', 60)]]),
  palette([[SL.PAINT, pk(0xf1ead6)], [SL.PAINT2, pk(0xb8282c)], [SL.STRIPE, pk(AC.gold, 'metal', 90)], [SL.ROOF, pk(0xe0dccf)]]),
];

const TRAIN_LIVERY_COUNT = TRAIN_LIVERIES_V16.length;

const LIVERY_CACHE = new Map<number, Uint32Array>();
/** Train livery in the colours of its line: white, silver or cream bodies over a line-coloured skirt. */
function lineLivery(color: number, variant: number): Uint32Array {
  const key = (color & 0xffffff) * 4 + (variant & 3);
  let p = LIVERY_CACHE.get(key);
  if (p) return p;
  const skirt = pk(color);
  const v = variant & 3;
  p = v === 0 ? palette([[SL.PAINT, pk(0xf4f5f2)], [SL.PAINT2, skirt], [SL.STRIPE, pk(0xe6ecf2, 'metal', 90)], [SL.ROOF, pk(0xe2e5e3)]])
    : v === 1 ? palette([[SL.PAINT, pk(0xf4f5f2)], [SL.PAINT2, skirt], [SL.STRIPE, pk(0xf4f5f2)], [SL.ROOF, pk(0xe2e5e3)]])
    : v === 2 ? palette([[SL.PAINT, pk(0xdfe5ea, 'metal', 70)], [SL.PAINT2, skirt], [SL.STRIPE, pk(0xf4f5f2)], [SL.ROOF, pk(0xcfd6dc, 'metal', 60)]])
    : palette([[SL.PAINT, pk(0xf1ead6)], [SL.PAINT2, skirt], [SL.STRIPE, pk(AC.gold, 'metal', 90)], [SL.ROOF, pk(0xe0dccf)]]);
  LIVERY_CACHE.set(key, p);
  return p;
}

export interface TrainCar { s: number; head: boolean; rev: boolean }

/** Trains of a span: a dwell train at its own (start) station, one at a terminus end, some out on the line. */
export function planSpanTrains(world: AtomicWorld, sp: AtomicSpan, seed: number): { cars: TrainCar[]; livery: number }[] {
  const h = strHash(sp.id);
  const r = (i: number, salt: number) => ahash(h, i, salt, seed);
  const L = sp.pts[sp.pts.length - 1].s;
  const through = spanThrough(world, sp);
  const out: { cars: TrainCar[]; livery: number }[] = [];
  const make = (centre: number, nCars: number, livery: number) => {
    const lens: number[] = [];
    for (let i = 0; i < nCars; i++) lens.push(2 * (i === 0 || i === nCars - 1 ? CAR_HALF_HEAD : CAR_HALF_MID));
    const T = lens.reduce((a, b) => a + b, 0) + CAR_GAP * (nCars - 1);
    let s = centre - T / 2;
    const cars: TrainCar[] = [];
    for (let i = 0; i < nCars; i++) {
      cars.push({ s: s + lens[i] / 2, head: i === 0 || i === nCars - 1, rev: i === 0 });
      s += lens[i] + CAR_GAP;
    }
    out.push({ cars, livery });
  };
  const links = spanLinks(world, sp);
  const spawn = sp.id === 'mono:0:0';
  const liv = spawn ? 0 : Math.floor(r(0, 811) * TRAIN_LIVERY_COUNT);
  // Dwell trains straddle the station point, so the beam must run level at platform height on
  // both sides (this span, and the inbound span or the terminus stub).
  const dwellStart = levelAtStation(sp, 0, 22) && (!links.inbound || levelAtStation(links.inbound, 1, 22));
  const dwellEnd = !through[1] && levelAtStation(sp, 1, 22);
  if (dwellStart && (spawn || r(0, 812) < 0.7)) make(0, spawn || r(0, 813) < 0.55 ? 3 : 2, liv);
  if (dwellEnd && r(0, 814) < 0.6) make(L, 2, (liv + 1 + Math.floor(r(0, 815) * 3)) % TRAIN_LIVERY_COUNT);
  const mids = L > 380 ? (r(0, 816) < 0.65 ? 1 : 0) + (L > 900 && r(0, 817) < 0.5 ? 1 : 0) : 0;
  for (let q = 0; q < mids; q++) {
    const lo = 70 + q * (L - 140) / mids, hi = 70 + (q + 1) * (L - 140) / mids;
    make(lo + 25 + r(q, 818) * Math.max(0, hi - lo - 50), 2 + Math.floor(r(q, 819) * 3), Math.floor(r(q, 820) * TRAIN_LIVERY_COUNT));
  }
  return out;
}

function drawTrains(c: AtomicCanvas, world: AtomicWorld, spans: AtomicSpan[]) {
  const put = c.includeDetails ? microWriter(c) : null;
  const sorted = [...spans].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const sp of sorted) {
    const ds = sp.pts[1].s - sp.pts[0].s;
    for (const tr of planSpanTrains(world, sp, c.seed)) {
      const pal = world.layout === 'classic' ? TRAIN_LIVERIES_V16[tr.livery] : lineLivery(sp.color, tr.livery);
      for (const car of tr.cars) {
        const m = trainModel(car.head);
        const reach = (car.head ? CAR_HALF_HEAD : CAR_HALF_MID) + 0.5;
        const mid = spanVertex(sp, Math.round(car.s / ds));
        if (!c.near(mid.x, mid.z, reach + 2)) continue;
        const k0 = Math.floor((car.s - reach) / ds) - 1, k1 = Math.floor((car.s + reach) / ds) + 1;
        const { nu, nv, nw, u0, v0, w0, colStart, colData, grid } = m;
        const local = (s: number, w: number) => {
          const u = car.rev ? car.s - s : s - car.s, v = car.rev ? -w : w;
          const iu = Math.floor((u - u0) * 8), iv = Math.floor((v - v0) * 8);
          return iu < 0 || iv < 0 || iu >= nu || iv >= nv ? -1 : iu + nu * iv;
        };
        if (put) {
          sweepSpan(c, sp, k0, k1, 1.6, false, (ix, iz, s, w, top8) => {
            const col = local(s, w);
            if (col < 0) return;
            const shift = top8 + Math.round(w0 * 8);
            for (let q = colStart[col]; q < colStart[col + 1]; q++) { const e = colData[q]; put(ix, shift + (e >> 6), iz, pal[e & 63]); }
          });
        } else {
          const ids = new Map<number, number>();
          sweepSpan(c, sp, k0, k1, 1.6, true, (ix, iz, s, w, top8) => {
            const col = local(s, w);
            if (col < 0) return;
            const base = top8 / 8 + w0;
            for (let y = Math.floor(base); y <= base + nw * M; y++) {
              const iw = Math.floor((y + 0.5 - base) * 8);
              if (iw < 0 || iw >= nw) continue;
              let slot = grid[col + nu * nv * iw];
              if (!slot) continue;
              if (slot === SL.INTERIOR) slot = SL.PAINT;
              let id = ids.get(slot);
              if (id === undefined) { id = c.idForVal(pal[slot]); ids.set(slot, id); }
              c.put(c.ox + ix, y, c.oz + iz, id);
            }
          });
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Aircraft: zeppelins high over towns, small drones over streets
// ---------------------------------------------------------------------------

interface Airship {
  x: number; y: number; z: number; fx: number; fz: number; L: number; R: number; livery: number;
  vMax: number; down: number; up: number;
}

/** Hull radius profile, t = 0 tail .. 1 nose (elliptical nose, long tapering tail). */
const hullR = (t: number) => (t >= 0.62 ? Math.sqrt(Math.max(0, 1 - ((t - 0.62) / 0.38) ** 2))
  : 0.03 + 0.97 * Math.pow(Math.sin(Math.PI / 2 * clamp(t / 0.62)), 0.72));
const FIN_T0 = 0.035, FIN_T1 = 0.24, GON_T0 = 0.5, GON_T1 = 0.67, POD_T = 0.41;

function airshipGeom(a: Airship) {
  const s = a.R / 5;
  const gl = (GON_T1 - GON_T0) * a.L / 2, gc = -a.L / 2 + (GON_T0 + GON_T1) / 2 * a.L;
  const rg = a.R * hullR((GON_T0 + GON_T1) / 2);
  return {
    s, gl, gc, gw: 1.35 * s, gBot: -(rg + 2.3 * s),
    finRoot: a.R * hullR(FIN_T1), finTip: a.R * 0.95,
    up: -a.L / 2 + POD_T * a.L, vp: a.R * hullR(POD_T) + 1.55 * s, pr: 0.5 * s, plen: 1.35 * s, prop: 1.05 * s,
  };
}

/** Vertical extent [lo, hi] (relative to the axis) of the airship column at local (u, v). */
function airshipRun(a: Airship, g: ReturnType<typeof airshipGeom>, u: number, v: number, out: { lo: number; hi: number }): boolean {
  const t = (u + a.L / 2) / a.L;
  const av = Math.abs(v);
  let lo = Infinity, hi = -Infinity;
  if (t >= 0 && t <= 1) {
    const r = a.R * hullR(t);
    if (av < r) { const e = Math.sqrt(r * r - v * v); lo = -e; hi = e; }
    if (t > FIN_T0 && t < FIN_T1) {
      const rho = t > 0.1 ? lerp(g.finTip, g.finRoot, (t - 0.1) / (FIN_T1 - 0.1)) : g.finTip;
      if (av <= 0.19) { lo = Math.min(lo, -rho); hi = Math.max(hi, rho); }
      if (av <= rho) { lo = Math.min(lo, -0.19); hi = Math.max(hi, 0.19); }
    }
    // Gondola slung under the hull: rounded plan, flat keel with rounded edges.
    const du = (u - g.gc) / g.gl, dv = av / g.gw;
    if (Math.abs(du) < 1 && dv < 1 && av < r) lo = Math.min(lo, g.gBot + 0.55 * g.s * (du ** 4 + dv ** 4) + (du > 0 ? 0.6 * g.s * du * du : 0));
  }
  // Engine pods on struts at the equator, translucent spinning propeller discs behind.
  const pu = u - g.up, pv = av - g.vp;
  if (Math.abs(pu) < g.plen) {
    const e2 = g.pr * g.pr * (1 - (pu / g.plen) ** 2) - pv * pv;
    if (e2 > 0) { const e = Math.sqrt(e2); lo = Math.min(lo, -e); hi = Math.max(hi, e); }
  }
  if (Math.abs(pu) < 0.3 * g.s && av < g.vp && av > 0) { lo = Math.min(lo, -0.13); hi = Math.max(hi, 0.13); }
  if (Math.abs(pu + g.plen + 0.12) < 0.07 && Math.abs(pv) < g.prop) {
    const e = Math.sqrt(g.prop * g.prop - pv * pv);
    lo = Math.min(lo, -e); hi = Math.max(hi, e);
  }
  if (lo > hi) return false;
  out.lo = lo; out.hi = hi;
  return true;
}

const AIRSHIP_LIVERIES = [
  { hullTop: pk(0xeef2f5, 'metal', 60), hull: pk(0xdce3e9, 'metal', 60), hullLow: pk(0xc3ccd4, 'metal', 60), stripe: false },
  { hullTop: pk(0xf7f8f6), hull: pk(0xeceeeb), hullLow: pk(0xd7dbdb), stripe: true },
  { hullTop: pk(0xe9eef2, 'metal', 70), hull: pk(0xd3dbe2, 'metal', 70), hullLow: pk(0xb9c3cc, 'metal', 70), stripe: true },
];

function airshipColor(a: Airship, g: ReturnType<typeof airshipGeom>, u: number, v: number, y: number): number {
  const lv = AIRSHIP_LIVERIES[a.livery];
  const t = (u + a.L / 2) / a.L;
  const r = a.R * hullR(clamp(t));
  const av = Math.abs(v);
  const rr = Math.hypot(v, y);
  const pu = u - g.up;
  if (Math.abs(pu + g.plen + 0.12) < 0.1 && av > g.vp - g.prop - 0.2) return pk(0x9aa3ab, 'translucent', 72);
  if (Math.abs(pu) < g.plen + 0.05 && av > r + 0.2 && Math.abs(av - g.vp) < g.pr + 0.15) {
    return pu > g.plen * 0.55 ? pk(AC.crimson) : pk(0xd9e0e6, 'metal', 80);
  }
  if (rr <= r + 0.16) {
    if (t > 0.985) return pk(0xe6ecf2, 'metal', 90);
    if ((t > 0.79 && t < 0.815) || (t > 0.255 && t < 0.28)) return pk(AC.crimson);
    if (lv.stripe && t > 0.3 && t < 0.76 && Math.abs(y) < 0.3 * g.s && av > r * 0.8) return pk(AC.crimson);
    if (Math.abs(mod(u, 3.2) - 1.6) > 1.48) return lv.hullLow;
    return y > r * 0.35 ? lv.hullTop : y < -r * 0.45 ? lv.hullLow : lv.hull;
  }
  if (t > FIN_T0 - 0.01 && t < FIN_T1 && (av < 0.3 || Math.abs(y) < 0.3)) {
    const tipD = Math.max(av, Math.abs(y));
    if (Math.abs(y) < 0.3 && tipD > g.finTip - 0.35 && t < 0.1) return pk(v > 0 ? 0x5cff7a : 0xff4a3a, 'emissive', 70);
    return t < 0.095 ? pk(AC.crimson) : lv.hull;
  }
  if (y < -r + 0.1) {
    // Gondola: glazed promenade band with mullions, red keel.
    const h = y - g.gBot;
    if (h < 0.35 * g.s) return pk(AC.crimson);
    if (h > 0.75 * g.s && h < 1.55 * g.s) return Math.abs(mod(u, 1.05) - 0.52) > 0.44 ? pk(0xf3f4f1) : pk(0x3d5a6c, 'translucent', 38);
    return pk(0xf3f4f1);
  }
  return lv.hull;
}

function drawAirship(c: AtomicCanvas, put: MicroPut | null, a: Airship) {
  const g = airshipGeom(a);
  const res = put ? 8 : 1, step = 1 / res;
  const ext = Math.hypot(a.L / 2, a.vMax);
  const ix0 = Math.max(0, Math.floor((a.x - ext - c.ox) * res)), ix1 = Math.min(c.width * res - 1, Math.floor((a.x + ext - c.ox) * res));
  const iz0 = Math.max(0, Math.floor((a.z - ext - c.oz) * res)), iz1 = Math.min(c.depth * res - 1, Math.floor((a.z + ext - c.oz) * res));
  if (ix0 > ix1 || iz0 > iz1) return;
  const W = ix1 - ix0 + 3, D = iz1 - iz0 + 3;
  const lo = new Float32Array(W * D).fill(NaN), hi = new Float32Array(W * D);
  const run = { lo: 0, hi: 0 };
  for (let jz = 0; jz < D; jz++) {
    const dz = c.oz + (iz0 - 1 + jz + 0.5) * step - a.z;
    for (let jx = 0; jx < W; jx++) {
      const dx = c.ox + (ix0 - 1 + jx + 0.5) * step - a.x;
      const u = dx * a.fx + dz * a.fz, v = -dx * a.fz + dz * a.fx;
      if (Math.abs(v) > a.vMax || Math.abs(u) > a.L / 2 + 0.5) continue;
      if (airshipRun(a, g, u, v, run)) { lo[jx + jz * W] = run.lo; hi[jx + jz * W] = run.hi; }
    }
  }
  const ids = new Map<number, number>();
  for (let jz = 1; jz < D - 1; jz++) {
    const dz = c.oz + (iz0 - 1 + jz + 0.5) * step - a.z;
    for (let jx = 1; jx < W - 1; jx++) {
      const i = jx + jz * W;
      if (Number.isNaN(lo[i])) continue;
      const dx = c.ox + (ix0 - 1 + jx + 0.5) * step - a.x;
      const u = dx * a.fx + dz * a.fz, v = -dx * a.fz + dz * a.fx;
      const top = Math.floor((a.y + hi[i]) * res - 0.5), bot = Math.ceil((a.y + lo[i]) * res - 0.5);
      if (bot > top) continue;
      const ix = ix0 - 1 + jx, iz = iz0 - 1 + jz;
      if (!put) {
        for (let y = bot; y <= top; y++) {
          const val = airshipColor(a, g, u, v, y + 0.5 - a.y);
          let id = ids.get(val);
          if (id === undefined) { id = c.idForVal(val); ids.set(val, id); }
          c.put(c.ox + ix, y, c.oz + iz, id);
        }
        continue;
      }
      let nTop = Infinity, nBot = -Infinity;
      for (const j of [i - 1, i + 1, i - W, i + W]) {
        if (Number.isNaN(lo[j])) { nTop = -Infinity; nBot = Infinity; break; }
        nTop = Math.min(nTop, Math.floor((a.y + hi[j]) * 8 - 0.5));
        nBot = Math.max(nBot, Math.ceil((a.y + lo[j]) * 8 - 0.5));
      }
      const tLo = Math.max(bot, Math.min(top, nTop + 1)), bHi = Math.min(top, Math.max(bot, nBot - 1));
      for (let y = bot; y <= top; y++) {
        if (y > bHi && y < tLo) { y = tLo - 1; continue; }
        put(ix, y, iz, airshipColor(a, g, u, v, (y + 0.5) / 8 - a.y));
      }
    }
  }
}

const AIRSHIP_CACHE = new WeakMap<AtomicWorld, Map<string, Airship[]>>();
const DRONE_CACHE = new WeakMap<AtomicWorld, Map<string, Drone[]>>();
const BOAT_CACHE = new WeakMap<AtomicWorld, Map<string, Boat[]>>();

function cached<T>(store: WeakMap<AtomicWorld, Map<string, T>>, world: AtomicWorld, key: string, make: () => T): T {
  let m = store.get(world);
  if (!m) { m = new Map(); store.set(world, m); }
  let v = m.get(key);
  if (v === undefined) { v = make(); m.set(key, v); }
  return v;
}

/** Zeppelins of a town in canonical coordinates (0-2 per town; two over the spawn town). */
function townAirships(world: AtomicWorld, a: number, b: number): Airship[] {
  return cached(AIRSHIP_CACHE, world, `${a}:${b}`, () => {
    const n = world.node(a, b);
    if (n.kind !== 'town') return [];
    const seed = world.seed;
    const r = (q: number, salt: number) => ahash(a * 8 + q, b, salt, seed);
    const h = r(7, 901);
    const count = a === 0 && b === 0 ? 2 : h < 0.35 ? 0 : h < 0.8 ? 1 : 2;
    const out: Airship[] = [];
    for (let q = 0; q < count; q++) {
      const L = a === 0 && b === 0 ? [52, 40][q] : [32, 40, 48, 56][Math.floor(r(q, 902) * 4)];
      const R = L * 0.115;
      const ang = r(q, 903) * TAU, dist = (0.15 + 0.6 * r(q, 904)) * (n.R + 40);
      const hd = (a === 0 && b === 0 && q === 0) ? 1.35 : r(q, 905) * TAU;
      const sh: Airship = {
        x: n.x + Math.cos(ang) * dist, z: n.z + Math.sin(ang) * dist, y: 0, fx: Math.cos(hd), fz: Math.sin(hd),
        L, R, livery: Math.floor(r(q, 906) * AIRSHIP_LIVERIES.length), vMax: 0, down: 0, up: 0,
      };
      const g = airshipGeom(sh);
      sh.vMax = Math.max(g.finTip, g.vp + g.prop) + 0.5;
      sh.down = Math.max(g.finTip, -g.gBot) + 0.3;
      sh.up = g.finTip + 0.3;
      // Clear terrain, towers and the central landmark with room to spare.
      let tmax = -Infinity;
      for (let u = -L / 2; u <= L / 2; u += L / 6) for (const v of [-sh.vMax, 0, sh.vMax]) {
        tmax = Math.max(tmax, world.terrain(sh.x + sh.fx * u - sh.fz * v, sh.z + sh.fz * u + sh.fx * v));
      }
      const ex = n.x - sh.x, ez = n.z - sh.z;
      const along = clamp(ex * sh.fx + ez * sh.fz, -L / 2, L / 2);
      const nearCentre = Math.hypot(ex - sh.fx * along, ez - sh.fz * along) < n.plazaR + 20 + sh.vMax;
      const bottomMin = Math.max(tmax + 34, n.H + (nearCentre ? 112 : 80));
      const band = (a + b) % 2 === 0 ? 100 : 146;
      sh.y = Math.max(band + r(q, 907) * 28, bottomMin + sh.down);
      if (sh.y + sh.up > 250) continue;
      if (out.some(o => Math.hypot(o.x - sh.x, o.z - sh.z) < (o.L + L) / 2 + 8 && Math.abs(o.y - sh.y) < o.down + sh.up + 6)) {
        sh.y = Math.max(...out.map(o => o.y + o.up)) + sh.down + 8;
        if (sh.y + sh.up > 250) continue;
      }
      out.push(sh);
    }
    return out;
  });
}

interface Drone { x: number; y: number; z: number; fx: number; fz: number; kind: number }

/** Drones hovering above town streets, 12-22 m up (above lamps and banners, below the monorail). */
function townDrones(world: AtomicWorld, a: number, b: number): Drone[] {
  return cached(DRONE_CACHE, world, `${a}:${b}`, () => {
    const n = world.node(a, b);
    if (n.kind !== 'town') return [];
    const decks = world.nodePlan(a, b).decks.filter(d => d.kind !== 'lane' && d.kind !== 'trunk').sort((p, q) => (p.id < q.id ? -1 : 1));
    if (!decks.length) return [];
    const r = (q: number, salt: number) => ahash(a * 16 + q, b, salt, world.seed);
    const out: Drone[] = [];
    const count = 3 + Math.floor(r(15, 921) * 4);
    for (let q = 0; q < count; q++) {
      const d = decks[Math.floor(r(q, 922) * decks.length)];
      const k = Math.floor(r(q, 923) * d.pts.length);
      const p = d.pts[k];
      const w = (r(q, 924) - 0.5) * 2 * Math.min(3, d.road - 1);
      const x = p.x - p.tz * w, z = p.z + p.tx * w, y = n.H + 13 + r(q, 925) * 9;
      if (out.some(o => Math.hypot(o.x - x, o.z - z, o.y - y) < 6)) continue;
      const hd = r(q, 926) * TAU;
      out.push({ x, y, z, fx: Math.cos(hd), fz: Math.sin(hd), kind: r(q, 927) < 0.5 ? 0 : 1 });
    }
    return out;
  });
}

/** Saucer drone (kind 0) and four-rotor "bee" drone (kind 1), local w = 0 at the underside. */
function droneSlots(kind: number): SlotFn {
  if (kind === 0) {
    return (u, v, w) => {
      const r = Math.hypot(u, v);
      if ((r / 0.76) ** 2 + ((w - 0.4) / 0.19) ** 2 <= 1) {
        if (Math.abs(w - 0.4) < 0.07 && r > 0.6) return SL.CHROME;
        if (w < 0.3 && r > 0.22 && r < 0.4) return SL.GLOW;
        return w > 0.4 ? SL.WHITE : SL.LIGHT;
      }
      if (w >= 0.55 && Math.hypot(r, w - 0.55) < 0.3) return Math.hypot(r, w - 0.55) > 0.2 ? SL.GLASS : SL.RED;
      if (r < 0.06 && w > 0.84 && w < 1.12) return w > 1.04 ? SL.TAIL : SL.CHROME;
      for (let q = 0; q < 3; q++) {
        const ang = q * TAU / 3;
        if (sdCapsule(u, w, v, Math.cos(ang) * 0.3, 0.26, Math.sin(ang) * 0.3, Math.cos(ang) * 0.42, 0.02, Math.sin(ang) * 0.42, 0.05, 0.04) < 0) return SL.LIGHT;
      }
      return 0;
    };
  }
  return (u, v, w) => {
    const e = (u / 0.46) ** 2 + (v / 0.3) ** 2 + ((w - 0.5) / 0.28) ** 2;
    if (e <= 1) {
      if (u > 0.3 && Math.abs(v) < 0.13 && Math.abs(w - 0.52) < 0.1) return SL.GLOW;
      if (Math.abs(u + 0.05) < 0.07) return SL.RED;
      return w > 0.5 ? SL.WHITE : SL.LIGHT;
    }
    for (const su of [-1, 1]) for (const sv of [-1, 1]) {
      const cu = su * 0.56, cv = sv * 0.56;
      if (sdCapsule(u, w, v, su * 0.2, 0.55, sv * 0.14, cu, 0.6, cv, 0.06, 0.05) < 0) return SL.WHITE;
      const rr = Math.hypot(u - cu, v - cv);
      if (Math.abs(rr - 0.3) < 0.06 && Math.abs(w - 0.6) < 0.08) return su > 0 ? SL.RED : SL.WHITE;
      if (rr < 0.25 && Math.abs(w - 0.6) < 0.05) return SL.PROP;
    }
    if (Math.abs(u) < 0.05 && Math.abs(v) < 0.05 && w > 0.1 && w < 0.24) return SL.DARK;
    return 0;
  };
}
const droneModel = (kind: number) => model(`drone:${kind}`, () => buildModel(-0.95, 0.95, -0.95, 0.95, 0, 1.25, droneSlots(kind)));
const DRONE_PAL = palette([]);

// ---------------------------------------------------------------------------
// Boats: a white lake steamer and motor launches on town lakes
// ---------------------------------------------------------------------------

interface Boat { x: number; z: number; fx: number; fz: number; kind: number; pal: number }

function launchSlots(): SlotFn {
  return (u, v, w) => {
    const av = Math.abs(v);
    if (Math.hypot(u + 2.5, v) < 0.05 && w > 0.66 && w < 1.85) return SL.POLE;
    if (u < -2.5 && u > -3.05 && Math.abs(v) < 0.04 && w > 1.45 && w < 1.8) return SL.FLAG;
    const t = u / 2.8;
    if (t < -1 || t > 1) return 0;
    const hb = 0.95 * (t > 0.1 ? 1 - ((t - 0.1) / 0.9) ** 1.7 : 1);
    const deck = 0.66 + 0.2 * Math.max(0, t) ** 2;
    if (av > hb) return 0;
    if (w > deck) {
      if (u > 0.36 && u < 0.5 && av < hb - 0.1 && w < deck + 0.38) return w > deck + 0.3 ? SL.CHROME : SL.GLASS;
      return 0;
    }
    if (u > -1.95 && u < 0.36 && av < hb - 0.15 && w > 0.3) {
      if (w < 0.6 && av < hb - 0.24 && ((u > -1.75 && u < -1.3) || (u > -0.6 && u < -0.15))) return SL.RED;
      return 0;
    }
    if (w < 0.13) return SL.RED;
    if (w > deck - 0.13) return u > 0.36 ? SL.DECK : SL.WHITE;
    if (Math.abs(w - 0.42) < 0.06) return SL.STRIPE;
    return SL.PAINT;
  };
}

function steamerSlots(): SlotFn {
  return (u, v, w) => {
    const av = Math.abs(v);
    if (Math.hypot(u + 7.35, v) < 0.06 && w > 1.0 && w < 3.9) return SL.POLE;
    if (u < -7.35 && u > -8.15 && Math.abs(v) < 0.04 && w > 3.2 && w < 3.85) return SL.FLAG;
    const t = u / 8;
    if (t < -1 || t > 1) return 0;
    let hb = 1.92;
    if (t > 0.45) hb *= 1 - ((t - 0.45) / 0.55) ** 1.8;
    if (t < -0.82) hb *= Math.sqrt(Math.max(0, 1 - ((t + 0.82) / 0.18) ** 2));
    const deck = 1.05 + 0.3 * Math.max(0, (t - 0.5) / 0.5) ** 2;
    if (w <= deck && av <= hb) {
      if (w < 0.22) return SL.RED;
      if (w > deck - 0.13) return SL.WHITE;
      return w < 0.72 ? SL.PAINT2 : SL.WHITE;
    }
    // Saloon deckhouse with a continuous window band; railing round the upper deck.
    const s0 = -6.1, s1 = 4.3, sw = 1.6;
    if (u > s0 && u < s1 && w > deck && w < 3.25) {
      const dS = sw - av, dF = s1 - u, dR = u - s0, dT = 3.25 - w;
      if (roundedInside(0.3, dS, dF, dR)) {
        const dm = Math.min(dS, dF, dR, dT);
        if (dm > 0.15) return SL.INTERIOR;
        if (dT === dm) return SL.WHITE;
        if (w > 1.65 && w < 2.65 && mod(u, 0.95) > 0.14) return SL.GLASS;
        if (Math.abs(w - 1.45) < 0.07) return SL.STRIPE;
        return SL.WHITE;
      }
    }
    if (u > s0 + 0.2 && u < s1 - 0.2 && w >= 3.25 && w < 3.95 && Math.abs(av - (sw - 0.1)) < 0.07) {
      return w > 3.82 || mod(u, 0.6) < 0.13 ? SL.WHITE : 0;
    }
    // Wheelhouse, funnel and mast.
    if (u > 1.5 && u < 3.7 && av < 1.15 && w >= 3.25 && w < 5.0) {
      const side = Math.min(1.15 - av, 3.7 - u, u - 1.5);
      const dm = Math.min(side, 5.0 - w);
      if (dm > 0.15) return SL.INTERIOR;
      if (w > 4.86) return SL.RED;
      if (w > 3.95 && w < 4.65 && side === dm) return SL.GLASS;
      return SL.WHITE;
    }
    if (Math.hypot(u + 0.8, v) < 0.42 && w >= 3.25 && w < 5.7) return w > 5.4 ? SL.DARK : w > 4.9 && w < 5.1 ? SL.WHITE : SL.RED;
    if (Math.hypot(u - 2.6, v) < 0.05 && w >= 5.0 && w < 6.2) return SL.POLE;
    return 0;
  };
}

const boatModel = (kind: number) => kind === 1
  ? model('boat:steamer', () => buildModel(-8.2, 8.1, -2.0, 2.0, 0, 6.3, steamerSlots()))
  : model('boat:launch', () => buildModel(-3.1, 2.85, -1.0, 1.0, 0, 1.9, launchSlots()));
const BOAT_PALS = [
  [palette([[SL.PAINT, pk(0xf4f5f2)], [SL.STRIPE, pk(AC.crimson)]]), palette([[SL.PAINT, pk(0x2f5f9e)], [SL.STRIPE, pk(0xf4f5f2)]]),
    palette([[SL.PAINT, pk(0xa36f3e)], [SL.STRIPE, pk(0xe6ecf2, 'metal', 90)]]), palette([[SL.PAINT, pk(0xf4f5f2)], [SL.STRIPE, pk(0x2f64a3)]])],
  [palette([[SL.PAINT2, pk(0x2c4d7a)], [SL.STRIPE, pk(AC.crimson)]]), palette([[SL.PAINT2, pk(0x2f6b4f)], [SL.STRIPE, pk(AC.crimson)]]),
    palette([[SL.PAINT2, pk(0x8a2a2a)], [SL.STRIPE, pk(0x2f64a3)]])],
];

/** Boats of a lakeside town (canonical coordinates), clear of the pier side and the sailboats. */
function townBoats(world: AtomicWorld, a: number, b: number): Boat[] {
  return cached(BOAT_CACHE, world, `${a}:${b}`, () => {
    const n = world.node(a, b);
    const lk = n.lake;
    if (!lk) return [];
    const r = (q: number, salt: number) => ahash(a * 64 + q, b, salt, world.seed);
    const townA = Math.atan2(n.z - lk.z, n.x - lk.x);
    const sails: [number, number][] = [];
    for (let q = 0; q < (lk.r >= 60 ? 2 : 1); q++) {
      const ang = ((n.salt * 0.618 + q * 2.3) % 1) * TAU, rad = lk.r * (q === 0 ? 0.22 : 0.48);
      sails.push([lk.x + Math.cos(ang) * rad, lk.z + Math.sin(ang) * rad]);
    }
    const out: Boat[] = [];
    const ux = n.park ? n.park.ux : 1, uz = n.park ? n.park.uz : 0;
    const vx = -uz, vz = ux, kEll = lk.k ?? 1;
    const pierAng = n.park ? Math.PI : townA;
    const kinds = lk.r >= 60 ? [1, 0, 0] : [0];
    kinds.forEach((kind, q) => {
      const len = kind === 1 ? 16.4 : 6, beam = kind === 1 ? 4 : 2;
      for (let tries = 0; tries < 6; tries++) {
        const ang = r(q * 8 + tries, 931) * TAU;
        if (Math.abs(Math.atan2(Math.sin(ang - pierAng), Math.cos(ang - pierAng))) < 0.55) continue;
        const rad = lk.r * (kind === 1 ? 0.36 + r(q * 8 + tries, 932) * 0.24 : 0.26 + r(q * 8 + tries, 932) * 0.44);
        const lu = Math.cos(ang) * rad * kEll, lv = Math.sin(ang) * rad;
        const x = lk.x + ux * lu + vx * lv, z = lk.z + uz * lu + vz * lv;
        const hd = Math.atan2(uz * (-Math.sin(ang) * kEll) + vz * Math.cos(ang), ux * (-Math.sin(ang) * kEll) + vx * Math.cos(ang))
          + (r(q * 8 + tries, 933) - 0.5) * 0.8;
        const fx = Math.cos(hd), fz = Math.sin(hd);
        let ok = true;
        for (let u = -len / 2 - 2; u <= len / 2 + 2 && ok; u += 2) for (const v of [-beam / 2 - 1, 0, beam / 2 + 1]) {
          if (world.terrain(x + fx * u - fz * v, z + fz * u + fx * v) > ATOMIC_WATER - 1.2) { ok = false; break; }
        }
        if (!ok || sails.some(([sx, sz]) => Math.hypot(sx - x, sz - z) < len / 2 + 9)) continue;
        if (out.some(o => Math.hypot(o.x - x, o.z - z) < 16)) continue;
        out.push({ x, z, fx, fz, kind, pal: Math.floor(r(q, 934) * BOAT_PALS[kind].length) });
        break;
      }
    });
    return out;
  });
}

// ---------------------------------------------------------------------------
// Entry point (called once per tile from rasterizeAtomic, after the monorail pass)
// ---------------------------------------------------------------------------

export function drawVehicles(c: AtomicCanvas, world: AtomicWorld, decks: AtomicDeck[], plans: AtomicNodePlan[], spans: AtomicSpan[],
  maskAt: (x: number, z: number) => number, bits: VehicleMaskBits) {
  drawTrains(c, world, spans);
  const put = c.includeDetails ? microWriter(c) : null;
  if (put) drawTraffic(c, put, decks);
  // Zeppelins: world-addressed per town site on the 512 m lattice around the crop.
  const reach = 420;
  for (let i = Math.floor((c.ox - reach) / CELL); i <= Math.floor((c.X1 + reach) / CELL); i++) {
    for (let j = Math.floor((c.oz - reach) / CELL); j <= Math.floor((c.Z1 + reach) / CELL); j++) {
      const a = mod(i, NI), b = mod(j, NJ);
      const dx = ((i - a) / NI) * ATOMIC_W, dz = ((j - b) / NJ) * ATOMIC_D;
      for (const sh of townAirships(world, a, b)) {
        const x = sh.x + dx, z = sh.z + dz;
        if (!c.near(x, z, Math.hypot(sh.L / 2, sh.vMax) + 1)) continue;
        drawAirship(c, put, { ...sh, x, z });
      }
    }
  }
  if (!put) return;
  for (const pl of plans) {
    const n: AtomicNode = pl.node;
    const a = mod(n.i, NI), b = mod(n.j, NJ);
    const dx = ((n.i - a) / NI) * ATOMIC_W, dz = ((n.j - b) / NJ) * ATOMIC_D;
    for (const d of townDrones(world, a, b)) {
      const x = d.x + dx, z = d.z + dz;
      if (c.near(x, z, 2)) stampModel(c, put, droneModel(d.kind), { x, z, fx: d.fx, fz: d.fz, y: d.y, grade: 0 }, DRONE_PAL);
    }
    for (const bt of townBoats(world, a, b)) {
      const x = bt.x + dx, z = bt.z + dz;
      if (!c.near(x, z, 10)) continue;
      let clear = true;
      for (let u = -8; u <= 8 && clear; u += 4) if (maskAt(x + bt.fx * u, z + bt.fz * u) & (bits.road | bits.buffer)) clear = false;
      if (clear) stampModel(c, put, boatModel(bt.kind), { x, z, fx: bt.fx, fz: bt.fz, y: ATOMIC_WATER + 1, grade: 0 }, BOAT_PALS[bt.kind][bt.pal]);
    }
  }
}
