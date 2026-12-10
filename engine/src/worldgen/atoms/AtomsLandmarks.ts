/**
 * Atoms World Landmarks — Museum-Grade 0.125 m Micro-Voxel Sculptures & Architecture
 *
 * Every monument, vehicle, fountain, airship, dome, viaduct, and lakeside furnishing
 * uses precision 0.125 m surface-shell micro-voxels up close (with clean 1 m solids
 * retained for distant LODs when `includeDetails === false` and recessed inner cores
 * for solid collision):
 *   - Colossal Twin Silver Heroic Statues holding a smooth 0.125 m chrome planet & orbital ring
 *   - Grand Circular-Arch "Sphere-in-Ring" Soviet Science Palace (0.125 m arch curves & chrome sphere)
 *   - Soaring Multi-Needle Silver-White Rocket/Cathedral Citadel with fine Gothic-futurist mullions
 *   - Giant 0.125 m Crystal Geodesic Glass Dome with aerospace diagrid struts & vertex hubs
 *   - Multi-Tiered Carved 0.125 m Atomic Fountain, cascading water curtains, balustrades & globe lamps
 *   - Smooth 0.125 m Curved Concrete Monorail Viaduct, tapered cylindrical piers & bullet-nose train
 *   - Smooth 0.125 m Flared Mushroom Towers, Red-Topped Observation Airships, Yachts, Piers & Helper Bot
 */

import type { WeaveMaterialKind } from '../skyweave/SkyweaveInterchange.ts';
import {
  ATOMS_C,
  ATOMS_WATER,
  ATOMS_WORLD_X,
  ATOMS_WORLD_Z,
  HERO_ANCHORS,
  atomsHash,
  centered,
  clamp,
  lerp,
  mod,
  smooth,
} from './AtomsWorld.ts';

export interface AtomsCanvas {
  seed: number;
  wrapped: boolean;
  ox: number;
  oz: number;
  X1: number;
  Z1: number;
  width: number;
  depth: number;
  layer: number;
  ceiling: number;
  includeDetails: boolean;
  cells: Uint16Array;
  tmap: Int16Array;
  terrainMask: Uint8Array;
  inCrop: (x: number, z: number) => boolean;
  near: (x: number, z: number, rx: number, rz?: number) => boolean;
  get: (lx: number, y: number, lz: number) => number;
  put: (x: number, y: number, z: number, id: number) => void;
  putIfAir: (x: number, y: number, z: number, id: number) => void;
  clearCell: (x: number, y: number, z: number) => void;
  boxId: (x: number, y: number, z: number, w: number, h: number, d: number, id: number) => void;
  normalMat: (color: number, isTerrain?: boolean) => number;
  glassMat: (color: number, transparency: number) => number;
  glowMat: (color: number, emission: number) => number;
  micro: (x: number, y: number, z: number, color: number, kind?: WeaveMaterialKind, level?: number) => void;
  microRaw: (ix: number, iy: number, iz: number, val: number) => void;
  microLine: (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    color: number, kind?: WeaveMaterialKind, level?: number, thick?: number,
  ) => void;
  packMicroVal: (color: number, mid: number) => number;
  encodeMat: (kind: WeaveMaterialKind, level: number) => number;
  terrainAt: (x: number, z: number) => number;
  drawCypress: (cx: number, y0: number, cz: number, height: number, salt: number) => void;
  drawSilverBirch: (cx: number, y0: number, cz: number, height: number, salt: number, withApples?: boolean) => void;
  drawAlpinePine: (cx: number, y0: number, cz: number, height: number, salt: number) => void;
}

interface LandmarkMats {
  limeBright: number;
  lime: number;
  limeWarm: number;
  concrete: number;
  concreteShade: number;
  graniteDark: number;
  pavingLight: number;
  pavingMid: number;
  metalRamp: [number, number, number, number, number];
  metalMicro: [number, number, number, number, number];
  crimson: number;
  crimsonDark: number;
  crimsonBright: number;
  brass: number;
  brassDark: number;
  domeGlass: number;
  windowDark: number;
  windowTeal: number;
  waterPool: number;
  woodPier: number;
  woodDark: number;
  sailWhite: number;
  warmLamp: number;
  poppyBed: number;
  marigoldBed: number;
  grassTrim: number;
  // Pre-packed 0.125 m micro-voxel values for zero per-sample allocation.
  vLimeBright: number;
  vLime: number;
  vLimeWarm: number;
  vConcrete: number;
  vConcreteShade: number;
  vGraniteDark: number;
  vCrimson: number;
  vCrimsonBright: number;
  vCrimsonDark: number;
  vBrass: number;
  vBrassDark: number;
  vDomeGlass: number;
  vWindowDark: number;
  vWindowTeal: number;
  vWaterSpray: number;
  vWaterCurtain: number;
  vWoodPier: number;
  vWoodDark: number;
  vSailWhite: number;
  vWarmGlow: number;
  vHeadlight: number;
  vPoppy: number;
  vMarigold: number;
  vLeafStem: number;
}

const M = 0.125;
const SUN_X = -0.45, SUN_Y = 0.72, SUN_Z = 0.52;

function buildLandmarkMats(c: AtomsCanvas): LandmarkMats {
  const metalMicro: [number, number, number, number, number] = [
    c.packMicroVal(ATOMS_C.metalDark, 0),
    c.packMicroVal(ATOMS_C.metalShade, 0),
    c.packMicroVal(ATOMS_C.metalMid, 0),
    c.packMicroVal(ATOMS_C.metalBright, 0),
    c.packMicroVal(ATOMS_C.metalSpec, 0),
  ];
  return {
    limeBright: c.normalMat(ATOMS_C.limestoneBright),
    lime: c.normalMat(ATOMS_C.limestone),
    limeWarm: c.normalMat(ATOMS_C.limestoneWarm),
    concrete: c.normalMat(ATOMS_C.concrete),
    concreteShade: c.normalMat(ATOMS_C.concreteShade),
    graniteDark: c.normalMat(ATOMS_C.graniteDark),
    pavingLight: c.normalMat(ATOMS_C.pavingLight),
    pavingMid: c.normalMat(ATOMS_C.pavingMid),
    metalRamp: [
      c.normalMat(ATOMS_C.metalDark),
      c.normalMat(ATOMS_C.metalShade),
      c.normalMat(ATOMS_C.metalMid),
      c.normalMat(ATOMS_C.metalBright),
      c.normalMat(ATOMS_C.metalSpec),
    ],
    metalMicro,
    crimson: c.normalMat(ATOMS_C.crimson),
    crimsonDark: c.normalMat(ATOMS_C.crimsonDark),
    crimsonBright: c.normalMat(ATOMS_C.crimsonBright),
    brass: c.normalMat(ATOMS_C.brass),
    brassDark: c.normalMat(ATOMS_C.brassDark),
    domeGlass: c.glassMat(ATOMS_C.domeGlass, 62),
    windowDark: c.glassMat(ATOMS_C.windowDark, 24),
    windowTeal: c.glassMat(ATOMS_C.windowTeal, 36),
    waterPool: c.glassMat(ATOMS_C.waterShallow, 56),
    woodPier: c.normalMat(ATOMS_C.woodPier),
    woodDark: c.normalMat(ATOMS_C.woodDark),
    sailWhite: c.normalMat(ATOMS_C.sailWhite),
    warmLamp: c.glowMat(0xffe6a8, 52),
    poppyBed: c.normalMat(ATOMS_C.poppyRed),
    marigoldBed: c.normalMat(ATOMS_C.marigold),
    grassTrim: c.normalMat(ATOMS_C.grassMid),
    vLimeBright: c.packMicroVal(ATOMS_C.limestoneBright, 0),
    vLime: c.packMicroVal(ATOMS_C.limestone, 0),
    vLimeWarm: c.packMicroVal(ATOMS_C.limestoneWarm, 0),
    vConcrete: c.packMicroVal(ATOMS_C.concrete, 0),
    vConcreteShade: c.packMicroVal(ATOMS_C.concreteShade, 0),
    vGraniteDark: c.packMicroVal(ATOMS_C.graniteDark, 0),
    vCrimson: c.packMicroVal(ATOMS_C.crimson, 0),
    vCrimsonBright: c.packMicroVal(ATOMS_C.crimsonBright, 0),
    vCrimsonDark: c.packMicroVal(ATOMS_C.crimsonDark, 0),
    vBrass: c.packMicroVal(ATOMS_C.brass, 0),
    vBrassDark: c.packMicroVal(ATOMS_C.brassDark, 0),
    vDomeGlass: c.packMicroVal(ATOMS_C.domeGlass, c.encodeMat('translucent', 68)),
    vWindowDark: c.packMicroVal(ATOMS_C.windowDark, c.encodeMat('translucent', 26)),
    vWindowTeal: c.packMicroVal(ATOMS_C.windowTeal, c.encodeMat('translucent', 40)),
    vWaterSpray: c.packMicroVal(ATOMS_C.waterSpray, c.encodeMat('translucent', 66)),
    vWaterCurtain: c.packMicroVal(ATOMS_C.waterShallow, c.encodeMat('translucent', 62)),
    vWoodPier: c.packMicroVal(ATOMS_C.woodPier, 0),
    vWoodDark: c.packMicroVal(ATOMS_C.woodDark, 0),
    vSailWhite: c.packMicroVal(ATOMS_C.sailWhite, 0),
    vWarmGlow: c.packMicroVal(0xffe6a8, c.encodeMat('emissive', 58)),
    vHeadlight: c.packMicroVal(0xfff2c6, c.encodeMat('emissive', 76)),
    vPoppy: c.packMicroVal(ATOMS_C.poppyRed, 0),
    vMarigold: c.packMicroVal(ATOMS_C.marigold, 0),
    vLeafStem: c.packMicroVal(ATOMS_C.grassLush, 0),
  };
}

function shadeMetalIdx(nx: number, ny: number, nz: number): number {
  const l = Math.hypot(nx, ny, nz) || 1;
  const dot = (nx * SUN_X + ny * SUN_Y + nz * SUN_Z) / l;
  return clamp(Math.floor((dot * 0.5 + 0.54) * 5), 0, 4);
}

function shadeMetal(mats: LandmarkMats, nx: number, ny: number, nz: number): number {
  return mats.metalRamp[shadeMetalIdx(nx, ny, nz)];
}

function microWorld(c: AtomsCanvas, wx: number, wy: number, wz: number, val: number) {
  c.microRaw(Math.round((wx - c.ox) * 8), Math.round(wy * 8), Math.round((wz - c.oz) * 8), val);
}

/**
 * Silky-smooth 0.125 m brushed-chrome sphere with continuous metallic specular shading.
 * Uses a recessed 1 m inner core (for far LOD & solid collision) wrapped in a zero-pinhole
 * parametric 0.125 m outer metallic skin when `includeDetails` is true!
 */
function drawChromeSphere(
  c: AtomsCanvas,
  mats: LandmarkMats,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  withEquatorialSeam = false,
) {
  if (!c.near(cx, cz, radius + 2)) return;
  const solidR = c.includeDetails ? Math.max(0, radius - 1.25) : radius;
  if (solidR >= 0.8) {
    const r = Math.ceil(solidR);
    const yMin = Math.max(0, Math.floor(cy - r));
    const yMax = Math.min(c.ceiling - 1, Math.ceil(cy + r));
    for (let y = yMin; y <= yMax; y++) {
      const dy = y + 0.5 - cy;
      for (let dz = -r; dz <= r; dz++) {
        for (let dx = -r; dx <= r; dx++) {
          const wx = Math.floor(cx) + dx, wz = Math.floor(cz) + dz;
          if (!c.inCrop(wx, wz)) continue;
          const rx = wx + 0.5 - cx, rz = wz + 0.5 - cz;
          if (Math.hypot(rx, dy, rz) <= solidR) c.put(wx, y, wz, shadeMetal(mats, rx, dy, rz));
        }
      }
    }
  }
  if (!c.includeDetails) return;

  // Parametric 0.125 m spherical shell (~0.10 m arc step -> zero pinholes at every latitude!).
  const latSteps = Math.max(24, Math.ceil((Math.PI * radius) / 0.105));
  for (let li = 0; li <= latSteps; li++) {
    const theta = (li / latSteps) * Math.PI;
    const ny = Math.cos(theta);
    const sinT = Math.sin(theta);
    const ringR = radius * sinT;
    const wy = cy + ny * radius;
    if (wy < 0 || wy >= c.ceiling) continue;
    const lonSteps = Math.max(1, Math.ceil((2 * Math.PI * ringR) / 0.105));
    const isEqSeam = withEquatorialSeam && Math.abs(ny) < 0.045;
    for (let lj = 0; lj < lonSteps; lj++) {
      const phi = (lj / lonSteps) * Math.PI * 2;
      const nx = Math.cos(phi) * sinT;
      const nz = Math.sin(phi) * sinT;
      const wx = cx + nx * radius;
      const wz = cz + nz * radius;
      if (!c.inCrop(wx, wz)) continue;
      const mIdx = shadeMetalIdx(nx, ny, nz);
      const val = isEqSeam ? mats.vBrass : mats.metalMicro[mIdx];
      microWorld(c, wx, wy, wz, val);
      // Double-thickness outer skin guarantees zero diagonal cracks at chunk seams.
      microWorld(c, wx - nx * M, wy - ny * M, wz - nz * M, mats.metalMicro[Math.max(0, mIdx - 1)]);
    }
  }
}

