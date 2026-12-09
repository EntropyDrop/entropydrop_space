/** Atomic · architecture: Soviet retro-futurist buildings, plazas and landmarks.
 *
 * Buildings are 1 m masses (rect, curved arc or round footprints) dressed with 0.125 m
 * detail (window frames, sills, cornices, balustrades, mosaics). Landmarks are implicit
 * solids rasterised through `AtomicCanvas.solid`, so any orientation stays smooth.
 * Facade exposure is decided from the footprint functions, never from neighbouring
 * raster contents, so every tile reproduces identical geometry at chunk seams.
 */

import {
  BUILD, LANDMARK, ATOMIC_WATER, mod, clamp, lerp, parkSdf,
  type AtomicBuilding, type AtomicLandmark, type AtomicPark, type AtomicWorld,
} from './AtomicPlan.ts';
import {
  AC, M, STYLE_PALETTES, sdBox, sdCapsule, sdCylY, sdEllipsoid, sdSphere, sdTorusY, smin, type AtomicCanvas,
} from './AtomicCanvas.ts';

const TAU = Math.PI * 2;

// ---------------------------------------------------------------------------
// Plazas
// ---------------------------------------------------------------------------

export function drawPlaza(c: AtomicCanvas, p: { x: number; z: number; r: number; square: number; H: number; style: number }, _world: AtomicWorld) {
  if (!c.near(p.x, p.z, p.r + 1)) return;
  const pal = STYLE_PALETTES[p.style % STYLE_PALETTES.length];
  const pave = c.normalMat(AC.paving), paveAlt = c.normalMat(AC.pavingAlt), paveDark = c.normalMat(AC.pavingDark);
  const bedSoil = c.normalMat(0x5a4632, true);
  const P = c.pack;
  const hedge = P(0x2f5a2a), hedgeLight = P(0x3f7234);
  const red = P(AC.poppy), white = P(AC.daisy), accent = P(pal.accent === AC.crimson ? AC.poppy : AC.buttercup);
  const y = p.H;
  const R = Math.ceil(p.r);
  for (let dz = -R; dz <= R; dz++) {
    for (let dx = -R; dx <= R; dx++) {
      const x = Math.floor(p.x) + dx, z = Math.floor(p.z) + dz;
      if (!c.inCrop(x, z)) continue;
      const fx = x + 0.5 - p.x, fz = z + 0.5 - p.z;
      const r = p.square === 1 ? Math.max(Math.abs(fx), Math.abs(fz)) : Math.hypot(fx, fz);
      if (r > p.r) continue;
      const ang = Math.atan2(fz, fx);
      // Parterre ring of flowerbeds between 45% and 75% of the radius, cut by 8 paths.
      const inBed = p.square === 2 ? false : p.square
        ? r > p.r * 0.5 && r < p.r * 0.82 && Math.min(Math.abs(fx), Math.abs(fz)) > 2.5
        : r > p.r * 0.48 && r < p.r * 0.76 && Math.abs(mod(ang + TAU / 16, TAU / 8) - TAU / 16) * r > 1.6;
      const ring = Math.floor(r / 2) % 2;
      c.put(x, y, z, inBed ? bedSoil : r > p.r - 1 ? paveDark : ring ? paveAlt : pave);
      // Aprons outside the plateau stand on a dressed-stone podium and are cut level into slopes.
      const lift = p.square === 2 ? 8 : 3;
      for (let yy = y + 1; yy <= y + lift; yy++) { const id = c.getW(x, yy, z); if (id && c.terrainId[id]) c.put(x, yy, z, 0); }
      if (p.square === 2) for (let yy = c.terrainAt(x, z) + 1; yy < y; yy++) c.put(x, yy, z, paveDark);
      if (!inBed || !c.includeDetails) continue;
      // Clipped box hedge border and dense red/white bedding pattern.
      for (let q = 0; q < 64; q++) {
        const mx = x + ((q & 7) + 0.5) * M, mz = z + ((q >> 3) + 0.5) * M;
        const ux = mx - p.x, uz = mz - p.z;
        const rr = p.square ? Math.max(Math.abs(ux), Math.abs(uz)) : Math.hypot(ux, uz);
        const edge = p.square
          ? Math.abs(rr - p.r * 0.5) < 0.2 || Math.abs(rr - p.r * 0.82) < 0.2 || Math.min(Math.abs(ux), Math.abs(uz)) < 2.7
          : Math.abs(rr - p.r * 0.48) < 0.2 || Math.abs(rr - p.r * 0.76) < 0.2 || Math.abs(mod(Math.atan2(uz, ux) + TAU / 16, TAU / 8) - TAU / 16) * rr < 1.8;
        if (edge) {
          c.micro(mx, y + 1, mz, hedge);
          c.micro(mx, y + 1 + M, mz, hedgeLight);
          continue;
        }
        const band = Math.floor((rr - p.r * 0.48) / 1.2) % 3;
        const v = band === 0 ? red : band === 1 ? white : accent;
        if (c.hashAt(x * 8 + (q & 7), z * 8 + (q >> 3), 77) < 0.36) c.micro(mx, y + 1 + M, mz, v);
        else c.micro(mx, y + 1, mz, P(0x4f8a33));
      }
    }
  }
  // Benches facing the centre along the rim.
  if (!c.includeDetails) return;
  const wood = P(AC.wood), iron = P(AC.iron);
  const nb = Math.max(4, Math.round(p.r * 0.5));
  for (let b = 0; b < nb; b++) {
    const a = (b + 0.5) / nb * TAU;
    const rr = p.r - 2;
    const bx = p.x + Math.cos(a) * rr, bz = p.z + Math.sin(a) * rr;
    if (!c.near(bx, bz, 2)) continue;
    const tx = -Math.sin(a), tz = Math.cos(a);
    for (let u = -0.75; u <= 0.75; u += M) {
      for (let v = 0; v < 0.5; v += M) c.micro(bx + tx * u + Math.cos(a) * v, y + 1 + 0.375, bz + tz * u + Math.sin(a) * v, wood);
      c.micro(bx + tx * u + Math.cos(a) * 0.5, y + 1 + 0.625, bz + tz * u + Math.sin(a) * 0.5, wood);
      c.micro(bx + tx * u + Math.cos(a) * 0.5, y + 1 + 0.75, bz + tz * u + Math.sin(a) * 0.5, wood);
    }
    for (const u of [-0.7, 0.7]) for (let h = 0; h < 3; h++) c.micro(bx + tx * u, y + 1 + h * M, bz + tz * u, iron);
  }
}

// ---------------------------------------------------------------------------
// Lakeside parks
// ---------------------------------------------------------------------------

/** Formal lakeside park: lawns, symmetric parterres, gravel walks, a stone quay with a white
 * balustrade, a lamp-lit promenade with red flags, benches and clipped tree rows. */
export function drawPark(c: AtomicCanvas, p: AtomicPark) {
  const reach = p.L + p.d + 2;
  if (!c.near(p.x, p.z, reach)) return;
  const P = c.pack;
  const y = p.H;
  const ux = p.ux, uz = p.uz, vx = -uz, vz = ux;
  const lawn = c.normalMat(AC.lawn, true), lawnDark = c.normalMat(AC.lawnDark, true);
  const pave = c.normalMat(AC.paving), paveAlt = c.normalMat(AC.pavingAlt), paveDark = c.normalMat(AC.pavingDark);
  const gravel = c.normalMat(0xd8cdb4), bedSoil = c.normalMat(0x5a4632, true);
  const quay = c.normalMat(AC.limeWarm), quayShade = c.normalMat(AC.limeShade), coping = c.normalMat(AC.limeBright);
  const pal = STYLE_PALETTES[p.style % STYLE_PALETTES.length];
  const flowerSets = [
    [AC.poppy, AC.daisy, 0xe68aa8], [AC.poppy, AC.buttercup, AC.daisy], [0xe68aa8, AC.daisy, AC.cornflower],
    [AC.poppy, 0xf2a03d, AC.daisy],
  ];
  const fl = flowerSets[p.salt % flowerSets.length].map(col => P(col));
  const leaf = P(0x4f8a33), hedge = P(0x2f5a2a), hedgeLight = P(0x3f7234);
  const promenade = Math.min(7, p.d * 0.45);
  const axisW = p.d > 20 ? 3 : 2;
  const crossV = p.L * 0.5;
  // Local frame helpers.
  const local = (x: number, z: number) => {
    const dx = x - p.x, dz = z - p.z;
    return { u: dx * ux + dz * uz, v: dx * vx + dz * vz };
  };
  const world = (u: number, v: number) => ({ x: p.x + ux * u + vx * v, z: p.z + uz * u + vz * v });
  const bedAt = (u: number, v: number) => {
    // Two rows of parterre beds per side of the axis: long rounded strips along the shore.
    const av = Math.abs(v);
    if (av < axisW + 2.5 || u > p.d - promenade - 2 || u < -p.d + 5) return -1;
    if (Math.abs(av - crossV) < 2.5) return -1;
    const span = p.d * 2 - promenade - 7;
    const rows = span > 24 ? 2 : 1;
    const rowW = (span - (rows - 1) * 3) / rows;
    const u0 = -p.d + 5;
    const ri = Math.floor((u - u0) / (rowW + 3));
    const ru = (u - u0) - ri * (rowW + 3);
    if (ri < 0 || ri >= rows || ru > rowW) return -1;
    // Gaps every ~14 m along v.
    const seg = mod(av - axisW - 2.5, 15);
    if (seg > 12.5) return -1;
    return ri * 8 + Math.floor((av - axisW) / 15);
  };
  const X0 = Math.floor(p.x - reach), X1 = Math.ceil(p.x + reach), Z0 = Math.floor(p.z - reach), Z1 = Math.ceil(p.z + reach);
  for (let z = Math.max(c.oz, Z0); z < Math.min(c.Z1, Z1); z++) {
    for (let x = Math.max(c.ox, X0); x < Math.min(c.X1, X1); x++) {
      const sd = parkSdf(p, x + 0.5, z + 0.5);
      if (sd > 0.5) continue;
      const { u, v } = local(x + 0.5, z + 0.5);
      // Clear anything natural above the terrace.
      for (let yy = y + 1; yy <= y + 4; yy++) { const id = c.getW(x, yy, z); if (id && c.terrainId[id]) c.put(x, yy, z, 0); }
      const lakeSide = u > p.d - 3;
      if (sd > -1.2 && lakeSide) {
        // Quay wall down below the waterline with a projecting coping stone.
        for (let yy = Math.max(1, ATOMIC_WATER - 4); yy < y; yy++) c.put(x, yy, z, (yy + x + z) % 5 === 0 ? quayShade : quay);
        c.put(x, y, z, coping);
        continue;
      }
      for (let yy = Math.max(1, y - 3); yy < y; yy++) if (!c.getW(x, yy, z)) c.put(x, yy, z, quayShade);
      const av = Math.abs(v);
      let id = lawn;
      if (u > p.d - promenade) id = ((Math.floor(u) + Math.floor(v)) & 1) ? pave : paveAlt;
      else if (u < -p.d + 3.5) id = gravel;
      else if (av < axisW) id = Math.abs(av - axisW + 0.5) < 0.6 ? paveDark : pave;
      else if (Math.abs(av - crossV) < 1.5) id = gravel;
      else if (sd > -1.5) id = paveDark;
      else {
        const b = bedAt(u, v);
        if (b >= 0) id = bedSoil;
        else id = (Math.floor(u / 3) + Math.floor(v / 3)) & 1 ? lawn : lawnDark;
      }
      c.put(x, y, z, id);
      if (id !== bedSoil || !c.includeDetails) continue;
      // Clipped box edging and dense bedding in colour bands.
      const b = bedAt(u, v);
      for (let q = 0; q < 64; q++) {
        const mx = x + ((q & 7) + 0.5) * M, mz = z + ((q >> 3) + 0.5) * M;
        const L = local(mx, mz);
        const edge = bedAt(L.u - 0.3, L.v) !== b || bedAt(L.u + 0.3, L.v) !== b
          || bedAt(L.u, L.v - 0.3 * Math.sign(L.v || 1)) !== b || bedAt(L.u, L.v + 0.3 * Math.sign(L.v || 1)) !== b;
        if (edge) { c.micro(mx, y + 1, mz, hedge); c.micro(mx, y + 1 + M, mz, hedgeLight); continue; }
        const band = Math.floor((L.u + p.d) / 1.5 + (b & 7)) % 3;
        if (c.hashAt(x * 8 + (q & 7), z * 8 + (q >> 3), 78) < 0.55) c.micro(mx, y + 1 + M, mz, fl[band]);
        else c.micro(mx, y + 1, mz, leaf);
      }
    }
  }
  if (!c.includeDetails) return;
  // Balustrade along the quay.
  const rail = P(AC.limeBright), railShade = P(AC.limeShade);
  for (let v = -p.L + 1; v <= p.L - 1; v += M) {
    const a = world(p.d - 0.6, v);
    if (!c.near(a.x, a.z, 1)) continue;
    if (parkSdf(p, a.x, a.z) > -0.2) continue;
    const post = mod(v, 1.5) < 0.26;
    for (let h = 0; h < 8; h++) {
      if (h === 7 || h === 0 || post || (h > 1 && h < 6 && mod(v, 0.375) < 0.13)) c.micro(a.x, y + 1 + h * M, a.z, h === 7 || post ? rail : railShade);
    }
  }
  // Lamp standards and red flags along the promenade, benches facing the lake.
  const post = P(0x3d4a44), globe = P(AC.lampGlow, 'emissive', 62), gilt = P(AC.gold, 'metal', 90);
  const flagPole = P(0xdfe3e6, 'metal', 60), red = P(AC.crimson), redDark = P(AC.crimsonDark);
  const wood = P(AC.wood), iron = P(AC.iron);
  for (let v = -p.L + 6; v <= p.L - 6; v += 12) {
    if (Math.abs(v) < axisW + 2) continue;
    const a = world(p.d - 1.6, v);
    if (c.near(a.x, a.z, 2)) {
      c.microBox(a.x - 0.19, y + 1, a.z - 0.19, a.x + 0.19, y + 1.5, a.z + 0.19, post);
      c.microBox(a.x - 0.07, y + 1.5, a.z - 0.07, a.x + 0.07, y + 5, a.z + 0.07, post);
      for (const sg of [-1, 1]) {
        const gx = a.x + vx * sg * 0.55, gz = a.z + vz * sg * 0.55;
        for (let t = 0; t <= 4; t++) c.micro(a.x + vx * sg * t * 0.13, y + 4.9 + Math.sin(t / 4 * Math.PI) * 0.2, a.z + vz * sg * t * 0.13, post);
        c.microBox(gx - 0.19, y + 4.5, gz - 0.19, gx + 0.19, y + 4.9, gz + 0.19, globe);
      }
      c.micro(a.x, y + 5.1, a.z, gilt);
    }
    // Bench between lamps.
    const bc = world(p.d - 3.4, v + 6);
    if (c.near(bc.x, bc.z, 2) && Math.abs(v + 6) > axisW + 2 && Math.abs(v + 6) < p.L - 3) {
      for (let t = -0.75; t <= 0.75; t += M) {
        for (let w = 0; w < 0.5; w += M) c.micro(bc.x + vx * t - ux * w, y + 1.375, bc.z + vz * t - uz * w, wood);
        c.micro(bc.x + vx * t - ux * 0.5, y + 1.625, bc.z + vz * t - uz * 0.5, wood);
        c.micro(bc.x + vx * t - ux * 0.5, y + 1.75, bc.z + vz * t - uz * 0.5, wood);
      }
      for (const t of [-0.7, 0.7]) for (let h = 0; h < 3; h++) c.micro(bc.x + vx * t, y + 1 + h * M, bc.z + vz * t, iron);
    }
  }
  for (let v = -p.L + 12; v <= p.L - 12; v += 24) {
    const a = world(p.d - promenade + 1, v);
    if (!c.near(a.x, a.z, 3)) continue;
    c.microBox(a.x - M, y + 1, a.z - M, a.x + M, y + 10, a.z + M, flagPole);
    c.micro(a.x, y + 10, a.z, gilt);
    for (let h = 0; h < 2.4; h += M) for (let w = M; w < 1.9; w += M) {
      const sway = Math.sin(w * 2.2 + v) * 0.12;
      c.micro(a.x + vx * w + ux * sway, y + 9.7 - h, a.z + vz * w + uz * sway, h < M || h > 2.25 ? redDark : red);
    }
  }
  // Clipped cypress row along the town-side walk and lindens behind the promenade.
  const cyp = [P(AC.cypDeep), P(AC.cypMid), P(AC.cypBright)];
  for (let v = -p.L + 5; v <= p.L - 5; v += 7) {
    if (Math.abs(v) < axisW + 3 || Math.abs(Math.abs(v) - crossV) < 3) continue;
    const a = world(-p.d + 4.5, v);
    if (!c.near(a.x, a.z, 2)) continue;
    const H = 5 + (Math.abs(Math.round(v)) % 3) * 0.5;
    for (let h = 0; h < H; h += M) {
      const r = h < 0.6 ? 0.15 : 0.75 * Math.sin(Math.min(1, (h - 0.4) / (H - 0.4)) * Math.PI * 0.92 + 0.12);
      for (let du = -r; du <= r; du += M) for (let dv = -r; dv <= r; dv += M) {
        if (du * du + dv * dv > r * r) continue;
        const lit = du * 0.6 - dv * 0.4 + (h / H) * 0.6;
        c.micro(a.x + ux * du + vx * dv, y + 1 + h, a.z + uz * du + vz * dv, h < 0.6 ? P(AC.bark) : cyp[lit > 0.55 ? 2 : lit > 0.1 ? 1 : 0]);
      }
    }
  }
  void pal;
}

