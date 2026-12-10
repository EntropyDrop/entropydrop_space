/** Atomic - voxel canvas shared by the terrain, road and architecture passes.
 *
 * Mirrors Skyweave's raster conventions exactly (so the same chunk adapter applies):
 *   - `cells` holds palette ids of 1 m voxels in an (x, z, y) layer layout;
 *   - `mBricks` holds 8x8x8 micro-voxel bricks keyed by their 1 m cell index, each slot
 *     packing (color << 8) | (spaceMaterialId + 1);
 *   - space material ids: 0 normal, 2..101 translucent, 102..201 emissive, 202..212 metal.
 */

import { metalVoxelMaterialId, VoxelMaterialIds } from '../../voxel/VoxelMaterials.ts';
import { encodeSpaceMaterialId, type WeaveMaterialKind } from '../skyweave/SkyweaveInterchange.ts';
import { ahash, centered, ATOMIC_W, ATOMIC_D } from './AtomicPlan.ts';

export const M = 0.125;

export type AtomicMaterialKind = WeaveMaterialKind | 'metal';

export interface AtomicPaletteEntry {
  color: number;
  material: AtomicMaterialKind;
  materialId: number;
}

export const AC = {
  grassSun: 0x72a23f, grassMid: 0x5f9137, grassLush: 0x4d7f2d, grassDeep: 0x3d6a26, grassDry: 0x8f9c48,
  /** Valley meadow ramp, shade to sun, with small steps so neighbouring cells blend. */
  grassRamp: [0x4a8630, 0x528f33, 0x5a9836, 0x62a03a, 0x6aa73d, 0x73ad41, 0x7db446],
  /** Alpine pasture ramp (cooler, slightly olive). */
  alpineRamp: [0x5b7f38, 0x65893d, 0x6f9242, 0x7a9a48, 0x86a04f],
  lawn: 0x67a83f, lawnDark: 0x58963a,
  soil: 0x6a543e, sand: 0xd4c391, pebble: 0x8f8b80, lakebed: 0x6d6a58,
  rockLight: 0xaab3bc, rockMid: 0x8a949f, rockDark: 0x69737f, rockShadow: 0x525c68,
  snow: 0xf3f7fb, snowMid: 0xe1eaf2, snowShade: 0xc9d8e6,
  water: 0x2f7fa6, waterShallow: 0x55aac2,
  asphalt: 0x4a4d52, asphaltTown: 0x575a5e, asphaltLane: 0x77746c,
  paving: 0xdcd5c6, pavingAlt: 0xcbc2b1, pavingDark: 0xa99f8e, kerb: 0xbcb6ab,
  paint: 0xf2f2ea, paintYellow: 0xe9c34a,
  concrete: 0xcfcbc2, concreteShade: 0xa6a39b, girder: 0xc2beb4, pier: 0xd5d0c5,
  embank: 0x7e8a4e,
  limeBright: 0xf0ebdf, lime: 0xe2dbcc, limeWarm: 0xd5cab6, limeShade: 0xb9b0a0,
  cream: 0xece0bf, pastelYellow: 0xe8d39b, pastelPink: 0xe4bcac, mint: 0xc3dbc9, sky: 0xc5d9e6,
  terracotta: 0xb8664a, roofRed: 0x9e3d2e, roofSlate: 0x5f6771, roofCopper: 0x6fa58f, roofGreen: 0x4f7d5a,
  crimson: 0xc0282a, crimsonDark: 0x8f1b1b, brass: 0xcfa452, brassDark: 0x9c7634, gold: 0xe2bd57,
  chromeSpec: 0xf4f8fb, chromeBright: 0xdde4eb, chromeMid: 0xbac4cf, chromeShade: 0x939faa, chromeDark: 0x6c7885,
  windowDark: 0x2b4050, windowBlue: 0x3d6582, glass: 0xa8d4ea, domeGlass: 0xbde3f6,
  wood: 0x8a6440, woodDark: 0x5f4630, bark: 0x5d4a3a, birchBark: 0xe3e1d8, birchMark: 0x3f3a35,
  leafDeep: 0x2a5424, leafMid: 0x3f7230, leafBright: 0x5e9a3c, leafSun: 0x82b850,
  pineDeep: 0x1f4430, pineMid: 0x2e5e40, pineBright: 0x447a52,
  cypDeep: 0x203f26, cypMid: 0x2e5a33, cypBright: 0x447a44,
  appleRed: 0xc8352b, poppy: 0xd8352a, daisy: 0xf4f1e6, buttercup: 0xf0cf3c, cornflower: 0x5a7fd6, clover: 0xc86fa6,
  lampGlow: 0xffe7b8, lampWarm: 0xffd58c, steel: 0x58626c, steelLight: 0x8c96a0, iron: 0x2f3438,
};