/** Draws a tapered 3D sculpted brushed-silver capsule with optional 0.125 m smooth metallic outer skin. */
function drawMetalCapsule(
  c: AtomsCanvas,
  mats: LandmarkMats,
  x0: number, y0: number, z0: number,
  x1: number, y1: number, z1: number,
  r0: number, r1: number,
  zScale = 0.85,
  microSkin = true,
) {
  const maxR = Math.max(r0, r1) + 1;
  if (!c.near((x0 + x1) * 0.5, (z0 + z1) * 0.5, Math.abs(x1 - x0) * 0.5 + maxR, Math.abs(z1 - z0) * 0.5 + maxR)) return;
  const vx = x1 - x0, vy = y1 - y0, vz = z1 - z0;
  const len = Math.hypot(vx, vy, vz) || 1;
  const len2 = len * len;
  const shrink = c.includeDetails && microSkin ? 1.25 : 0;
  const maxCoreR = Math.max(r0, r1) - shrink;
  if (maxCoreR >= 0.45) {
    const minX = Math.max(c.ox, Math.floor(Math.min(x0, x1) - maxR));
    const maxX = Math.min(c.X1 - 1, Math.ceil(Math.max(x0, x1) + maxR));
    const minZ = Math.max(c.oz, Math.floor(Math.min(z0, z1) - maxR));
    const maxZ = Math.min(c.Z1 - 1, Math.ceil(Math.max(z0, z1) + maxR));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1) - maxR));
    const maxY = Math.min(c.ceiling - 1, Math.ceil(Math.max(y0, y1) + maxR));
    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5;
      for (let wz = minZ; wz <= maxZ; wz++) {
        const pz = wz + 0.5;
        for (let wx = minX; wx <= maxX; wx++) {
          const px = wx + 0.5;
          const t = clamp(((px - x0) * vx + (py - y0) * vy + (pz - z0) * vz) / len2);
          const ax = x0 + vx * t, ay = y0 + vy * t, az = z0 + vz * t;
          const rad = lerp(r0, r1, t) - shrink;
          if (rad < 0.45) continue;
          const dx = px - ax, dy = py - ay, dz = (pz - az) / zScale;
          if (dx * dx + dy * dy + dz * dz <= rad * rad) {
            c.put(wx, y, wz, shadeMetal(mats, dx, dy, dz));
          }
        }
      }
    }
  }
  if (!c.includeDetails || !microSkin) return;

  // Wrap the capsule in a sleek, pinhole-free 0.125 m sculpted metallic skin with rounded hemispherical end-caps.
  const ux = vx / len, uy = vy / len, uz = vz / len;
  // Build orthonormal frame (bx, by, bz) and (tx, ty, tz) perpendicular to capsule axis u.
  const refX = Math.abs(uy) < 0.9 ? 0 : 1, refY = Math.abs(uy) < 0.9 ? 1 : 0, refZ = 0;
  let bx = uy * refZ - uz * refY, by = uz * refX - ux * refZ, bz = ux * refY - uy * refX;
  const bl = Math.hypot(bx, by, bz) || 1;
  bx /= bl; by /= bl; bz /= bl;
  const tx = uy * bz - uz * by, ty = uz * bx - ux * bz, tz = ux * by - uy * bx;

  const sSteps = Math.max(14, Math.ceil(len / 0.11));
  for (let si = 0; si <= sSteps; si++) {
    const t = si / sSteps;
    const ax = x0 + vx * t, ay = y0 + vy * t, az = z0 + vz * t;
    const rad = lerp(r0, r1, t);
    if (!c.near(ax, az, rad + 1)) continue;
    const aSteps = Math.max(28, Math.ceil((2 * Math.PI * rad) / 0.11));
    for (let ai = 0; ai < aSteps; ai++) {
      const ang = (ai / aSteps) * Math.PI * 2;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const nx = bx * ca + tx * sa;
      const ny = by * ca + ty * sa;
      const nz = (bz * ca + tz * sa) * zScale;
      const wx = ax + nx * rad, wy = ay + ny * rad, wz = az + nz * rad;
      if (!c.inCrop(wx, wz) || wy < 0 || wy >= c.ceiling) continue;
      microWorld(c, wx, wy, wz, mats.metalMicro[Math.max(1, shadeMetalIdx(nx, ny, nz))]);
    }
  }
  // Smooth hemispherical 0.125 m end-caps at both capsule joints (shoulders, elbows, hands).
  for (const [ex, ey, ez, er, sign] of [[x0, y0, z0, r0, -1], [x1, y1, z1, r1, 1]] as const) {
    if (!c.near(ex, ez, er + 1)) continue;
    const latSteps = Math.max(6, Math.ceil((Math.PI * 0.5 * er) / 0.11));
    for (let li = 1; li <= latSteps; li++) {
      const phi = (li / latSteps) * (Math.PI * 0.5);
      const sp = Math.sin(phi) * sign, cp = Math.cos(phi);
      const ringR = er * cp;
      const aSteps = Math.max(10, Math.ceil((2 * Math.PI * ringR) / 0.11));
      for (let ai = 0; ai < aSteps; ai++) {
        const ang = (ai / aSteps) * Math.PI * 2;
        const ca = Math.cos(ang), sa = Math.sin(ang);
        const nx = (bx * ca + tx * sa) * cp + ux * sp;
        const ny = (by * ca + ty * sa) * cp + uy * sp;
        const nz = ((bz * ca + tz * sa) * cp + uz * sp) * zScale;
        const wx = ex + nx * er, wy = ey + ny * er, wz = ez + nz * er;
        if (!c.inCrop(wx, wz) || wy < 0 || wy >= c.ceiling) continue;
        microWorld(c, wx, wy, wz, mats.metalMicro[Math.max(1, shadeMetalIdx(nx, ny, nz))]);
      }
    }
  }
}

/** 0.125 m vintage Soviet lakeside globe street lamp (cast-iron/brass column + warm glass globe). */
function drawPromenadeLamp(c: AtomsCanvas, mats: LandmarkMats, x: number, yBase: number, z: number) {
  if (!c.includeDetails || !c.near(x, z, 2) || yBase + 6 >= c.ceiling) return;
  const cx = x + 0.5, cz = z + 0.5;
  // Fluted cast-bronze base plinth & slender tapered pole.
  for (let dy = 0; dy < 5; dy++) {
    for (const [dx, dz] of [[-M, 0], [M, 0], [0, -M], [0, M], [0, 0]] as const) {
      if (dy > 2 && (dx !== 0 || dz !== 0)) continue;
      microWorld(c, cx + dx, yBase + dy * M, cz + dz, dy === 4 ? mats.vBrass : mats.vGraniteDark);
    }
  }
  c.microLine(cx, yBase + 0.5, cz, cx, yBase + 4.25, cz, ATOMS_C.brassDark, 'normal', 0, 1);
  // Brass calyx collar + glowing warm spherical opal glass lantern globe!
  for (const [dx, dz] of [[-M, 0], [M, 0], [0, -M], [0, M]] as const) {
    microWorld(c, cx + dx, yBase + 4.25, cz + dz, mats.vBrass);
  }
  for (let dy = 0; dy <= 3; dy++) {
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        if ((dy === 0 || dy === 3) && Math.abs(dx) + Math.abs(dz) > 1) continue;
        microWorld(c, cx + dx * M, yBase + 4.375 + dy * M, cz + dz * M, mats.vWarmGlow);
      }
    }
  }
  microWorld(c, cx, yBase + 4.875, cz, mats.vBrass);
}

/** 0.125 m classic Soviet curved timber-and-cast-iron park bench. */
function drawParkBench(c: AtomsCanvas, mats: LandmarkMats, x: number, yBase: number, z: number, angle: number) {
  if (!c.includeDetails || !c.near(x, z, 3)) return;
  const ca = Math.cos(angle), sa = Math.sin(angle);
  const pt = (along: number, h: number, depth: number): [number, number, number] => [
    x - sa * along + ca * depth, yBase + h, z + ca * along + sa * depth,
  ];
  for (const depth of [-0.25, 0, 0.25]) {
    const a = pt(-1.0, 0.5, depth), b = pt(1.0, 0.5, depth);
    c.microLine(a[0], a[1], a[2], b[0], b[1], b[2], depth === 0 ? ATOMS_C.woodPier : ATOMS_C.woodDark, 'normal', 0, 1);
  }
  for (const h of [0.875, 1.125]) {
    const a = pt(-1.0, h, 0.375), b = pt(1.0, h, 0.375);
    c.microLine(a[0], a[1], a[2], b[0], b[1], b[2], ATOMS_C.woodPier, 'normal', 0, 1);
  }
  for (const along of [-0.75, 0.75]) {
    const f0 = pt(along, 0, -0.25), f1 = pt(along, 0.5, -0.25);
    const b0 = pt(along, 0, 0.25), b1 = pt(along, 1.125, 0.375);
    c.microLine(f0[0], f0[1], f0[2], f1[0], f1[1], f1[2], ATOMS_C.graniteDark, 'normal', 0, 1);
    c.microLine(b0[0], b0[1], b0[2], b1[0], b1[1], b1[2], ATOMS_C.graniteDark, 'normal', 0, 1);
    microWorld(c, f1[0], f1[1] + M, f1[2], mats.vBrass);
  }
}

/** Tall ceremonial Soviet crimson banner pole lining plazas, palaces & lakefront promenades. */
function drawCeremonialBanner(
  c: AtomsCanvas,
  mats: LandmarkMats,
  x: number,
  yBase: number,
  z: number,
  height = 11,
  faceX = 0,
  faceZ = 1,
) {
  if (!c.near(x, z, 3) || yBase + height >= c.ceiling - 1) return;
  if (!c.includeDetails) {
    for (let dy = 0; dy < height; dy++) c.put(x, yBase + dy, z, dy > 3 ? mats.crimson : mats.lime);
    return;
  }
  const ix = x + 0.5, iz = z + 0.5;
  // Sculpted 0.125 m marble socket base & brass ring.
  for (let dy = 0; dy < 4; dy++) {
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      microWorld(c, ix + dx * M, yBase + dy * M, iz + dz * M, dy === 3 ? mats.vBrass : mats.vLimeBright);
    }
  }
  c.microLine(ix, yBase + 0.5, iz, ix, yBase + height, iz, ATOMS_C.limestoneBright, 'normal', 0, 2);
  // Brass finial spearhead at top of flagpole.
  microWorld(c, ix, yBase + height + M, iz, mats.vBrass);
  microWorld(c, ix, yBase + height + 2 * M, iz, mats.vBrass);
  const px = -faceZ, pz = faceX;
  const barY = yBase + height - 0.5;
  c.microLine(ix - px * 0.9, barY, iz - pz * 0.9, ix + px * 0.9, barY, iz + pz * 0.9, ATOMS_C.brass, 'normal', 0, 1);
  const bLen = Math.min(height - 3.0, 6.4);
  for (let dy = 0; dy <= bLen; dy += M) {
    const yy = barY - M - dy;
    const flutter = Math.sin(dy * 1.45 + x * 0.3) * 0.15;
    const halfW = dy > bLen - 0.9 ? 0.76 * (1 - (dy - (bLen - 0.9)) / 0.95) : 0.76;
    for (let s = -halfW; s <= halfW + 1e-4; s += M) {
      const bx = ix + px * s + faceX * (0.25 + flutter);
      const bz = iz + pz * s + faceZ * (0.25 + flutter);
      const isTrim = Math.abs(s) > halfW - 0.14 || dy < 0.25;
      const isEmblem = Math.abs(s) < 0.22 && Math.abs(dy - 1.6) < 0.25;
      microWorld(c, bx, yy, bz, isTrim || isEmblem ? mats.vBrass : mats.vCrimsonBright);
    }
  }
}