// ---------------------------------------------------------------------------
// Buildings
// ---------------------------------------------------------------------------

interface Footprint {
  inside(x: number, z: number): boolean;
  /** Facade coordinate along the wall for window bays. */
  u(x: number, z: number): number;
  x0: number; x1: number; z0: number; z1: number;
}

function footprint(b: AtomicBuilding, inset = 0): Footprint {
  if (b.shape === 'rect') {
    const x0 = Math.round(b.x - b.hx) + inset, x1 = Math.round(b.x + b.hx) - inset;
    const z0 = Math.round(b.z - b.hz) + inset, z1 = Math.round(b.z + b.hz) - inset;
    return {
      inside: (x, z) => x >= x0 && x < x1 && z >= z0 && z < z1,
      u: (x, z) => (x - x0) + (z - z0),
      x0, x1, z0, z1,
    };
  }
  if (b.shape === 'round') {
    const r = b.r - inset;
    return {
      inside: (x, z) => (x + 0.5 - b.x) ** 2 + (z + 0.5 - b.z) ** 2 <= r * r,
      u: (x, z) => Math.round(Math.atan2(z + 0.5 - b.z, x + 0.5 - b.x) * r),
      x0: Math.floor(b.x - r), x1: Math.ceil(b.x + r), z0: Math.floor(b.z - r), z1: Math.ceil(b.z + r),
    };
  }
  const r0 = b.r0 + inset, r1 = b.r1 - inset;
  const rm = (r0 + r1) / 2;
  const mid = (b.a0 + b.a1) / 2;
  const half = (b.a1 - b.a0) / 2 - inset / rm;
  return {
    inside: (x, z) => {
      const dx = x + 0.5 - b.x, dz = z + 0.5 - b.z;
      const r = Math.hypot(dx, dz);
      if (r < r0 || r > r1) return false;
      const a = Math.atan2(dz, dx);
      return Math.abs(mod(a - mid + Math.PI, TAU) - Math.PI) <= half;
    },
    u: (x, z) => Math.round((mod(Math.atan2(z + 0.5 - b.z, x + 0.5 - b.x) - b.a0 + Math.PI, TAU) - Math.PI) * rm),
    x0: Math.floor(b.minX), x1: Math.ceil(b.maxX), z0: Math.floor(b.minZ), z1: Math.ceil(b.maxZ),
  };
}

const FACES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

export function drawBuilding(c: AtomicCanvas, b: AtomicBuilding) {
  switch (b.kind) {
    case BUILD.COTTAGE: return drawCottage(c, b);
    case BUILD.ROTUNDA: return drawRotunda(c, b);
    case BUILD.TOWER: return drawTower(c, b);
    case BUILD.BARN: return drawBarn(c, b);
    case BUILD.SILO: return drawSilo(c, b);
    case BUILD.GREENHOUSE: return drawGreenhouse(c, b);
    default: return drawBlock(c, b);
  }
}