/** Building facade palettes: [wall, wallAlt, trim, roof, window]. */
export const STYLE_PALETTES = [
  { wall: 0xebe5d8, alt: 0xddd5c4, trim: 0xfaf7f0, roof: 0x9e3d2e, base: 0xc9bfac, accent: 0xc0282a },
  { wall: 0xead8a8, alt: 0xdcc58e, trim: 0xf7f0de, roof: 0x5f6771, base: 0xc2ad83, accent: 0xc0282a },
  { wall: 0xe6c2b2, alt: 0xd6ab98, trim: 0xf6ece4, roof: 0x6fa58f, base: 0xbf9886, accent: 0xcfa452 },
  { wall: 0xcfe0d3, alt: 0xb8cfbf, trim: 0xf3f6f1, roof: 0x9e3d2e, base: 0xa7b9aa, accent: 0xc0282a },
  { wall: 0xe9e9e4, alt: 0xd2d5d6, trim: 0xffffff, roof: 0x4f7d5a, base: 0xb5b8b8, accent: 0x2f6fb0 },
];

export interface AtomicCanvas {
  seed: number;
  includeDetails: boolean;
  ox: number; oz: number; X1: number; Z1: number;
  width: number; depth: number; layer: number; ceiling: number;
  cells: Uint16Array;
  palette: AtomicPaletteEntry[];
  terrainId: Uint8Array;
  mBricks: Map<number, Uint32Array>;
  /** Ground top (y of the highest natural cell) per raster column. */
  tmap: Int16Array;
  normalMat(color: number, terrain?: boolean): number;
  glassMat(color: number, transparency: number): number;
  glowMat(color: number, emission: number): number;
  metalMat(color: number, polish?: number): number;
  idForVal(val: number): number;
  get(lx: number, y: number, lz: number): number;
  getW(x: number, y: number, z: number): number;
  put(x: number, y: number, z: number, id: number): void;
  putIfAir(x: number, y: number, z: number, id: number): void;
  putSoft(x: number, y: number, z: number, id: number): void;
  clear(x: number, y: number, z: number): void;
  boxId(x: number, y: number, z: number, w: number, h: number, d: number, id: number): void;
  inCrop(x: number, z: number): boolean;
  near(x: number, z: number, rx: number, rz?: number): boolean;
  pack(color: number, kind?: AtomicMaterialKind, level?: number): number;
  microRaw(ix: number, iy: number, iz: number, val: number): void;
  microRawIfEmpty(ix: number, iy: number, iz: number, val: number): void;
  micro(x: number, y: number, z: number, val: number): void;
  microIfEmpty(x: number, y: number, z: number, val: number): void;
  microBox(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, val: number): void;
  microLine(ax: number, ay: number, az: number, bx: number, by: number, bz: number, val: number, thick?: number): void;
  hashAt(x: number, z: number, salt: number): number;
  terrainAt(x: number, z: number): number;
  /** Rasterise an implicit solid: 1 m cells where fully inside, a 0.125 m shell at the surface. */
  solid(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number,
    sdf: (x: number, y: number, z: number) => number,
    color: (x: number, y: number, z: number) => number, shell?: number): void;
}