// ===========================================================================
// LANDMARK 1: Colossal Twin Silver Heroic Statues Holding an Orbiting Planet
// ===========================================================================
function drawColossalTwinStatues(c: AtomsCanvas, mats: LandmarkMats) {
  const { x: cx, z: cz, y: baseY } = HERO_ANCHORS.statueHill;
  if (!c.near(cx, cz, 36)) return;

  // 1. Massive stepped granite-and-limestone monumental pedestal (y = baseY - 8 .. baseY + 16).
  const pedTop = baseY + 16;
  const pMinX = Math.max(c.ox, Math.floor(cx - 22)), pMaxX = Math.min(c.X1 - 1, Math.ceil(cx + 22));
  const pMinZ = Math.max(c.oz, Math.floor(cz - 18)), pMaxZ = Math.min(c.Z1 - 1, Math.ceil(cz + 20));
  for (let y = Math.max(0, baseY - 8); y <= pedTop && y < c.ceiling; y++) {
    const k = y - baseY;
    const tierScale = k < 0 ? 1.12 : k < 5 ? 1.0 : k < 11 ? 0.82 : 0.68;
    const hw = 19 * tierScale;
    const hd = 13 * tierScale;
    const isCornice = k === 4 || k === 10 || k === 16;
    for (let wz = pMinZ; wz <= pMaxZ; wz++) {
      const dz = wz + 0.5 - cz;
      for (let wx = pMinX; wx <= pMaxX; wx++) {
        const dx = wx + 0.5 - cx;
        const ax = Math.abs(dx), az = Math.abs(dz);
        if (ax > hw || az > hd || ax + az > hw + hd - 3.5) continue;
        const edge = ax > hw - 1.2 || az > hd - 1.2;
        const isFlute = edge && (Math.round(dx) % 3 === 0 || Math.round(dz) % 3 === 0);
        const id = isCornice ? mats.limeBright
          : k < 4 ? (edge ? mats.graniteDark : mats.concreteShade)
          : isFlute ? mats.limeBright
          : edge ? mats.lime
          : mats.concrete;
        c.put(wx, y, wz, id);
      }
    }
  }
  // Crisp 0.125 m projecting classical cornice ledges & relief moldings around all 3 pedestal tiers!
  if (c.includeDetails) {
    for (const [k, sc] of [[4, 1.0], [10, 0.82], [16, 0.68]] as const) {
      const yy = baseY + k + 0.875;
      const hw = 19 * sc + 0.25, hd = 13 * sc + 0.25;
      for (let sx = -hw; sx <= hw; sx += M) {
        for (const sz of [-hd, hd]) {
          if (Math.abs(sx) + Math.abs(sz) > hw + hd - 3.4) continue;
          if (c.inCrop(cx + sx, cz + sz)) {
            microWorld(c, cx + sx, yy, cz + sz, mats.vLimeBright);
            microWorld(c, cx + sx, yy - M, cz + sz, mats.vBrass);
          }
        }
      }
      for (let sz = -hd; sz <= hd; sz += M) {
        for (const sx of [-hw, hw]) {
          if (Math.abs(sx) + Math.abs(sz) > hw + hd - 3.4) continue;
          if (c.inCrop(cx + sx, cz + sz)) {
            microWorld(c, cx + sx, yy, cz + sz, mats.vLimeBright);
            microWorld(c, cx + sx, yy - M, cz + sz, mats.vBrass);
          }
        }
      }
    }
  }
  // Monumental south-facing stone staircase with 0.25 m smooth step nosings.
  for (let step = 0; step < 12; step++) {
    const sy = baseY + step;
    const sz = Math.round(cz + 16 - step * 0.55);
    for (let dx = -5; dx <= 5; dx++) {
      c.put(cx + dx, sy, sz, Math.abs(dx) >= 4 ? mats.limeBright : mats.pavingMid);
      c.put(cx + dx, sy - 1, sz, mats.concreteShade);
    }
  }

  // 2. Sculpted Colossal Brushed-Silver Heroic Figures (y = pedTop .. pedTop + 70) with 0.125 m smooth skin!
  const fY = pedTop;

  // ---- LEFT FIGURE: Heroic Woman with sweeping wind-blown Soviet classical drapery ----
  drawMetalCapsule(c, mats, cx - 15.0, fY, cz - 2.0, cx - 12.2, fY + 15, cz + 1.0, 2.5, 3.1, 0.9);
  drawMetalCapsule(c, mats, cx - 12.2, fY + 15, cz + 1.0, cx - 9.6, fY + 30, cz, 3.1, 3.6, 0.9);
  drawMetalCapsule(c, mats, cx - 6.0, fY, cz + 2.4, cx - 6.8, fY + 15, cz + 2.0, 2.4, 3.0, 0.9);
  drawMetalCapsule(c, mats, cx - 6.8, fY + 15, cz + 2.0, cx - 7.8, fY + 30, cz + 0.5, 3.0, 3.5, 0.9);
  // Sculpted billowing classical gown + 0.125 m fluted metallic drapery highlight ridges!
  for (let y = fY + 4; y <= fY + 35 && y < c.ceiling; y++) {
    const t = clamp((y - (fY + 4)) / 31);
    const tailX = lerp(-23.0, -12.0, Math.pow(t, 0.72));
    const frontX = lerp(-6.2, -6.2, t);
    const widthZ = lerp(4.6, 3.2, t);
    for (let wx = Math.max(c.ox, Math.floor(cx + tailX)); wx <= Math.min(c.X1 - 1, Math.ceil(cx + frontX)); wx++) {
      const lx = wx + 0.5 - cx;
      const u = clamp((lx - tailX) / Math.max(1, frontX - tailX));
      const sweepZ = -2.6 * (1 - u) * (1 - u) + Math.sin(u * 9.5 + t * 4.5) * 0.85;
      const thick = widthZ * (0.45 + 0.55 * Math.sin(u * Math.PI * 0.85));
      for (let wz = Math.max(c.oz, Math.floor(cz + sweepZ - thick)); wz <= Math.min(c.Z1 - 1, Math.ceil(cz + sweepZ + thick)); wz++) {
        const dz = wz + 0.5 - (cz + sweepZ);
        if (Math.abs(dz) > thick) continue;
        const fold = Math.cos(u * 11 + t * 5);
        c.put(wx, y, wz, shadeMetal(mats, -0.4 + fold * 0.5, 0.5, dz >= 0 ? 0.8 : -0.6));
      }
      // Fine 0.125 m shimmering pleated metallic ridge along the sunlit south face of her billowing cape!
      if (c.includeDetails && c.inCrop(wx, cz + sweepZ + thick)) {
        for (let subY = 0; subY < 8; subY += 2) {
          microWorld(c, wx + 0.5, y + subY * M, cz + sweepZ + thick + M, mats.metalMicro[4]);
        }
      }
    }
  }
  drawMetalCapsule(c, mats, cx - 8.8, fY + 29, cz + 0.2, cx - 8.0, fY + 46, cz + 0.6, 3.5, 4.1, 0.78);
  drawMetalCapsule(c, mats, cx - 12.0, fY + 45, cz + 0.3, cx - 4.4, fY + 46.5, cz + 0.6, 2.5, 2.6, 0.82);
  drawChromeSphere(c, mats, cx - 8.4, fY + 53.2, cz + 0.8, 3.05);
  drawMetalCapsule(c, mats, cx - 9.6, fY + 53.5, cz - 0.5, cx - 14.2, fY + 51.0, cz - 2.6, 2.4, 1.3, 0.85);
  drawMetalCapsule(c, mats, cx - 12.0, fY + 45, cz, cx - 17.2, fY + 38, cz - 1.2, 2.0, 1.7, 0.9);
  drawMetalCapsule(c, mats, cx - 17.2, fY + 38, cz - 1.2, cx - 21.0, fY + 31, cz - 1.6, 1.7, 1.3, 0.9);
  drawMetalCapsule(c, mats, cx - 4.4, fY + 46.5, cz + 0.5, cx - 2.1, fY + 58, cz + 0.5, 2.0, 1.7, 0.9);
  drawMetalCapsule(c, mats, cx - 2.1, fY + 58, cz + 0.5, cx - 0.8, fY + 70, cz, 1.7, 1.4, 0.9);

  // ---- RIGHT FIGURE: Heroic Man striding wide & lifting his left arm skyward ----
  drawMetalCapsule(c, mats, cx + 4.8, fY, cz + 2.6, cx + 6.2, fY + 15.5, cz + 2.4, 2.7, 3.3, 0.9);
  drawMetalCapsule(c, mats, cx + 6.2, fY + 15.5, cz + 2.4, cx + 7.6, fY + 30.5, cz + 0.4, 3.3, 3.8, 0.9);
  drawMetalCapsule(c, mats, cx + 15.4, fY, cz - 2.4, cx + 12.8, fY + 15.5, cz - 0.8, 2.7, 3.3, 0.9);
  drawMetalCapsule(c, mats, cx + 12.8, fY + 15.5, cz - 0.8, cx + 10.6, fY + 30.5, cz, 3.3, 3.8, 0.9);
  drawMetalCapsule(c, mats, cx + 9.0, fY + 29.5, cz + 0.2, cx + 8.6, fY + 47.5, cz + 0.6, 3.8, 4.9, 0.76);
  drawMetalCapsule(c, mats, cx + 3.4, fY + 47, cz + 0.6, cx + 14.0, fY + 46, cz + 0.2, 2.9, 2.9, 0.82);
  drawChromeSphere(c, mats, cx + 8.6, fY + 54.4, cz + 0.8, 3.15);
  drawMetalCapsule(c, mats, cx + 13.8, fY + 46, cz, cx + 18.2, fY + 38, cz - 0.6, 2.2, 1.9, 0.9);
  drawMetalCapsule(c, mats, cx + 18.2, fY + 38, cz - 0.6, cx + 20.6, fY + 30, cz + 0.4, 1.9, 1.5, 0.9);
  drawMetalCapsule(c, mats, cx + 3.4, fY + 47.2, cz + 0.5, cx + 1.8, fY + 58.5, cz + 0.5, 2.1, 1.8, 0.9);
  drawMetalCapsule(c, mats, cx + 1.8, fY + 58.5, cz + 0.5, cx + 0.8, fY + 70, cz, 1.8, 1.45, 0.9);

  // ---- CROWNING HELD 0.125 m CHROME SPHERE & PURE 0.125 m SLEEK TILTED ORBITAL RING ----
  const orbY = fY + 75.5;
  drawChromeSphere(c, mats, cx, orbY, cz, 4.7, true);
  const ringR = 15.6;
  const tilt = 0.32;
  const cT = Math.cos(tilt), sT = Math.sin(tilt);
  const ringSteps = c.includeDetails ? 560 : 140;
  for (let i = 0; i < ringSteps; i++) {
    const th = (i / ringSteps) * Math.PI * 2;
    const rx = Math.cos(th) * ringR;
    const rz = Math.sin(th) * ringR * 0.46;
    const wx = cx + rx * cT;
    const wy = orbY + rx * sT;
    const wz = cz + rz;
    if (!c.inCrop(wx, wz)) continue;
    if (!c.includeDetails) {
      c.put(wx, wy, wz, mats.metalRamp[3]);
      continue;
    }
    const ix = Math.round((wx - c.ox) * 8), iy = Math.round(wy * 8), iz = Math.round((wz - c.oz) * 8);
    // Razor-smooth 0.625 m x 0.375 m sculpted chrome airfoil ring (zero chunky 1 m stairs!).
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -2; dz <= 2; dz++) {
        if (Math.abs(dy) === 1 && Math.abs(dz) === 2) continue;
        c.microRaw(ix, iy + dy, iz + dz, dy === 1 ? mats.metalMicro[4] : dy === 0 ? mats.metalMicro[3] : mats.metalMicro[1]);
      }
    }
  }
  drawChromeSphere(c, mats, cx + ringR * cT * 0.94, orbY + ringR * sT * 0.94, cz + 1.8, 1.75);
}