/** Stalinist / civic / modernist blocks on rect or arc footprints. */
function drawBlock(c: AtomicCanvas, b: AtomicBuilding) {
  const pal = STYLE_PALETTES[b.palette % STYLE_PALETTES.length];
  const fp = footprint(b);
  const civic = b.kind === BUILD.CIVIC, slab = b.kind === BUILD.SLAB;
  const fh = civic ? 5 : 3;
  const floors = Math.max(2, b.floors);
  const y0 = b.base + 1;
  const top = Math.min(c.ceiling - 3, y0 + floors * fh - 1);
  const wall = c.normalMat(slab ? 0xeeeeea : pal.wall), wallAlt = c.normalMat(slab ? 0xd8dad8 : pal.alt);
  const trim = c.normalMat(pal.trim), baseId = c.normalMat(pal.base), baseDark = c.normalMat(AC.limeShade);
  const win = c.normalMat(slab ? AC.windowBlue : AC.windowDark), winLit = c.glowMat(0xffd9a0, 18);
  const roof = c.normalMat(pal.roof), roofDark = c.normalMat(AC.roofSlate);
  const P = c.pack;
  const vTrim = P(pal.trim), vShade = P(AC.limeShade), vWin = P(0x6d8ea3), vRail = P(0x3a3f44), vAccent = P(pal.accent), vGold = P(AC.gold, 'metal', 90);
  const exposedFace = (x: number, z: number, f: number) => !fp.inside(x + FACES[f][0], z + FACES[f][1]);
  const len = b.shape === 'arc' ? (b.a1 - b.a0) * (b.r0 + b.r1) / 2 : Math.max(b.hx, b.hz) * 2;
  const towerOn = !slab && len > 44 && (b.salt & 3) !== 0;
  // Central tower region (stalinist "wedding cake" accent).
  let tcx = b.x, tcz = b.z;
  if (b.shape === 'arc') { const am = (b.a0 + b.a1) / 2, rm = (b.r0 + b.r1) / 2; tcx = b.x + Math.cos(am) * rm; tcz = b.z + Math.sin(am) * rm; }
  const tHalf = 4;
  const inTower = (x: number, z: number) => towerOn && Math.abs(x + 0.5 - tcx) <= tHalf && Math.abs(z + 0.5 - tcz) <= tHalf;
  const towerTop = Math.min(c.ceiling - 12, top + (civic ? 6 : 9));
  const archBay = (u: number) => civic ? false : (b.salt >> 3) % 5 === 0 && Math.abs(mod(u, 23) - 11) < 2;

  for (let z = Math.max(c.oz, fp.z0); z < Math.min(c.Z1, fp.z1 + 1); z++) {
    for (let x = Math.max(c.ox, fp.x0); x < Math.min(c.X1, fp.x1 + 1); x++) {
      if (!fp.inside(x, z)) continue;
      const edge = FACES.some((_, f) => exposedFace(x, z, f));
      const u = fp.u(x, z);
      const ground = c.terrainAt(x, z);
      for (let y = Math.max(0, Math.min(ground, y0 - 1) - 1); y < y0; y++) c.put(x, y, z, baseDark);
      const tw = inTower(x, z);
      const yTop = tw ? towerTop : top;
      for (let y = y0; y <= yTop; y++) {
        const fy = (y - y0) % fh, floor = Math.floor((y - y0) / fh);
        let id: number;
        if (!edge && !(tw && y > top)) id = y === top ? (slab ? c.normalMat(0xb9bdbf) : roof) : wallAlt;
        else if (floor === 0 && !slab) {
          // Rusticated plinth with tall openings / archway passages.
          if (archBay(u) && y < y0 + 4) id = 0;
          else id = fy === fh - 1 ? trim : (u + (y & 1)) % 2 === 0 ? baseId : baseDark;
          if (civic && fy >= 1 && fy <= 3 && mod(u, 4) === 2) id = win;
        } else if (y === top && !(tw && y < yTop)) id = trim;
        else {
          const pier = slab ? false : mod(u, 3) === 0;
          const pilaster = !slab && mod(u, 12) === 6;
          const winRow = slab ? fy >= 1 : civic ? fy >= 1 && fy <= 3 : fy >= 1;
          id = pilaster ? wallAlt : pier || !winRow ? wall : ((b.salt + u * 7 + y * 13) % 37 === 0 ? winLit : win);
          if (slab && (mod(u, 2) === 0 && fy === 0)) id = wall;
        }
        if (id) c.put(x, y, z, id); else c.put(x, y, z, 0);
      }
      // Hipped roof cap / tower crown.
      if (!edge && !tw && !slab) {
        let inner = 99;
        for (let r = 1; r <= 3; r++) if (FACES.some(([dx, dz]) => !fp.inside(x + dx * r, z + dz * r))) { inner = r; break; }
        const cap = Math.min(3, inner) - 1;
        for (let y = top + 1; y <= top + cap; y++) c.put(x, y, z, roof);
      }
      if (tw) {
        const dx = Math.abs(x + 0.5 - tcx), dz = Math.abs(z + 0.5 - tcz);
        const ring = Math.max(dx, dz);
        if (ring <= tHalf - 1) for (let y = towerTop + 1; y <= towerTop + 3; y++) c.put(x, y, z, ring < tHalf - 2 ? wall : trim);
        if (ring <= 1.5) for (let y = towerTop + 4; y <= towerTop + 6; y++) c.put(x, y, z, y === towerTop + 6 ? roof : wallAlt);
      }
      if (!c.includeDetails || !edge) continue;
      // 0.125 m dressing on exposed faces.
      for (let f = 0; f < 4; f++) {
        if (!exposedFace(x, z, f)) continue;
        const [fx, fz] = FACES[f];
        const ox = fx > 0 ? x + 1 + M * 0.5 : fx < 0 ? x - M * 0.5 : 0;
        const oz2 = fz > 0 ? z + 1 + M * 0.5 : fz < 0 ? z - M * 0.5 : 0;
        const along = (t: number) => fx ? { mx: ox, mz: z + t } : { mx: x + t, mz: oz2 };
        for (let y = y0; y <= top; y++) {
          const fy = (y - y0) % fh, floor = Math.floor((y - y0) / fh);
          const pier = slab ? false : mod(u, 3) === 0;
          const isWin = !pier && floor > 0 && (slab ? fy >= 1 : civic ? fy >= 1 && fy <= 3 : fy >= 1);
          if (isWin && !slab) {
            // Frame: jambs and head, projecting sill.
            for (let q = 0; q < 8; q++) {
              const t = (q + 0.5) * M;
              if (fy === (civic ? 3 : 2)) { const a = along(t); c.micro(a.mx, y + 1 - M, a.mz, vTrim); }
              if (fy === 1) { const a = along(t); c.micro(a.mx, y, a.mz, vTrim); c.micro(a.mx + fx * M, y, a.mz + fz * M, vShade); }
            }
            for (let q = 0; q < 8; q++) {
              const a0 = along(M * 0.5), a1 = along(1 - M * 0.5);
              if (mod(u, 3) === 1) c.micro(a0.mx, y + q * M, a0.mz, vTrim);
              if (mod(u, 3) === 2) c.micro(a1.mx, y + q * M, a1.mz, vTrim);
            }
            if (civic && fy === 3) { const a = along(0.5); for (let q = 0; q < 8; q++) c.micro(a.mx, y + q * M * 0.5, a.mz, vTrim); }
          } else if (isWin && slab) {
            // Ribbon windows with slim mullions and a continuous balcony every other floor.
            if (fy === 1 && floor % 2 === 0) {
              for (let q = 0; q < 8; q++) {
                const t = (q + 0.5) * M;
                const a = along(t);
                c.micro(a.mx + fx * M, y, a.mz + fz * M, vTrim);
                c.micro(a.mx + fx * 2 * M, y, a.mz + fz * 2 * M, vTrim);
                c.micro(a.mx + fx * 2 * M, y + 0.375, a.mz + fz * 2 * M, vRail);
                if (q % 4 === 0) { c.micro(a.mx + fx * 2 * M, y + M, a.mz + fz * 2 * M, vRail); c.micro(a.mx + fx * 2 * M, y + 2 * M, a.mz + fz * 2 * M, vRail); }
              }
            }
            if (mod(u, 2) === 0) { const a = along(0.5); for (let q = 0; q < 8; q++) c.micro(a.mx, y + q * M, a.mz, vWin); }
          }
          // Cornice at the top and string course over the plinth.
          if (y === top || (floor === 1 && fy === 0 && !slab)) {
            for (let q = 0; q < 8; q++) {
              const a = along((q + 0.5) * M);
              c.micro(a.mx, y + (y === top ? 1 - M : 0), a.mz, vTrim);
              if (y === top) { c.micro(a.mx + fx * M, y + 1 - M, a.mz + fz * M, vTrim); c.micro(a.mx, y + 1 - 2 * M, a.mz, vShade); }
            }
          }
        }
        // Rooftop balustrade.
        if (!slab) {
          for (let q = 0; q < 8; q++) {
            const a = along((q + 0.5) * M);
            const post = q === 0 || q === 4;
            c.micro(a.mx - fx * M, top + 1, a.mz - fz * M, vTrim);
            for (let h = 1; h < 5; h++) if (post || h === 4 || (q % 2 === 0 && h < 4)) c.micro(a.mx - fx * M, top + 1 + h * M, a.mz - fz * M, vTrim);
          }
        }
        // Modernist end-wall mosaic: a radiant sun & stars motif in smalt, gold and red.
        if (slab && b.shape === 'rect') {
          const longX = b.hx > b.hz;
          const endWall = longX ? fx !== 0 : fz !== 0;
          if (endWall) {
            const cu = longX ? b.z : b.x;
            const cy = y0 + (top - y0) * 0.6;
            for (let y = y0 + 3; y <= top - 2; y++) {
              for (let q = 0; q < 8; q++) {
                const t = (q + 0.5) * M;
                const a = along(t);
                const uu = (longX ? a.mz : a.mx) - cu;
                const vv = y + 0.5 - cy;
                const rr = Math.hypot(uu, vv);
                const rays = Math.cos(Math.atan2(vv, uu) * 12) > 0.6;
                const col = rr < 2.2 ? vGold : rr < 4.5 && rays ? vAccent : rr < 5.2 ? vGold : (q + y) % 9 === 0 ? vTrim : P(0x2f5d8a);
                if (Math.abs(uu) < (longX ? b.hz : b.hx) - 1.2) c.micro(a.mx, y + 0.5, a.mz, col);
              }
            }
          }
        }
      }
    }
  }
  // Tower spire with a red star (stalinist high-rise silhouette).
  if (towerOn && c.includeDetails && c.near(tcx, tcz, 3)) {
    const sy = towerTop + 7;
    const sh = civic ? 5 : 9;
    for (let h = 0; h < sh; h += M) {
      const r = (1 - h / sh) * 0.45 + M;
      for (let a = 0; a < TAU; a += 0.5) c.micro(tcx + Math.cos(a) * r, sy + h, tcz + Math.sin(a) * r, h > sh * 0.7 ? vGold : P(pal.roof));
    }
    star(c, tcx, sy + sh + 0.8, tcz, 0.7, P(AC.crimson), vGold, 0);
  }
  // Vertical red banner on long stalinist facades (street side).
  if (!slab && !civic && len > 30 && c.includeDetails && (b.salt & 4)) {
    const fx = Math.cos(b.face), fz = Math.sin(b.face);
    const bx = (b.shape === 'arc' ? tcx : b.x) + fx * ((b.shape === 'arc' ? (b.r1 - b.r0) / 2 : (Math.abs(fx) > Math.abs(fz) ? b.hx : b.hz)) + 0.2);
    const bz = (b.shape === 'arc' ? tcz : b.z) + fz * ((b.shape === 'arc' ? (b.r1 - b.r0) / 2 : (Math.abs(fx) > Math.abs(fz) ? b.hx : b.hz)) + 0.2);
    if (c.near(bx, bz, 3)) {
      const px = -fz, pz = fx;
      for (let y = top - 1; y > y0 + fh + 1; y -= M) for (let w = -1; w <= 1; w += M) c.micro(bx + px * w, y, bz + pz * w, Math.abs(w) > 0.85 ? P(AC.crimsonDark) : P(AC.crimson));
    }
  }
  void roofDark;
}

function star(c: AtomicCanvas, x: number, y: number, z: number, r: number, val: number, rim: number, rot: number) {
  for (let a = 0; a < TAU; a += 0.04) {
    const t = mod(a + Math.PI / 2, TAU / 5) / (TAU / 5);
    const sr = lerp(r * 0.42, r, 1 - Math.abs(t * 2 - 1));
    for (let q = 0; q <= sr; q += M * 0.7) {
      const u = Math.cos(a) * q, v = Math.sin(a) * q;
      c.micro(x + Math.cos(rot) * u, y + v, z + Math.sin(rot) * u, val);
    }
    c.micro(x + Math.cos(rot) * Math.cos(a) * (r + 0.2), y + Math.sin(a) * (r + 0.2), z + Math.sin(rot) * Math.cos(a) * (r + 0.2), rim);
  }
}

function drawCottage(c: AtomicCanvas, b: AtomicBuilding) {
  const pals = [[0xe8d39b, 0x9e3d2e], [0xe4bcac, 0x5f6771], [0xc3dbc9, 0x9e3d2e], [0xf0ebdf, 0x4f7d5a], [0xc5d9e6, 0x8a4a33]];
  const [wallC, roofC] = pals[(b.salt + b.palette) % pals.length];
  const wall = c.normalMat(wallC), roof = c.normalMat(roofC), trimId = c.normalMat(0xf6f3ea), win = c.normalMat(AC.windowDark), base = c.normalMat(AC.limeShade);
  const fp = footprint(b);
  const y0 = b.base + 1, h = b.floors * 3;
  const alongX = fp.x1 - fp.x0 >= fp.z1 - fp.z0;
  const half = alongX ? (fp.z1 - fp.z0) / 2 : (fp.x1 - fp.x0) / 2;
  const P = c.pack;
  for (let z = Math.max(c.oz, fp.z0 - 1); z < Math.min(c.Z1, fp.z1 + 1); z++) {
    for (let x = Math.max(c.ox, fp.x0 - 1); x < Math.min(c.X1, fp.x1 + 1); x++) {
      const inside = fp.inside(x, z);
      const eaves = !inside && (alongX ? x >= fp.x0 && x < fp.x1 : z >= fp.z0 && z < fp.z1);
      const cross = alongX ? z + 0.5 - (fp.z0 + fp.z1) / 2 : x + 0.5 - (fp.x0 + fp.x1) / 2;
      const ridgeH = Math.floor(half + 0.5 - Math.abs(cross));
      if (inside) {
        const ground = c.terrainAt(x, z);
        for (let y = Math.min(ground, y0 - 1); y < y0; y++) c.put(x, y, z, base);
        const edge = FACES.some(([dx, dz]) => !fp.inside(x + dx, z + dz));
        const u = fp.u(x, z);
        for (let y = y0; y < y0 + h; y++) {
          const fy = (y - y0) % 3;
          c.put(x, y, z, edge && fy === 1 && mod(u, 3) === 1 ? win : edge && fy === 2 && y === y0 + h - 1 ? trimId : wall);
        }
        // Gable walls rise into the roof pitch at the short ends.
        const gableEnd = alongX ? (x === fp.x0 || x === fp.x1 - 1) : (z === fp.z0 || z === fp.z1 - 1);
        for (let q = 0; q < ridgeH; q++) c.put(x, y0 + h + q, z, gableEnd && q < ridgeH - 1 ? wall : roof);
        if (ridgeH >= 0) c.put(x, y0 + h + Math.max(0, ridgeH), z, roof);
      } else if (eaves && Math.abs(cross) <= half + 1) {
        c.put(x, y0 + h - 1, z, roof);
      }
    }
  }
  if (!c.includeDetails) return;
  // Chimney and a white-framed door.
  const chx = alongX ? fp.x0 + 2 : Math.floor((fp.x0 + fp.x1) / 2), chz = alongX ? Math.floor((fp.z0 + fp.z1) / 2) : fp.z0 + 2;
  if (c.near(chx, chz, 2)) for (let q = 0; q < 16; q++) c.microBox(chx + 0.25, y0 + h + half - 0.5 + q * M, chz + 0.25, chx + 0.75, y0 + h + half - 0.5 + (q + 1) * M, chz + 0.75, P(0x8a5a44));
  void trimId;
}