export function createCanvas(seed: number, ox: number, oz: number, width: number, depth: number, ceiling: number,
  includeDetails: boolean, terrainFn: (x: number, z: number) => number): AtomicCanvas {
  const layer = width * depth;
  const X1 = ox + width, Z1 = oz + depth;
  const cells = new Uint16Array(layer * ceiling);
  const palette: AtomicPaletteEntry[] = [{ color: 0, material: 'normal', materialId: 0 }];
  const ids = new Map<number, number>();
  const terrainId = new Uint8Array(65536);
  const mBricks = new Map<number, Uint32Array>();
  const tmap = new Int16Array(layer);
  const mw = width * 8, md = depth * 8, mh = ceiling * 8;

  const matFor = (color: number, mid: number, material: AtomicMaterialKind, terrain = false) => {
    const key = color * 256 + mid;
    const old = ids.get(key);
    if (old) return old;
    const id = palette.length;
    ids.set(key, id);
    palette.push({ color, material, materialId: mid });
    if (terrain) terrainId[id] = 1;
    return id;
  };
  const terrainMats = new Map<number, number>();
  const c: AtomicCanvas = {
    seed, includeDetails, ox, oz, X1, Z1, width, depth, layer, ceiling, cells, palette, terrainId, mBricks, tmap,
    normalMat(color, terrain = false) {
      if (terrain) {
        const old = terrainMats.get(color);
        if (old) return old;
        // Terrain ids are kept distinct from structural ids of the same colour.
        const id = palette.length;
        palette.push({ color, material: 'normal', materialId: 0 });
        terrainId[id] = 1;
        terrainMats.set(color, id);
        return id;
      }
      return matFor(color, 0, 'normal');
    },
    glassMat(color, transparency) {
      const t = Math.max(1, Math.min(100, Math.round(transparency)));
      return matFor(color, t + 1, 'translucent');
    },
    glowMat(color, emission) {
      const e = Math.max(1, Math.min(100, Math.round(emission)));
      return matFor(color, e + 101, 'emissive');
    },
    metalMat(color, polish = 70) {
      return matFor(color, metalVoxelMaterialId(polish), 'metal');
    },
    idForVal(val) {
      const color = val >>> 8, mid = (val & 255) - 1;
      if (mid === 0) return matFor(color, 0, 'normal');
      if (mid >= VoxelMaterialIds.METAL_MIN) return matFor(color, mid, 'metal');
      return matFor(color, mid, mid >= 102 ? 'emissive' : 'translucent');
    },
    get(lx, y, lz) {
      return lx >= 0 && lx < width && lz >= 0 && lz < depth && y >= 0 && y < ceiling ? cells[lx + lz * width + y * layer] : 0;
    },
    getW(x, y, z) {
      return c.get(Math.floor(x) - ox, Math.floor(y), Math.floor(z) - oz);
    },
    put(x, y, z, id) {
      const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
      y = Math.floor(y);
      if (lx < 0 || lx >= width || lz < 0 || lz >= depth || y < 0 || y >= ceiling) return;
      cells[lx + lz * width + y * layer] = id;
    },
    putIfAir(x, y, z, id) {
      const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
      y = Math.floor(y);
      if (lx < 0 || lx >= width || lz < 0 || lz >= depth || y < 0 || y >= ceiling) return;
      const i = lx + lz * width + y * layer;
      if (!cells[i]) cells[i] = id;
    },
    putSoft(x, y, z, id) {
      const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
      y = Math.floor(y);
      if (lx < 0 || lx >= width || lz < 0 || lz >= depth || y < 0 || y >= ceiling) return;
      const i = lx + lz * width + y * layer;
      if (!cells[i] || terrainId[cells[i]] || palette[cells[i]].material === 'translucent') cells[i] = id;
    },
    clear(x, y, z) {
      const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
      y = Math.floor(y);
      if (lx < 0 || lx >= width || lz < 0 || lz >= depth || y < 0 || y >= ceiling) return;
      const key = lx + lz * width + y * layer;
      cells[key] = 0;
      mBricks.delete(key);
    },
    boxId(x, y, z, w, h, d, id) {
      const x0 = Math.max(0, Math.floor(x) - ox), x1 = Math.min(width, Math.floor(x + w) - ox);
      const z0 = Math.max(0, Math.floor(z) - oz), z1 = Math.min(depth, Math.floor(z + d) - oz);
      const y0 = Math.max(0, Math.floor(y)), y1 = Math.min(ceiling, Math.floor(y + h));
      if (x0 >= x1 || z0 >= z1 || y0 >= y1) return;
      for (let iy = y0; iy < y1; iy++) for (let iz = z0; iz < z1; iz++) cells.fill(id, x0 + iz * width + iy * layer, x1 + iz * width + iy * layer);
    },
    inCrop(x, z) { return x >= ox && x < X1 && z >= oz && z < Z1; },
    near(x, z, rx, rz = rx) { return x + rx >= ox && x - rx < X1 && z + rz >= oz && z - rz < Z1; },
    pack(color, kind = 'normal', level = 0) {
      const mid = kind === 'normal' ? 0
        : kind === 'metal' ? metalVoxelMaterialId(level)
        : encodeSpaceMaterialId(kind, level);
      return (((color & 0xffffff) << 8) | ((mid + 1) & 0xff)) >>> 0;
    },
    microRaw(ix, iy, iz, val) {
      if (!includeDetails || ix < 0 || iz < 0 || ix >= mw || iz >= md || iy < 0 || iy >= mh) return;
      const bKey = (ix >> 3) + (iz >> 3) * width + (iy >> 3) * layer;
      let brick = mBricks.get(bKey);
      if (!brick) { brick = new Uint32Array(512); mBricks.set(bKey, brick); }
      brick[((iy & 7) << 6) | ((iz & 7) << 3) | (ix & 7)] = val;
    },
    microRawIfEmpty(ix, iy, iz, val) {
      if (!includeDetails || ix < 0 || iz < 0 || ix >= mw || iz >= md || iy < 0 || iy >= mh) return;
      const bKey = (ix >> 3) + (iz >> 3) * width + (iy >> 3) * layer;
      let brick = mBricks.get(bKey);
      if (!brick) { brick = new Uint32Array(512); mBricks.set(bKey, brick); }
      const slot = ((iy & 7) << 6) | ((iz & 7) << 3) | (ix & 7);
      if (!brick[slot]) brick[slot] = val;
    },
    micro(x, y, z, val) {
      c.microRaw(Math.floor((x - ox) * 8), Math.floor(y * 8), Math.floor((z - oz) * 8), val);
    },
    microIfEmpty(x, y, z, val) {
      c.microRawIfEmpty(Math.floor((x - ox) * 8), Math.floor(y * 8), Math.floor((z - oz) * 8), val);
    },
    microBox(x0, y0, z0, x1, y1, z1, val) {
      if (!includeDetails) return;
      const ix0 = Math.max(0, Math.round((x0 - ox) * 8)), ix1 = Math.min(mw, Math.round((x1 - ox) * 8));
      const iz0 = Math.max(0, Math.round((z0 - oz) * 8)), iz1 = Math.min(md, Math.round((z1 - oz) * 8));
      const iy0 = Math.max(0, Math.round(y0 * 8)), iy1 = Math.min(mh, Math.round(y1 * 8));
      for (let iy = iy0; iy < iy1; iy++) for (let iz = iz0; iz < iz1; iz++) for (let ix = ix0; ix < ix1; ix++) c.microRaw(ix, iy, iz, val);
    },
    microLine(ax, ay, az, bx, by, bz, val, thick = 1) {
      if (!includeDetails) return;
      if (!c.near((ax + bx) / 2, (az + bz) / 2, Math.abs(ax - bx) / 2 + 1, Math.abs(az - bz) / 2 + 1)) return;
      const n = Math.ceil(Math.max(Math.abs(bx - ax), Math.abs(by - ay), Math.abs(bz - az)) * 8);
      for (let i = 0; i <= n; i++) {
        const t = n ? i / n : 0;
        const x = ax + (bx - ax) * t, y = ay + (by - ay) * t, z = az + (bz - az) * t;
        for (let dx = 0; dx < thick; dx++) for (let dy = 0; dy < thick; dy++) for (let dz = 0; dz < thick; dz++) {
          c.micro(x + (dx - (thick - 1) / 2) * M, y + dy * M, z + (dz - (thick - 1) / 2) * M, val);
        }
      }
    },
    hashAt(x, z, salt) {
      return ahash(Math.floor(centered(x, ATOMIC_W)), Math.floor(centered(z, ATOMIC_D)), salt, seed);
    },
    terrainAt(x, z) {
      const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
      if (lx >= 0 && lz >= 0 && lx < width && lz < depth) return tmap[lx + lz * width];
      return Math.round(terrainFn(Math.floor(x) + 0.5, Math.floor(z) + 0.5));
    },
    solid(x0, y0, z0, x1, y1, z1, sdf, color, shell = 0.3) {
      const cx0 = Math.max(ox, Math.floor(x0)), cx1 = Math.min(X1 - 1, Math.floor(x1));
      const cz0 = Math.max(oz, Math.floor(z0)), cz1 = Math.min(Z1 - 1, Math.floor(z1));
      const cy0 = Math.max(0, Math.floor(y0)), cy1 = Math.min(ceiling - 1, Math.floor(y1));
      if (cx0 > cx1 || cz0 > cz1 || cy0 > cy1) return;
      const cellVal = new Map<number, number>();
      for (let y = cy0; y <= cy1; y++) {
        for (let z = cz0; z <= cz1; z++) {
          for (let x = cx0; x <= cx1; x++) {
            const f = sdf(x + 0.5, y + 0.5, z + 0.5);
            if (f > 0.9) continue;
            if (f < -0.9) {
              const v = color(x + 0.5, y + 0.5, z + 0.5);
              let id = cellVal.get(v);
              if (id === undefined) { id = c.idForVal(v); cellVal.set(v, id); }
              cells[(x - ox) + (z - oz) * width + y * layer] = id;
              continue;
            }
            if (!includeDetails) {
              if (f < 0) {
                const v = color(x + 0.5, y + 0.5, z + 0.5);
                let id = cellVal.get(v);
                if (id === undefined) { id = c.idForVal(v); cellVal.set(v, id); }
                cells[(x - ox) + (z - oz) * width + y * layer] = id;
              }
              continue;
            }
            if (cells[(x - ox) + (z - oz) * width + y * layer]) continue;
            // Boundary cell: refine through 0.5 m sub-blocks to the 0.125 m shell.
            for (let sb = 0; sb < 8; sb++) {
              const sx = x + (sb & 1) * 0.5, sy = y + ((sb >> 2) & 1) * 0.5, sz = z + ((sb >> 1) & 1) * 0.5;
              const fs = sdf(sx + 0.25, sy + 0.25, sz + 0.25);
              if (fs > 0.45 || fs < -0.45 - shell) continue;
              for (let q = 0; q < 64; q++) {
                const mx = sx + ((q & 3) + 0.5) * M, my = sy + (((q >> 4) & 3) + 0.5) * M, mz = sz + (((q >> 2) & 3) + 0.5) * M;
                const fm = sdf(mx, my, mz);
                if (fm > 0 || fm < -shell) continue;
                c.microRaw(Math.floor((mx - ox) * 8), Math.floor(my * 8), Math.floor((mz - oz) * 8), color(mx, my, mz));
              }
            }
          }
        }
      }
    },
  };
  return c;
}