// ===========================================================================
// LANDMARK 2: Grand Circular-Arch "Sphere-in-Ring" Soviet Science Palace
// ===========================================================================
function drawSphereInRingPalace(c: AtomsCanvas, mats: LandmarkMats) {
  const { x: cx, z: cz, y: baseY } = HERO_ANCHORS.spherePalace;
  if (!c.near(cx, cz, 62, 34)) return;

  // 1. Wide monumental limestone podium & colonnaded flanking wings (span x = cx ± 46 m!).
  const wingH = 16;
  const minX = Math.max(c.ox, Math.floor(cx - 48)), maxX = Math.min(c.X1 - 1, Math.ceil(cx + 48));
  const minZ = Math.max(c.oz, Math.floor(cz - 14)), maxZ = Math.min(c.Z1 - 1, Math.ceil(cz + 14));
  for (let y = Math.max(0, baseY - 12); y <= baseY + wingH && y < c.ceiling; y++) {
    const k = y - baseY;
    for (let wz = minZ; wz <= maxZ; wz++) {
      const dz = wz + 0.5 - cz;
      if (Math.abs(dz) > 12) continue;
      for (let wx = minX; wx <= maxX; wx++) {
        const dx = wx + 0.5 - cx;
        const ax = Math.abs(dx);
        if (ax > 46) continue;
        if (ax < 18 && k >= 1 && Math.abs(dz) > 8) continue;
        const edge = ax > 44.8 || Math.abs(dz) > 10.8;
        if (k <= 0) c.put(wx, y, wz, k === 0 ? mats.pavingLight : mats.concrete);
        else if (k === wingH || k === wingH - 1) c.put(wx, y, wz, edge ? mats.limeBright : mats.pavingMid);
        else if (edge) {
          const col = mod(Math.round(dx), 4) === 0;
          const beam = k <= 2 || k >= wingH - 2;
          c.put(wx, y, wz, col || beam ? mats.limeBright : mats.windowDark);
        } else {
          c.put(wx, y, wz, k % 5 === 0 ? mats.concrete : mats.concreteShade);
        }
      }
    }
  }
  // 0.125 m projecting classical cornice & window mullions along the south palace wing facade!
  if (c.includeDetails) {
    const fz = cz + 12.125;
    for (let dx = -46; dx <= 46; dx += M) {
      if (Math.abs(dx) < 18.5) continue;
      const wx = cx + dx;
      if (!c.inCrop(wx, fz)) continue;
      microWorld(c, wx, baseY + wingH + 0.75, fz, mats.vLimeBright);
      microWorld(c, wx, baseY + wingH + 0.875, fz + M, mats.vLimeBright);
      microWorld(c, wx, baseY + wingH + 0.5, fz, mats.vBrass);
      if (Math.abs(mod(dx + 0.05, 4)) < 0.14) {
        for (let yy = baseY + 2; yy <= baseY + wingH; yy += M) microWorld(c, wx, yy, fz, mats.vLimeBright);
      }
    }
  }

  // 2. Twin domed circular observatory side-pavilions terminating both wings (cx ± 35 m) with 0.125 m domes!
  for (const sg of [-1, 1] as const) {
    const px = cx + sg * 35, pz = cz + 2;
    const rad = 11;
    const rCeil = Math.ceil(rad + 1);
    for (let y = baseY; y <= baseY + 18 && y < c.ceiling; y++) {
      const k = y - baseY;
      for (let dz = -rCeil; dz <= rCeil; dz++) {
        for (let dx = -rCeil; dx <= rCeil; dx++) {
          const d = Math.hypot(dx, dz);
          if (d > rad) continue;
          const outer = d > rad - 1.3;
          const col = Math.abs(Math.sin(Math.atan2(dz, dx) * 8)) > 0.62;
          c.put(px + dx, y, pz + dz, k === 18 ? mats.limeBright : outer ? (col || k < 3 ? mats.lime : mats.windowTeal) : mats.concrete);
        }
      }
    }
    // Smooth 0.125 m brushed-silver observatory dome capping each rotunda!
    const domeBase = baseY + 19;
    const domeR = rad * 0.94, domeH = 7.8;
    if (!c.includeDetails) {
      for (let dy = 0; dy <= 7; dy++) {
        const dRad = domeR * Math.sqrt(Math.max(0, 1 - (dy / domeH) ** 2));
        const rc = Math.ceil(dRad);
        for (let dz = -rc; dz <= rc; dz++) for (let dx = -rc; dx <= rc; dx++) {
          if (Math.hypot(dx, dz) <= dRad) c.put(px + dx, domeBase + dy, pz + dz, mats.metalRamp[3]);
        }
      }
    } else if (c.near(px, pz, domeR + 2)) {
      const lats = 72;
      for (let li = 0; li <= lats; li++) {
        const el = (li / lats) * (Math.PI * 0.5);
        const rr = domeR * Math.cos(el);
        const wy = domeBase + domeH * Math.sin(el);
        const lons = Math.max(1, Math.ceil((2 * Math.PI * rr) / 0.11));
        for (let lj = 0; lj < lons; lj++) {
          const phi = (lj / lons) * Math.PI * 2;
          const wx = px + 0.5 + Math.cos(phi) * rr;
          const wz = pz + 0.5 + Math.sin(phi) * rr;
          if (!c.inCrop(wx, wz)) continue;
          const isRib = Math.abs(Math.sin(phi * 8)) < 0.08;
          microWorld(c, wx, wy, wz, isRib ? mats.vLimeBright : mats.metalMicro[shadeMetalIdx(Math.cos(phi) * Math.cos(el), Math.sin(el), Math.sin(phi) * Math.cos(el))]);
        }
      }
      c.microLine(px + 0.5, domeBase + domeH, pz + 0.5, px + 0.5, domeBase + domeH + 4.5, pz + 0.5, ATOMS_C.metalSpec, 'normal', 0, 2);
    }
  }

  // 3. Centerpiece: Colossal Circular Stone Arch Ring (0.125 m smooth curved fascia!) + Fluted Pylons + 0.125 m Chrome Sphere!
  const archCY = baseY + 26;
  const ringOuter = 20.5;
  const ringInner = 14.8;
  for (const sg of [-1, 1] as const) {
    const xStart = Math.round(cx + sg * 20.5) - 3;
    for (let y = baseY; y <= baseY + 55 && y < c.ceiling; y++) {
      const k = y - baseY;
      const depth = k > 44 ? 7 : 11;
      const isBand = k === 18 || k === 36 || k === 54;
      for (let dz = -depth; dz <= depth; dz++) {
        for (let dx = 0; dx < 7; dx++) {
          const wx = xStart + dx, wz = Math.round(cz) + dz;
          const isEdge = dx === 0 || dx === 6 || Math.abs(dz) >= depth - 1;
          const isGlassSlot = isEdge && Math.abs(dz) >= depth - 1 && dx >= 2 && dx <= 4 && k > 8 && k < 48 && !isBand;
          const isFlute = isEdge && (dz % 2 === 0);
          c.put(wx, y, wz, isBand ? mats.limeBright : isGlassSlot ? mats.windowTeal : isFlute ? mats.limeBright : isEdge ? mats.lime : mats.concrete);
        }
      }
    }
    // Crisp 0.125 m fluted vertical pilaster ribs & brass cornice caps on the twin towering pylons!
    if (c.includeDetails && c.near(xStart + 3.5, cz, 14)) {
      const zFront = Math.round(cz) + 11.125;
      for (const ribDx of [0.25, 1.5, 5.5, 6.75]) {
        const rx = xStart + ribDx;
        if (!c.inCrop(rx, zFront)) continue;
        for (let yy = baseY + 2; yy <= baseY + 44; yy += M) microWorld(c, rx, yy, zFront, mats.vLimeBright);
      }
      for (const bandY of [baseY + 18.875, baseY + 36.875, baseY + 55.125]) {
        const dLim = bandY > baseY + 44 ? 7.25 : 11.25;
        for (let dx = -0.125; dx <= 7.125; dx += M) {
          if (c.inCrop(xStart + dx, Math.round(cz) + dLim)) {
            microWorld(c, xStart + dx, bandY, Math.round(cz) + dLim, mats.vLimeBright);
            microWorld(c, xStart + dx, bandY - M, Math.round(cz) + dLim, mats.vBrass);
          }
        }
      }
    }
  }

  // Recessed 1 m core inside the colossal circular arch ring (so outer/inner edges stay razor-smooth 0.125 m).
  const coreOuter = c.includeDetails ? ringOuter - 1.35 : ringOuter;
  const coreInner = c.includeDetails ? ringInner + 1.35 : ringInner;
  const zCoreMin = c.includeDetails ? -4 : -5;
  const zCoreMax = c.includeDetails ? 6 : 7;
  for (let y = baseY + 3; y <= archCY + coreOuter + 1 && y < c.ceiling; y++) {
    const dy = y + 0.5 - archCY;
    for (let wx = Math.max(c.ox, Math.floor(cx - coreOuter - 1)); wx <= Math.min(c.X1 - 1, Math.ceil(cx + coreOuter + 1)); wx++) {
      const dx = wx + 0.5 - cx;
      const d = Math.hypot(dx, dy);
      if (d > coreOuter || d < coreInner) continue;
      for (let dz = zCoreMin; dz <= zCoreMax; dz++) {
        c.put(wx, y, Math.round(cz) + dz, Math.abs(dz) >= 5 ? mats.lime : mats.concrete);
      }
    }
  }
  // Pinhole-free 0.125 m curved inner soffit, outer crest, radial stone ribs & front chamfered arch molding.
  if (c.includeDetails) {
    const angSteps = 1200;
    const zMin = Math.round(cz) - 5.625, zMax = Math.round(cz) + 7.875;
    for (let ai = 0; ai < angSteps; ai++) {
      const ang = (ai / angSteps) * Math.PI * 2;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const isRadialRib = ai % 50 < 2;
      // Inner curved intrados & outer curved extrados.
      for (const [rad, isInner] of [[ringInner, true], [ringOuter, false]] as const) {
        const wx = cx + ca * rad, wy = archCY + sa * rad;
        if (wy < baseY + 2 || wy >= c.ceiling || !c.near(wx, cz, 9)) continue;
        for (let wz = zMin; wz <= zMax + 1e-4; wz += M) {
          if (!c.inCrop(wx, wz)) continue;
          const isRimLip = wz > zMax - 0.375 || wz < zMin + 0.375;
          const val = isRimLip ? mats.vLimeBright : isRadialRib ? mats.vBrass : isInner ? mats.vConcreteShade : mats.vLimeBright;
          microWorld(c, wx, wy, wz, val);
          const dir = isInner ? 1 : -1;
          microWorld(c, wx + ca * dir * M, wy + sa * dir * M, wz, isInner ? mats.vConcrete : mats.vLime);
        }
      }
      // Smooth double-thick front (+Z) & back (-Z) circular stone arch face plates with gilded accent bead.
      for (let r = ringInner; r <= ringOuter + 1e-4; r += M) {
        const wx = cx + ca * r, wy = archCY + sa * r;
        if (wy < baseY + 2 || wy >= c.ceiling) continue;
        const isBead = Math.abs(r - (ringInner + 0.65)) < 0.18 || Math.abs(r - (ringOuter - 0.65)) < 0.18;
        const val = isBead ? mats.vBrass : isRadialRib ? mats.vLimeBright : mats.vLime;
        if (c.inCrop(wx, zMax)) {
          microWorld(c, wx, wy, zMax, val);
          microWorld(c, wx, wy, zMax - M, mats.vLime);
        }
        if (c.inCrop(wx, zMin)) {
          microWorld(c, wx, wy, zMin, val);
          microWorld(c, wx, wy, zMin + M, mats.vLime);
        }
      }
    }
  }
  // Recessed crystal-glass circular backing pane behind the suspended chrome sphere.
  for (let y = archCY - 14; y <= archCY + 14 && y < c.ceiling; y++) {
    const dy = y + 0.5 - archCY;
    for (let wx = Math.max(c.ox, Math.floor(cx - 14)); wx <= Math.min(c.X1 - 1, Math.ceil(cx + 14)); wx++) {
      if (Math.hypot(wx + 0.5 - cx, dy) <= 14.4) c.put(wx, y, Math.round(cz) - 5, mats.domeGlass);
    }
  }
  // Giant mirror-smooth 0.125 m Chrome Metallic Sphere suspended inside the giant circular arch!
  drawChromeSphere(c, mats, cx, archCY - 2.0, cz + 1.5, 9.6, true);
  // Sleek 0.125 m steel pedestal cradle beneath the suspended sphere.
  if (c.includeDetails) {
    c.microLine(cx - 2.2, baseY + 1, cz + 1.5, cx - 1.2, archCY - 11.4, cz + 1.5, ATOMS_C.metalBright, 'normal', 0, 3);
    c.microLine(cx + 2.2, baseY + 1, cz + 1.5, cx + 1.2, archCY - 11.4, cz + 1.5, ATOMS_C.metalBright, 'normal', 0, 3);
  }

  for (const bx of [-30, -24, -18, 18, 24, 30]) {
    drawCeremonialBanner(c, mats, cx + bx, baseY + 1, cz + 13, 13, 0, 1);
  }
}

// ===========================================================================
// LANDMARK 3: Soaring Clustered Silver-White Rocket / Cathedral Needle Citadel
// ===========================================================================
function drawNeedleCitadel(c: AtomsCanvas, mats: LandmarkMats) {
  const { x: cx, z: cz, y: baseY } = HERO_ANCHORS.needleCitadel;
  if (!c.near(cx, cz, 26)) return;

  const shafts: readonly { dx: number; dz: number; r: number; h: number }[] = [
    { dx: 0, dz: 0, r: 9.5, h: 118 },
    { dx: -6.5, dz: 2.5, r: 5.8, h: 88 },
    { dx: 6.5, dz: 2.0, r: 5.5, h: 96 },
    { dx: -3.0, dz: -5.5, r: 5.2, h: 78 },
    { dx: 3.5, dz: -5.0, r: 4.8, h: 74 },
  ];

  for (let y = Math.max(0, baseY - 10); y <= baseY + 34 && y < c.ceiling; y++) {
    const k = y - baseY;
    const f = clamp(k / 34);
    const armLen = 19 * (1 - 0.62 * Math.pow(f, 0.85));
    for (let fin = 0; fin < 8; fin++) {
      const ang = (fin * Math.PI) / 4;
      const fx = Math.cos(ang), fz = Math.sin(ang);
      for (let s = 4; s <= armLen; s += 0.7) {
        const wx = cx + fx * s, wz = cz + fz * s;
        if (!c.inCrop(wx, wz)) continue;
        c.put(wx, y, wz, s > armLen - 1.6 ? mats.limeBright : mats.concrete);
      }
      if (c.includeDetails) {
        const ex = cx + fx * (armLen + 0.25), ez = cz + fz * (armLen + 0.25);
        if (c.inCrop(ex, ez)) {
          for (let sy = 0; sy < 8; sy += 2) microWorld(c, ex, y + sy * M, ez, mats.metalMicro[4]);
        }
      }
    }
  }

  for (const sh of shafts) {
    const sx = cx + sh.dx, sz = cz + sh.dz;
    const topY = Math.min(c.ceiling - 2, baseY + sh.h);
    for (let y = Math.max(0, baseY - 8); y <= topY; y++) {
      const k = Math.max(0, y - baseY);
      const f = clamp(k / sh.h);
      const step = f < 0.35 ? 1.0 - f * 0.25 : f < 0.68 ? 0.72 - (f - 0.35) * 0.7 : 0.42 * (1 - (f - 0.68) / 0.32);
      const rad = Math.max(0.85, sh.r * step);
      const rr = Math.ceil(rad);
      for (let dz = -rr; dz <= rr; dz++) {
        for (let dx = -rr; dx <= rr; dx++) {
          const d = Math.hypot(dx, dz);
          if (d > rad) continue;
          const outer = d > rad - 1.15;
          const ang = Math.atan2(dz, dx);
          const rib = Math.abs(Math.sin(ang * 4)) > 0.78;
          c.put(sx + dx, y, sz + dz, outer ? (rib ? mats.metalRamp[4] : k % 6 === 0 ? mats.limeBright : mats.windowTeal) : mats.concrete);
        }
      }
      // Fine 0.125 m external silver vertical Gothic-futurist fins clinging cleanly to each needle shaft!
      if (c.includeDetails && k > 4 && rad > 1.2) {
        for (let fin = 0; fin < 8; fin++) {
          const ang = (fin * Math.PI) / 4;
          const fx = sx + 0.5 + Math.cos(ang) * (rad + 0.25);
          const fz = sz + 0.5 + Math.sin(ang) * (rad + 0.25);
          if (c.inCrop(fx, fz)) {
            for (let sy = 0; sy < 8; sy += 2) microWorld(c, fx, y + sy * M, fz, mats.metalMicro[4]);
          }
        }
      }
    }
    if (c.includeDetails && topY + 14 < c.ceiling) {
      c.microLine(sx + 0.5, topY + 1, sz + 0.5, sx + 0.5, topY + 13, sz + 0.5, ATOMS_C.metalSpec, 'normal', 0, 2);
      microWorld(c, sx + 0.5, topY + 13.25, sz + 0.5, mats.vWarmGlow);
    }
  }
  for (const bx of [-10, -5, 5, 10]) {
    drawCeremonialBanner(c, mats, cx + bx, baseY + 1, cz + 17, 11, 0, 1);
  }
}