/** Long gabled kolkhoz barn: whitewashed walls, red or green pitched roof, big doors at the ends. */
function drawBarn(c: AtomicCanvas, b: AtomicBuilding) {
  const fp = footprint(b);
  const alongX = fp.x1 - fp.x0 >= fp.z1 - fp.z0;
  const half = (alongX ? fp.z1 - fp.z0 : fp.x1 - fp.x0) / 2;
  const y0 = b.base + 1, wallH = 4;
  const roofC = (b.salt & 3) === 0 ? AC.roofGreen : (b.salt & 3) === 1 ? AC.roofSlate : AC.roofRed;
  const wall = c.normalMat(0xeee8da), wallBase = c.normalMat(AC.limeShade), roof = c.normalMat(roofC), door = c.normalMat(0x7a4a2e);
  const trim = c.normalMat(0xffffff);
  for (let z = Math.max(c.oz, fp.z0 - 1); z < Math.min(c.Z1, fp.z1 + 1); z++) {
    for (let x = Math.max(c.ox, fp.x0 - 1); x < Math.min(c.X1, fp.x1 + 1); x++) {
      const inside = fp.inside(x, z);
      const cross = alongX ? z + 0.5 - (fp.z0 + fp.z1) / 2 : x + 0.5 - (fp.x0 + fp.x1) / 2;
      const along = alongX ? x - fp.x0 : z - fp.z0;
      const len = alongX ? fp.x1 - fp.x0 : fp.z1 - fp.z0;
      const ridge = Math.floor((half + 1 - Math.abs(cross)) * 0.75);
      if (inside) {
        const ground = c.terrainAt(x, z);
        for (let y = Math.min(ground, y0 - 1); y < y0; y++) c.put(x, y, z, wallBase);
        const end = along === 0 || along === len - 1;
        const side = Math.abs(cross) > half - 1;
        for (let y = y0; y < y0 + wallH; y++) {
          const isDoor = end && Math.abs(cross) < 2 && y < y0 + 3;
          const isWin = side && !end && y === y0 + 2 && along % 4 === 2;
          c.put(x, y, z, isDoor ? door : isWin ? c.normalMat(AC.windowDark) : y === y0 + wallH - 1 && (side || end) ? trim : wall);
        }
        for (let q = 0; q <= ridge; q++) c.put(x, y0 + wallH + q, z, end && q < ridge ? wall : roof);
      } else if (Math.abs(cross) <= half + 1 && (alongX ? x >= fp.x0 && x < fp.x1 : z >= fp.z0 && z < fp.z1)) {
        c.put(x, y0 + wallH - 1, z, roof);
      }
    }
  }
}

/** Tall white grain silo with a steel cap and a red band. */
function drawSilo(c: AtomicCanvas, b: AtomicBuilding) {
  const y0 = b.base + 1, H = 15 + (b.salt % 5), R = b.r;
  const P = c.pack;
  c.solid(b.x - R - 1, y0 - 2, b.z - R - 1, b.x + R + 1, y0 + H + R + 1, b.z + R + 1, (x, y, z) => {
    const dx = x - b.x, dz = z - b.z, yy = y - y0;
    const shaft = sdCylY(dx, yy, dz, R, -2, H);
    const cap = Math.max(sdSphere(dx, yy - H, dz, R), -(yy - H));
    const vent = sdCylY(dx, yy, dz, 0.35, H + R - 0.6, H + R + 0.6);
    return Math.min(shaft, cap, vent);
  }, (x, y, z) => {
    const yy = y - y0;
    if (yy > H - 0.1) return P(AC.chromeMid, 'metal', 50);
    if (Math.abs(yy - H + 2.5) < 0.6) return P(AC.crimson);
    const a = Math.atan2(z - b.z, x - b.x);
    return P(mod(a * 12 / TAU, 1) < 0.1 ? 0xdedbd2 : mod(yy, 2.5) < 0.15 ? 0xd6d2c8 : 0xf1eee6);
  }, 0.3);
}

/** Glass growing house: white frame, translucent gable roof and walls. */
function drawGreenhouse(c: AtomicCanvas, b: AtomicBuilding) {
  const fp = footprint(b);
  const alongX = fp.x1 - fp.x0 >= fp.z1 - fp.z0;
  const half = (alongX ? fp.z1 - fp.z0 : fp.x1 - fp.x0) / 2;
  const y0 = b.base + 1;
  const glass = c.glassMat(0xcfeadf, 62), frame = c.normalMat(0xf4f5f2), base = c.normalMat(AC.limeShade), bed = c.normalMat(0x4f7d2e);
  for (let z = Math.max(c.oz, fp.z0); z < Math.min(c.Z1, fp.z1); z++) {
    for (let x = Math.max(c.ox, fp.x0); x < Math.min(c.X1, fp.x1); x++) {
      if (!fp.inside(x, z)) continue;
      const cross = alongX ? z + 0.5 - (fp.z0 + fp.z1) / 2 : x + 0.5 - (fp.x0 + fp.x1) / 2;
      const along = alongX ? x - fp.x0 : z - fp.z0;
      const ground = c.terrainAt(x, z);
      for (let y = Math.min(ground, y0 - 1); y < y0; y++) c.put(x, y, z, base);
      const edge = FACES.some(([dx, dz]) => !fp.inside(x + dx, z + dz));
      const top = y0 + 2 + Math.floor(half - Math.abs(cross));
      if (!edge) c.put(x, y0, z, Math.abs(cross) < 0.8 ? base : bed);
      for (let y = y0 + (edge ? 0 : 1); y <= top; y++) {
        if (!edge && y < top) continue;
        c.put(x, y, z, along % 3 === 0 || y === top && Math.abs(cross) < 0.8 ? frame : glass);
      }
    }
  }
}

function drawRotunda(c: AtomicCanvas, b: AtomicBuilding) {
  const pal = STYLE_PALETTES[b.palette % STYLE_PALETTES.length];
  const y0 = b.base + 1;
  const R = b.r;
  const drumR = R - 2.5;
  const colH = 6;
  const P = c.pack;
  const domeCol = (b.salt & 1) ? AC.roofCopper : AC.chromeBright;
  c.solid(b.x - R - 1, y0 - 1, b.z - R - 1, b.x + R + 1, y0 + colH + drumR + 6, b.z + R + 1, (x, y, z) => {
    const dx = x - b.x, dz = z - b.z, yy = y - y0;
    const stylobate = sdCylY(dx, yy, dz, R + 0.5, -1, 0.5);
    const drum = sdCylY(dx, yy, dz, drumR, 0, colH + 1.5);
    const ent = sdCylY(dx, yy, dz, R, colH, colH + 1.2);
    const a = Math.atan2(dz, dx);
    const n = Math.max(10, Math.round(R * 1.6));
    const ca = Math.round(a / TAU * n) / n * TAU;
    const col = Math.hypot(dx - Math.cos(ca) * (R - 0.8), dz - Math.sin(ca) * (R - 0.8)) - 0.42 + Math.max(0, Math.max(-yy, yy - colH)) * 4;
    const dome = Math.max(sdEllipsoid(dx, yy - colH - 1.2, dz, drumR + 0.3, drumR * 0.8, drumR + 0.3), -(yy - colH - 1.2));
    const lantern = sdCylY(dx, yy - colH - 1.2 - drumR * 0.8, dz, 0.9, -0.5, 2.2);
    return Math.min(stylobate, drum, ent, col, dome, lantern);
  }, (x, y, z) => {
    const yy = y - y0;
    if (yy > colH + 1.3 + 0.0 && Math.hypot(x - b.x, z - b.z) < drumR + 0.4) {
      return yy > colH + 1.2 + drumR * 0.8 ? P(AC.gold, 'metal', 90) : P(domeCol, 'metal', domeCol === AC.chromeBright ? 80 : 40);
    }
    if (yy < 0.6) return P(AC.limeShade);
    return P(Math.abs(yy - colH - 0.6) < 0.6 ? pal.trim : pal.wall);
  });
}

function drawTower(c: AtomicCanvas, b: AtomicBuilding) {
  const pal = STYLE_PALETTES[b.palette % STYLE_PALETTES.length];
  const y0 = b.base + 1;
  const H = Math.min(c.ceiling - 20 - y0, b.height);
  const R = Math.min(b.r, 6);
  const P = c.pack;
  const fins = 8;
  c.solid(b.x - R - 3, y0 - 1, b.z - R - 3, b.x + R + 3, y0 + H + 10, b.z + R + 3, (x, y, z) => {
    const dx = x - b.x, dz = z - b.z, yy = y - y0;
    const shaft = sdCylY(dx, yy, dz, R - 0.6, -1, H);
    const a = Math.atan2(dz, dx);
    const fa = Math.round(a / TAU * fins) / fins * TAU;
    const fu = dx * Math.cos(fa) + dz * Math.sin(fa), fv = -dx * Math.sin(fa) + dz * Math.cos(fa);
    const fin = Math.max(Math.abs(fv) - 0.3, fu - R - 0.4 * (1 - yy / H), -fu, yy - H + 1, -yy - 1);
    const crown = sdEllipsoid(dx, yy - H - 1, dz, R + 2.2, 1.2, R + 2.2);
    const cap = sdCylY(dx, yy, dz, R * 0.55, H, H + 4);
    const mast = sdCylY(dx, yy, dz, 0.2, H + 4, H + 9);
    return Math.min(shaft, fin, crown, cap, mast);
  }, (x, y, z) => {
    const yy = y - y0;
    const r = Math.hypot(x - b.x, z - b.z);
    if (yy > H + 4) return yy > H + 8 ? P(AC.crimson) : P(AC.chromeBright, 'metal', 80);
    if (yy > H - 0.4 && r > R) return Math.abs(yy - H - 1) < 0.3 ? P(0x8fd0ff, 'emissive', 30) : P(AC.chromeBright, 'metal', 70);
    if (r < R - 0.4 && mod(yy, 3) > 1 && r > R - 1.0) return P(AC.windowBlue);
    return P(r > R - 0.5 ? pal.trim : pal.wall);
  });
}

// ---------------------------------------------------------------------------
// Landmarks
// ---------------------------------------------------------------------------

/** Brushed stainless steel for monumental sculpture: darker than chrome so forms read clearly. */
function steel(c: AtomicCanvas, nx: number, ny: number, nz: number) {
  const l = -0.55 * nx + 0.6 * ny - 0.58 * nz;
  const v = l * 0.6 + ny * 0.3 + 0.3;
  return c.pack(v > 0.72 ? 0xcfd7de : v > 0.35 ? 0xadb7c1 : v > 0.05 ? 0x919ca8 : 0x7a8692, 'metal', 60);
}

/** PBR metallic chrome / brushed silver using Space metal material IDs (202..212). */
function chrome(c: AtomicCanvas, nx: number, ny: number, nz: number, polish = 80) {
  // Keep metallic albedo bright so live PBR mirror IBL/SSR reflects cleanly without muddying shadows.
  const l = -0.55 * nx + 0.6 * ny - 0.58 * nz;
  const v = l * 0.6 + ny * 0.3 + 0.3;
  const col = v > 0.7 ? AC.chromeSpec : v > 0.15 ? AC.chromeBright : 0xcdd6df;
  return c.pack(col, 'metal', polish);
}

export function drawLandmark(c: AtomicCanvas, l: AtomicLandmark, world: AtomicWorld) {
  switch (l.type) {
    case LANDMARK.STATUE: return drawStatue(c, l);
    case LANDMARK.NEEDLE: return drawNeedle(c, l);
    case LANDMARK.ARMILLARY: return drawArmillary(c, l, false);
    case LANDMARK.GLOBE: return drawArmillary(c, l, true);
    case LANDMARK.ROCKET: return drawRocket(c, l);
    case LANDMARK.SPHERE_PALACE: return drawSpherePalace(c, l);
    case LANDMARK.GEODOME: return drawGeodome(c, l);
    case LANDMARK.SAUCER: return drawSaucer(c, l, world);
    case LANDMARK.OBSERVATORY: return drawObservatory(c, l);
    case LANDMARK.ROTUNDA_PALACE: return drawRotundaPalace(c, l);
    case LANDMARK.HIGHRISE: return drawHighrise(c, l);
    case LANDMARK.RING_MONUMENT: return drawRingMonument(c, l);
    case LANDMARK.OBELISK: return drawObelisk(c, l);
    case LANDMARK.TELESCOPE: return drawTelescope(c, l);
    default: return drawArmillary(c, l, false);
  }
}