// ---------------------------------------------------------------------------
// Signed distance primitives (world-space)
// ---------------------------------------------------------------------------

export const sdSphere = (x: number, y: number, z: number, r: number) => Math.hypot(x, y, z) - r;
export const sdEllipsoid = (x: number, y: number, z: number, rx: number, ry: number, rz: number) => {
  const k0 = Math.hypot(x / rx, y / ry, z / rz);
  const k1 = Math.hypot(x / (rx * rx), y / (ry * ry), z / (rz * rz));
  return k1 > 0 ? k0 * (k0 - 1) / k1 : -Math.min(rx, ry, rz);
};
export function sdCapsule(px: number, py: number, pz: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, ra: number, rb: number) {
  const bax = bx - ax, bay = by - ay, baz = bz - az;
  const pax = px - ax, pay = py - ay, paz = pz - az;
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay + paz * baz) / (bax * bax + bay * bay + baz * baz || 1)));
  return Math.hypot(pax - bax * h, pay - bay * h, paz - baz * h) - (ra + (rb - ra) * h);
}
export const sdTorusY = (x: number, y: number, z: number, R: number, r: number) => Math.hypot(Math.hypot(x, z) - R, y) - r;
export const sdCylY = (x: number, y: number, z: number, r: number, y0: number, y1: number) => {
  const dr = Math.hypot(x, z) - r;
  const dy = Math.max(y0 - y, y - y1);
  return Math.min(Math.max(dr, dy), 0) + Math.hypot(Math.max(dr, 0), Math.max(dy, 0));
};
export const sdBox = (x: number, y: number, z: number, hx: number, hy: number, hz: number) => {
  const qx = Math.abs(x) - hx, qy = Math.abs(y) - hy, qz = Math.abs(z) - hz;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0);
};
export const smin = (a: number, b: number, k: number) => {
  const h = Math.max(0, Math.min(1, 0.5 + 0.5 * (b - a) / k));
  return b + (a - b) * h - k * h * (1 - h);
};