// ===========================================================================
// LANDMARK 4: Giant 0.125 m Crystal Geodesic Glass Dome & White Saucer Annex
// ===========================================================================
function drawGeodesicDomeComplex(c: AtomsCanvas, mats: LandmarkMats) {
  const { x: cx, z: cz, y: baseY, r: R, h: H } = HERO_ANCHORS.geodesicDome;

  // A. Giant Crystal Geodesic Glass Dome (R = 30 m, H = 22 m) — PURE 0.125 m razor-thin glass & diagrid!
  if (c.near(cx, cz, R + 5)) {
    const rCeil = Math.ceil(R + 3);
    for (let dz = -rCeil; dz <= rCeil; dz++) {
      for (let dx = -rCeil; dx <= rCeil; dx++) {
        const d = Math.hypot(dx, dz);
        if (d > R + 2.5) continue;
        const wx = cx + dx, wz = cz + dz;
        if (!c.inCrop(wx, wz)) continue;
        for (let y = baseY - 6; y <= baseY + 1; y++) {
          if (y === baseY + 1) {
            c.put(wx, y, wz, d > R - 0.8 ? mats.limeBright : d > R - 2.2 ? mats.pavingLight : mats.grassTrim);
          } else {
            c.put(wx, y, wz, mats.concrete);
          }
        }
      }
    }

    const yStart = baseY + 2;
    if (!c.includeDetails) {
      // Coarse 1 m translucent dome shell ONLY for far LOD snapshots.
      for (let dy = 0; dy <= H && yStart + dy < c.ceiling; dy++) {
        const sinE = dy / H;
        const ringR = R * Math.sqrt(Math.max(0, 1 - sinE * sinE));
        const rIn = Math.max(0, ringR - 1.35);
        const rc = Math.ceil(ringR + 1);
        for (let dz = -rc; dz <= rc; dz++) for (let dx = -rc; dx <= rc; dx++) {
          const d = Math.hypot(dx, dz);
          if (d > ringR || d < rIn) continue;
          const phi = Math.atan2(dz, dx), theta = Math.asin(clamp(sinE));
          const isStrut = Math.abs(Math.sin(phi * 10 + theta * 8)) < 0.09 || Math.abs(Math.sin(phi * 10 - theta * 8)) < 0.09;
          c.put(cx + dx, yStart + dy, cz + dz, isStrut ? mats.metalRamp[4] : mats.domeGlass);
        }
      }
    } else {
      // Pure 0.125 m curved crystal-glass canopy + precision white-silver triangulated geodesic struts!
      const latSteps = Math.ceil((Math.PI * 0.5 * Math.max(R, H)) / 0.12);
      for (let li = 0; li <= latSteps; li++) {
        const theta = (li / latSteps) * (Math.PI * 0.5);
        const cosT = Math.cos(theta), sinT = Math.sin(theta);
        const rad = R * cosT;
        const wy = yStart + H * sinT;
        if (wy >= c.ceiling) continue;
        const isHorizRing = Math.abs(Math.sin(theta * 14)) < 0.075 || li <= 3;
        const lonSteps = Math.max(1, Math.ceil((2 * Math.PI * rad) / 0.12));
        for (let lj = 0; lj < lonSteps; lj++) {
          const phi = (lj / lonSteps) * Math.PI * 2;
          const wx = cx + 0.5 + Math.cos(phi) * rad;
          const wz = cz + 0.5 + Math.sin(phi) * rad;
          if (!c.inCrop(wx, wz)) continue;
          const dA = Math.abs(Math.sin(phi * 12 + theta * 10));
          const dB = Math.abs(Math.sin(phi * 12 - theta * 10));
          const isNode = dA < 0.09 && dB < 0.09;
          const isStrut = isHorizRing || dA < 0.068 || dB < 0.068;
          const val = li <= 3 ? mats.vLimeBright : isNode ? mats.vBrass : isStrut ? mats.metalMicro[4] : mats.vDomeGlass;
          microWorld(c, wx, wy, wz, val);
          // Project crisp white space-frame struts 0.125 m proud of the glass skin!
          if (isStrut && li > 3) {
            microWorld(c, wx + Math.cos(phi) * M, wy + sinT * M, wz + Math.sin(phi) * M, isNode ? mats.vBrass : mats.metalMicro[4]);
          }
        }
      }
      // Circular lakeside travertine balustrade around the conservatory promenade.
      const railR = R + 2.1;
      const rSegs = Math.ceil((2 * Math.PI * railR) / 0.16);
      for (let i = 0; i < rSegs; i++) {
        const ang = (i / rSegs) * Math.PI * 2;
        const rx = cx + 0.5 + Math.cos(ang) * railR, rz = cz + 0.5 + Math.sin(ang) * railR;
        if (!c.inCrop(rx, rz)) continue;
        const isPost = i % 20 === 0;
        const isBaluster = i % 4 === 0;
        microWorld(c, rx, baseY + 2.0, rz, mats.vLimeBright);
        if (isPost || isBaluster) {
          for (let ly = 1; ly <= 5; ly++) microWorld(c, rx, baseY + 2.0 + ly * M, rz, isPost ? mats.vLimeBright : mats.vLime);
        }
        microWorld(c, rx, baseY + 2.75, rz, isPost ? mats.vBrass : mats.vLimeBright);
      }
    }
    for (let t = 0; t < 6; t++) {
      const ang = (t / 6) * Math.PI * 2 + 0.3;
      const tr = t === 0 ? 0 : R * 0.48;
      c.drawSilverBirch(Math.round(cx + Math.cos(ang) * tr), baseY + 2, Math.round(cz + Math.sin(ang) * tr), 10, 610 + t * 5, false);
    }
  }

  // B. Adjacent White Saucer Exhibition Annex Dome (HERO_ANCHORS.saucerAnnex) — smooth 0.125 m saucer!
  const ax = HERO_ANCHORS.saucerAnnex.x, az = HERO_ANCHORS.saucerAnnex.z;
  const aR = HERO_ANCHORS.saucerAnnex.r, aH = HERO_ANCHORS.saucerAnnex.h;
  if (c.near(ax, az, aR + 6)) {
    const rCeil = Math.ceil(aR + 2);
    for (let dz = -rCeil; dz <= rCeil; dz++) for (let dx = -rCeil; dx <= rCeil; dx++) {
      const d = Math.hypot(dx, dz);
      if (d > aR + 1.5) continue;
      for (let y = baseY - 5; y <= baseY + 3; y++) {
        c.put(ax + dx, y, az + dz, y === baseY + 3 ? mats.limeBright : y > baseY + 1 && d > aR - 1 ? mats.windowDark : mats.concrete);
      }
    }
    if (!c.includeDetails) {
      for (let dy = 0; dy <= aH && baseY + 4 + dy < c.ceiling; dy++) {
        const ringR = aR * Math.sqrt(Math.max(0, 1 - (dy / aH) ** 2));
        const rc = Math.ceil(ringR);
        for (let dz = -rc; dz <= rc; dz++) for (let dx = -rc; dx <= rc; dx++) {
          const d = Math.hypot(dx, dz);
          if (d <= ringR && d >= Math.max(0, ringR - 1.5)) c.put(ax + dx, baseY + 4 + dy, az + dz, mats.metalRamp[3]);
        }
      }
    } else {
      const lats = 96;
      for (let li = 0; li <= lats; li++) {
        const el = (li / lats) * (Math.PI * 0.5);
        const rr = aR * Math.cos(el);
        const wy = baseY + 4 + aH * Math.sin(el);
        const lons = Math.max(1, Math.ceil((2 * Math.PI * rr) / 0.11));
        for (let lj = 0; lj < lons; lj++) {
          const phi = (lj / lons) * Math.PI * 2;
          const wx = ax + 0.5 + Math.cos(phi) * rr, wz = az + 0.5 + Math.sin(phi) * rr;
          if (!c.inCrop(wx, wz)) continue;
          const isSeam = Math.abs(Math.sin(phi * 12)) < 0.06;
          microWorld(c, wx, wy, wz, li <= 2 ? mats.vCrimson : isSeam ? mats.vLimeBright : mats.metalMicro[shadeMetalIdx(Math.cos(phi) * Math.cos(el), Math.sin(el), Math.sin(phi) * Math.cos(el))]);
        }
      }
    }
    for (const bx of [-10, -4, 4, 10]) {
      drawCeremonialBanner(c, mats, ax + bx, baseY + 2, az + aR + 2, 11, 0, 1);
    }
  }
}

// ===========================================================================
// LANDMARK 5: Grand 0.125 m Atomic Fountain Plaza, Water Curtains & Parterre
// ===========================================================================
function drawAtomicFountainPlaza(c: AtomsCanvas, mats: LandmarkMats) {
  const { x: cx, z: cz, y: baseY, r: plazaR } = HERO_ANCHORS.fountainPlaza;
  if (!c.near(cx, cz, plazaR + 14)) return;

  const rCeil = Math.ceil(plazaR + 8);
  // 1. Formal Travertine Promenade Plaza, Radial Walks & Lush 0.125 m Flower Beds!
  for (let dz = -rCeil; dz <= rCeil; dz++) {
    for (let dx = -rCeil; dx <= rCeil; dx++) {
      const d = Math.hypot(dx, dz);
      if (d > plazaR + 6) continue;
      const wx = cx + dx, wz = cz + dz;
      if (!c.inCrop(wx, wz)) continue;
      const ang = Math.atan2(dz, dx);
      const onWalk = Math.abs(dx) <= 2.4 || Math.abs(dz) <= 2.4 || (d >= 11.4 && d <= 15.2) || (d >= plazaR + 2.5 && d <= plazaR + 5.5);
      const inFlowerRing = !onWalk && d > 15.6 && d < plazaR + 2.0;
      const inBed = inFlowerRing && d > 16.6 && d < plazaR + 0.8 && Math.abs(Math.sin(ang * 2)) > 0.30;
      for (let y = baseY - 5; y <= baseY; y++) {
        if (y < baseY) c.put(wx, y, wz, mats.concrete);
        else if (onWalk) c.put(wx, y, wz, mats.pavingLight);
        else if (inBed) c.put(wx, y, wz, mats.grassTrim);
        else if (inFlowerRing) c.put(wx, y, wz, mats.grassTrim);
        else if (d <= 11.4) c.put(wx, y, wz, mats.pavingMid);
      }
      // Dense 0.125 m multi-petal red poppies, golden marigolds & leafy greenery in formal parterre beds!
      if (c.includeDetails && inBed) {
        const yTop = (baseY + 1) * 8;
        const isOuterBand = d < 18.2 || d > plazaR - 0.8;
        for (let f = 0; f < 6; f++) {
          const sx = Math.floor(atomsHash(wx, wz, 510 + f * 3, c.seed) * 7);
          const sz = Math.floor(atomsHash(wx, wz, 511 + f * 3, c.seed) * 7);
          const sh = 2 + Math.floor(atomsHash(wx, wz, 512 + f * 3, c.seed) * 2);
          const ix = (wx - c.ox) * 8 + sx, iz = (wz - c.oz) * 8 + sz;
          for (let dy = 0; dy < sh; dy++) c.microRaw(ix, yTop + dy, iz, mats.vLeafStem);
          const bl = isOuterBand ? mats.vMarigold : mats.vPoppy;
          c.microRaw(ix, yTop + sh, iz, bl);
          if (sx < 7) c.microRaw(ix + 1, yTop + sh, iz, bl);
          if (sz < 7) c.microRaw(ix, yTop + sh, iz + 1, bl);
        }
      }
    }
  }

  // Smooth 0.125 m circular travertine curbs & lakeside perimeter balustrade around the plaza!
  if (c.includeDetails) {
    for (const curbR of [11.5, 15.3, plazaR + 2.4, plazaR + 5.6]) {
      const segs = Math.ceil((2 * Math.PI * curbR) / 0.14);
      const isRail = curbR > plazaR + 5.0;
      for (let i = 0; i < segs; i++) {
        const ang = (i / segs) * Math.PI * 2;
        const rx = cx + 0.5 + Math.cos(ang) * curbR, rz = cz + 0.5 + Math.sin(ang) * curbR;
        if (!c.inCrop(rx, rz)) continue;
        microWorld(c, rx, baseY + 1.0, rz, mats.vLimeBright);
        microWorld(c, rx, baseY + 1.125, rz, mats.vLimeBright);
        if (isRail) {
          const isPost = i % 24 === 0;
          if (isPost || i % 4 === 0) {
            for (let ly = 2; ly <= 6; ly++) microWorld(c, rx, baseY + 1.0 + ly * M, rz, isPost ? mats.vLimeBright : mats.vLime);
          }
          microWorld(c, rx, baseY + 1.875, rz, isPost ? mats.vBrass : mats.vLimeBright);
        }
      }
    }
  }

  // 2. Multi-Tiered 0.125 m Carved Circular Limestone Fountain Basin + Shimmering Water Curtain!
  const basinR = 11.2;
  const bCeil = Math.ceil(basinR + 1);
  for (let dz = -bCeil; dz <= bCeil; dz++) {
    for (let dx = -bCeil; dx <= bCeil; dx++) {
      const d = Math.hypot(dx, dz);
      if (d > basinR) continue;
      const wx = cx + dx, wz = cz + dz;
      if (!c.inCrop(wx, wz)) continue;
      if (!c.includeDetails) {
        if (d >= basinR - 1.1) { c.put(wx, baseY + 1, wz, mats.limeBright); c.put(wx, baseY + 2, wz, mats.limeBright); }
        else { c.put(wx, baseY + 1, wz, mats.waterPool); c.put(wx, baseY + 2, wz, mats.waterPool); }
        if (d <= 3.6) for (let y = baseY + 2; y <= baseY + 6; y++) c.put(wx, y, wz, mats.lime);
        if (d <= 6.2) { c.put(wx, baseY + 5, wz, mats.limeBright); c.put(wx, baseY + 6, wz, d >= 5.1 ? mats.limeBright : mats.waterPool); }
      } else {
        // Recessed water pool interior (outer carved basin rims are pure smooth 0.125 m limestone!).
        if (d <= basinR - 0.85) {
          c.put(wx, baseY + 1, wz, mats.waterPool);
          c.put(wx, baseY + 2, wz, mats.waterPool);
        }
        if (d <= 2.6) {
          for (let y = baseY + 2; y <= baseY + 5; y++) c.put(wx, y, wz, mats.lime);
        }
        if (d <= 5.2) {
          c.put(wx, baseY + 5, wz, mats.lime);
          c.put(wx, baseY + 6, wz, mats.waterPool);
        }
      }
    }
  }
  if (c.includeDetails) {
    // Silky-smooth 0.125 m circular carved lower & upper fountain basin rims with molded coping!
    const drawCarvedRim = (rad: number, y0: number, y1: number) => {
      const segs = Math.ceil((2 * Math.PI * rad) / 0.11);
      for (let i = 0; i < segs; i++) {
        const ang = (i / segs) * Math.PI * 2;
        const ca = Math.cos(ang), sa = Math.sin(ang);
        const isFlute = i % 6 === 0;
        for (let yy = y0; yy <= y1 + 1e-4; yy += M) {
          const isCap = yy >= y1 - 0.25;
          const isBase = yy <= y0 + 0.25;
          const rOut = rad + (isCap || isBase ? 0.25 : 0);
          const rIn = rad - (isCap ? 0.65 : 0.5);
          for (let rr = rIn; rr <= rOut + 1e-4; rr += M) {
            const wx = cx + 0.5 + ca * rr, wz = cz + 0.5 + sa * rr;
            if (!c.inCrop(wx, wz)) continue;
            const val = isCap ? mats.vLimeBright : isFlute && rr > rOut - 0.16 ? mats.vLimeBright : mats.vLime;
            microWorld(c, wx, yy, wz, val);
          }
        }
      }
    };
    drawCarvedRim(basinR - 0.15, baseY + 1.0, baseY + 2.875);
    drawCarvedRim(6.2, baseY + 4.875, baseY + 6.75);

    // Shimmering translucent 0.125 m waterfall curtain spilling down from the upper bowl + graceful parabolic spray arcs!
    const curtainSegs = 140;
    for (let i = 0; i < curtainSegs; i++) {
      if (i % 3 === 2) continue;
      const ang = (i / curtainSegs) * Math.PI * 2;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      for (let yy = baseY + 3.0; yy <= baseY + 6.375; yy += M) {
        const f = (baseY + 6.375 - yy) / 3.375;
        const rad = 6.55 + f * f * 0.65;
        const wx = cx + 0.5 + ca * rad, wz = cz + 0.5 + sa * rad;
        if (c.inCrop(wx, wz)) microWorld(c, wx, yy, wz, f < 0.2 || f > 0.85 ? mats.vWaterSpray : mats.vWaterCurtain);
      }
    }
    for (let jet = 0; jet < 24; jet++) {
      const ang = (jet / 24) * Math.PI * 2;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const peakH = 3.8 + (jet % 2) * 1.6;
      for (let t = 0; t <= 1; t += 0.03) {
        const rad = lerp(9.4, 6.4, t);
        const yy = baseY + 3.0 + Math.sin(t * Math.PI) * peakH;
        const wx = cx + 0.5 + ca * rad, wz = cz + 0.5 + sa * rad;
        if (c.inCrop(wx, wz)) microWorld(c, wx, yy, wz, mats.vWaterSpray);
      }
    }
  }

  // 3. Colossal 0.125 m Mirror-Chrome 3D Atomic Orbital Sculpture rising from the fountain center!
  const orbCenterY = baseY + 14.2;
  drawChromeSphere(c, mats, cx + 0.5, orbCenterY, cz + 0.5, 2.55, true);
  const orbR = 7.9;
  const tilt = 0.94;
  const cT = Math.cos(tilt), sT = Math.sin(tilt);
  const ringSteps = c.includeDetails ? 380 : 96;
  for (let ring = 0; ring < 3; ring++) {
    const az = 0.42 + (ring * Math.PI) / 3;
    const cA = Math.cos(az), sA = Math.sin(az);
    for (let i = 0; i < ringSteps; i++) {
      const th = (i / ringSteps) * Math.PI * 2;
      const maj = Math.cos(th) * orbR;
      const min = Math.sin(th) * orbR * 0.50;
      const lx = maj * cT, ly = maj * sT, lz = min;
      const wx = cx + 0.5 + lx * cA - lz * sA;
      const wz = cz + 0.5 + lx * sA + lz * cA;
      const wy = orbCenterY + ly;
      if (!c.inCrop(wx, wz)) continue;
      if (!c.includeDetails) {
        c.put(wx, wy, wz, mats.metalRamp[3]);
        continue;
      }
      const ix = Math.round((wx - c.ox) * 8), iy = Math.round(wy * 8), iz = Math.round((wz - c.oz) * 8);
      for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) > 2) continue;
        c.microRaw(ix + dx, iy + dy, iz + dz, dy === 1 ? mats.metalMicro[4] : dy === 0 ? mats.metalMicro[3] : mats.metalMicro[1]);
      }
    }
    if (c.includeDetails) {
      const eTh = ring * 2.1 + 0.7;
      const emaj = Math.cos(eTh) * orbR, emin = Math.sin(eTh) * orbR * 0.50;
      drawChromeSphere(c, mats, cx + 0.5 + emaj * cT * cA - emin * sA, orbCenterY + emaj * sT, cz + 0.5 + emaj * cT * sA + emin * cA, 0.75);
    }
  }

  // 4. Sculpted Cypresses, Crimson Banners, 0.125 m Park Benches & Vintage Globe Street Lamps!
  const cypressOffsets: readonly [number, number][] = [
    [-21, -8], [-19, 12], [-8, 22], [14, 21], [23, 8], [21, -14], [10, -22], [-14, -20],
  ];
  for (let i = 0; i < cypressOffsets.length; i++) {
    const [dx, dz] = cypressOffsets[i];
    c.drawCypress(cx + dx, baseY + 1, cz + dz, 10 + (i % 3) * 2, 710 + i);
  }
  for (const [bx, bz] of [[-18, -14], [-18, 6], [-20, -26], [16, -24]] as const) {
    drawCeremonialBanner(c, mats, cx + bx, baseY + 1, cz + bz, 10, -1, 0);
  }
  for (let i = 0; i < 8; i++) {
    const ang = (i / 8) * Math.PI * 2 + 0.2;
    drawPromenadeLamp(c, mats, Math.round(cx + Math.cos(ang) * 14.2), baseY + 1, Math.round(cz + Math.sin(ang) * 14.2));
    if (i % 2 === 0) {
      drawParkBench(c, mats, cx + Math.cos(ang + 0.25) * 14.0, baseY + 1, cz + Math.sin(ang + 0.25) * 14.0, ang + 0.25 + Math.PI);
    }
  }
}

