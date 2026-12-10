/**
 * Atoms World — Sunlit Soviet Retro-Futurist Alpine Valley
 *
 * A coordinate-addressed, torus-seamless 16384 x 2048 alpine utopia inspired by
 * Atomic Heart: crystal alpine lake basin, snow-capped Caucasus mountain peaks,
 * wildflower meadows, silver birch & slender cypress groves, formal lakeside
 * park promenades, graceful elevated monorail viaducts, and monumental Soviet
 * retro-futurist scientific landmarks.
 */

import { TORUS_SIZE_X, TORUS_SIZE_Z } from '../../torus/TorusWorld.ts';
import { encodeSpaceMaterialId, SPACE_MATERIAL_IDS, type WeaveMaterialKind } from '../skyweave/SkyweaveInterchange.ts';
import {
  drawHeroLandmarks,
  drawSecondaryDistrictLandmarks,
  type AtomsCanvas,
} from './AtomsLandmarks.ts';

export const ATOMS_WATER = 12;
export const ATOMS_WORLD_X = TORUS_SIZE_X;
export const ATOMS_WORLD_Z = TORUS_SIZE_Z;

export interface AtomsConfig {
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  offsetX: number;
  offsetZ: number;
  yCutoff: number;
  seed: number;
  wrapped?: boolean;
}

export const ATOMS_C = {
  // Alpine meadow & sunlit valley grass
  grassSun: 0x6c9c3d,
  grassMid: 0x568831,
  grassLush: 0x45752a,
  grassDeep: 0x345e23,
  soil: 0x62503c,
  sand: 0xcab88e,
  pebble: 0x878376,
  // Alpine granite & Caucasus limestone mountains + bright glacial snow
  rockLight: 0xbec5ca,
  rockMid: 0x939da6,
  rockDark: 0x6c7782,
  rockShadow: 0x525d68,
  snowBright: 0xf1f6fa,
  snowMid: 0xdfe9f2,
  snowShade: 0xc4d5e3,
  // Crystal alpine lake water
  waterDeep: 0x266d8e,
  waterMid: 0x3587a8,
  waterShallow: 0x54a8be,
  waterSpray: 0xd8f3ff,
  // Monumental Soviet retro-futurist architecture palette
  limestoneBright: 0xebe6dc,
  limestone: 0xdcd6c9,
  limestoneWarm: 0xcfc7b8,
  concrete: 0xc2beb6,
  concreteShade: 0x9b9891,
  graniteDark: 0x6f6e6b,
  pavingLight: 0xe2dcd0,
  pavingMid: 0xcfc8b9,
  // Brushed silver / titanium / chrome sculptural ramp (for colossal statues & chrome spheres)
  metalSpec: 0xf3f7fb,
  metalBright: 0xdce3ea,
  metalMid: 0xb9c3ce,
  metalShade: 0x929eaa,
  metalDark: 0x6b7784,
  // Restrained iconic Soviet crimson & warm brass accents
  crimson: 0xbe2623,
  crimsonDark: 0x8f1a18,
  crimsonBright: 0xd9352f,
  brass: 0xcfa452,
  brassDark: 0x9c7634,
  // Glazing
  domeGlass: 0xb4dcf2,
  windowDark: 0x243847,
  windowTeal: 0x2d5966,
  // Flora
  birchBark: 0xe6e4dc,
  birchMark: 0x48443d,
  pineBark: 0x5a4332,
  cypressDeep: 0x244222,
  cypressMid: 0x31572b,
  cypressBright: 0x436d35,
  birchLeafA: 0x5a8e30,
  birchLeafB: 0x76a83c,
  birchLeafSun: 0x92bf4c,
  pineLeafA: 0x234828,
  pineLeafB: 0x2f5e34,
  appleRed: 0xc82b24,
  poppyRed: 0xd93628,
  marigold: 0xeab030,
  daisyWhite: 0xf4f2ea,
  woodPier: 0x8b6a4a,
  woodDark: 0x6a4e36,
  sailWhite: 0xf4f6f8,
} as const;

const M = 0.125;
export const clamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v));
export const smooth = (v: number) => {
  const t = clamp(v);
  return t * t * (3 - 2 * t);
};
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const mod = (v: number, m: number) => ((v % m) + m) % m;
export const centered = (v: number, m: number) => mod(v + m / 2, m) - m / 2;