/** Twin worker-scientist colossus raising an orbit ring and planet (on the monument hill). */
function drawStatue(c: AtomicCanvas, l: AtomicLandmark) {
  const y0 = l.base + 1;
  const fx = Math.cos(l.angle), fz = Math.sin(l.angle);
  const sx = -fz, sz = fx;
  const S = 1.15 * l.scale;
  // Local frame: f forward, s sideways, y up. Figures stand ~26 m (x S) tall on a stepped plinth.
  const plinthH = 6 * S;
  type Seg = [number, number, number, number, number, number, number, number];
  const segs: Seg[] = [];
  const add = (a: number[], bb: number[], ra: number, rb: number) => segs.push([a[0], a[1], a[2], bb[0], bb[1], bb[2], ra * S, rb * S]);
  const fig = (side: number, female: boolean) => {
    const o = side * 3.6;
    const Y = plinthH;
    const leg = female ? 0.75 : 0.85;
    // Striding legs.
    add([o - 0.9, Y, 1.6], [o - 0.8, Y + 6.5, 0.6], leg * 0.85, leg);
    add([o - 0.8, Y + 6.5, 0.6], [o - 0.7, Y + 12.5, 0], leg, leg * 1.25);
    add([o + 0.9, Y, -2.2], [o + 0.8, Y + 6.5, -1.0], leg * 0.85, leg);
    add([o + 0.8, Y + 6.5, -1.0], [o + 0.7, Y + 12.5, 0], leg, leg * 1.25);
    // Torso and head.
    add([o, Y + 12.5, 0], [o + side * 0.3, Y + 19.5, 0.2], female ? 1.55 : 1.75, female ? 1.45 : 1.95);
    add([o + side * 0.3, Y + 20.6, 0.25], [o + side * 0.35, Y + 21.4, 0.3], 0.95, 0.95);
    // Raised inner arm reaching to the ring; outer arm swept back.
    const sh = [o + side * -1.3, Y + 19.2, 0.2];
    add(sh, [o - side * 1.9, Y + 23.5, 0.5], 0.55, 0.5);
    add([o - side * 1.9, Y + 23.5, 0.5], [-side * 0.9, Y + 27.2, 0.4], 0.5, 0.45);
    const sh2 = [o + side * 1.9, Y + 19.0, 0.1];
    add(sh2, [o + side * 3.0, Y + 15.5, -1.4], 0.55, 0.5);
    add([o + side * 3.0, Y + 15.5, -1.4], [o + side * 3.6, Y + 13.2, -2.8], 0.5, 0.42);
    if (female) {
      // Flowing skirt and a scarf streaming behind.
      add([o, Y + 12.8, 0], [o - side * 0.4, Y + 6.0, -1.6], 1.7, 2.4);
      add([o + side * 0.4, Y + 19.8, -0.4], [o + side * 2.6, Y + 18.6, -4.2], 0.45, 0.2);
    }
  };
  fig(-1, false);
  fig(1, true);
  // Pre-transform the capsules into the local frame and bucket them on a 2 m grid, so each SDF
  // sample only tests the few limbs that can be within reach (the statue spans many tiles).
  const caps = segs.map(g => {
    const ay = (g[1] - plinthH) * S + plinthH, by = (g[4] - plinthH) * S + plinthH;
    return { ax: g[0] * S, ay, az: g[2] * S, bx: g[3] * S, by, bz: g[5] * S, ra: g[6], rb: g[7] };
  });
  const B = 2, reachPad = 1.2;
  const buckets = new Map<number, number[]>();
  for (let q = 0; q < caps.length; q++) {
    const k = caps[q];
    const r = Math.max(k.ra, k.rb) + reachPad + B;
    const x0 = Math.floor((Math.min(k.ax, k.bx) - r) / B), x1 = Math.floor((Math.max(k.ax, k.bx) + r) / B);
    const y0b = Math.floor((Math.min(k.ay, k.by) - r) / B), y1b = Math.floor((Math.max(k.ay, k.by) + r) / B);
    const z0 = Math.floor((Math.min(k.az, k.bz) - r) / B), z1 = Math.floor((Math.max(k.az, k.bz) + r) / B);
    for (let bx = x0; bx <= x1; bx++) for (let by = y0b; by <= y1b; by++) for (let bz = z0; bz <= z1; bz++) {
      const key = ((bx + 512) * 1024 + (by + 512)) * 1024 + (bz + 512);
      let arr = buckets.get(key);
      if (!arr) { arr = []; buckets.set(key, arr); }
      arr.push(q);
    }
  }
  const ringY = plinthH + 25 * S, ringR = 4.4 * S;
  const planetY = ringY + 3.4 * S, planetR = 2.4 * S;
  const toW = (f: number, s: number) => ({ x: l.x + fx * f + sx * s, z: l.z + fz * f + sz * s });
  const nrm = { x: 0, y: 0, z: 0 };
  const sdf = (x: number, y: number, z: number) => {
    const dx = x - l.x, dz = z - l.z;
    const f = dx * fx + dz * fz, s = dx * sx + dz * sz, yy = y - y0;
    // Stepped granite plinth, founded well into the hilltop.
    let d = sdBox(f, yy - plinthH / 2 + 0.5, s, 4.5 * S, plinthH / 2, 6.4 * S);
    d = Math.min(d, sdBox(f, yy + 4, s, 5.6 * S, 5.5, 7.5 * S));
    nrm.x = 0; nrm.y = 1; nrm.z = 0;
    let best = d, which = -1;
    const near = buckets.get(((Math.floor(s / B) + 512) * 1024 + (Math.floor(yy / B) + 512)) * 1024 + (Math.floor(f / B) + 512));
    if (near) {
      for (const q of near) {
        const k = caps[q];
        const e = sdCapsule(s, yy, f, k.ax, k.ay, k.az, k.bx, k.by, k.bz, k.ra, k.rb);
        if (e < best + 0.6) { best = smin(best, e, 0.6); which = q; } else best = Math.min(best, e);
      }
    } else best = Math.min(best, reachPad + B * 0.5);
    const ring = sdTorusY(s, yy - ringY * 1, f, ringR, 0.38 * S);
    const ringTilted = (() => { const ca = Math.cos(0.32), sa = Math.sin(0.32); const yr = (yy - ringY) * ca - f * sa, fr = (yy - ringY) * sa + f * ca; return sdTorusY(s, yr, fr, ringR, 0.38 * S); })();
    void ring;
    const planet = sdSphere(s, yy - planetY, f, planetR);
    const out = Math.min(best, ringTilted, planet);
    if (out === planet) { nrm.x = s; nrm.y = yy - planetY; nrm.z = f; }
    else if (out === ringTilted) { nrm.x = 0; nrm.y = 1; nrm.z = 0.2; }
    else if (which >= 0) { const k = caps[which]; nrm.x = s - (k.ax + k.bx) / 2; nrm.y = 0.3; nrm.z = f - (k.az + k.bz) / 2; }
    return out;
  };
  const P = c.pack;
  const color = (x: number, y: number, z: number) => {
    const yy = y - y0;
    if (yy < plinthH - 0.2) return P(yy > plinthH - 1.2 ? AC.limeShade : (Math.floor(yy) % 3 === 0) ? 0x5f5a55 : 0x7d7a74);
    const dx = x - l.x, dz = z - l.z;
    const f = dx * fx + dz * fz, s = dx * sx + dz * sz;
    if (Math.abs(sdSphere(s, yy - planetY, f, planetR)) < 0.5) {
      // Planet with a gilded equatorial band in mirror chrome and polished gold.
      return Math.abs(yy - planetY) < 0.35
        ? P(AC.gold, 'metal', 90)
        : P(Math.sin(s * 1.7) * Math.cos(f * 1.3) > 0.3 ? AC.chromeMid : AC.chromeBright, 'metal', 90);
    }
    // Orbit ring in polished gold; twin colossal figures in brushed silver-titanium.
    const ca = Math.cos(0.32), sa = Math.sin(0.32);
    const yr = (yy - ringY) * ca - f * sa, fr = (yy - ringY) * sa + f * ca;
    if (Math.abs(sdTorusY(s, yr, fr, ringR, 0.38 * S)) < 0.42) return P(AC.gold, 'metal', 90);
    // Rotate the normal from the local frame into world space for shading.
    const wx = nrm.z * fx + nrm.x * sx, wz = nrm.z * fz + nrm.x * sz;
    const L = Math.hypot(wx, nrm.y, wz) || 1;
    return steel(c, wx / L, nrm.y / L, wz / L);
  };
  const reach = 10 * S;
  c.solid(l.x - reach, y0 - 10, l.z - reach, l.x + reach, y0 + planetY + planetR + 1, l.z + reach, sdf, color, 0.22);
  void toW;
}

function drawNeedle(c: AtomicCanvas, l: AtomicLandmark) {
  const y0 = l.base + 1;
  const S = clamp(l.scale, 0.7, 1.3);
  const H = Math.min(c.ceiling - 6 - y0, 78 * S);
  const P = c.pack;
  const blades = 3;
  c.solid(l.x - 12, y0 - 1, l.z - 12, l.x + 12, y0 + H + 4, l.z + 12, (x, y, z) => {
    const dx = x - l.x, dz = z - l.z, yy = y - y0;
    const t = clamp(yy / H);
    const podium = Math.min(sdCylY(dx, yy, dz, 9 * S, -1, 1), sdCylY(dx, yy, dz, 7 * S, 1, 3));
    const shaft = sdCylY(dx, yy, dz, lerp(2.4, 0.15, Math.pow(t, 0.8)) * S, 0, H);
    let blade = Infinity;
    for (let q = 0; q < blades; q++) {
      const a = l.angle + q * TAU / blades;
      const u = dx * Math.cos(a) + dz * Math.sin(a), v = -dx * Math.sin(a) + dz * Math.cos(a);
      const w = lerp(7.5, 0.2, Math.pow(t, 0.62)) * S;
      blade = Math.min(blade, Math.max(Math.abs(v) - 0.45, u - w, -u, yy - H * 0.92, -yy + 2));
    }
    return Math.min(podium, shaft, blade);
  }, (x, y, z) => {
    const yy = y - y0;
    const dx = x - l.x, dz = z - l.z;
    if (yy > H - 6) return P(AC.gold, 'metal', 90);
    if (yy < 3) return P(AC.limeShade);
    const r = Math.hypot(dx, dz);
    if (r < 2.6 * S && mod(yy, 4) < 2.6) return P(AC.glass, 'translucent', 35);
    const a = Math.atan2(dz, dx);
    return mod(a * 8 + yy * 0.1, 1) < 0.08 ? P(AC.chromeBright, 'metal', 70) : P(0xf5f5f2);
  }, 0.3);
  if (c.includeDetails && c.near(l.x, l.z, 3)) star(c, l.x, y0 + H + 1.4, l.z, 1.1, P(AC.crimson), P(AC.gold, 'metal', 90), l.angle);
}

function drawArmillary(c: AtomicCanvas, l: AtomicLandmark, globe: boolean) {
  const y0 = l.base + 1;
  const S = clamp(l.scale, 0.7, 1.3);
  const poolR = Math.min(l.r - 1, 13 * S);
  const P = c.pack;
  const water = c.glassMat(AC.waterShallow, 55);
  // Pool basin with a limestone rim (cells), water surface.
  for (let dz = -Math.ceil(poolR + 1); dz <= poolR + 1; dz++) for (let dx = -Math.ceil(poolR + 1); dx <= poolR + 1; dx++) {
    const x = Math.floor(l.x) + dx, z = Math.floor(l.z) + dz;
    if (!c.inCrop(x, z)) continue;
    const r = Math.hypot(x + 0.5 - l.x, z + 0.5 - l.z);
    if (r > poolR + 1) continue;
    if (r > poolR) { c.put(x, y0, z, c.normalMat(AC.limeBright)); continue; }
    c.put(x, y0 - 1, z, c.normalMat(0x3f7f9a));
    c.put(x, y0, z, water);
  }
  const sphereY = 9 * S, sphereR = (globe ? 4.2 : 2.8) * S, ringR = 6.2 * S;
  const tilts = [0.0, 1.05, -1.05];
  const nrm = { x: 0, y: 1, z: 0 };
  c.solid(l.x - ringR - 2, y0 - 1, l.z - ringR - 2, l.x + ringR + 2, y0 + sphereY + ringR + 2, l.z + ringR + 2, (x, y, z) => {
    const dx = x - l.x, dz = z - l.z, yy = y - y0;
    const ped = Math.min(sdCylY(dx, yy, dz, 2.2 * S, -0.5, 1.2), sdCylY(dx, yy, dz, 0.9 * S, 1, sphereY - sphereR + 0.5));
    const sph = sdSphere(dx, yy - sphereY, dz, sphereR);
    let d = Math.min(ped, sph);
    nrm.x = dx; nrm.y = yy - sphereY; nrm.z = dz;
    if (!globe) {
      for (let q = 0; q < 3; q++) {
        const a = tilts[q] + l.angle * (q === 0 ? 0 : 1) * 0.2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const ry = (yy - sphereY) * ca - dx * sa, rx = (yy - sphereY) * sa + dx * ca;
        const rq = q === 0 ? sdTorusY(dx, yy - sphereY, dz, ringR, 0.28 * S) : sdTorusY(rx, ry, dz, ringR * (q === 1 ? 0.92 : 0.84), 0.22 * S);
        if (rq < d) { d = rq; nrm.x = -9; }
      }
      // Little moons riding the rings.
      const m1 = sdSphere(dx - ringR, yy - sphereY, dz, 0.75 * S);
      if (m1 < d) { d = m1; nrm.x = dx - ringR; nrm.y = yy - sphereY; nrm.z = dz; }
    } else {
      const ring = sdTorusY(dx, yy - sphereY, dz, sphereR + 1.4 * S, 0.3 * S);
      if (ring < d) { d = ring; nrm.x = -9; }
    }
    return d;
  }, (x, y, z) => {
    const yy = y - y0;
    if (nrm.x === -9) return P(AC.gold, 'metal', 90);
    if (yy < sphereY - sphereR - 0.2) return P(AC.limeBright);
    const L = Math.hypot(nrm.x, nrm.y, nrm.z) || 1;
    if (globe) {
      const lon = Math.atan2(z - l.z, x - l.x), lat = Math.asin(clamp((yy - sphereY) / sphereR, -1, 1));
      const land = Math.sin(lon * 3 + Math.sin(lat * 4) * 1.5) * Math.cos(lat * 2.2 + lon) > 0.25;
      return land ? P(AC.gold, 'metal', 90) : P(0x2f5d8a, 'metal', 50);
    }
    return chrome(c, nrm.x / L, nrm.y / L, nrm.z / L, 100);
  }, 0.26);
  // Fountain jets ringing the sphere.
  if (!c.includeDetails) return;
  const jet = P(0xe6f6ff, 'translucent', 45);
  for (let q = 0; q < 12; q++) {
    const a = q / 12 * TAU;
    const jx = l.x + Math.cos(a) * poolR * 0.75, jz = l.z + Math.sin(a) * poolR * 0.75;
    if (!c.near(jx, jz, 3)) continue;
    for (let t = 0; t <= 1; t += 0.02) {
      const h = 4.5 * S * 4 * t * (1 - t);
      c.microIfEmpty(jx - Math.cos(a) * t * poolR * 0.35, y0 + 1 + h, jz - Math.sin(a) * t * poolR * 0.35, jet);
    }
  }
}