// ===========================================================================
// LANDMARK 6: Pure 0.125 m Curved Concrete Monorail Viaduct & Bullet Train
// ===========================================================================
function sampleMonorailPath(): { x: number; y: number; z: number; tx: number; tz: number; s: number }[] {
  const ctrl: readonly [number, number, number][] = [
    [136, 36, 42],
    [104, 36, -6],
    [70, 36, -54],
    [40, 36, -104],
    [0, 35, -134],
    [-64, 34, -132],
    [-132, 34, -118],
    [-204, 34, -114],
  ];
  const raw: { x: number; y: number; z: number }[] = [];
  for (let seg = 0; seg < ctrl.length - 1; seg++) {
    const p0 = ctrl[Math.max(0, seg - 1)];
    const p1 = ctrl[seg];
    const p2 = ctrl[seg + 1];
    const p3 = ctrl[Math.min(ctrl.length - 1, seg + 2)];
    const steps = 48;
    for (let i = 0; i < steps; i++) {
      const t = i / steps, t2 = t * t, t3 = t2 * t;
      raw.push({
        x: 0.5 * (2 * p1[0] + (-p0[0] + p2[0]) * t + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3),
        y: 0.5 * (2 * p1[1] + (-p0[1] + p2[1]) * t + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3),
        z: 0.5 * (2 * p1[2] + (-p0[2] + p2[2]) * t + (2 * p0[2] - 5 * p1[2] + 4 * p2[2] - p3[2]) * t2 + (-p0[2] + 3 * p1[2] - 3 * p2[2] + p3[2]) * t3),
      });
    }
  }
  const pts: { x: number; y: number; z: number; tx: number; tz: number; s: number }[] = [];
  let acc = 0;
  let nextS = 0;
  for (let i = 0; i < raw.length - 1; i++) {
    const a = raw[i], b = raw[i + 1];
    const d = Math.hypot(b.x - a.x, b.z - a.z);
    if (d < 1e-5) continue;
    while (nextS <= acc + d) {
      const f = (nextS - acc) / d;
      pts.push({
        x: a.x + (b.x - a.x) * f,
        y: a.y + (b.y - a.y) * f,
        z: a.z + (b.z - a.z) * f,
        tx: (b.x - a.x) / d,
        tz: (b.z - a.z) / d,
        s: nextS,
      });
      nextS += 1.0;
    }
    acc += d;
  }
  return pts;
}

let cachedMonorailPts: { x: number; y: number; z: number; tx: number; tz: number; s: number }[] | null = null;
function getMonorailPts() {
  if (!cachedMonorailPts) cachedMonorailPts = sampleMonorailPath();
  return cachedMonorailPts;
}

function drawMonorailAndTrain(c: AtomsCanvas, mats: LandmarkMats) {
  if (!c.near(-34, -46, 250, 180)) return;
  const MONORAIL_PTS = getMonorailPts();
  const n = MONORAIL_PTS.length;

  // 1. Sleek elevated concrete box-girder single-beam viaduct with 0.125 m sculpted soffit & smooth cylindrical piers!
  for (let k = 0; k < n; k++) {
    const p = MONORAIL_PTS[k];
    if (!c.near(p.x, p.z, 6)) continue;
    const rx = -p.tz, rz = p.tx;
    const y = Math.round(p.y);
    const deckHW = c.includeDetails ? 1.05 : 2.0;
    for (let w = -deckHW; w <= deckHW + 0.01; w += 0.5) {
      const wx = p.x + rx * w, wz = p.z + rz * w;
      if (!c.inCrop(wx, wz)) continue;
      c.put(wx, y, wz, mats.concrete);
      if (!c.includeDetails && Math.abs(w) <= 1.2) c.put(wx, y - 1, wz, mats.concreteShade);
    }
    // Pure 0.125 m trapezoidal curved concrete viaduct girder, top walkway lip & brushed-steel rails!
    if (c.includeDetails && k + 1 < n) {
      const q = MONORAIL_PTS[k + 1];
      for (let s = 0; s < 8; s++) {
        const f = s / 8;
        const sx = lerp(p.x, q.x, f), sz = lerp(p.z, q.z, f), sy = lerp(p.y, q.y, f);
        for (let w = -2.125; w <= 2.126; w += M) {
          const aw = Math.abs(w);
          const wx = sx + rx * w, wz = sz + rz * w;
          if (!c.inCrop(wx, wz)) continue;
          // Top deck surface outside recessed collision core.
          if (aw >= 0.875) {
            const isRail = Math.abs(aw - 1.25) < 0.09;
            const isCurb = aw >= 1.98;
            microWorld(c, wx, sy + 0.875, wz, isCurb ? mats.vLimeBright : mats.vConcrete);
            if (isRail) microWorld(c, wx, sy + 1.0, wz, mats.metalMicro[4]);
            if (isCurb) {
              microWorld(c, wx, sy + 1.0, wz, mats.vLimeBright);
              microWorld(c, wx, sy + 1.125, wz, mats.metalMicro[3]);
            }
          }
          // Tapered trapezoidal underside girder soffit!
          const drop = aw <= 1.0 ? 1.5 : 1.5 - ((aw - 1.0) / 1.125) * 1.125;
          const yBot = sy + 0.875 - drop;
          microWorld(c, wx, yBot, wz, aw > 1.7 ? mats.vLime : mats.vConcreteShade);
          if (aw >= 1.98) {
            for (let yy = yBot; yy <= sy + 0.875; yy += M) microWorld(c, wx, yy, wz, mats.vLimeBright);
          }
        }
      }
    }

    // Graceful tall cylindrical white-concrete columns (recessed 1 m core + smooth 0.125 m fluted shaft & flared capital!).
    if (k > 10 && k < n - 10 && k % 26 === 12) {
      const dDome = Math.hypot(p.x - HERO_ANCHORS.geodesicDome.x, p.z - HERO_ANCHORS.geodesicDome.z);
      const dFountain = Math.hypot(p.x - HERO_ANCHORS.fountainPlaza.x, p.z - HERO_ANCHORS.fountainPlaza.z);
      if (dDome > HERO_ANCHORS.geodesicDome.r + 3 && dFountain > 15) {
        const ground = Math.min(c.terrainAt(p.x, p.z), ATOMS_WATER - 1);
        const yBotPier = Math.max(0, ground - 4);
        const yTopPier = Math.min(c.ceiling - 1, y - 1);
        if (!c.includeDetails) {
          for (let py = yBotPier; py <= yTopPier; py++) {
            const rad = py >= y - 4 ? 1.95 : 1.35;
            for (let dz = -2; dz <= 2; dz++) for (let dx = -2; dx <= 2; dx++) {
              if (Math.hypot(dx, dz) <= rad) c.put(Math.round(p.x) + dx, py, Math.round(p.z) + dz, mats.lime);
            }
          }
        } else {
          // Recessed 1 m central column core for solid collision + smooth 0.125 m cylindrical fluted concrete shell!
          for (let py = yBotPier; py <= yTopPier - 1; py++) c.put(Math.round(p.x), py, Math.round(p.z), mats.concrete);
          for (let yy = yBotPier; yy <= yTopPier + 0.25; yy += M) {
            const isCap = yy >= y - 3.2;
            const flare = isCap ? Math.pow(clamp((yy - (y - 3.2)) / 2.6), 1.6) * 0.85 : 0;
            const rad = 1.25 + flare + (yy < ground + 2.5 ? clamp((ground + 2.5 - yy) / 2.5) * 0.35 : 0);
            const segs = Math.ceil((2 * Math.PI * rad) / 0.13);
            for (let ai = 0; ai < segs; ai++) {
              const ang = (ai / segs) * Math.PI * 2;
              const wx = p.x + Math.cos(ang) * rad, wz = p.z + Math.sin(ang) * rad;
              if (!c.inCrop(wx, wz)) continue;
              const isCollar = Math.abs(yy - (y - 3.2)) < 0.2;
              microWorld(c, wx, yy, wz, isCollar ? mats.vBrass : isCap ? mats.vLimeBright : mats.vLime);
            }
          }
        }
      }
    }
  }

  // 2. PURE 0.125 m Streamlined Soviet Retro-Futurist Red-and-Silver Bullet Monorail Train!
  const kStart = 104, kEnd = 132;
  const trainLen = kEnd - kStart;
  if (!c.includeDetails) {
    // 1 m fallback silhouette for distant LOD snapshots.
    for (let k = kStart; k <= kEnd && k < n; k++) {
      const p = MONORAIL_PTS[k];
      if (!c.near(p.x, p.z, 5)) continue;
      const rx = -p.tz, rz = p.tx;
      const y0 = Math.round(p.y) + 1;
      for (let dy = 0; dy <= 3; dy++) for (let w = -1.5; w <= 1.5; w += 0.5) {
        c.put(p.x + rx * w, y0 + dy, p.z + rz * w, dy === 0 ? mats.crimsonBright : dy === 2 ? mats.warmLamp : mats.metalRamp[4]);
      }
    }
    return;
  }

  // High-precision 0.125 m bullet-nose articulated two-car streamliner (zero 1 m blocks!).
  const totalSub = trainLen * 8;
  for (let si = 0; si <= totalSub; si++) {
    const fTrain = si / totalSub;
    const kf = kStart + fTrain * trainLen;
    const k0 = Math.min(n - 2, Math.floor(kf));
    const frac = kf - k0;
    const p = MONORAIL_PTS[k0], q = MONORAIL_PTS[k0 + 1];
    const px = lerp(p.x, q.x, frac), py = lerp(p.y, q.y, frac), pz = lerp(p.z, q.z, frac);
    if (!c.near(px, pz, 4)) continue;
    const tx = lerp(p.tx, q.tx, frac), tz = lerp(p.tz, q.tz, frac);
    const tl = Math.hypot(tx, tz) || 1;
    const ftx = tx / tl, ftz = tz / tl;
    const rx = -ftz, rz = ftx;

    const endDist = Math.min(fTrain, 1 - fTrain) * trainLen; // meters from nearest nose/tail tip
    const noseT = clamp(endDist / 3.2);
    const noseCurve = Math.sqrt(Math.max(0.06, 1 - (1 - noseT) ** 2.2));
    const halfW = 1.62 * (0.28 + 0.72 * noseCurve);
    const carH = 3.25 * (0.42 + 0.58 * noseCurve);
    const yBase = py + 1.0;
    const isJoint = Math.abs(fTrain - 0.5) * trainLen < 0.45;
    const inCab = endDist < 3.4;
    const alongCar = mod(fTrain * trainLen, 2.2);
    const isWinBay = !inCab && !isJoint && alongCar > 0.35 && alongCar < 1.85;

    // Cross-section perimeter sweep (smooth rounded-top fuselage profile at 0.125 m resolution!).
    const perimN = 56;
    for (let pi = 0; pi <= perimN; pi++) {
      const u = pi / perimN; // 0 = right skirt bottom -> 0.5 = roof crown -> 1 = left skirt bottom
      const ang = (u - 0.5) * Math.PI; // -pi/2 .. +pi/2
      let w: number, hRel: number;
      if (Math.abs(u - 0.5) > 0.30) {
        // Sleek slightly-tumblehome vertical fuselage sides.
        const sideSign = u < 0.5 ? 1 : -1;
        const sideF = clamp((0.5 - Math.abs(u - 0.5)) / 0.20); // 0 = bottom skirt, 1 = shoulder
        w = sideSign * halfW * (0.94 + 0.06 * Math.sin(sideF * Math.PI));
        hRel = sideF * (carH * 0.68);
      } else {
        // Smooth curved aerodynamic roof crown.
        const roofT = (u - 0.5) / 0.30; // -1 .. +1
        const rAng = roofT * (Math.PI * 0.5);
        w = -Math.sin(rAng) * halfW;
        hRel = carH * 0.68 + Math.cos(rAng) * (carH * 0.32);
      }
      const wx = px + rx * w, wz = pz + rz * w, wy = yBase + hRel;
      if (!c.inCrop(wx, wz)) continue;
      let val: number;
      if (isJoint) {
        val = mats.vGraniteDark;
      } else if (hRel < 0.95) {
        val = hRel > 0.80 ? mats.vLimeBright : mats.vCrimsonBright;
      } else if (hRel >= 1.25 && hRel <= 2.15 && Math.abs(w) > halfW * 0.72) {
        val = inCab ? mats.vWindowDark : isWinBay ? mats.vWarmGlow : mats.metalMicro[3];
      } else if (hRel >= carH * 0.90) {
        val = mats.metalMicro[4];
      } else {
        val = mats.metalMicro[3];
      }
      microWorld(c, wx, wy, wz, val);
    }
    // Bullet nose & tail end-cap fairing + glowing cyclops headlight!
    if (endDist <= 0.35) {
      for (let h = 0.25; h <= carH; h += M) {
        for (let w = -halfW; w <= halfW; w += M) {
          const wx = px + rx * w, wz = pz + rz * w;
          if (!c.inCrop(wx, wz)) continue;
          const isEye = Math.abs(w) < 0.28 && Math.abs(h - 1.0) < 0.28;
          const isWindshield = h >= 1.25 && h <= 2.05;
          microWorld(c, wx, yBase + h, wz, isEye ? mats.vHeadlight : isWindshield ? mats.vWindowDark : h < 0.9 ? mats.vCrimsonBright : mats.metalMicro[4]);
        }
      }
    }
  }
}