export function atomsHash(x: number, z: number, salt: number, seed: number): number {
  let n = Math.imul(Math.floor(x) | 0, 374761393)
    ^ Math.imul(Math.floor(z) | 0, 668265263)
    ^ Math.imul(salt | 0, 1442695041)
    ^ Math.imul(seed | 0, 2246822519);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function vNoise(x: number, z: number, salt: number, seed: number): number {
  const ix = Math.floor(x), iz = Math.floor(z);
  const fx = smooth(x - ix), fz = smooth(z - iz);
  const n00 = atomsHash(ix, iz, salt, seed);
  const n10 = atomsHash(ix + 1, iz, salt, seed);
  const n01 = atomsHash(ix, iz + 1, salt, seed);
  const n11 = atomsHash(ix + 1, iz + 1, salt, seed);
  return lerp(lerp(n00, n10, fx), lerp(n01, n11, fx), fz);
}

function fbm(x: number, z: number, scale: number, octaves: number, salt: number, seed: number): number {
  let sum = 0, amp = 0.5, norm = 0, freq = 1 / scale;
  for (let o = 0; o < octaves; o++) {
    sum += vNoise(x * freq, z * freq, salt + o * 19, seed) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2.02;
  }
  return sum / norm;
}

function ridgedFbm(x: number, z: number, scale: number, octaves: number, salt: number, seed: number): number {
  let sum = 0, amp = 0.55, norm = 0, freq = 1 / scale;
  for (let o = 0; o < octaves; o++) {
    const n = 1 - Math.abs(vNoise(x * freq, z * freq, salt + o * 23, seed) * 2 - 1);
    sum += n * n * amp;
    norm += amp;
    amp *= 0.48;
    freq *= 2.05;
  }
  return sum / norm;
}

function periodicScalar(
  x: number,
  z: number,
  wrapped: boolean,
  margin: number,
  fn: (px: number, pz: number) => number,
): number {
  if (!wrapped) return fn(x, z);
  const cx = centered(x, ATOMS_WORLD_X);
  const cz = centered(z, ATOMS_WORLD_Z);
  const tx = smooth((Math.abs(cx) - (ATOMS_WORLD_X / 2 - margin)) / (2 * margin));
  const tz = smooth((Math.abs(cz) - (ATOMS_WORLD_Z / 2 - margin)) / (2 * margin));
  const row = (zz: number) => {
    const v = fn(cx, zz);
    return tx > 0 ? lerp(v, fn(cx - Math.sign(cx) * ATOMS_WORLD_X, zz), tx) : v;
  };
  const v = row(cz);
  return tz > 0 ? lerp(v, row(cz - Math.sign(cz) * ATOMS_WORLD_Z), tz) : v;
}

/**
 * Hero Valley key landmark anchors (all coordinates relative to spawn (0, 0),
 * looking North (-Z) across the alpine lake toward the Caucasus mountains).
 */
export const HERO_ANCHORS = {
  spawnHill: { x: 0, z: 0, y: 22 },
  helperBot: { x: -8, z: -15 },
  lakeCenter: { x: -8, z: -72 },
  fountainPlaza: { x: 46, z: -52, y: 14, r: 22 },
  geodesicDome: { x: 46, z: -112, y: 14, r: 30, h: 22 },
  saucerAnnex: { x: 10, z: -112, y: 14, r: 14, h: 10 },
  statueHill: { x: 44, z: -172, y: 44, r: 24 },
  needleCitadel: { x: -14, z: -194, y: 28, r: 20, h: 120 },
  spherePalace: { x: -88, z: -152, y: 26 },
  leftMushroom: { x: -146, z: -136, y: 30, h: 52 },
  rightMushroom: { x: 108, z: -156, y: 32, h: 52 },
  rightSaucer: { x: 88, z: -144, y: 28, r: 14 },
} as const;

export interface AtomsTerrainSample {
  height: number;
  lakeDepth: number;
  mountainMask: number;
  parkMask: number;
  meadowMask: number;
  palaceTerrace: number;
}

/**
 * Pure analytical terrain heightfield for the Atoms world.
 * Combines the handcrafted Central Hero Valley (around local (0, 0)) with
 * seamless torus-wide Caucasus alpine ranges, valleys, and lakes.
 */
export function sampleAtomsTerrain(wx: number, wz: number, seed: number, wrapped = true): AtomsTerrainSample {
  const x = wrapped ? centered(wx, ATOMS_WORLD_X) : wx;
  const z = wrapped ? centered(wz, ATOMS_WORLD_Z) : wz;

  // 1. Torus-wide alpine landscape (rolling green valleys, alpine lakes, snow-capped ridges).
  const macro = periodicScalar(x, z, wrapped, 180, (px, pz) => fbm(px, pz, 280, 4, 11, seed));
  const detail = periodicScalar(x, z, wrapped, 120, (px, pz) => fbm(px, pz, 48, 3, 29, seed));
  const ridge = periodicScalar(x, z, wrapped, 180, (px, pz) => ridgedFbm(px, pz, 220, 4, 47, seed));
  const fineRock = periodicScalar(x, z, wrapped, 64, (px, pz) => ridgedFbm(px, pz, 34, 3, 63, seed));

  // Secondary alpine mountains and lakes across the outer torus.
  const outerMountain = smooth((ridge - 0.50) / 0.34) * smooth((macro - 0.36) / 0.35);
  let outerH = 14 + (macro - 0.34) * 34 + (detail - 0.5) * 8 + outerMountain * (92 + fineRock * 30);
  // Carve serene alpine lakes in outer valley basins.
  const outerLake = smooth((0.30 - macro) / 0.14) * (1 - outerMountain);
  outerH = lerp(outerH, 7.5 + detail * 2.5, outerLake);

  // 2. Central Hero Valley envelope centered on the reference panorama (local [-340..+340, -390..+120]).
  const heroDx = x / 350;
  const heroDz = (z + 120) / 310;
  const heroDist = Math.hypot(heroDx, heroDz);
  const heroBlend = 1 - smooth((heroDist - 0.72) / 0.28);

  if (heroBlend <= 0.001) {
    return {
      height: outerH,
      lakeDepth: Math.max(0, ATOMS_WATER - outerH),
      mountainMask: outerMountain,
      parkMask: 0,
      meadowMask: smooth((36 - outerH) / 14) * (1 - outerLake),
      palaceTerrace: 0,
    };
  }

  // ---- Hero Valley Sculpted Relief ----
  let h = 19 + (detail - 0.5) * 5.5 + (macro - 0.5) * 4;

  // A. Foreground sunlit birch & wildflower viewpoint hill around spawn (0, 0).
  const dSpawn = Math.hypot((x + 12) / 68, (z - 12) / 42);
  const spawnBump = (1 - smooth((dSpawn - 0.15) / 0.85)) * 7.5;
  h += spawnBump;
  // Gentle flat launch crest right at spawn (0, 0) so player spawns cleanly on firm grass.
  const dSpawnPad = Math.hypot(x, z);
  const spawnPad = 1 - smooth((dSpawnPad - 4) / 14);
  h = lerp(h, HERO_ANCHORS.spawnHill.y, spawnPad * 0.75);

  // B. Central Alpine Lake Basin curving organically across midground (-125 <= z <= -20).
  const warpX = (detail - 0.5) * 18;
  const warpZ = (vNoise(x * 0.025, z * 0.025, 81, seed) - 0.5) * 14;
  const lx = x + warpX, lz = z + warpZ;
  const mainBay = Math.hypot((lx + 10) / 104, (lz + 74) / 46);
  const nearCove = Math.hypot((lx - 6) / 56, (lz + 34) / 22);
  const westArm = Math.hypot((lx + 96) / 56, (lz + 88) / 28);
  const lakeField = Math.min(mainBay, nearCove, westArm);
  const inLake = 1 - smooth((lakeField - 0.68) / 0.34);
  const lakeBedH = 6.5 + detail * 2.5 + smooth((lakeField - 0.55) / 0.35) * 3.5;
  h = lerp(h, lakeBedH, inLake);

  // C. Right Lakeside Park Peninsula (Grand Atomic Fountain & Giant Geodesic Glass Dome).
  const dFountain = Math.hypot((x - HERO_ANCHORS.fountainPlaza.x) / 34, (z - HERO_ANCHORS.fountainPlaza.z) / 28);
  const fountainPad = 1 - smooth((dFountain - 0.66) / 0.34);
  const dDome = Math.hypot((x - HERO_ANCHORS.geodesicDome.x) / 42, (z - HERO_ANCHORS.geodesicDome.z) / 38);
  const domePad = 1 - smooth((dDome - 0.72) / 0.28);
  const dAnnex = Math.hypot((x - HERO_ANCHORS.saucerAnnex.x) / 22, (z - HERO_ANCHORS.saucerAnnex.z) / 20);
  const annexPad = 1 - smooth((dAnnex - 0.68) / 0.32);
  const dWalkLink = Math.hypot((x - 56) / 22, (z + 82) / 34);
  const walkPad = 1 - smooth((dWalkLink - 0.65) / 0.35);
  const parkMask = Math.max(fountainPad, domePad, annexPad, walkPad);
  h = lerp(h, 14.0, parkMask);

  // D. Right-Center Rugged Hilltop for the Colossal Twin Silver Statues (+44, -172, summit y = 44).
  const dStat = Math.hypot((x - HERO_ANCHORS.statueHill.x) / 46, (z - HERO_ANCHORS.statueHill.z) / 42);
  const statSlope = 1 - smooth((dStat - 0.36) / 0.64);
  const statPlateau = 1 - smooth((dStat - 0.30) / 0.14);
  const statH = 44 + (fineRock - 0.5) * 4 * (1 - statPlateau);
  if (statSlope > 0.001) h = Math.max(h, lerp(h, statH, statSlope));
  h = lerp(h, HERO_ANCHORS.statueHill.y, statPlateau);

  // E. Left-Center Elevated Lakeside Terrace for the Grand Sphere-in-Ring Science Palace (-88, -152, y = 26).
  const palU = Math.abs(x - HERO_ANCHORS.spherePalace.x) / 56;
  const palV = Math.abs(z - HERO_ANCHORS.spherePalace.z) / 26;
  const palDist = Math.max(palU, palV);
  const palaceTerrace = 1 - smooth((palDist - 0.74) / 0.26);
  const palApron = 1 - smooth((palDist - 0.85) / 0.40);
  if (palApron > 0.001) h = Math.max(h, lerp(h, HERO_ANCHORS.spherePalace.y, palApron));
  h = lerp(h, HERO_ANCHORS.spherePalace.y, palaceTerrace);

  // F. Far-Left 3-Dome Mushroom Tower Ridge (-146, -136, y = 30).
  const dLeftM = Math.hypot((x - HERO_ANCHORS.leftMushroom.x) / 32, (z - HERO_ANCHORS.leftMushroom.z) / 30);
  const leftMPad = 1 - smooth((dLeftM - 0.45) / 0.55);
  if (leftMPad > 0.001) h = Math.max(h, lerp(h, HERO_ANCHORS.leftMushroom.y, leftMPad));
  h = lerp(h, HERO_ANCHORS.leftMushroom.y, 1 - smooth((dLeftM - 0.34) / 0.16));

  // G. Center-Left Needle Citadel Foothill (-14, -194, y = 28).
  const dCit = Math.hypot((x - HERO_ANCHORS.needleCitadel.x) / 36, (z - HERO_ANCHORS.needleCitadel.z) / 32);
  const citPad = 1 - smooth((dCit - 0.48) / 0.52);
  if (citPad > 0.001) h = Math.max(h, lerp(h, HERO_ANCHORS.needleCitadel.y, citPad));
  h = lerp(h, HERO_ANCHORS.needleCitadel.y, 1 - smooth((dCit - 0.36) / 0.16));

  // H. Right Mushroom Tower & Saucer Pavilion Ridge (+108, -156, y = 32).
  const dRightM = Math.hypot((x - HERO_ANCHORS.rightMushroom.x) / 36, (z - HERO_ANCHORS.rightMushroom.z) / 34);
  const rightMPad = 1 - smooth((dRightM - 0.45) / 0.55);
  if (rightMPad > 0.001) h = Math.max(h, lerp(h, HERO_ANCHORS.rightMushroom.y, rightMPad));
  h = lerp(h, HERO_ANCHORS.rightMushroom.y, 1 - smooth((dRightM - 0.34) / 0.16));

  // I. Dramatic Snow-Capped Caucasus Alpine Mountain Range ringing the northern backdrop!
  const peaks: readonly [number, number, number, number, number][] = [
    // [px, pz, rx, rz, summitH]
    [-136, -228, 108, 86, 206], // Iconic towering left snow peak behind Sphere-in-Ring Palace!
    [-54, -252, 98, 78, 178],   // Central-left craggy glacial massif behind Needle Citadel
    [14, -264, 96, 76, 168],    // Central northern snow crest between Citadel & Twin Statues
    [126, -238, 108, 84, 192],  // Right snow peak framing behind Twin Statues & Mushroom Tower
    [-238, -196, 98, 92, 166],  // Far-west alpine ridge shoulder
    [216, -188, 96, 90, 158],   // Far-east alpine ridge shoulder
  ];
  let mPeak = 0;
  for (const [px, pz, rx, rz, sh] of peaks) {
    const dx = (x - px) / rx, dz = (z - pz) / rz;
    const d = Math.hypot(dx, dz);
    if (d >= 1.18) continue;
    // Sharp angular glacial ridge silhouette using ridged alpine noise + diamond arete pinch.
    const ang = Math.atan2(dz, dx);
    const arete = 0.88 + 0.14 * Math.cos(ang * 3 + px * 0.05) + 0.08 * Math.sin(ang * 5);
    const radial = Math.max(0, 1 - d / (1.08 * arete));
    const profile = Math.pow(radial, 1.18);
    const contrib = profile * (sh - 16) * (0.84 + 0.28 * fineRock);
    if (contrib > mPeak) mPeak = contrib;
  }
  const mountainMask = smooth((mPeak - 18) / 48);
  if (mPeak > 0.01) h = Math.max(h, lerp(h, 16 + mPeak, smooth(mPeak / 6)));

  // Blend smoothly with torus-wide outer landscape near the hero valley perimeter.
  const finalH = lerp(outerH, h, heroBlend);
  const finalMtn = lerp(outerMountain, mountainMask, heroBlend);
  const meadowMask = smooth((34 - finalH) / 14) * smooth((finalH - (ATOMS_WATER + 1)) / 3) * (1 - parkMask);

  return {
    height: finalH,
    lakeDepth: Math.max(0, ATOMS_WATER - finalH),
    mountainMask: finalMtn,
    parkMask: parkMask * heroBlend,
    meadowMask,
    palaceTerrace: palaceTerrace * heroBlend,
  };
}

/** Public terrain height query for surface overview LODs and tests. */
export function atomsTerrainHeight(x: number, z: number, seed: number, wrapped = true): number {
  return sampleAtomsTerrain(x, z, seed, wrapped).height;
}

interface PaletteEntry {
  color: number;
  material: WeaveMaterialKind;
  materialId: number;
}

/**
 * Full 1 m + 0.125 m voxel rasterizer for the Atoms alpine retro-futurist world.
 * Uses an 8-block halo around the requested tile so adjacent chunks & torus seams
 * agree byte-for-byte.
 */
export function rasterizeAtoms(config: AtomsConfig, includeDetails: boolean) {
  const wrapped = config.wrapped !== false;
  const seed = config.seed;
  const viewWidth = Math.max(1, Math.floor(config.sizeX));
  const viewDepth = Math.max(1, Math.floor(config.sizeZ));
  const halo = wrapped ? 8 : 0;
  const width = viewWidth + 2 * halo;
  const depth = viewDepth + 2 * halo;
  const ceiling = Math.max(1, Math.floor(Math.min(config.sizeY, config.yCutoff)));
  const cxw = wrapped ? centered(config.offsetX, ATOMS_WORLD_X) : config.offsetX;
  const czw = wrapped ? centered(config.offsetZ, ATOMS_WORLD_Z) : config.offsetZ;
  const ox = Math.floor(cxw - width / 2);
  const oz = Math.floor(czw - depth / 2);
  const X1 = ox + width;
  const Z1 = oz + depth;
  const layer = width * depth;

  const cells = new Uint16Array(layer * ceiling);
  const palette: PaletteEntry[] = [{ color: 0, material: 'normal', materialId: 0 }];
  const ids = new Map<number, number>();
  const terrainMask = new Uint8Array(65536);
  const mBricks = new Map<number, Uint32Array>();

  const inCrop = (x: number, z: number) => x >= ox && x < X1 && z >= oz && z < Z1;
  const near = (x: number, z: number, rx: number, rz = rx) =>
    x + rx >= ox && x - rx < X1 && z + rz >= oz && z - rz < Z1;
  const xKey = (x: number) => (wrapped ? centered(x, ATOMS_WORLD_X) : x);
  const zKey = (z: number) => (wrapped ? centered(z, ATOMS_WORLD_Z) : z);
  const posHash = (x: number, z: number, salt: number) => atomsHash(xKey(x), zKey(z), salt, seed);

  const normalMat = (color: number, isTerrain = false) => {
    const key = color * 256;
    const old = ids.get(key);
    if (old) return old;
    const id = palette.length;
    ids.set(key, id);
    palette.push({ color, material: 'normal', materialId: 0 });
    if (isTerrain) terrainMask[id] = 1;
    return id;
  };
  const glassMat = (color: number, transparency: number) => {
    const t = Math.max(1, Math.min(100, Math.round(transparency)));
    const mid = t + 1;
    const key = color * 256 + mid;
    const old = ids.get(key);
    if (old) return old;
    const id = palette.length;
    ids.set(key, id);
    palette.push({ color, material: 'translucent', materialId: mid });
    return id;
  };
  const glowMat = (color: number, emission: number) => {
    const e = Math.max(1, Math.min(100, Math.round(emission)));
    const mid = e + 101;
    const key = color * 256 + mid;
    const old = ids.get(key);
    if (old) return old;
    const id = palette.length;
    ids.set(key, id);
    palette.push({ color, material: 'emissive', materialId: mid });
    return id;
  };

  const get = (lx: number, y: number, lz: number) =>
    lx >= 0 && lx < width && lz >= 0 && lz < depth && y >= 0 && y < ceiling
      ? cells[lx + lz * width + y * layer]
      : 0;
  const put = (x: number, y: number, z: number, id: number) => {
    const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
    const iy = Math.floor(y);
    if (lx < 0 || lx >= width || lz < 0 || lz >= depth || iy < 0 || iy >= ceiling) return;
    cells[lx + lz * width + iy * layer] = id;
  };
  const putIfAir = (x: number, y: number, z: number, id: number) => {
    const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
    const iy = Math.floor(y);
    if (lx < 0 || lx >= width || lz < 0 || lz >= depth || iy < 0 || iy >= ceiling) return;
    const idx = lx + lz * width + iy * layer;
    if (!cells[idx]) cells[idx] = id;
  };
  const clearCell = (x: number, y: number, z: number) => {
    const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
    const iy = Math.floor(y);
    if (lx < 0 || lx >= width || lz < 0 || lz >= depth || iy < 0 || iy >= ceiling) return;
    const idx = lx + lz * width + iy * layer;
    cells[idx] = 0;
    mBricks.delete(idx);
  };
  const boxId = (x: number, y: number, z: number, w: number, h: number, d: number, id: number) => {
    const x0 = Math.max(0, Math.floor(x) - ox), x1 = Math.min(width, Math.floor(x + w) - ox);
    const z0 = Math.max(0, Math.floor(z) - oz), z1 = Math.min(depth, Math.floor(z + d) - oz);
    const y0 = Math.max(0, Math.floor(y)), y1 = Math.min(ceiling, Math.floor(y + h));
    if (x0 >= x1 || z0 >= z1 || y0 >= y1) return;
    for (let iy = y0; iy < y1; iy++) {
      for (let iz = z0; iz < z1; iz++) {
        cells.fill(id, x0 + iz * width + iy * layer, x1 + iz * width + iy * layer);
      }
    }
  };

  const mw = width * 8, md = depth * 8, mh = ceiling * 8;
  const packMicroVal = (color: number, mid: number) => (((color & 0xffffff) << 8) | ((mid + 1) & 0xff)) >>> 0;
  const microRaw = (ix: number, iy: number, iz: number, val: number) => {
    if (!includeDetails || ix < 0 || iz < 0 || ix >= mw || iz >= md || iy < 0 || iy >= mh) return;
    const bKey = (ix >> 3) + (iz >> 3) * width + (iy >> 3) * layer;
    let brick = mBricks.get(bKey);
    if (!brick) {
      brick = new Uint32Array(512);
      mBricks.set(bKey, brick);
    }
    brick[((iy & 7) << 6) | ((iz & 7) << 3) | (ix & 7)] = val;
  };
  const micro = (x: number, y: number, z: number, color: number, kind: WeaveMaterialKind = 'normal', level = 0) => {
    if (!includeDetails) return;
    const ix = Math.round((x - ox) * 8);
    const iy = Math.round(y * 8);
    const iz = Math.round((z - oz) * 8);
    microRaw(ix, iy, iz, packMicroVal(color, kind === 'normal' ? 0 : encodeSpaceMaterialId(kind, level)));
  };
  const microLine = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    color: number, kind: WeaveMaterialKind = 'normal', level = 0, thick = 1,
  ) => {
    if (!includeDetails) return;
    if (!near((ax + bx) * 0.5, (az + bz) * 0.5, Math.abs(ax - bx) * 0.5 + 1.5, Math.abs(az - bz) * 0.5 + 1.5)) return;
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(bx - ax), Math.abs(by - ay), Math.abs(bz - az)) * 8));
    const val = packMicroVal(color, kind === 'normal' ? 0 : encodeSpaceMaterialId(kind, level));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const ix = Math.round((ax + (bx - ax) * t - ox) * 8);
      const iy = Math.round((ay + (by - ay) * t) * 8);
      const iz = Math.round((az + (bz - az) * t - oz) * 8);
      for (let dy = 0; dy < thick; dy++) {
        for (let dx = 0; dx < thick; dx++) microRaw(ix + dx, iy + dy, iz, val);
      }
    }
  };

  // Pre-allocate core terrain & flora material IDs.
  const grassSunId = normalMat(ATOMS_C.grassSun, true);
  const grassMidId = normalMat(ATOMS_C.grassMid, true);
  const grassLushId = normalMat(ATOMS_C.grassLush, true);
  const grassDeepId = normalMat(ATOMS_C.grassDeep, true);
  const soilId = normalMat(ATOMS_C.soil, true);
  const sandId = normalMat(ATOMS_C.sand, true);
  const pebbleId = normalMat(ATOMS_C.pebble, true);
  const rockLightId = normalMat(ATOMS_C.rockLight, true);
  const rockMidId = normalMat(ATOMS_C.rockMid, true);
  const rockDarkId = normalMat(ATOMS_C.rockDark, true);
  const rockShadowId = normalMat(ATOMS_C.rockShadow, true);
  const snowBrightId = normalMat(ATOMS_C.snowBright, true);
  const snowMidId = normalMat(ATOMS_C.snowMid, true);
  const snowShadeId = normalMat(ATOMS_C.snowShade, true);
  const waterDeepId = glassMat(ATOMS_C.waterDeep, 48);
  const waterMidId = glassMat(ATOMS_C.waterMid, 54);
  const waterShallowId = glassMat(ATOMS_C.waterShallow, 62);

  // -------------------------------------------------------------------------
  // 1. Alpine Terrain, Snow-Capped Caucasus Peaks & Crystal Alpine Lake
  // -------------------------------------------------------------------------
  const TW = width + 2, TD = depth + 2;
  const tf = new Float32Array(TW * TD);
  const tmap = new Int16Array(layer);
  const parkGrid = new Float32Array(layer);
  const meadowGrid = new Float32Array(layer);

  for (let lz = -1; lz <= depth; lz++) {
    for (let lx = -1; lx <= width; lx++) {
      const s = sampleAtomsTerrain(ox + lx + 0.5, oz + lz + 0.5, seed, wrapped);
      tf[(lx + 1) + (lz + 1) * TW] = s.height;
      if (lx >= 0 && lx < width && lz >= 0 && lz < depth) {
        const idx = lx + lz * width;
        tmap[idx] = Math.max(1, Math.min(ceiling - 2, Math.floor(s.height)));
        parkGrid[idx] = s.parkMask;
        meadowGrid[idx] = s.meadowMask;
      }
    }
  }

  for (let lz = 0; lz < depth; lz++) {
    const wz = oz + lz;
    for (let lx = 0; lx < width; lx++) {
      const wx = ox + lx;
      const idx = lx + lz * width;
      const h = tmap[idx];
      const ti = (lx + 1) + (lz + 1) * TW;
      const gx = (tf[ti + 1] - tf[ti - 1]) * 0.5;
      const gz = (tf[ti + TW] - tf[ti - TW]) * 0.5;
      const slope = Math.hypot(gx, gz);
      const nVar = posHash(wx, wz, 101);
      const patch = periodicScalar(wx, wz, wrapped, 48, (px, pz) => vNoise(px * 0.045, pz * 0.045, 103, seed));
      const snowLine = 68 + (patch - 0.5) * 16 + slope * 10 - gx * 4;
      const rockLine = 46 + (patch - 0.5) * 12;

      let topId: number;
      if (h < ATOMS_WATER) {
        topId = h >= ATOMS_WATER - 2 ? sandId : pebbleId;
      } else if (h >= snowLine && slope < 1.35) {
        topId = h > snowLine + 14 && gx < 0.2 ? snowBrightId : slope > 0.72 ? snowShadeId : snowMidId;
      } else if (slope > 0.92 || h >= rockLine + 16 || (h >= rockLine && slope > 0.58)) {
        topId = slope > 1.45 ? rockShadowId : gx < -0.15 ? rockLightId : patch > 0.52 ? rockMidId : rockDarkId;
      } else if (h === ATOMS_WATER && slope < 0.45 && parkGrid[idx] < 0.25) {
        topId = patch > 0.48 ? pebbleId : sandId;
      } else {
        topId = patch > 0.68 ? grassSunId : patch > 0.36 ? grassMidId : nVar > 0.35 ? grassLushId : grassDeepId;
      }

      const subRock = h >= rockLine || slope > 0.75;
      for (let y = 0; y <= h; y++) {
        let id: number;
        if (y === h) id = topId;
        else if (y >= h - 2 && !subRock && h >= ATOMS_WATER) id = soilId;
        else id = y > h - 6 ? rockMidId : rockDarkId;
        cells[idx + y * layer] = id;
      }

      // Crystal alpine lake water fill up to ATOMS_WATER.
      if (h < ATOMS_WATER) {
        const depthW = ATOMS_WATER - h;
        const wId = depthW <= 2 ? waterShallowId : depthW <= 4 ? waterMidId : waterDeepId;
        for (let y = h + 1; y <= ATOMS_WATER && y < ceiling; y++) {
          cells[idx + y * layer] = y === ATOMS_WATER ? wId : waterDeepId;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Sculpted Caucasus Flora Helpers (Silver Birch, Slender Cypress, Pines & Wildflowers)
  // -------------------------------------------------------------------------
  const drawCypress = (cx: number, y0: number, cz: number, height: number, salt: number) => {
    if (!near(cx, cz, 3) || y0 + height >= ceiling - 1) return;
    if (!includeDetails) {
      for (let dy = 0; dy < height; dy++) put(cx, y0 + dy, cz, dy < 2 ? normalMat(ATOMS_C.pineBark) : normalMat(ATOMS_C.cypressMid));
      return;
    }
    const r0 = clamp(0.75 + height * 0.045, 0.85, 1.55);
    const barkVal = packMicroVal(ATOMS_C.pineBark, 0);
    const leafVals = [
      packMicroVal(ATOMS_C.cypressDeep, 0),
      packMicroVal(ATOMS_C.cypressMid, 0),
      packMicroVal(ATOMS_C.cypressBright, 0),
    ];
    // Slender trunk core.
    for (let dy = 0; dy < Math.min(24, height * 8); dy++) {
      const ix = Math.round((cx + 0.5 - ox) * 8);
      const iz = Math.round((cz + 0.5 - oz) * 8);
      microRaw(ix, y0 * 8 + dy, iz, barkVal);
      if (dy < 16) microRaw(ix + 1, y0 * 8 + dy, iz, barkVal);
    }
    // Tall tapered flame-shaped Mediterranean/Caucasus cypress crown.
    const yStart = Math.round((y0 + 1.2) * 8);
    const yEnd = Math.round((y0 + height) * 8);
    for (let iy = yStart; iy <= yEnd; iy++) {
      const f = (iy - yStart) / Math.max(1, yEnd - yStart);
      const env = Math.sin(Math.pow(f, 0.65) * Math.PI) * (1 - 0.35 * f);
      const rad = r0 * (0.28 + 0.92 * env);
      const rr = Math.ceil(rad * 8);
      const cix = Math.round((cx + 0.5 - ox) * 8);
      const ciz = Math.round((cz + 0.5 - oz) * 8);
      const wcx = Math.round(xKey(cx) * 8);
      const wcz = Math.round(zKey(cz) * 8);
      for (let dz = -rr; dz <= rr; dz++) {
        for (let dx = -rr; dx <= rr; dx++) {
          const d = Math.hypot(dx, dz) * M;
          if (d > rad) continue;
          const hVal = atomsHash(wcx + dx, wcz + dz + iy * 17, salt, seed);
          if (d > rad * 0.72 && hVal < 0.36) continue;
          const colIdx = dx < 0 && f > 0.35 ? 2 : hVal > 0.45 ? 1 : 0;
          microRaw(cix + dx, iy, ciz + dz, leafVals[colIdx]);
        }
      }
    }
  };

  const drawSilverBirch = (cx: number, y0: number, cz: number, height: number, salt: number, withApples = false) => {
    if (!near(cx, cz, 6) || y0 + height + 2 >= ceiling - 1) return;
    const h = Math.round(height);
    if (!includeDetails) {
      for (let dy = 0; dy < h; dy++) put(cx, y0 + dy, cz, dy < h * 0.6 ? normalMat(ATOMS_C.birchBark) : normalMat(ATOMS_C.birchLeafA));
      return;
    }
    const barkW = packMicroVal(ATOMS_C.birchBark, 0);
    const barkM = packMicroVal(ATOMS_C.birchMark, 0);
    const leafVals = [
      packMicroVal(ATOMS_C.birchLeafA, 0),
      packMicroVal(ATOMS_C.birchLeafB, 0),
      packMicroVal(ATOMS_C.birchLeafSun, 0),
    ];
    const appleVal = packMicroVal(ATOMS_C.appleRed, 0);
    const kcx = xKey(cx), kcz = zKey(cz);
    const leanX = (atomsHash(kcx, kcz, salt + 1, seed) - 0.5) * 1.1;
    const leanZ = (atomsHash(kcx, kcz, salt + 2, seed) - 0.5) * 1.1;

    // White birch trunk with circular cross-section, root flare, and dark horizontal lenticel bands.
    const trunkSteps = Math.round(h * 0.86 * 8);
    for (let s = 0; s <= trunkSteps; s++) {
      const f = s / Math.max(1, trunkSteps);
      const tx = cx + 0.5 + leanX * f * f;
      const tz = cz + 0.5 + leanZ * f * f;
      const ty = y0 + f * h * 0.86;
      const flare = s < 10 ? (1 - s / 10) * 0.9 : 0;
      const rMicro = Math.max(0.95, (1 - f * 0.56) * 2.15 + flare);
      const rCeil = Math.ceil(rMicro);
      const ix0 = Math.round((tx - ox) * 8);
      const iy0 = Math.round(ty * 8);
      const iz0 = Math.round((tz - oz) * 8);
      const isBand = (s % 5 === 0) || (atomsHash(s, kcx + kcz, salt + 5, seed) < 0.20);
      for (let dz = -rCeil; dz <= rCeil; dz++) {
        for (let dx = -rCeil; dx <= rCeil; dx++) {
          const d2 = dx * dx + dz * dz;
          if (d2 > rMicro * rMicro + 0.25) continue;
          const onShell = d2 >= (rMicro - 1.15) * (rMicro - 1.15);
          if (rMicro > 2.0 && !onShell) continue;
          const darkMark = isBand && ((dx + dz + (s & 3)) & 1) === 0;
          microRaw(ix0 + dx, iy0, iz0 + dz, darkMark ? barkM : barkW);
        }
      }
    }

    // Airy sunlit birch leaf clouds + multi-voxel glossy red apples (matching the foreground birch in the reference).
    const lobes = withApples ? 8 : 7;
    for (let l = 0; l < lobes; l++) {
      const f = 0.44 + (l / lobes) * 0.52;
      const ang = l * 2.39996 + atomsHash(kcx, kcz, salt + 10 + l, seed) * 0.8;
      const reach = (l === lobes - 1 ? 0.25 : 1.25 + atomsHash(kcx, kcz, salt + 20 + l, seed) * 1.55) * (1 - f * 0.32) * (h / 9);
      const lx = cx + 0.5 + leanX * f * f + Math.cos(ang) * reach;
      const lz = cz + 0.5 + leanZ * f * f + Math.sin(ang) * reach;
      const ly = y0 + h * f + 0.35;
      const rx = (1.55 + atomsHash(kcx, kcz, salt + 30 + l, seed) * 0.9) * (h / 9);
      const ry = rx * 0.70;
      microLine(cx + 0.5 + leanX * f * f, y0 + h * f * 0.90, cz + 0.5 + leanZ * f * f, lx, ly, lz, ATOMS_C.birchBark, 'normal', 0, 1);
      const ix0 = Math.round((lx - ox) * 8), iy0 = Math.round(ly * 8), iz0 = Math.round((lz - oz) * 8);
      const wlx0 = Math.round(xKey(lx) * 8), wlz0 = Math.round(zKey(lz) * 8);
      const rix = Math.ceil(rx * 8), riy = Math.ceil(ry * 8);
      for (let dy = -riy; dy <= riy; dy++) {
        for (let dz = -rix; dz <= rix; dz++) {
          for (let dx = -rix; dx <= rix; dx++) {
            const q = (dx / (rx * 8)) ** 2 + (dy / (ry * 8)) ** 2 + (dz / (rx * 8)) ** 2;
            if (q > 1) continue;
            const hv = atomsHash(wlx0 + dx, wlz0 + dz + (iy0 + dy) * 31, salt + l, seed);
            if (q < 0.30 && hv < 0.72) continue;
            if (q > 0.52 && hv < 0.44) continue;
            if (withApples && dy <= -1 && q > 0.58 && hv > 0.968) {
              // Plump 2x2x2 micro-voxel red apple hanging beneath the sunlit birch bough.
              for (let ay = -1; ay <= 0; ay++) {
                for (let az = 0; az <= 1; az++) {
                  for (let ax = 0; ax <= 1; ax++) {
                    microRaw(ix0 + dx + ax, iy0 + dy + ay, iz0 + dz + az, appleVal);
                  }
                }
              }
              microRaw(ix0 + dx, iy0 + dy + 1, iz0 + dz, leafVals[0]);
              continue;
            }
            const shade = dy > riy * 0.25 ? 2 : hv > 0.45 ? 1 : 0;
            microRaw(ix0 + dx, iy0 + dy, iz0 + dz, leafVals[shade]);
          }
        }
      }
    }
  };

  // Sculpted 0.125 m mossy alpine granite boulder (hollow shell for large rocks, sunlit facets + moss cap).
  const drawMicroBoulder = (
    cx: number,
    y0: number,
    cz: number,
    rx: number,
    ry: number,
    rz: number,
    salt: number,
    mossCap = true,
  ) => {
    if (!includeDetails || !near(cx, cz, Math.ceil(Math.max(rx, rz)) + 2)) return;
    if (y0 + ry + 1 >= ceiling - 1) return;
    const rockVals = [
      packMicroVal(ATOMS_C.rockShadow, 0),
      packMicroVal(ATOMS_C.rockDark, 0),
      packMicroVal(ATOMS_C.rockMid, 0),
      packMicroVal(ATOMS_C.rockLight, 0),
    ];
    const mossA = packMicroVal(ATOMS_C.grassLush, 0);
    const mossB = packMicroVal(ATOMS_C.grassMid, 0);
    const kcx = xKey(cx), kcz = zKey(cz);
    const p1 = atomsHash(kcx, kcz, salt + 1, seed) * Math.PI * 2;
    const p2 = atomsHash(kcx, kcz, salt + 2, seed) * Math.PI * 2;
    const p3 = atomsHash(kcx, kcz, salt + 3, seed) * Math.PI * 2;
    const ix0 = Math.round((cx - ox) * 8);
    const iy0 = Math.round((y0 + ry * 0.42) * 8);
    const iz0 = Math.round((cz - oz) * 8);
    const rix = Math.ceil(rx * 1.25 * 8);
    const riy = Math.ceil(ry * 1.25 * 8);
    const riz = Math.ceil(rz * 1.25 * 8);
    const hollowMin = Math.min(rx, ry, rz) > 0.65 ? 0.50 : 0.0;
    const wcx = Math.round(kcx * 8), wcz = Math.round(kcz * 8);
    for (let dy = -Math.ceil(ry * 0.65 * 8); dy <= riy; dy++) {
      const ny = dy / (ry * 8);
      for (let dz = -riz; dz <= riz; dz++) {
        const nz = dz / (rz * 8);
        for (let dx = -rix; dx <= rix; dx++) {
          const nx = dx / (rx * 8);
          const baseQ = nx * nx + ny * ny + nz * nz;
          if (baseQ > 1.48) continue;
          const ang = Math.atan2(nz, nx);
          const crag = 0.86
            + 0.14 * Math.sin(ang * 3 + p1 + ny * 2.1)
            + 0.09 * Math.cos(ang * 5 + p2 - ny * 3.4)
            + 0.07 * Math.sin((nx * 3.2 - nz * 2.7) + p3);
          const q = baseQ / (crag * crag);
          if (q > 1.0 || q < hollowMin) continue;
          const hv = atomsHash(wcx + dx, wcz + dz + (iy0 + dy) * 29, salt + 7, seed);
          let val: number;
          if (mossCap && ny > 0.56 && q > 0.72 && hv > 0.24) {
            val = hv > 0.64 ? mossB : mossA;
          } else {
            const sun = -nx * 0.48 + ny * 0.72 - nz * 0.22 + (hv - 0.5) * 0.22;
            val = sun > 0.42 ? rockVals[3] : sun > 0.04 ? rockVals[2] : sun > -0.34 ? rockVals[1] : rockVals[0];
          }
          microRaw(ix0 + dx, iy0 + dy, iz0 + dz, val);
        }
      }
    }
  };

  const drawAlpinePine = (cx: number, y0: number, cz: number, height: number, salt: number) => {
    if (!near(cx, cz, 5) || y0 + height + 1 >= ceiling - 1) return;
    if (!includeDetails) {
      for (let dy = 0; dy < height; dy++) put(cx, y0 + dy, cz, dy < 2 ? normalMat(ATOMS_C.pineBark) : normalMat(ATOMS_C.pineLeafA));
      return;
    }
    const barkVal = packMicroVal(ATOMS_C.pineBark, 0);
    const leafA = packMicroVal(ATOMS_C.pineLeafA, 0);
    const leafB = packMicroVal(ATOMS_C.pineLeafB, 0);
    const cix = Math.round((cx + 0.5 - ox) * 8), ciz = Math.round((cz + 0.5 - oz) * 8);
    const wcx = Math.round(xKey(cx) * 8), wcz = Math.round(zKey(cz) * 8);
    for (let dy = 0; dy < Math.round(height * 0.78 * 8); dy++) {
      microRaw(cix, y0 * 8 + dy, ciz, barkVal);
      if (dy < 24) microRaw(cix + 1, y0 * 8 + dy, ciz, barkVal);
    }
    const tiers = Math.max(4, Math.round(height * 0.72));
    for (let t = 0; t < tiers; t++) {
      const f = t / tiers;
      const ty = Math.round((y0 + 1.8 + f * (height - 2.0)) * 8);
      const rad = (2.8 - f * 2.2) * (height / 10);
      const rr = Math.ceil(rad * 8);
      for (let dy = -3; dy <= 4; dy++) {
        const layerR = rad * (1 - Math.max(0, dy) * 0.16);
        for (let dz = -rr; dz <= rr; dz++) {
          for (let dx = -rr; dx <= rr; dx++) {
            const d = Math.hypot(dx, dz) * M;
            if (d > layerR) continue;
            const ang = Math.atan2(dz, dx);
            const bough = 0.78 + 0.22 * Math.cos(ang * 5 + t * 1.4);
            if (d > layerR * bough) continue;
            const hv = atomsHash(wcx + dx, wcz + dz + (ty + dy) * 19, salt + t, seed);
            if (d > layerR * 0.6 && hv < 0.32) continue;
            microRaw(cix + dx, ty + dy, ciz + dz, dy > 1 || hv > 0.55 ? leafB : leafA);
          }
        }
      }
    }
  };

  // -------------------------------------------------------------------------
  // 3. Hero Valley Landmarks, Monorail, Lakeside Park & Secondary Districts
  // -------------------------------------------------------------------------
  const canvas: AtomsCanvas = {
    seed,
    wrapped,
    ox,
    oz,
    X1,
    Z1,
    width,
    depth,
    layer,
    ceiling,
    includeDetails,
    cells,
    tmap,
    terrainMask,
    inCrop,
    near,
    get,
    put,
    putIfAir,
    clearCell,
    boxId,
    normalMat,
    glassMat,
    glowMat,
    micro,
    microRaw,
    microLine,
    packMicroVal,
    encodeMat: encodeSpaceMaterialId,
    terrainAt: (x, z) => {
      const ix = Math.floor(x), iz = Math.floor(z);
      const lx = ix - ox, lz = iz - oz;
      if (lx >= 0 && lx < width && lz >= 0 && lz < depth) return tmap[lx + lz * width];
      return Math.max(1, Math.min(ceiling - 2, Math.floor(atomsTerrainHeight(ix + 0.5, iz + 0.5, seed, wrapped))));
    },
    drawCypress,
    drawSilverBirch,
    drawAlpinePine,
  };

  // Hero Valley centerpiece landmarks (centered around local (0, 0)).
  drawHeroLandmarks(canvas);

  // Seamless torus-wide secondary alpine research pavilions & airships beyond the Hero Valley.
  drawSecondaryDistrictLandmarks(canvas);

  // -------------------------------------------------------------------------
  // 4. Natural Alpine Woodlands, Foreground Apple Birches, Cypress Groves & Wildflowers
  // -------------------------------------------------------------------------
  // Iconic framing foreground silver birch trees with red apples on the left of the spawn hillside.
  const heroBirches: readonly [number, number, number, boolean][] = [
    [-8, -6, 11.5, true],
    [-13, -1, 12.2, true],
    [-19, -8, 10.5, true],
    [-25, 3, 10.0, false],
    [18, 6, 9.5, false],
  ];
  for (let i = 0; i < heroBirches.length; i++) {
    const [bx, bz, bh, apples] = heroBirches[i];
    if (!near(bx, bz, 6)) continue;
    const by = canvas.terrainAt(bx, bz);
    if (by > ATOMS_WATER + 1) drawSilverBirch(bx, by + 1, bz, bh, 900 + i * 7, apples);
  }

  // Hero foreground & lakeside sculpted 0.125 m mossy granite boulders (matching the reference meadow & shoreline).
  if (includeDetails) {
    const heroBoulders: readonly [number, number, number, number, number, boolean][] = [
      [-3.2, -9.2, 2.1, 1.25, 1.65, true],
      [-5.4, -8.3, 1.35, 0.85, 1.15, true],
      [-1.1, -10.6, 1.15, 0.68, 0.95, true],
      [-10.5, -13.5, 2.2, 1.35, 1.75, true],
      [6.8, -14.5, 1.7, 1.0, 1.4, true],
      [-16.5, -27.5, 2.5, 1.55, 2.0, true],
      [-24.0, -34.5, 2.3, 1.4, 1.85, true],
      [15.5, -26.5, 1.8, 1.05, 1.45, true],
    ];
    for (let i = 0; i < heroBoulders.length; i++) {
      const [bx, bz, rx, ry, rz, moss] = heroBoulders[i];
      if (!near(bx, bz, Math.ceil(Math.max(rx, rz)) + 2)) continue;
      const by = canvas.terrainAt(bx, bz);
      if (by >= ATOMS_WATER) drawMicroBoulder(bx, by + 0.85, bz, rx, ry, rz, 1200 + i * 17, moss);
    }
  }

  // Scattered wild woodlands (birches, slender cypresses & alpine pines) respecting buildings & water.
  // Power-of-two CELL = 8 divides both TORUS_SIZE_X (16384) and TORUS_SIZE_Z (2048) cleanly!
  const CELL = 8;
  for (let gx = Math.floor((ox - 6) / CELL); gx <= Math.ceil((X1 + 6) / CELL); gx++) {
    for (let gz = Math.floor((oz - 6) / CELL); gz <= Math.ceil((Z1 + 6) / CELL); gz++) {
      const rx = wrapped ? centered(gx * CELL, ATOMS_WORLD_X) / CELL : gx;
      const rz = wrapped ? centered(gz * CELL, ATOMS_WORLD_Z) / CELL : gz;
      const r = (s: number) => atomsHash(rx, rz, s, seed);
      const tx = Math.floor((gx + 0.18 + r(201) * 0.64) * CELL);
      const tz = Math.floor((gz + 0.18 + r(202) * 0.64) * CELL);
      if (!near(tx, tz, 6)) continue;

      // Keep spawn viewing sightline & key paved plazas open for the panoramic view!
      const cxT = wrapped ? centered(tx, ATOMS_WORLD_X) : tx;
      const czT = wrapped ? centered(tz, ATOMS_WORLD_Z) : tz;
      if (Math.abs(cxT) < 12 && czT > -24 && czT < 12) continue;
      if (Math.hypot(cxT - HERO_ANCHORS.fountainPlaza.x, czT - HERO_ANCHORS.fountainPlaza.z) < 25) continue;
      if (Math.hypot(cxT - HERO_ANCHORS.geodesicDome.x, czT - HERO_ANCHORS.geodesicDome.z) < 34) continue;
      if (Math.hypot(cxT - HERO_ANCHORS.saucerAnnex.x, czT - HERO_ANCHORS.saucerAnnex.z) < 18) continue;
      if (Math.hypot(cxT - HERO_ANCHORS.statueHill.x, czT - HERO_ANCHORS.statueHill.z) < 22) continue;
      if (Math.abs(cxT - HERO_ANCHORS.spherePalace.x) < 54 && Math.abs(czT - HERO_ANCHORS.spherePalace.z) < 24) continue;
      if (Math.hypot(cxT - HERO_ANCHORS.needleCitadel.x, czT - HERO_ANCHORS.needleCitadel.z) < 24) continue;

      if (!inCrop(tx, tz)) continue;
      const lx = tx - ox, lz = tz - oz;
      const h = tmap[lx + lz * width];
      if (h <= ATOMS_WATER + 1 || h > 64) continue;
      const topId = cells[lx + lz * width + h * layer];
      if (!terrainMask[topId] || topId === sandId || topId === pebbleId || topId === rockMidId || topId === rockDarkId || topId === rockShadowId) continue;
      // Ensure nothing already built directly above this terrain cell.
      if (cells[lx + lz * width + (h + 1) * layer] !== 0 || cells[lx + lz * width + (h + 3) * layer] !== 0) continue;

      const ti = (lx + 1) + (lz + 1) * TW;
      const slope = Math.hypot(tf[ti + 1] - tf[ti - 1], tf[ti + TW] - tf[ti - TW]) * 0.5;
      if (slope > 0.72) continue;

      const density = h > 42 ? 0.34 : 0.42;
      if (r(203) > density) continue;

      const pick = r(204);
      if (h > 36) {
        if (pick < 0.62) drawAlpinePine(tx, h + 1, tz, 9 + r(205) * 5, 310);
        else drawCypress(tx, h + 1, tz, 9 + r(205) * 4, 320);
      } else if (pick < 0.44) {
        drawCypress(tx, h + 1, tz, 8 + r(205) * 5, 330);
      } else if (pick < 0.78) {
        drawSilverBirch(tx, h + 1, tz, 8 + r(205) * 3.5, 340, false);
      } else {
        drawAlpinePine(tx, h + 1, tz, 8.5 + r(205) * 4, 350);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5. High-Precision 0.125 m Foreground Wildflowers, Lakeside Reeds, Shoreline Rocks & Seawall Coping
  // -------------------------------------------------------------------------
  if (includeDetails) {
    const stemVal = packMicroVal(ATOMS_C.grassLush, 0);
    const bladeSunVal = packMicroVal(ATOMS_C.grassSun, 0);
    const reedVal = packMicroVal(ATOMS_C.cypressMid, 0);
    const cattailVal = packMicroVal(ATOMS_C.pineBark, 0);
    const poppyVal = packMicroVal(ATOMS_C.poppyRed, 0);
    const poppyCenterVal = packMicroVal(ATOMS_C.birchMark, 0);
    const marigoldVal = packMicroVal(ATOMS_C.marigold, 0);
    const daisyVal = packMicroVal(ATOMS_C.daisyWhite, 0);
    const pebbleLightVal = packMicroVal(ATOMS_C.rockMid, 0);
    const pebbleDarkVal = packMicroVal(ATOMS_C.pebble, 0);
    const copingTopVal = packMicroVal(ATOMS_C.limestoneBright, 0);
    const copingBodyVal = packMicroVal(ATOMS_C.limestone, 0);

    // Deterministic scattered 0.125 m alpine shoreline boulders along natural rocky lake banks.
    for (let gx = Math.floor((ox - 3) / CELL); gx <= Math.ceil((X1 + 3) / CELL); gx++) {
      for (let gz = Math.floor((oz - 3) / CELL); gz <= Math.ceil((Z1 + 3) / CELL); gz++) {
        const rx = wrapped ? centered(gx * CELL, ATOMS_WORLD_X) / CELL : gx;
        const rz = wrapped ? centered(gz * CELL, ATOMS_WORLD_Z) / CELL : gz;
        const r = (s: number) => atomsHash(rx, rz, s, seed);
        if (r(501) > 0.42) continue;
        const bx = Math.floor((gx + 0.2 + r(502) * 0.6) * CELL);
        const bz = Math.floor((gz + 0.2 + r(503) * 0.6) * CELL);
        if (!inCrop(bx, bz)) continue;
        const lx = bx - ox, lz = bz - oz;
        const idx = lx + lz * width;
        if (parkGrid[idx] > 0.22) continue;
        const h = tmap[idx];
        if (h < ATOMS_WATER || h > ATOMS_WATER + 2) continue;
        const ti = (lx + 1) + (lz + 1) * TW;
        const nearLake = tf[ti - 1] < ATOMS_WATER || tf[ti + 1] < ATOMS_WATER
          || tf[ti - TW] < ATOMS_WATER || tf[ti + TW] < ATOMS_WATER;
        if (!nearLake) continue;
        if (cells[idx + (h + 1) * layer] !== 0) continue;
        drawMicroBoulder(
          bx + 0.5,
          h + 0.7,
          bz + 0.5,
          0.75 + r(504) * 0.85,
          0.48 + r(505) * 0.55,
          0.70 + r(506) * 0.80,
          1400,
          h > ATOMS_WATER,
        );
      }
    }

    for (let lz = 0; lz < depth; lz++) {
      const wz = oz + lz;
      const czKey = zKey(wz);
      for (let lx = 0; lx < width; lx++) {
        const wx = ox + lx;
        const cxKey = xKey(wx);
        const idx = lx + lz * width;
        const h = tmap[idx];
        if (h < ATOMS_WATER || h >= 44) continue;
        const cellAbove = idx + (h + 1) * layer;
        if (cells[cellAbove] !== 0) continue;

        const ti = (lx + 1) + (lz + 1) * TW;
        const wN = tf[ti - TW] < ATOMS_WATER;
        const wS = tf[ti + TW] < ATOMS_WATER;
        const wW = tf[ti - 1] < ATOMS_WATER;
        const wE = tf[ti + 1] < ATOMS_WATER;
        const adjacentWater = wN || wS || wW || wE;
        const yBase = (h + 1) * 8;

        // A. Crisp 0.125 m limestone seawall embankment coping along formal lakeside park edges.
        if (adjacentWater && parkGrid[idx] > 0.32 && h >= ATOMS_WATER + 1 && !mBricks.has(cellAbove)) {
          const ix0 = lx * 8, iz0 = lz * 8;
          if (wN) {
            for (let dx = 0; dx < 8; dx++) {
              microRaw(ix0 + dx, yBase, iz0, copingBodyVal);
              microRaw(ix0 + dx, yBase + 1, iz0, copingTopVal);
              microRaw(ix0 + dx, yBase + 1, iz0 + 1, copingTopVal);
            }
          }
          if (wS) {
            for (let dx = 0; dx < 8; dx++) {
              microRaw(ix0 + dx, yBase, iz0 + 7, copingBodyVal);
              microRaw(ix0 + dx, yBase + 1, iz0 + 7, copingTopVal);
              microRaw(ix0 + dx, yBase + 1, iz0 + 6, copingTopVal);
            }
          }
          if (wW) {
            for (let dz = 0; dz < 8; dz++) {
              microRaw(ix0, yBase, iz0 + dz, copingBodyVal);
              microRaw(ix0, yBase + 1, iz0 + dz, copingTopVal);
              microRaw(ix0 + 1, yBase + 1, iz0 + dz, copingTopVal);
            }
          }
          if (wE) {
            for (let dz = 0; dz < 8; dz++) {
              microRaw(ix0 + 7, yBase, iz0 + dz, copingBodyVal);
              microRaw(ix0 + 7, yBase + 1, iz0 + dz, copingTopVal);
              microRaw(ix0 + 6, yBase + 1, iz0 + dz, copingTopVal);
            }
          }
          continue;
        }

        // B. Natural shoreline 0.125 m lakeside reeds, cattails & smooth water-edge pebbles.
        if (adjacentWater && parkGrid[idx] < 0.25 && h <= ATOMS_WATER + 1 && !mBricks.has(cellAbove)) {
          const sr = posHash(wx, wz, 460);
          if (sr < 0.52) {
            const reedCount = 2 + Math.floor(posHash(wx, wz, 461) * 4);
            for (let f = 0; f < reedCount; f++) {
              const sx = 1 + Math.floor(posHash(wx, wz, 470 + f * 3) * 6);
              const sz = 1 + Math.floor(posHash(wx, wz, 471 + f * 3) * 6);
              const rh = 4 + Math.floor(posHash(wx, wz, 472 + f * 3) * 4);
              const ix = lx * 8 + sx, iz = lz * 8 + sz;
              for (let dy = 0; dy < rh; dy++) {
                const sway = dy >= rh - 2 ? (f & 1 ? 1 : -1) : 0;
                microRaw(ix + sway, yBase + dy, iz, dy === rh - 1 && posHash(wx, wz, 480 + f) < 0.35 ? cattailVal : reedVal);
              }
            }
          } else if (sr < 0.80) {
            // Smooth 0.125 m lakeside river pebbles.
            const px = 1 + Math.floor(posHash(wx, wz, 490) * 5);
            const pz = 1 + Math.floor(posHash(wx, wz, 491) * 5);
            const pVal = sr < 0.66 ? pebbleLightVal : pebbleDarkVal;
            const ix = lx * 8 + px, iz = lz * 8 + pz;
            microRaw(ix, yBase, iz, pVal);
            microRaw(ix + 1, yBase, iz, pVal);
            microRaw(ix, yBase, iz + 1, pVal);
          }
          continue;
        }

        // C. Sunlit wildflower tufts (multi-petal red poppies, white daisies, golden marigolds & grass blades).
        if (meadowGrid[idx] < 0.32 || h <= ATOMS_WATER + 1) continue;
        const topId = cells[idx + h * layer];
        if (topId !== grassSunId && topId !== grassMidId && topId !== grassLushId) continue;

        const fgWeight = 1 - smooth((Math.hypot(cxKey, czKey + 12) - 22) / 38);
        const r0 = posHash(wx, wz, 401);
        const flowerThreshold = lerp(0.34, 0.68, fgWeight);
        if (r0 > flowerThreshold) {
          // Subtle fine 0.125 m grass tufts on remaining hero foreground slope cells.
          if (fgWeight > 0.35 && r0 < flowerThreshold + 0.18) {
            const gx0 = 1 + Math.floor(posHash(wx, wz, 405) * 6);
            const gz0 = 1 + Math.floor(posHash(wx, wz, 406) * 6);
            const ix = lx * 8 + gx0, iz = lz * 8 + gz0;
            microRaw(ix, yBase, iz, stemVal);
            microRaw(ix, yBase + 1, iz, bladeSunVal);
            microRaw(ix + 1, yBase, iz + 1, stemVal);
          }
          continue;
        }

        const flowerCount = (fgWeight > 0.45 ? 3 : 2) + Math.floor(posHash(wx, wz, 402) * (fgWeight > 0.45 ? 3 : 2));
        for (let f = 0; f < flowerCount; f++) {
          const sx = 1 + Math.floor(posHash(wx, wz, 410 + f * 3) * 6);
          const sz = 1 + Math.floor(posHash(wx, wz, 411 + f * 3) * 6);
          const pick = posHash(wx, wz, 412 + f * 3);
          const ix = lx * 8 + sx, iz = lz * 8 + sz;
          if (pick < 0.44) {
            // Multi-petal scarlet poppy with slender stem & dark center (iconic foreground detail).
            const sh = fgWeight > 0.35 ? 3 + (f & 1) : 2 + (f & 1);
            for (let dy = 0; dy < sh; dy++) microRaw(ix, yBase + dy, iz, stemVal);
            microRaw(ix, yBase + sh, iz, poppyCenterVal);
            microRaw(ix + 1, yBase + sh, iz, poppyVal);
            microRaw(ix - 1, yBase + sh, iz, poppyVal);
            microRaw(ix, yBase + sh, iz + 1, poppyVal);
            microRaw(ix, yBase + sh, iz - 1, poppyVal);
            if (fgWeight > 0.35) {
              microRaw(ix + 1, yBase + sh + 1, iz, poppyVal);
              microRaw(ix - 1, yBase + sh + 1, iz, poppyVal);
            }
          } else if (pick < 0.74) {
            // Crisp white alpine daisy with warm golden eye.
            const sh = 2 + (f & 1);
            for (let dy = 0; dy < sh; dy++) microRaw(ix, yBase + dy, iz, stemVal);
            microRaw(ix, yBase + sh, iz, marigoldVal);
            microRaw(ix + 1, yBase + sh, iz, daisyVal);
            microRaw(ix - 1, yBase + sh, iz, daisyVal);
            microRaw(ix, yBase + sh, iz + 1, daisyVal);
            microRaw(ix, yBase + sh, iz - 1, daisyVal);
          } else {
            // Golden marigold cluster.
            const sh = 2;
            for (let dy = 0; dy < sh; dy++) microRaw(ix, yBase + dy, iz, stemVal);
            microRaw(ix, yBase + sh, iz, marigoldVal);
            microRaw(ix + 1, yBase + sh, iz, marigoldVal);
            microRaw(ix, yBase + sh, iz + 1, marigoldVal);
            microRaw(ix, yBase + sh + 1, iz, marigoldVal);
          }
        }
      }
    }
  }

  return { width, depth, ceiling, halo, cells, palette, mBricks, spaceMaterialIds: SPACE_MATERIAL_IDS };
}