function drawRocket(c: AtomicCanvas, l: AtomicLandmark) {
  const y0 = l.base + 1;
  const S = clamp(l.scale, 0.7, 1.3);
  const H = Math.min(c.ceiling - 10 - y0, 48 * S);
  const fx = Math.cos(l.angle), fz = Math.sin(l.angle);
  const P = c.pack;
  // Exhaust trail: a tapering swoosh curving up from the plinth, rocket at its tip.
  const N = 24;
  const pts: number[][] = [];
  for (let q = 0; q <= N; q++) {
    const t = q / N;
    const f = (1 - t) * (1 - t) * -15 * S;
    pts.push([f, t * H, 0]);
  }
  const nrm = { x: 0, y: 1, z: 0 };
  c.solid(l.x - 22, y0 - 1, l.z - 22, l.x + 22, y0 + H + 9 * S, l.z + 22, (x, y, z) => {
    const dx = x - l.x, dz = z - l.z, yy = y - y0;
    const f = dx * fx + dz * fz, s = -dx * fz + dz * fx;
    let d = Math.min(sdBox(f + 5 * S, yy - 1.5, s, 6 * S, 1.5, 3.5 * S), sdBox(f + 5 * S, yy - 0.5, s, 7 * S, 0.5, 4.5 * S));
    nrm.x = 0; nrm.y = 1; nrm.z = 0;
    for (let q = 0; q < N; q++) {
      const a = pts[q], b = pts[q + 1];
      const r0 = lerp(4.2, 1.0, q / N) * S, r1 = lerp(4.2, 1.0, (q + 1) / N) * S;
      // Thin titanium blade: narrow across, broad along the sweep.
      const e = sdCapsule(f, yy, s * 2.4, a[0], a[1] + 2, 0, b[0], b[1] + 2, 0, r0, r1) / 1.4;
      if (e < d) { d = e; nrm.x = f - a[0]; nrm.y = 0.2; nrm.z = s; }
    }
    const tip = pts[N];
    const rocket = sdCapsule(f, yy, s, tip[0], tip[1] + 2, 0, tip[0] + 0.6 * S, tip[1] + 2 + 8 * S, 0, 1.1 * S, 0.15);
    if (rocket < d) { d = rocket; nrm.x = f - tip[0]; nrm.y = 0.4; nrm.z = s; }
    return d;
  }, (x, y, z) => {
    const yy = y - y0;
    if (yy < 3.1) return P(yy < 1 ? AC.limeShade : AC.lime);
    const wx = nrm.x * fx - nrm.z * fz, wz = nrm.x * fz + nrm.z * fx;
    const L = Math.hypot(wx, nrm.y, wz) || 1;
    return chrome(c, wx / L, nrm.y / L, wz / L, yy > H ? 90 : 70);
  }, 0.28);
}

function drawSpherePalace(c: AtomicCanvas, l: AtomicLandmark) {
  const y0 = l.base + 1;
  const S = clamp(l.scale, 0.75, 1.25);
  const fx = Math.cos(l.angle), fz = Math.sin(l.angle);
  const P = c.pack;
  const ringR = 12 * S, tube = 3.0 * S, ringY = 3 + ringR + tube;
  const sphR = 7.2 * S;
  const reach = Math.min(l.r + 4, 30 * S);
  const nrm = { x: 0, y: 1, z: 0, k: 0 };
  c.solid(l.x - reach, y0 - 1, l.z - reach, l.x + reach, y0 + ringY + ringR + tube + 6, l.z + reach, (x, y, z) => {
    const dx = x - l.x, dz = z - l.z, yy = y - y0;
    const f = dx * fx + dz * fz, s = -dx * fz + dz * fx;
    // Podium and two curved colonnaded wings embracing the forecourt.
    const podium = sdBox(f, yy - 1.5, s, 9 * S, 1.5, 18 * S);
    const rr = Math.hypot(f - 10 * S, s);
    const wingBand = Math.max(Math.abs(rr - 20 * S) - 3 * S, -(f - 10 * S) - 2, yy - 9, -yy);
    const wings = Math.max(wingBand, Math.abs(s) < 9 * S ? 99 : -99);
    // The great vertical ring (in the f = 0 plane, facing the forecourt) and its sphere.
    const ring = Math.hypot(Math.hypot(s, yy - ringY) - ringR, f) - tube;
    const ringCut = Math.max(ring, -(yy - 2.5));
    const sphere = sdSphere(s, yy - ringY, f, sphR);
    const spokes = Math.max(Math.abs(f) - 0.35, Math.min(Math.abs(s) - 0.3, Math.abs(yy - ringY) - 0.3), Math.hypot(s, yy - ringY) - ringR);
    const d = Math.min(podium, wings, ringCut, sphere, spokes);
    nrm.k = d === sphere ? 1 : d === ringCut ? 2 : d === wings ? 3 : 0;
    nrm.x = s; nrm.y = yy - ringY; nrm.z = f;
    return d;
  }, (x, y, z) => {
    const yy = y - y0;
    if (nrm.k === 1) {
      const wx = nrm.z * fx - nrm.x * fz, wz = nrm.z * fz + nrm.x * fx;
      const L = Math.hypot(wx, nrm.y, wz) || 1;
      return chrome(c, wx / L, nrm.y / L, wz / L, 100);
    }
    if (nrm.k === 2) {
      const a = Math.atan2(nrm.y, nrm.x);
      return P(mod(a * 18 / TAU, 1) < 0.18 ? AC.limeShade : mod(yy, 3) < 1.2 && Math.abs(nrm.z) > tube * 0.6 ? AC.windowBlue : AC.limeBright);
    }
    if (nrm.k === 3) return P(mod(yy, 4.5) < 0.6 ? AC.limeShade : mod(Math.atan2(z - l.z, x - l.x) * 60, 2) < 0.6 ? AC.lime : AC.windowDark);
    return P(yy < 1 ? AC.limeShade : AC.lime);
  }, 0.28);
  // Red flag masts along the forecourt.
  if (!c.includeDetails) return;
  for (let q = -3; q <= 3; q++) {
    const mx = l.x + fx * (16 * S) - fz * q * 4 * S, mz = l.z + fz * (16 * S) + fx * q * 4 * S;
    if (!c.near(mx, mz, 2)) continue;
    const gy = c.terrainAt(mx, mz) + 1;
    for (let h = 0; h < 11; h += M) c.micro(mx, gy + h, mz, P(0xdfe3e6));
    // Flag streams sideways (along the forecourt front).
    for (let h = 0; h < 2.5; h += M) for (let w = M; w < 1.8; w += M) c.micro(mx - fz * w, gy + 10.6 - h - Math.sin(w * 2) * 0.15, mz + fx * w, P(h < M || h > 2.3 ? AC.crimsonDark : AC.crimson));
  }
}

function drawGeodome(c: AtomicCanvas, l: AtomicLandmark) {
  const y0 = l.base + 1;
  const S = clamp(l.scale, 0.75, 1.25);
  const R = Math.min(l.r - 1, 22 * S);
  const P = c.pack;
  const glass = P(AC.domeGlass, 'translucent', 62), frame = P(0xf6f7f5), frameShade = P(0xd4d8da);
  const base = c.normalMat(AC.limeBright), baseShade = c.normalMat(AC.limeShade);
  // Plinth ring.
  for (let dz = -Math.ceil(R + 1); dz <= R + 1; dz++) for (let dx = -Math.ceil(R + 1); dx <= R + 1; dx++) {
    const x = Math.floor(l.x) + dx, z = Math.floor(l.z) + dz;
    if (!c.inCrop(x, z)) continue;
    const r = Math.hypot(x + 0.5 - l.x, z + 0.5 - l.z);
    if (r > R + 1) continue;
    c.put(x, y0 - 1, z, r > R - 1.5 ? baseShade : c.normalMat(AC.lawn, true));
    if (r > R - 1) { c.put(x, y0, z, base); c.put(x, y0 + 1, z, base); }
  }
  // Geodesic frame: icosahedral-looking triangulation from three families of great-circle bands.
  const isFrame = (nx: number, ny: number, nz: number) => {
    const lat = Math.asin(clamp(ny, -1, 1)), lon = Math.atan2(nz, nx);
    const a = lat / (Math.PI / 2) * 7;
    const b = (lon / TAU) * 30 + a * 0.5;
    const cc = (lon / TAU) * 30 - a * 0.5;
    const near = (v: number) => Math.abs(v - Math.round(v)) < 0.07;
    return near(a) || near(b) || near(cc);
  };
  if (c.includeDetails) {
    c.solid(l.x - R - 1, y0 + 1, l.z - R - 1, l.x + R + 1, y0 + 2 + R, l.z + R + 1, (x, y, z) => {
      const d = Math.hypot(x - l.x, y - y0 - 2, z - l.z) - R;
      return Math.max(d, -(d + 0.25), -(y - y0 - 2));
    }, (x, y, z) => {
      const dx = x - l.x, dy = y - y0 - 2, dz = z - l.z;
      const L = Math.hypot(dx, dy, dz) || 1;
      return isFrame(dx / L, dy / L, dz / L) ? (dy / L > 0.5 ? frame : frameShade) : glass;
    }, 0.25);
  } else {
    const glassId = c.glassMat(AC.domeGlass, 60);
    c.solid(l.x - R - 1, y0 + 1, l.z - R - 1, l.x + R + 1, y0 + 2 + R, l.z + R + 1, (x, y, z) => {
      const d = Math.hypot(x - l.x, y - y0 - 2, z - l.z) - R;
      return Math.max(d, -(d + 1.2), -(y - y0 - 2));
    }, () => P(AC.domeGlass, 'translucent', 60));
    void glassId;
  }
  // Entrance portal with a gilded star on the forecourt side.
  const fx = Math.cos(l.angle), fz = Math.sin(l.angle);
  const ex = l.x + fx * R, ez = l.z + fz * R;
  const portal = c.normalMat(AC.limeBright);
  for (let w = -3; w <= 3; w += 0.5) for (let dd = -1; dd <= 1.5; dd += 0.5) for (let h = 0; h < 7; h++) {
    const x = ex - fz * w + fx * dd, z = ez + fx * w + fz * dd;
    if (!c.inCrop(x, z)) continue;
    const open = Math.abs(w) < 2 && h < 5;
    c.put(x, y0 + h, z, open ? 0 : portal);
  }
  if (c.includeDetails && c.near(ex, ez, 3)) star(c, ex + fx * 1.7, y0 + 6, ez + fz * 1.7, 0.8, P(AC.crimson), P(AC.gold, 'metal', 90), l.angle + Math.PI / 2);
}