// ===========================================================================
// LANDMARK 7: 0.125 m Flared Mushroom Observatory Towers & Saucer Pavilions
// ===========================================================================
function drawMushroomTower(
  c: AtomsCanvas,
  mats: LandmarkMats,
  cx: number,
  baseY: number,
  cz: number,
  height: number,
  threeDomes: boolean,
) {
  if (!c.near(cx, cz, 22)) return;
  const deckY = Math.min(c.ceiling - 12, baseY + height);
  const shrink = c.includeDetails ? 0.55 : 0;
  for (let y = Math.max(0, baseY - 10); y <= deckY + 4 && y < c.ceiling; y++) {
    const k = y - baseY;
    const f = clamp(k / height);
    let rad: number;
    if (k < 6) rad = 6.5 - k * 0.35;
    else if (y < deckY - 6) rad = 4.2 - f * 0.4;
    else if (y <= deckY) rad = 4.0 + Math.pow((y - (deckY - 6)) / 6, 1.8) * 11.5;
    else if (y <= deckY + 2) rad = 15.6 - (y - deckY) * 0.4;
    else rad = 12.2 - (y - (deckY + 2)) * 1.4;
    const coreR = Math.max(1.5, rad - shrink);
    const rc = Math.ceil(coreR);
    for (let dz = -rc; dz <= rc; dz++) for (let dx = -rc; dx <= rc; dx++) {
      const d = Math.hypot(dx, dz);
      if (d > coreR) continue;
      const outer = d > coreR - 1.2;
      c.put(cx + dx, y, cz + dz, y === deckY && outer ? mats.crimson : (y === deckY + 1 || y === deckY + 2) && outer ? mats.windowTeal : outer ? mats.limeBright : mats.concrete);
    }
  }
  // Silky-smooth 0.125 m circular crimson saucer rim, panoramic glass mullions & flared concrete skin!
  if (c.includeDetails) {
    for (let yy = deckY - 5.5; yy <= deckY + 3.25; yy += M) {
      const rad = yy <= deckY
        ? 4.0 + Math.pow(clamp((yy - (deckY - 6)) / 6), 1.8) * 11.7
        : yy <= deckY + 2.25 ? 15.7 - (yy - deckY) * 0.35 : 13.8 - (yy - (deckY + 2.25)) * 1.6;
      const segs = Math.ceil((2 * Math.PI * rad) / 0.14);
      const isCrimsonRim = Math.abs(yy - (deckY + 0.125)) < 0.32;
      const isGlass = yy > deckY + 0.6 && yy < deckY + 2.25;
      for (let i = 0; i < segs; i++) {
        const ang = (i / segs) * Math.PI * 2;
        const wx = cx + 0.5 + Math.cos(ang) * rad, wz = cz + 0.5 + Math.sin(ang) * rad;
        if (!c.inCrop(wx, wz)) continue;
        const isMullion = isGlass && i % 18 === 0;
        microWorld(c, wx, yy, wz, isCrimsonRim ? mats.vCrimsonBright : isMullion ? mats.vLimeBright : isGlass ? mats.vWindowTeal : mats.vLimeBright);
      }
    }
  }
  if (threeDomes) {
    for (const [dx, dz, dr] of [[0, 0, 5.2], [-7.2, 2.5, 4.0], [7.2, 2.5, 4.0]] as const) {
      drawChromeSphere(c, mats, cx + dx, deckY + 4.5, cz + dz, dr, true);
    }
  } else {
    drawChromeSphere(c, mats, cx, deckY + 4.0, cz, 7.2, true);
    if (c.includeDetails && deckY + 17 < c.ceiling) {
      c.microLine(cx + 0.5, deckY + 10.5, cz + 0.5, cx + 0.5, deckY + 17.5, cz + 0.5, ATOMS_C.metalSpec, 'normal', 0, 2);
      microWorld(c, cx + 0.5, deckY + 17.75, cz + 0.5, mats.vWarmGlow);
    }
  }
}

function drawSaucerPavilion(c: AtomsCanvas, mats: LandmarkMats, cx: number, baseY: number, cz: number, rad: number) {
  if (!c.near(cx, cz, rad + 4)) return;
  const topY = Math.min(c.ceiling - 6, baseY + 14);
  for (let y = Math.max(0, baseY - 6); y <= topY; y++) {
    const k = y - baseY;
    const r = k < 7 ? rad * 0.45 : k < 10 ? rad * (0.45 + ((k - 6) / 4) * 0.55) : k <= 12 ? rad : rad * (1 - (k - 12) * 0.25);
    const rc = Math.ceil(r);
    for (let dz = -rc; dz <= rc; dz++) for (let dx = -rc; dx <= rc; dx++) {
      const d = Math.hypot(dx, dz);
      if (d > r) continue;
      const outer = d > r - 1.3;
      c.put(cx + dx, y, cz + dz, k === 11 && outer ? mats.windowTeal : outer ? mats.limeBright : mats.concrete);
    }
  }
  if (c.includeDetails) {
    const segs = Math.ceil((2 * Math.PI * (rad + 0.25)) / 0.14);
    for (let i = 0; i < segs; i++) {
      const ang = (i / segs) * Math.PI * 2;
      const wx = cx + 0.5 + Math.cos(ang) * (rad + 0.25), wz = cz + 0.5 + Math.sin(ang) * (rad + 0.25);
      if (!c.inCrop(wx, wz)) continue;
      microWorld(c, wx, baseY + 10.5, wz, mats.vLimeBright);
      microWorld(c, wx, baseY + 12.625, wz, mats.vCrimson);
    }
  }
}

// ===========================================================================
// LANDMARK 8: Pure 0.125 m Red-Topped Soviet Airships, Yachts, Piers & Bot
// ===========================================================================
function drawObservationAirship(
  c: AtomsCanvas,
  mats: LandmarkMats,
  cx: number,
  cy: number,
  cz: number,
  rx: number,
  ry: number,
  rz: number,
) {
  if (!c.near(cx, cz, Math.max(rx, rz) + 4) || cy + ry >= c.ceiling - 2) return;
  if (!c.includeDetails) {
    // 1 m fallback silhouette ONLY for distant LODs!
    const ex = Math.ceil(rx + 1), ey = Math.ceil(ry + 1), ez = Math.ceil(rz + 1);
    for (let dy = -ey; dy <= ey; dy++) for (let dz = -ez; dz <= ez; dz++) for (let dx = -ex; dx <= ex; dx++) {
      if ((dx / rx) ** 2 + (dy / ry) ** 2 + (dz / rz) ** 2 > 1) continue;
      c.put(cx + dx, cy + dy, cz + dz, Math.abs(dy) <= 0.7 ? mats.metalRamp[4] : dy > 0.7 ? mats.crimson : mats.limeBright);
    }
    return;
  }

  // Silky-smooth 0.125 m lenticular retro-Soviet dirigible hull with crimson upper envelope,
  // brushed-metal equatorial collar, radial seam ribs, glazed panoramic gondola & twin prop nacelles!
  const latSteps = Math.max(48, Math.ceil((Math.PI * Math.max(rx, ry)) / 0.11));
  for (let li = 0; li <= latSteps; li++) {
    const theta = (li / latSteps) * Math.PI;
    const ny = Math.cos(theta), sinT = Math.sin(theta);
    const wy = cy + ny * ry;
    const ringRX = rx * sinT, ringRZ = rz * sinT;
    const lonSteps = Math.max(1, Math.ceil((2 * Math.PI * Math.max(ringRX, ringRZ)) / 0.11));
    const isEqRing = Math.abs(ny) < 0.08;
    for (let lj = 0; lj < lonSteps; lj++) {
      const phi = (lj / lonSteps) * Math.PI * 2;
      const wx = cx + Math.cos(phi) * ringRX;
      const wz = cz + Math.sin(phi) * ringRZ;
      if (!c.inCrop(wx, wz)) continue;
      const isSeam = lj % Math.max(8, Math.floor(lonSteps / 12)) === 0;
      let val: number;
      if (isEqRing) val = mats.metalMicro[4];
      else if (ny > 0.08) val = isSeam ? mats.vCrimsonDark : ny > 0.65 ? mats.vCrimsonBright : mats.vCrimson;
      else val = isSeam ? mats.vConcrete : mats.vLimeBright;
      microWorld(c, wx, wy, wz, val);
      if (isEqRing) microWorld(c, wx + Math.cos(phi) * M, wy, wz + Math.sin(phi) * M, mats.vBrass);
    }
  }
  // Delicate 0.125 m glazed panoramic observation gondola cabin & fine steel rigging lines!
  const gonY = Math.max(ATOMS_WATER + 4, cy - ry - 3.6);
  for (let dy = 0; dy <= 1.875; dy += M) {
    for (let dz = -1.125; dz <= 1.126; dz += M) {
      for (let dx = -2.25; dx <= 2.251; dx += M) {
        const edge = Math.abs(dx) > 2.05 || Math.abs(dz) > 0.95 || dy < 0.2 || dy > 1.7;
        if (!edge) continue;
        const wx = cx + dx, wz = cz + dz;
        if (!c.inCrop(wx, wz)) continue;
        const isWin = dy >= 0.6 && dy <= 1.35 && (Math.abs(dx) > 2.05 || Math.abs(dz) > 0.95);
        microWorld(c, wx, gonY + dy, wz, isWin ? mats.vWindowDark : dy > 1.5 ? mats.vCrimson : mats.metalMicro[3]);
      }
    }
  }
  for (const [sx, sz] of [[-1.8, -0.9], [1.8, -0.9], [-1.8, 0.9], [1.8, 0.9]] as const) {
    c.microLine(cx + sx, gonY + 1.875, cz + sz, cx + sx * 2.1, cy - ry * 0.45, cz + sz * 2.1, ATOMS_C.metalShade, 'normal', 0, 1);
  }
  // 4 sleek radial tail stabilizer fins around the equatorial collar.
  for (let a = 0; a < 4; a++) {
    const ang = a * Math.PI * 0.5 + 0.4;
    const fx = Math.cos(ang), fz = Math.sin(ang);
    for (let s = 0; s <= 2.4; s += M) {
      const fH = 0.85 * (1 - s / 2.6);
      for (let dy = -fH; dy <= fH; dy += M) {
        const wx = cx + fx * (rx * 0.92 + s), wz = cz + fz * (rz * 0.92 + s);
        if (c.inCrop(wx, wz)) microWorld(c, wx, cy + dy, wz, Math.abs(dy) > fH - 0.16 ? mats.vCrimson : mats.metalMicro[3]);
      }
    }
  }
}

/** Tiny 0.125 m hovering silver retro-Soviet aerial patrol drone in the sunlit sky. */
function drawPatrolDrone(c: AtomsCanvas, mats: LandmarkMats, cx: number, cy: number, cz: number) {
  if (!c.includeDetails || !c.near(cx, cz, 4) || cy + 3 >= c.ceiling) return;
  drawChromeSphere(c, mats, cx, cy, cz, 0.95, true);
  for (let a = 0; a < 4; a++) {
    const ang = (a * Math.PI) / 2 + 0.4;
    const px = cx + Math.cos(ang) * 1.65, pz = cz + Math.sin(ang) * 1.65;
    c.microLine(cx, cy, cz, px, cy + 0.25, pz, ATOMS_C.metalShade, 'normal', 0, 1);
    for (let r = 0; r < 12; r++) {
      const ra = (r / 12) * Math.PI * 2;
      microWorld(c, px + Math.cos(ra) * 0.45, cy + 0.375, pz + Math.sin(ra) * 0.45, mats.metalMicro[4]);
    }
  }
}