function drawSaucer(c: AtomicCanvas, l: AtomicLandmark, _world: AtomicWorld) {
  const y0 = l.base + 1;
  const S = l.scale;
  const H = Math.min(c.ceiling - 12 - y0, (l.scale < 0.6 ? 20 : 44) * Math.max(S, 0.6) / (l.scale < 0.6 ? 0.6 : 1));
  const discR = 12 * S + (S < 0.6 ? 2.5 : 0), discH = 2.6 * Math.max(S, 0.5);
  const colR = (S < 0.6 ? 1.1 : 2.3);
  const P = c.pack;
  const water = S < 0.6;
  c.solid(l.x - discR - 2, y0 - 1, l.z - discR - 2, l.x + discR + 2, y0 + H + discH * 2 + 6, l.z + discR + 2, (x, y, z) => {
    const dx = x - l.x, dz = z - l.z, yy = y - y0;
    const base = sdCylY(dx, yy, dz, colR * 2.2, -1, 1.2);
    const col = sdCylY(dx, yy, dz, colR * (1 + Math.max(0, 1 - yy / 8) * 0.5), 0, H);
    const flare = sdCylY(dx, yy, dz, colR * 1.9, H - 3, H);
    const disc = sdEllipsoid(dx, yy - H - discH * 0.6, dz, discR, discH, discR);
    const dome = Math.max(sdEllipsoid(dx, yy - H - discH * 1.1, dz, discR * 0.45, discH * 1.4, discR * 0.45), -(yy - H - discH * 1.0));
    const mast = sdCylY(dx, yy, dz, 0.18, H, H + discH * 2.6 + 4);
    return Math.min(base, col, flare, disc, dome, mast);
  }, (x, y, z) => {
    const yy = y - y0;
    const r = Math.hypot(x - l.x, z - l.z);
    if (yy > H + discH * 2.3) return yy > H + discH * 2.6 + 3 ? P(AC.crimson) : P(AC.chromeBright, 'metal', 80);
    if (yy > H - 0.2) {
      if (Math.abs(yy - H - discH * 0.6) < 0.4 && r > discR * 0.75) return P(water ? AC.crimson : 0x9fe0ff, water ? 'normal' : 'emissive', 35);
      if (yy > H + discH * 1.0 && r < discR * 0.46) return P(AC.glass, 'translucent', 40);
      return yy > H + discH * 0.6 ? P(0xf3f4f1) : P(AC.chromeBright, 'metal', 70);
    }
    return P(mod(Math.atan2(z - l.z, x - l.x) * 6, 1) < 0.18 ? 0xdedfdc : 0xf2f2ef);
  }, 0.28);
}

function drawObservatory(c: AtomicCanvas, l: AtomicLandmark) {
  const y0 = l.base + 1;
  const S = clamp(l.scale, 0.75, 1.25);
  const R = Math.min(l.r - 2, 15 * S);
  const fx = Math.cos(l.angle), fz = Math.sin(l.angle);
  const P = c.pack;
  const drumH = 9;
  c.solid(l.x - R - 2, y0 - 1, l.z - R - 2, l.x + R + 2, y0 + drumH + R + 2, l.z + R + 2, (x, y, z) => {
    const dx = x - l.x, dz = z - l.z, yy = y - y0;
    const drum = sdCylY(dx, yy, dz, R, -1, drumH);
    const band = sdCylY(dx, yy, dz, R + 0.6, drumH - 1, drumH);
    const dome = Math.max(sdSphere(dx, yy - drumH, dz, R - 0.5), -(yy - drumH));
    // Observation slit facing the forecourt direction.
    const f = dx * fx + dz * fz, s = -dx * fz + dz * fx;
    const slit = Math.max(Math.abs(s) - 1.2, -f, -(yy - drumH - 1));
    return Math.min(drum, band, Math.max(dome, -slit));
  }, (x, y, z) => {
    const yy = y - y0;
    if (yy > drumH) {
      const seam = mod(Math.atan2(z - l.z, x - l.x) * 16 / TAU, 1) < 0.08;
      return P(seam ? 0xc0cbd6 : AC.chromeBright, 'metal', seam ? 50 : 75);
    }
    if (yy > drumH - 1.1) return P(AC.limeBright);
    return P(mod(Math.atan2(z - l.z, x - l.x) * 20 / TAU, 1) < 0.35 && yy > 2 && yy < 7 ? AC.windowDark : AC.lime);
  }, 0.3);
}

function drawRotundaPalace(c: AtomicCanvas, l: AtomicLandmark) {
  drawRotunda(c, {
    id: l.id, kind: BUILD.ROTUNDA, shape: 'round', x: l.x, z: l.z, hx: 0, hz: 0, r0: 0, r1: 0, a0: 0, a1: 0,
    r: Math.min(l.r - 1, 20 * l.scale), base: l.base, floors: 3, height: 14, palette: l.palette, accent: 0, salt: l.salt | 1, face: l.angle,
    minX: l.minX, maxX: l.maxX, minZ: l.minZ, maxZ: l.maxZ,
  });
  // A tall gilded spire with a red star on top of the dome lantern.
  const R = Math.min(l.r - 1, 20 * l.scale);
  const top = l.base + 1 + 6 + 1.2 + (R - 2.5) * 0.8 + 2.2;
  if (c.includeDetails && c.near(l.x, l.z, 3)) {
    const goldVal = c.pack(AC.gold, 'metal', 90);
    for (let h = 0; h < 7; h += M) { const r = (1 - h / 7) * 0.35 + M * 0.5; for (let a = 0; a < TAU; a += 0.6) c.micro(l.x + Math.cos(a) * r, top + h, l.z + Math.sin(a) * r, goldVal); }
    star(c, l.x, top + 7.8, l.z, 0.8, c.pack(AC.crimson), goldVal, l.angle);
  }
}

/** Stalinist "wedding-cake" high-rise: a stepped central tower with corner pavilions, colonnaded
 * crowns, a gilded lantern and a spire topped by a red star. Wings embrace the forecourt. */
function drawHighrise(c: AtomicCanvas, l: AtomicLandmark) {
  const S = clamp(l.scale, 0.75, 1.25);
  const y0 = l.base + 1;
  const pal = STYLE_PALETTES[l.palette % STYLE_PALETTES.length];
  const fx = Math.cos(l.angle), fz = Math.sin(l.angle);
  const P = c.pack;
  // Tiers: [half width, top height] stepping in towards the spire.
  const tiers: [number, number][] = [[11 * S, 22 * S], [8.5 * S, 40 * S], [6.5 * S, 54 * S], [4.6 * S, 64 * S], [3 * S, 72 * S]];
  const maxH = Math.min(c.ceiling - 22 - y0, 72 * S);
  const sc = maxH / (72 * S);
  const T = tiers.map(([w, h]) => [w, h * sc] as [number, number]);
  const spireTop = T[T.length - 1][1] + 16 * S;
  const wingL = Math.max(0, l.r - 11 * S - 1.5), wingW = 5 * S, wingH = 13 * S;
  const sdf = (x: number, y: number, z: number) => {
    const dx = x - l.x, dz = z - l.z, yy = y - y0;
    const f = dx * fx + dz * fz, s = -dx * fz + dz * fx;
    let d = Infinity;
    let prev = 0;
    for (const [w, h] of T) {
      d = Math.min(d, sdBox(f, yy - (prev + h) / 2, s, w, (h - prev) / 2 + 0.01, w));
      prev = h;
    }
    // Corner pavilions on the lowest tier and the side wings.
    for (const sf of [-1, 1]) for (const ss of [-1, 1]) {
      d = Math.min(d, sdBox(f - sf * T[0][0], yy - T[0][1] / 2 - 2, s - ss * T[0][0], 2.4 * S, T[0][1] / 2 + 2, 2.4 * S));
    }
    if (wingL > 2) for (const ss of [-1, 1]) d = Math.min(d, sdBox(f + 3 * S, yy - wingH / 2, s - ss * (T[0][0] + wingL / 2), wingW, wingH / 2, wingL / 2));
    // Lantern and spire.
    const top = T[T.length - 1][1];
    d = Math.min(d, sdCylY(dx, yy, dz, 2.2 * S, top, top + 4 * S));
    const t = clamp((yy - top - 4 * S) / (spireTop - top - 4 * S));
    d = Math.min(d, Math.max(sdCylY(dx, yy, dz, lerp(1.4 * S, 0.12, t), top + 4 * S, spireTop), -1));
    return d;
  };
  const color = (x: number, y: number, z: number) => {
    const dx = x - l.x, dz = z - l.z, yy = y - y0;
    const top = T[T.length - 1][1];
    if (yy > top + 4 * S) return yy > spireTop - 5 * S ? P(AC.gold, 'metal', 90) : P(AC.gold, 'metal', 70);
    if (yy > top) return P(AC.gold, 'metal', 80);
    // Cream limestone with white cornices at every setback, slender piers and recessed windows.
    for (const [, h] of T) if (Math.abs(yy - h) < 0.7) return P(0xf7f2e6);
    const f = dx * fx + dz * fz, s = -dx * fz + dz * fx;
    const u = Math.abs(f) > Math.abs(s) ? s : f;
    const bay = mod(u, 2.5) < 1.4, band = mod(yy, 3.2) < 1.5;
    if (yy < 3) return P(0xc9bfac);
    if (yy < 9 && Math.abs(yy - 7.5) < 0.6) return P(pal.accent === AC.crimson ? AC.crimson : 0xf7f2e6);
    if (bay || band) return P(mod(u, 10) < 1.4 ? 0xdfd3b8 : 0xebe1c9);
    const lit = (Math.floor(u * 0.4) + Math.floor(yy * 0.31)) % 17 === 0;
    return P(lit ? 0xffd9a0 : AC.windowBlue, lit ? 'emissive' : 'normal', 18);
  };
  const R = T[0][0] + wingL + 3 * S;
  c.solid(l.x - R, y0 - 1, l.z - R, l.x + R, y0 + spireTop + 1, l.z + R, sdf, color, 0.3);
  if (c.includeDetails && c.near(l.x, l.z, 3)) star(c, l.x, y0 + spireTop + 1.2, l.z, 1.3 * S, P(AC.crimson), P(AC.gold, 'metal', 90), l.angle);
}

function drawRingMonument(c: AtomicCanvas, l: AtomicLandmark) {
  const y0 = l.base + 1;
  const P = c.pack;
  c.solid(l.x - 5, y0 - 1, l.z - 5, l.x + 5, y0 + 12, l.z + 5, (x, y, z) => {
    const dx = x - l.x, dz = z - l.z, yy = y - y0;
    const fx = Math.cos(l.angle), fz = Math.sin(l.angle);
    const f = dx * fx + dz * fz, s = -dx * fz + dz * fx;
    const ped = sdBox(f, yy - 1, s, 1.2, 1, 1.2);
    const ring = Math.hypot(Math.hypot(s, yy - 6.5) - 3.2, f) - 0.32;
    const stem = sdBox(f, yy - 2.6, s, 0.3, 1.6, 0.3);
    const ball = sdSphere(s, yy - 6.5, f, 1.0);
    return Math.min(ped, ring, stem, ball);
  }, (x, y, z) => {
    const yy = y - y0;
    if (yy < 2) return P(AC.limeShade);
    return Math.hypot(x - l.x, yy - 6.5, z - l.z) < 1.2 ? P(AC.crimson) : P(AC.chromeBright, 'metal', 90);
  }, 0.25);
}

function drawObelisk(c: AtomicCanvas, l: AtomicLandmark) {
  const y0 = l.base + 1;
  const P = c.pack;
  // Grass island with a ring of red flowers.
  for (let dz = -6; dz <= 6; dz++) for (let dx = -6; dx <= 6; dx++) {
    const x = Math.floor(l.x) + dx, z = Math.floor(l.z) + dz;
    if (!c.inCrop(x, z)) continue;
    const r = Math.hypot(x + 0.5 - l.x, z + 0.5 - l.z);
    if (r > l.r + 1.5) continue;
    if (c.includeDetails && r > 3 && r < 5 && (x + z) % 2 === 0) { c.micro(x + 0.3, y0 + M, z + 0.3, P(AC.poppy)); c.micro(x + 0.7, y0, z + 0.6, P(0x4f8a33)); }
  }
  c.solid(l.x - 3, y0 - 1, l.z - 3, l.x + 3, y0 + 16, l.z + 3, (x, y, z) => {
    const dx = x - l.x, dz = z - l.z, yy = y - y0;
    const base = sdBox(dx, yy - 0.6, dz, 1.6, 0.6, 1.6);
    const w = lerp(0.85, 0.35, clamp((yy - 1) / 12));
    const shaft = Math.max(sdBox(dx, yy - 7, dz, w, 6, w), yy - 13);
    const tip = Math.max(Math.abs(dx) + Math.abs(dz) + (yy - 13) * 1.0 - 0.6, -(yy - 13));
    return Math.min(base, shaft, Math.max(tip, yy - 14));
  }, (x, y) => {
    const yy = y - y0;
    return yy > 12.8 ? P(AC.gold, 'metal', 90) : P(yy < 1.3 ? AC.limeShade : AC.limeBright);
  }, 0.25);
  if (c.includeDetails && c.near(l.x, l.z, 2)) star(c, l.x, y0 + 15, l.z, 0.6, P(AC.crimson), P(AC.gold, 'metal', 90), l.angle);
}

/** Radio telescope on an alt-az mount: white parabolic dish with a feed on a tripod. */
function drawTelescope(c: AtomicCanvas, l: AtomicLandmark) {
  const S = clamp(l.scale, 0.8, 1.2);
  const y0 = l.base + 1;
  const R = 10 * S, f = 6.5 * S, hub = 15 * S;
  const el = 0.75 + (l.salt % 7) * 0.06;
  // Dish axis (pointing to the sky at elevation `el` towards azimuth l.angle).
  const ax = Math.cos(l.angle) * Math.cos(el), ay = Math.sin(el), az = Math.sin(l.angle) * Math.cos(el);
  // Perpendicular frame for the dish.
  const px = -Math.sin(l.angle), pz = Math.cos(l.angle);
  const qx = ay * pz, qy = az * px - ax * pz, qz = -ay * px;
  const cy = y0 + hub;
  const P = c.pack;
  const white = 0xf2f3f0, panel = 0xdfe3e6, steel = 0xb8c0c8;
  const sdf = (x: number, y: number, z: number) => {
    const dx = x - l.x, dy = y - cy, dz = z - l.z;
    // Concrete base and turret.
    const base = sdBox(x - l.x, y - y0 - 0.5, z - l.z, 5 * S, 1.5, 5 * S);
    const turret = sdCylY(x - l.x, y - y0, z - l.z, 2.6 * S, 0, hub - 3.5 * S);
    // Yoke arms holding the elevation axle.
    const yokeA = sdCapsule(x, y, z, l.x + px * 3 * S, y0 + hub - 4.5 * S, l.z + pz * 3 * S, l.x + px * 3 * S, cy, l.z + pz * 3 * S, 0.6, 0.45);
    const yokeB = sdCapsule(x, y, z, l.x - px * 3 * S, y0 + hub - 4.5 * S, l.z - pz * 3 * S, l.x - px * 3 * S, cy, l.z - pz * 3 * S, 0.6, 0.45);
    // Paraboloid dish surface (vertex 1.2 m behind the axle).
    const t = dx * ax + dy * ay + dz * az + 1.2;
    const u = dx * px + dz * pz, v = dx * qx + dy * qy + dz * qz;
    const rho = Math.hypot(u, v);
    const dish = Math.max(Math.abs(t - rho * rho / (4 * f)) - 0.28, rho - R);
    // Feed cabin at the focus and three struts from the rim.
    const fx = l.x + ax * (f - 1.2), fy = cy + ay * (f - 1.2), fz = l.z + az * (f - 1.2);
    let feed = sdSphere(x - fx, y - fy, z - fz, 0.9 * S);
    for (let k = 0; k < 3; k++) {
      const a = k * TAU / 3 + 0.5;
      const rx = Math.cos(a) * R * 0.9, ry = Math.sin(a) * R * 0.9;
      const rimT = (R * 0.9) ** 2 / (4 * f) - 1.2;
      const sx = l.x + ax * rimT + px * rx + qx * ry, sy = cy + ay * rimT + qy * ry, sz = l.z + az * rimT + pz * rx + qz * ry;
      feed = Math.min(feed, sdCapsule(x, y, z, sx, sy, sz, fx, fy, fz, 0.16, 0.12));
    }
    return Math.min(base, turret, yokeA, yokeB, dish, feed);
  };
  const color = (x: number, y: number, z: number) => {
    const yy = y - y0;
    if (yy < 2) return P(AC.limeShade);
    const dx = x - l.x, dy = y - cy, dz = z - l.z;
    const t = dx * ax + dy * ay + dz * az + 1.2;
    const u = dx * px + dz * pz, v = dx * qx + dy * qy + dz * qz;
    const rho = Math.hypot(u, v);
    if (rho < R + 0.3 && Math.abs(t - rho * rho / (4 * f)) < 0.45) {
      // Panel rings and radial seams on the reflector.
      const ring = mod(rho, 2.5) < 0.2, seam = mod(Math.atan2(v, u) * 12 / TAU, 1) < 0.06;
      // The concave face (towards the feed) is bright white; the back of the dish is steel truss.
      const front = (t - rho * rho / (4 * f)) > 0;
      return front ? P(ring || seam ? panel : white) : P(ring || seam ? steel : 0xc9d0d6, 'metal', 40);
    }
    if (yy < hub - 3.5 * S && Math.hypot(dx, dz) < 2.8 * S) return P(Math.abs(yy - 6) < 0.6 ? AC.crimson : white);
    return P(steel, 'metal', 50);
  };
  const reach = R + 2;
  c.solid(l.x - reach, y0 - 1, l.z - reach, l.x + reach, cy + R + 2, l.z + reach, sdf, color, 0.3);
}

// ---------------------------------------------------------------------------
// Lakeside piers & sailboats
// ---------------------------------------------------------------------------

/** Timber pier and moored alpine sailboats on a lakeside town's waterfront. */
export function drawLakesideFeatures(
  c: AtomicCanvas,
  node: { x: number; z: number; lake: { x: number; z: number; r: number } | null; salt: number },
  world: AtomicWorld,
  isRoadAt: (x: number, z: number) => boolean,
) {
  const lk = node.lake;
  if (!lk || !c.near(lk.x, lk.z, lk.r + 24)) return;
  // Walk radially from the lake centre towards the town to locate the shoreline.
  const dx = node.x - lk.x, dz = node.z - lk.z;
  const dist = Math.hypot(dx, dz) || 1;
  const ux = dx / dist, uz = dz / dist; // toward town; (-ux, -uz) points into lake
  let shoreS = -1;
  for (let s = 4; s <= lk.r + 36; s += 1) {
    if (world.terrain(lk.x + ux * s, lk.z + uz * s) >= ATOMIC_WATER + 0.5) { shoreS = s; break; }
  }
  const ox = -ux, oz = -uz; // outward into the lake
  const rx = -oz, rz = ox;
  if (shoreS > 12) {
    const px = lk.x + ux * shoreS, pz = lk.z + uz * shoreS;
    const len = Math.min(11, shoreS - 6);
    // Keep clear of bridges and shoreline roads.
    let clear = true;
    for (let s = -2; s <= len + 2 && clear; s += 2) {
      for (const w of [-3, 0, 3]) if (isRoadAt(px + ox * s + rx * w, pz + oz * s + rz * w)) { clear = false; break; }
    }
    if (clear && c.near(px + ox * (len / 2), pz + oz * (len / 2), len / 2 + 4)) {
      const P = c.pack;
      const deckY = ATOMIC_WATER + 1.25;
      const plankA = P(AC.wood), plankB = P(0x9a734b), post = P(AC.woodDark), rail = P(0x7c5838);
      const lamp = P(AC.lampGlow, 'emissive', 55), metal = P(AC.steelLight, 'metal', 70);
      // Pilings extend down to the lakebed every 3 m.
      for (let s = 0; s <= len; s += 3) {
        for (const sg of [-1.05, 1.05]) {
          const sx = px + ox * s + rx * sg, sz = pz + oz * s + rz * sg;
          if (!c.near(sx, sz, 1)) continue;
          const bed = Math.max(1, Math.floor(world.terrain(sx, sz)));
          for (let y = bed; y <= ATOMIC_WATER; y++) c.putSoft(sx, y, sz, c.normalMat(AC.woodDark));
          if (c.includeDetails) {
            for (let yy = ATOMIC_WATER + 1; yy <= deckY + 0.5; yy += M) {
              c.microBox(sx - M, yy, sz - M, sx + M, yy + M, sz + M, post);
            }
          }
        }
      }
      // Micro timber planks + mooring bollards + end lantern.
      if (c.includeDetails) {
        for (let s = -1; s <= len; s += M) {
          const plank = Math.floor(s * 2) % 2 === 0 ? plankA : plankB;
          const gap = (Math.floor(s * 8) & 3) === 3;
          for (let w = -1.2; w <= 1.2; w += M) {
            const wx = px + ox * s + rx * w, wz = pz + oz * s + rz * w;
            if (!c.inCrop(wx, wz)) continue;
            if (!gap) c.micro(wx, deckY, wz, plank);
            if (Math.abs(w) > 1.05) c.micro(wx, deckY - M, wz, rail);
          }
        }
        // End lantern post on the right corner of the pier head.
        const lx = px + ox * len + rx * 1.0, lz = pz + oz * len + rz * 1.0;
        if (c.near(lx, lz, 2)) {
          c.microBox(lx - M * 0.5, deckY, lz - M * 0.5, lx + M * 0.5, deckY + 2.6, lz + M * 0.5, metal);
          c.microBox(lx - 0.18, deckY + 2.6, lz - 0.18, lx + 0.18, deckY + 3.0, lz + 0.18, lamp);
        }
      }
    }
  }
  // 1-2 crisp white alpine sailboats drifting on deep lake water.
  if (!c.includeDetails) return;
  const count = lk.r >= 60 ? 2 : 1;
  for (let b = 0; b < count; b++) {
    const ang = ((node.salt * 0.618 + b * 2.3) % 1) * TAU;
    const rad = lk.r * (b === 0 ? 0.22 : 0.48);
    const bx = lk.x + Math.cos(ang) * rad, bz = lk.z + Math.sin(ang) * rad;
    if (!c.near(bx, bz, 6)) continue;
    if (world.terrain(bx, bz) >= ATOMIC_WATER - 2) continue;
    if (isRoadAt(bx, bz) || isRoadAt(bx + 4, bz) || isRoadAt(bx - 4, bz) || isRoadAt(bx, bz + 4) || isRoadAt(bx, bz - 4)) continue;
    drawSailboat(c, bx, ATOMIC_WATER + 1, bz, ang + 0.9);
  }
}

function drawSailboat(c: AtomicCanvas, cx: number, wy: number, cz: number, yaw: number) {
  const P = c.pack;
  const hull = P(0xf4f5f2), trim = P(AC.crimson), deck = P(AC.wood), mast = P(AC.chromeBright, 'metal', 70);
  const sail = P(0xfaf8f2), sailShade = P(0xe5e3db);
  const fx = Math.cos(yaw), fz = Math.sin(yaw);
  const sx = -fz, sz = fx;
  // Tapered white hull (5.2 m long, 1.5 m beam) with crimson waterline and mahogany deck.
  for (let u = -2.6; u <= 2.6; u += M) {
    const t = u / 2.6; // -1 stern .. +1 bow
    const beam = 0.78 * (1 - t * t) * (t > 0 ? 1 - t * 0.35 : 0.92);
    if (beam < 0.08) continue;
    for (let v = -beam; v <= beam; v += M) {
      const wx = cx + fx * u + sx * v, wz = cz + fz * u + sz * v;
      if (!c.inCrop(wx, wz)) continue;
      const rim = Math.abs(v) > beam - 0.16;
      c.micro(wx, wy, wz, rim ? trim : hull);
      c.micro(wx, wy + M, wz, rim ? hull : deck);
      if (rim) c.micro(wx, wy + 2 * M, wz, hull);
    }
  }
  // Slender mast, boom and billowing triangular mainsail + jib.
  const mastH = 6.2;
  const mx = cx + fx * 0.3, mz = cz + fz * 0.3;
  for (let h = 0; h <= mastH; h += M) c.micro(mx, wy + 2 * M + h, mz, mast);
  for (let u = 0; u <= 2.2; u += M) c.micro(mx - fx * u, wy + 1.0, mz - fz * u, mast);
  for (let h = 0; h < mastH - 0.9; h += M) {
    const frac = h / (mastH - 0.9);
    const chord = 2.2 * (1 - frac);
    const belly = Math.sin(frac * Math.PI) * 0.38;
    for (let u = M; u <= chord; u += M) {
      const curve = Math.sin((u / Math.max(M, chord)) * Math.PI) * belly;
      c.micro(mx - fx * u + sx * curve, wy + 1.05 + h, mz - fz * u + sz * curve, curve > 0.18 ? sail : sailShade);
    }
    // Fore jib sail.
    const jib = 1.6 * (1 - frac);
    for (let u = M; u <= jib; u += M) {
      const curve = Math.sin((u / Math.max(M, jib)) * Math.PI) * belly * 0.8;
      c.micro(mx + fx * u + sx * curve, wy + 0.9 + h, mz + fz * u + sz * curve, sail);
    }
  }
}

export { ATOMIC_WATER };