/** Pure 0.125 m gracefully curved sleek white sailboat gliding on the sunlit alpine lake! */
function drawSailboat(c: AtomsCanvas, mats: LandmarkMats, cx: number, waterY: number, cz: number, yaw: number) {
  if (!c.near(cx, cz, 8)) return;
  const fx = Math.cos(yaw), fz = Math.sin(yaw);
  const rx = -fz, rz = fx;
  if (!c.includeDetails) {
    for (let s = -4; s <= 4; s += 1) c.put(cx + fx * s, waterY, cz + fz * s, mats.sailWhite);
    for (let dy = 1; dy <= 8; dy++) c.put(cx, waterY + dy, cz, mats.sailWhite);
    return;
  }
  // Curved 0.125 m gleaming white yacht hull with wooden cockpit deck & crimson waterline stripe!
  for (let s = -4.5; s <= 4.5; s += M) {
    const f = clamp((s + 4.5) / 9.0);
    const hw = 1.65 * Math.pow(Math.sin(f * Math.PI), 0.72) * (1 - 0.15 * f);
    for (let dy = -0.375; dy <= 0.75; dy += M) {
      const flare = 0.65 + 0.35 * clamp((dy + 0.375) / 1.125);
      const curW = hw * flare;
      for (const side of [-1, 1] as const) {
        const wx = cx + fx * s + rx * side * curW;
        const wz = cz + fz * s + rz * side * curW;
        if (c.inCrop(wx, wz)) {
          microWorld(c, wx, waterY + 0.875 + dy, wz, Math.abs(dy + 0.125) < 0.1 ? mats.vCrimson : mats.vSailWhite);
        }
      }
      if (Math.abs(dy - 0.5) < 0.08) {
        for (let w = -curW + M; w < curW; w += M) {
          const wx = cx + fx * s + rx * w, wz = cz + fz * s + rz * w;
          if (c.inCrop(wx, wz)) microWorld(c, wx, waterY + 1.375, wz, Math.abs(w) > curW - 0.25 ? mats.vSailWhite : mats.vWoodPier);
        }
      }
    }
  }
  // Brushed-silver mast, boom, rigging stays & billowing 0.125 m white mainsail + jib!
  c.microLine(cx, waterY + 1.375, cz, cx, waterY + 11.2, cz, ATOMS_C.metalBright, 'normal', 0, 2);
  c.microLine(cx, waterY + 11.0, cz, cx + fx * 4.2, waterY + 1.5, cz + fz * 4.2, ATOMS_C.metalShade, 'normal', 0, 1);
  c.microLine(cx, waterY + 2.2, cz, cx - fx * 3.8, waterY + 2.2, cz - fz * 3.8, ATOMS_C.metalBright, 'normal', 0, 1);
  for (let dy = 2.3; dy <= 10.6; dy += M) {
    const f = (dy - 2.3) / 8.3;
    const len = 3.7 * (1 - f * 0.90);
    for (let s = 0; s <= len; s += M) {
      const billow = Math.sin((s / Math.max(0.2, len)) * Math.PI) * 0.52;
      microWorld(c, cx - fx * s + rx * billow, waterY + dy, cz - fz * s + rz * billow, mats.vSailWhite);
    }
    const jibLen = 2.8 * (1 - f * 0.93);
    for (let s = 0.25; s <= jibLen; s += M) {
      const billow = Math.sin((s / Math.max(0.2, jibLen)) * Math.PI) * 0.36;
      microWorld(c, cx + fx * s + rx * billow, waterY + dy, cz + fz * s + rz * billow, mats.vLimeBright);
    }
  }
}

/** 0.125 m planked timber lakeside jetty with pilings, rope cleats & warm dock lantern! */
function drawWoodenPier(c: AtomsCanvas, mats: LandmarkMats, x0: number, z0: number, dx: number, dz: number, len: number) {
  if (!c.near(x0 + dx * len * 0.5, z0 + dz * len * 0.5, len * 0.6 + 4)) return;
  const rx = -dz, rz = dx;
  if (!c.includeDetails) {
    for (let s = 0; s <= len; s += 0.5) for (let w = -1.5; w <= 1.5; w += 0.5) {
      c.put(x0 + dx * s + rx * w, ATOMS_WATER + 1, z0 + dz * s + rz * w, mats.woodPier);
    }
    return;
  }
  // Recessed solid 1 m plank core for walking collision + detailed 0.125 m planked deck & pilings!
  for (let s = 0; s <= len; s += 0.5) {
    const px = x0 + dx * s, pz = z0 + dz * s;
    for (let w = -1.2; w <= 1.2; w += 0.5) c.put(px + rx * w, ATOMS_WATER, pz + rz * w, mats.woodDark);
  }
  for (let s = 0; s <= len; s += M) {
    const isGap = Math.round(s * 8) % 3 === 2;
    const px = x0 + dx * s, pz = z0 + dz * s;
    for (let w = -1.75; w <= 1.75; w += M) {
      const wx = px + rx * w, wz = pz + rz * w;
      if (!c.inCrop(wx, wz)) continue;
      if (!isGap) microWorld(c, wx, ATOMS_WATER + 1.0, wz, Math.abs(w) > 1.55 ? mats.vWoodDark : mats.vWoodPier);
      if (Math.abs(w) > 1.55) microWorld(c, wx, ATOMS_WATER + 0.875, wz, mats.vWoodDark);
    }
    if (Math.abs(mod(s, 3.5)) < 0.08) {
      for (const pw of [-1.65, 1.65]) {
        const px2 = px + rx * pw, pz2 = pz + rz * pw;
        if (!c.inCrop(px2, pz2)) continue;
        for (let yy = ATOMS_WATER - 2.5; yy <= ATOMS_WATER + 1.75; yy += M) {
          microWorld(c, px2, yy, pz2, mats.vWoodDark);
          microWorld(c, px2 + M, yy, pz2, mats.vWoodDark);
          microWorld(c, px2, yy, pz2 + M, mats.vWoodDark);
        }
        microWorld(c, px2, ATOMS_WATER + 1.875, pz2, mats.vBrass);
      }
    }
  }
  drawPromenadeLamp(c, mats, Math.round(x0 + dx * (len - 0.5) + rx * 1.4), ATOMS_WATER + 1, Math.round(z0 + dz * (len - 0.5) + rz * 1.4));
}

/** Charming 0.125 m hovering retro-Soviet spherical helper bot carrying a crate of red apples! */
function drawHelperBot(c: AtomsCanvas, mats: LandmarkMats, cx: number, cz: number) {
  if (!c.includeDetails || !c.near(cx, cz, 4)) return;
  const ground = c.terrainAt(cx, cz);
  const cy = ground + 3.2;
  if (cy + 3 >= c.ceiling) return;

  const R = 1.08;
  const steps = Math.ceil(R * 8);
  for (let dy = -steps; dy <= steps; dy++) {
    for (let dz = -steps; dz <= steps; dz++) {
      for (let dx = -steps; dx <= steps; dx++) {
        const rx = dx * M, ry = dy * M, rz = dz * M;
        const d = Math.hypot(rx, ry, rz);
        if (d > R || d < R - 0.24) continue;
        const eyeDist = Math.hypot(rx - 0.55, ry + 0.05, rz - 0.72);
        if (eyeDist < 0.36) {
          microWorld(c, cx + rx, cy + ry, cz + rz, eyeDist < 0.22 ? mats.vHeadlight : mats.vWindowDark);
        } else {
          const isStripe = Math.abs(ry - 0.18) < 0.14;
          const val = isStripe ? mats.vCrimsonBright : ry < -0.35 ? mats.metalMicro[1] : mats.vLimeBright;
          microWorld(c, cx + rx, cy + ry, cz + rz, val);
        }
      }
    }
  }
  // Articulated metal arms & wooden apple crate filled with glossy 0.125 m red apples!
  c.microLine(cx - 0.9, cy - 0.3, cz, cx - 0.75, cy - 1.25, cz + 0.65, ATOMS_C.metalMid, 'normal', 0, 2);
  c.microLine(cx + 0.9, cy - 0.3, cz, cx + 0.75, cy - 1.25, cz + 0.65, ATOMS_C.metalMid, 'normal', 0, 2);
  for (let bx = -0.625; bx <= 0.626; bx += M) {
    for (let bz = 0.25; bz <= 1.126; bz += M) {
      for (let by = -1.625; by <= -1.0; by += M) {
        const edge = Math.abs(bx) > 0.5 || bz < 0.35 || bz > 1.02 || by < -1.5;
        if (edge) microWorld(c, cx + bx, cy + by, cz + bz, mats.vWoodPier);
        else if (by > -1.2) microWorld(c, cx + bx, cy + by, cz + bz, mats.vPoppy);
      }
    }
  }
}

/** Renders all curated Hero Valley monuments matching the reference panorama. */
export function drawHeroLandmarks(c: AtomsCanvas) {
  const mats = buildLandmarkMats(c);
  drawColossalTwinStatues(c, mats);
  drawSphereInRingPalace(c, mats);
  drawNeedleCitadel(c, mats);
  drawGeodesicDomeComplex(c, mats);
  drawAtomicFountainPlaza(c, mats);
  drawMonorailAndTrain(c, mats);
  drawMushroomTower(c, mats, HERO_ANCHORS.leftMushroom.x, HERO_ANCHORS.leftMushroom.y, HERO_ANCHORS.leftMushroom.z, HERO_ANCHORS.leftMushroom.h, true);
  drawMushroomTower(c, mats, HERO_ANCHORS.rightMushroom.x, HERO_ANCHORS.rightMushroom.y, HERO_ANCHORS.rightMushroom.z, HERO_ANCHORS.rightMushroom.h, false);
  drawSaucerPavilion(c, mats, HERO_ANCHORS.rightSaucer.x, HERO_ANCHORS.rightSaucer.y, HERO_ANCHORS.rightSaucer.z, HERO_ANCHORS.rightSaucer.r);

  // Floating Red-Topped Soviet Observation Airships & tiny silver patrol drones in the sunlit sky!
  drawObservationAirship(c, mats, -92, 114, -142, 8.5, 5.2, 8.5);
  drawObservationAirship(c, mats, 92, 108, -74, 10.5, 6.2, 10.5);
  drawObservationAirship(c, mats, -42, 122, -184, 6.5, 4.0, 6.5);
  drawObservationAirship(c, mats, 2, 112, -148, 5.0, 3.0, 5.0);
  drawPatrolDrone(c, mats, -26, 78, -110);
  drawPatrolDrone(c, mats, 76, 62, -68);
  drawPatrolDrone(c, mats, 108, 86, -86);

  // Crisp 0.125 m White Sailboats, Planked Wooden Jetties & Foreground Apple Helper Bot!
  drawSailboat(c, mats, -8, ATOMS_WATER, -62, 0.35);
  drawSailboat(c, mats, 14, ATOMS_WATER, -84, -0.55);
  drawWoodenPier(c, mats, 23, -58, -1, -0.25, 11);
  drawWoodenPier(c, mats, -24, -112, 0.25, 1, 9);
  drawHelperBot(c, mats, HERO_ANCHORS.helperBot.x, HERO_ANCHORS.helperBot.z);
}

/**
 * Seamless torus-wide secondary alpine scientific pavilions, mushroom towers,
 * and floating 0.125 m red-topped airships outside the Hero Valley.
 */
export function drawSecondaryDistrictLandmarks(c: AtomsCanvas) {
  const mats = buildLandmarkMats(c);
  const CELL = 512;
  const cellsX = Math.round(ATOMS_WORLD_X / CELL);
  const cellsZ = Math.round(ATOMS_WORLD_Z / CELL);
  const gx0 = Math.floor((c.ox - 64) / CELL);
  const gx1 = Math.ceil((c.X1 + 64) / CELL);
  const gz0 = Math.floor((c.oz - 64) / CELL);
  const gz1 = Math.ceil((c.Z1 + 64) / CELL);

  for (let gz = gz0; gz <= gz1; gz++) {
    for (let gx = gx0; gx <= gx1; gx++) {
      const kx = c.wrapped ? mod(gx, cellsX) : gx;
      const kz = c.wrapped ? mod(gz, cellsZ) : gz;
      const px = gx * CELL + (atomsHash(kx, kz, 801, c.seed) - 0.5) * 220;
      const pz = gz * CELL + (atomsHash(kx, kz, 802, c.seed) - 0.5) * 220;
      const cxT = c.wrapped ? centered(px, ATOMS_WORLD_X) : px;
      const czT = c.wrapped ? centered(pz, ATOMS_WORLD_Z) : pz;
      if (Math.hypot(cxT, czT + 120) < 420) continue;

      if (!c.near(px, pz, 48)) continue;
      const ix = Math.round(px), iz = Math.round(pz);
      const h = c.terrainAt(ix, iz);
      const pick = atomsHash(kx, kz, 803, c.seed);

      if (pick < 0.55) {
        const airY = Math.min(c.ceiling - 16, Math.max(96, h + 64));
        drawObservationAirship(c, mats, ix + 18, airY, iz - 14, 8.5, 5.0, 8.5);
      }

      if (h < ATOMS_WATER + 2 || h > 36) continue;
      if (pick < 0.36) {
        drawMushroomTower(c, mats, ix, h, iz, 44, pick < 0.18);
      } else if (pick < 0.72) {
        drawSaucerPavilion(c, mats, ix, h, iz, 15);
        for (const [bx, bz] of [[-14, 14], [14, 14], [-14, -14], [14, -14]] as const) {
          c.drawCypress(ix + bx, c.terrainAt(ix + bx, iz + bz) + 1, iz + bz, 10, 820 + bx);
        }
      } else {
        for (let a = 0; a < 4; a++) {
          const ang = (a * Math.PI) / 2;
          drawCeremonialBanner(c, mats, Math.round(ix + Math.cos(ang) * 10), h + 1, Math.round(iz + Math.sin(ang) * 10), 10, Math.cos(ang), Math.sin(ang));
        }
        drawChromeSphere(c, mats, ix, h + 8, iz, 3.2, true);
        c.boxId(ix - 2, h, iz - 2, 5, 5, 5, mats.limeBright);
      }
    }
  }
}
