/** Atomic - voxel rasteriser.
 *
 * Pure function of (seed, crop): plans every feature over a margin around the crop from
 * world-addressed queries, then writes 1 m cells and 0.125 m micro-voxels. The raster
 * includes an 8 m halo so overhangs and face occlusion are identical across chunks.
 *
 *   1. plan       roads, settlements, monorail touching the crop (+ margin)
 *   2. terrain    meadows, lawns, alpine rock, snow fields, beaches, lake beds, water
 *   3. roads      earthworks, decks, kerbs, medians, inlaid markings, crosswalks,
 *                 arched bridges, retaining walls, tunnels with Stalinist portals
 *   4. buildings & landmarks (AtomicArchitecture)
 *   5. vegetation birch / cypress / spruce / linden / apple / willow, flowers, boulders
 *   6. furniture  retro lamps, red banner avenues, benches
 *   7. monorail   white T-pylons, box beam, rail, line-coloured stations, trains; vehicles
 *   8. street life pedestrians, signals, trolleybus wiring, stops, kiosks, yards, steles
 *   9. paint      flush road paint inlays, manhole covers, kerb gullies
 */

import {
  ATOMIC_WATER, ATOMIC_SNOW, MODE_ELEV, MODE_TUNNEL, MODE_CUT, PROP,
  clamp, lerp, mod, smooth, getAtomicWorld, wrapAtomicX, wrapAtomicZ, pnoise, pfbm, parkSdf, spawnViewZone,
  type AtomicWorld, type AtomicDeck, type AtomicBuilding, type AtomicLandmark, type AtomicPark, type AtomicProp,
} from './AtomicPlan.ts';
import { AC, M, createCanvas, type AtomicCanvas } from './AtomicCanvas.ts';
import { drawBuilding, drawLakesideFeatures, drawLandmark, drawPark, drawPlaza } from './AtomicArchitecture.ts';
import { drawMonorail, drawVehicles } from './AtomicVehicles.ts';
import { drawStreetLife } from './AtomicStreetLife.ts';

export interface AtomicConfig {
  seed: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  offsetX: number;
  offsetZ: number;
  yCutoff: number;
}

const WATER = ATOMIC_WATER;
const GRASS_COLORS = new Set<number>([...AC.grassRamp, ...AC.alpineRamp, AC.lawn, AC.lawnDark, AC.grassMid]);

/** Iterates a deck surface on a 0.5 m lattice (half-step samples along the road). */
function walkDeck(
  d: AtomicDeck, halfW: number, step: number,
  x0: number, x1: number, z0: number, z1: number,
  cb: (x: number, z: number, k: number, w: number, h: number) => void,
) {
  const pts = d.pts;
  const n = pts.length;
  const pad = halfW + 2;
  for (let k = 0; k < n; k++) {
    const p = pts[k];
    if (p.x < x0 - pad || p.x > x1 + pad || p.z < z0 - pad || p.z > z1 + pad) continue;
    for (let sub = 0; sub < 2; sub++) {
      let x = p.x, z = p.z, tx = p.tx, tz = p.tz, h = p.h;
      if (sub === 1) {
        const q = k === n - 1 ? (d.closed ? pts[0] : null) : pts[k + 1];
        if (!q) break;
        x = (p.x + q.x) / 2; z = (p.z + q.z) / 2; h = (p.h + q.h) / 2;
        tx = p.tx + q.tx; tz = p.tz + q.tz;
        const l = Math.hypot(tx, tz) || 1;
        tx /= l; tz /= l;
      }
      const rx = -tz, rz = tx;
      for (let w = -halfW; w <= halfW + 1e-6; w += step) cb(x + rx * w, z + rz * w, k, w, h);
    }
  }
}

export function rasterizeAtomic(config: AtomicConfig, includeDetails: boolean) {
  return rasterizeWorld(config, includeDetails, getAtomicWorld(config.seed));
}

export function rasterizeAtomicV16(config: AtomicConfig, includeDetails: boolean) {
  return rasterizeWorld(config, includeDetails, getAtomicWorld(config.seed, 'classic'));
}

function rasterizeWorld(config: AtomicConfig, includeDetails: boolean, world: AtomicWorld) {
  const transit = world.layout === 'transit';
  const seed = world.seed;
  const viewW = Math.max(1, Math.floor(config.sizeX)), viewD = Math.max(1, Math.floor(config.sizeZ));
  const halo = 8;
  const width = viewW + 2 * halo, depth = viewD + 2 * halo;
  const ceiling = Math.max(1, Math.floor(Math.min(config.sizeY, config.yCutoff)));
  const cxw = wrapAtomicX(config.offsetX), czw = wrapAtomicZ(config.offsetZ);
  const ox = Math.floor(cxw - width / 2), oz = Math.floor(czw - depth / 2);
  const c = createCanvas(seed, ox, oz, width, depth, ceiling, includeDetails, (x, z) => world.terrain(x, z));
  const { cells, layer, palette, terrainId, tmap } = c;
  const X1 = ox + width, Z1 = oz + depth;
  const inCrop = c.inCrop, near = c.near;
  const mw = width * 8, md = depth * 8, mh = ceiling * 8;
  const P = c.pack;

  // -------------------------------------------------------------------------
  // 1. Plan over a margin (all decisions world-addressed).
  // -------------------------------------------------------------------------
  const MG = 40;
  const PX0 = ox - MG, PZ0 = oz - MG, PW = width + 2 * MG, PD = depth + 2 * MG;
  const plan = world.collect(PX0, PX0 + PW, PZ0, PZ0 + PD);
  const decks = plan.decks;
  const rIdx = (x: number, z: number) => {
    const lx = Math.floor(x) - PX0, lz = Math.floor(z) - PZ0;
    return lx < 0 || lz < 0 || lx >= PW || lz >= PD ? -1 : lx + lz * PW;
  };
  const BIT_ROAD = 1, BIT_BUFFER = 2, BIT_BUILD = 4, BIT_PLAZA = 8, BIT_UNDER = 16, BIT_RAIL = 32, BIT_VERGE = 64;
  const rmask = new Uint8Array(PW * PD);
  decks.forEach(d => {
    walkDeck(d, d.hw + 3, 0.6, PX0, PX0 + PW, PZ0, PZ0 + PD, (x, z, k, w) => {
      const i = rIdx(x, z);
      if (i < 0) return;
      const aw = Math.abs(w);
      if (d.mode[k] === MODE_TUNNEL) { if (aw <= d.hw + 1) rmask[i] |= BIT_UNDER; return; }
      rmask[i] |= aw <= d.hw + 0.5 ? BIT_ROAD | BIT_BUFFER : aw <= d.hw + 1.6 ? BIT_BUFFER | BIT_VERGE : BIT_BUFFER;
    });
  });
  const buildings: AtomicBuilding[] = [];
  const landmarks: AtomicLandmark[] = [];
  const plazas: { x: number; z: number; r: number; square: number; H: number; style: number }[] = [];
  const parks: AtomicPark[] = [];
  const props: AtomicProp[] = [];
  for (const pl of plan.plans) {
    for (const pk of pl.parks) if (near(pk.x, pk.z, pk.L + pk.d + MG)) parks.push(pk);
    for (const o of pl.props) if (near(o.x, o.z, o.r + MG)) props.push(o);
    for (const b of pl.buildings) if (b.maxX >= PX0 && b.minX <= PX0 + PW && b.maxZ >= PZ0 && b.minZ <= PZ0 + PD) buildings.push(b);
    for (const l of pl.landmarks) if (l.maxX >= PX0 - 30 && l.minX <= PX0 + PW + 30 && l.maxZ >= PZ0 - 30 && l.minZ <= PZ0 + PD + 30) landmarks.push(l);
    for (const p of pl.plazas) if (near(p.x, p.z, p.r + MG)) plazas.push({ ...p, H: pl.node.H, style: pl.node.style });
  }
  const markDisc = (x: number, z: number, r: number, bit: number) => {
    for (let dz = -Math.ceil(r); dz <= Math.ceil(r); dz++) for (let dx = -Math.ceil(r); dx <= Math.ceil(r); dx++) {
      if (dx * dx + dz * dz > r * r) continue;
      const i = rIdx(x + dx, z + dz);
      if (i >= 0) rmask[i] |= bit;
    }
  };
  for (const b of buildings) {
    if (b.shape === 'rect') {
      for (let z = Math.floor(b.z - b.hz - 2); z <= b.z + b.hz + 2; z++) for (let x = Math.floor(b.x - b.hx - 2); x <= b.x + b.hx + 2; x++) {
        const i = rIdx(x, z);
        if (i >= 0) rmask[i] |= BIT_BUILD;
      }
    } else if (b.shape === 'round') markDisc(b.x, b.z, b.r + 2.5, BIT_BUILD);
    else {
      for (let z = Math.floor(b.minZ); z <= b.maxZ; z++) for (let x = Math.floor(b.minX); x <= b.maxX; x++) {
        const r = Math.hypot(x + 0.5 - b.x, z + 0.5 - b.z);
        if (r < b.r0 - 2 || r > b.r1 + 2) continue;
        const a = Math.atan2(z + 0.5 - b.z, x + 0.5 - b.x);
        const mid = (b.a0 + b.a1) / 2, half = (b.a1 - b.a0) / 2 + 2 / r;
        if (Math.abs(mod(a - mid + Math.PI, Math.PI * 2) - Math.PI) > half) continue;
        const i = rIdx(x, z);
        if (i >= 0) rmask[i] |= BIT_BUILD;
      }
    }
  }
  for (const l of landmarks) markDisc(l.x, l.z, l.r + 1.5, BIT_BUILD);
  // Yards keep trees and wildflowers off their surfaces; steles stand clear like buildings.
  for (const o of props) markDisc(o.x, o.z, o.kind === PROP.STELE ? o.r + 1 : o.r + 1.5, o.kind === PROP.STELE ? BIT_BUILD : BIT_PLAZA);
  for (const p of plazas) {
    if (p.square === 1) {
      for (let z = Math.floor(p.z - p.r); z <= p.z + p.r; z++) for (let x = Math.floor(p.x - p.r); x <= p.x + p.r; x++) {
        const i = rIdx(x, z);
        if (i >= 0) rmask[i] |= BIT_PLAZA;
      }
    } else markDisc(p.x, p.z, p.r, BIT_PLAZA);
  }
  for (const pk of parks) {
    const R = Math.ceil(pk.L + pk.d);
    for (let dz = -R; dz <= R; dz++) for (let dx = -R; dx <= R; dx++) {
      const x = Math.floor(pk.x) + dx, z = Math.floor(pk.z) + dz;
      if (parkSdf(pk, x + 0.5, z + 0.5) > 1) continue;
      const i = rIdx(x, z);
      if (i >= 0) rmask[i] |= BIT_PLAZA;
    }
  }
  const spans = plan.spans;
  for (const sp of spans) for (const p of sp.pts) for (let w = -4; w <= 4; w += 0.8) {
    const i = rIdx(p.x - p.tz * w, p.z + p.tx * w);
    if (i >= 0) rmask[i] |= BIT_RAIL;
  }
  const maskAt = (x: number, z: number) => { const i = rIdx(x, z); return i < 0 ? 0 : rmask[i]; };

  // -------------------------------------------------------------------------
  // 2. Terrain columns, beaches, alpine rock & snow, lakes (translucent water).
  // -------------------------------------------------------------------------
  const TW = width + 2, TD = depth + 2;
  const tf = new Float32Array(TW * TD);
  const fLake = new Float32Array(layer), fM = new Float32Array(layer), fTown = new Float32Array(layer), fHill = new Float32Array(layer);
  for (let lz = -1; lz <= depth; lz++) {
    for (let lx = -1; lx <= width; lx++) {
      const g = world.sampleGround(ox + lx + 0.5, oz + lz + 0.5);
      tf[(lx + 1) + (lz + 1) * TW] = g.h;
      if (lx >= 0 && lz >= 0 && lx < width && lz < depth) {
        const i = lx + lz * width;
        fLake[i] = g.lake; fM[i] = g.M; fTown[i] = g.town; fHill[i] = g.hill;
      }
    }
  }
  const slopeAt = new Float32Array(layer);
  // Farmland parcels per column: crop (-1 none), row coordinate and distance to the parcel border.
  const cropAt = new Int8Array(layer).fill(-1), rowU = new Float32Array(layer), fieldEdge = new Float32Array(layer);
  const CROP_TOP = [[0xcfae52, 0xdcbc62], [0x5d8a32, 0x6a543e], [0x5f9a38, 0x6e5a40], [0x7a5a3c, 0x664a30], [0xa8b85a, 0x9aae4e], [0x7f95cf, 0x6f9a48]];
  {
    const T = (col: number) => c.normalMat(col, true);
    const grass = AC.grassRamp.map(T), alpine = AC.alpineRamp.map(T);
    const lawn = [T(AC.lawn), T(AC.lawnDark)];
    const soil = T(AC.soil), sand = T(AC.sand), pebble = T(AC.pebble), bed = T(AC.lakebed);
    const rock = [T(AC.rockLight), T(AC.rockMid), T(AC.rockDark), T(AC.rockShadow)];
    const snow = [T(AC.snow), T(AC.snowMid), T(AC.snowShade)];
    const water = c.glassMat(AC.water, 44), waterShallow = c.glassMat(AC.waterShallow, 58);
    for (let lz = 0; lz < depth; lz++) {
      for (let lx = 0; lx < width; lx++) {
        const ti = (lx + 1) + (lz + 1) * TW;
        const hf = tf[ti];
        const h = Math.max(1, Math.min(ceiling - 1, Math.round(hf)));
        const col = lx + lz * width;
        tmap[col] = h;
        const wx = lx + ox, wz = lz + oz;
        const gx = tf[ti + 1] - tf[ti - 1], gz = tf[ti + TW] - tf[ti - TW];
        const slope = Math.hypot(gx, gz) * 0.5;
        slopeAt[col] = slope;
        const Mv = fM[col], town = fTown[col], hill = fHill[col];
        const n1 = pnoise(wx, wz, 16, 91, seed), n2 = c.hashAt(wx, wz, 92);
        // Snowfields hold on gentle-to-moderate faces above a wavy snow line; steep couloir walls and
        // crags stay bare granite, and almost everything is white on the highest summits.
        const snowLine = ATOMIC_SNOW + (pnoise(wx, wz, 64, 93, seed) - 0.5) * 22 + (pnoise(wx, wz, 16, 94, seed) - 0.5) * 7;
        const isSnow = h > snowLine && (slope < 1.45 + (h - snowLine) * 0.03 || (h > snowLine + 38 && slope < 2.6));
        const isRock = !isSnow && (slope > (hill > 0.3 ? 1.35 : 1.1) || (h > 66 + n1 * 24 && slope > 0.55) || (Mv > 0.55 && slope > 0.7) || h > snowLine - 4);
        // Smooth meadow tone: broad sunlit/lush patches, gentle mid-scale mottling, faint per-cell grain.
        const tone = pfbm(wx, wz, 64, 2, 88, seed) * 0.6 + n1 * 0.32 + (n2 - 0.5) * 0.14 - (gx + gz) * 0.03;
        let crop = -1;
        if (town < 0.05 && fLake[col] < 0.01 && Mv < 0.05 && h < 58 && h > WATER + 1 && slope < 0.45
          && !(maskAt(wx, wz) & (BIT_BUFFER | BIT_BUILD | BIT_PLAZA)) && !spawnViewZone(wx, wz)
          && world.farmland(wx, wz) > 0.5) {
          const f = world.field(wx + 0.5, wz + 0.5);
          fieldEdge[col] = f.edge;
          rowU[col] = f.u;
          if (f.edge > 1.6) crop = f.crop;
          else crop = 6;
        }
        cropAt[col] = crop;
        for (let y = 0; y <= h; y++) {
          let id: number;
          if (h < WATER) id = y >= h - 1 ? (n2 < 0.3 ? pebble : bed) : rock[1 + (y % 3 === 0 ? 1 : 0)];
          else if (h <= WATER + 1 && y >= h - 2 && town < 0.5) id = sand;
          else if (isSnow && y >= h - Math.max(3, Math.ceil(slope * 1.6))) id = snow[y === h ? (slope > 0.9 ? 1 : n2 < 0.5 ? 0 : 1) : (y >= h - 1 ? 1 : 2)];
          else if (isRock && y >= h - 8) {
            // Weathered granite: broad tonal bands following tilted strata, lit faces lighter.
            const rt = pnoise(wx + y * 0.6, wz - y * 0.4, 16, 95, seed) * 0.62 + c.hashAt(wx * 3 + y, wz, 96) * 0.1
              + (Math.sin((y * 0.85 + pnoise(wx, wz, 64, 97, seed) * 14) * 0.7) > 0.7 ? -0.16 : 0.04) - (gx + gz) * 0.035;
            id = rock[rt > 0.56 ? 0 : rt > 0.42 ? 1 : rt > 0.3 ? 2 : 3];
          } else if (y === h) {
            if (crop >= 0 && crop < 6) id = T(CROP_TOP[crop][mod(rowU[col], 2.4) < 1.2 ? 0 : 1]);
            else if (crop === 6) id = grass[Math.max(0, Math.min(6, Math.floor(tone * 7.6 - 0.8)) - 1)];
            else if (town > 0.5) id = lawn[n2 < 0.3 ? 1 : 0];
            else if (h > 64) id = alpine[Math.max(0, Math.min(4, Math.floor(tone * 5.4 - 0.4 - (h - 64) * 0.02)))];
            else id = grass[Math.max(0, Math.min(6, Math.floor(tone * 7.6 - 0.8)))];
          } else if (y >= h - 2) id = soil;
          else id = rock[y % 4 === 0 ? 2 : 1];
          cells[col + y * layer] = id;
        }
        if (h < WATER) for (let y = h + 1; y <= WATER && y < ceiling; y++) cells[col + y * layer] = WATER - h <= 1 ? waterShallow : water;
      }
    }
  }
  const isWaterCol = (x: number, z: number) => c.terrainAt(x, z) < WATER;

  // -------------------------------------------------------------------------
  // 3. Roads.
  // -------------------------------------------------------------------------
  const asphaltId = { trunk: c.normalMat(AC.asphalt), town: c.normalMat(AC.asphaltTown), lane: c.normalMat(AC.asphaltLane) };
  const pavingId = c.normalMat(AC.paving), pavingAltId = c.normalMat(AC.pavingAlt), kerbId = c.normalMat(AC.kerb);
  const shoulderId = c.normalMat(AC.concrete);
  const medianId = c.normalMat(AC.lawn, true);
  const girderId = c.normalMat(AC.girder), girderShadeId = c.normalMat(AC.concreteShade);
  const limeId = c.normalMat(AC.lime), limeShadeId = c.normalMat(AC.limeShade), limeWarmId = c.normalMat(AC.limeWarm);
  const embankId = c.normalMat(AC.grassMid, true), embankSoilId = c.normalMat(AC.soil, true);
  const liningId = c.normalMat(0xe4e0d4), tunnelLight = c.glowMat(AC.lampGlow, 55);
  const isAsphalt = (id: number) => id === asphaltId.trunk || id === asphaltId.town || id === asphaltId.lane;
  const asphaltFor = (d: AtomicDeck) => d.kind === 'trunk' ? asphaltId.trunk : d.kind === 'lane' ? asphaltId.lane : asphaltId.town;
  const asphaltColor = (d: AtomicDeck) => d.kind === 'trunk' ? AC.asphalt : d.kind === 'lane' ? AC.asphaltLane : AC.asphaltTown;
  const slopeH8 = (h: number) => Math.round(h * 8);
  const deckY = (h: number) => slopeH8(h) >> 3;
  const clearH = (d: AtomicDeck) => (d.kind === 'trunk' ? 7 : 6);
  // Per 3D cell: surface priority (0 none), distinct-deck count and bore flag.
  const surfPri = new Uint8Array(layer * ceiling);
  const deckCnt = new Uint8Array(layer * ceiling);
  const lastDeck = new Int16Array(layer * ceiling).fill(-1);
  const bore = new Uint8Array(layer * ceiling);
  const modes = decks.map(d => d.mode);

  type Surf = 'asphalt' | 'median' | 'sidewalk' | 'plaza' | 'shoulder';
  const surfOf = (d: AtomicDeck, k: number, w: number): Surf => {
    const aw = Math.abs(w);
    if (d.median > 0 && aw <= d.median && !d.jn[k]) return 'median';
    if (aw <= d.road) return 'asphalt';
    if (d.kind === 'trunk') return 'shoulder';
    if (d.innerPlaza && w > 0) return 'plaza';
    return 'sidewalk';
  };
  const PRI: Record<Surf, number> = { asphalt: 5, shoulder: 4, sidewalk: 3, plaza: 3, median: 2 };

  // 3a. Earthworks: cuts and tunnel bores, then embankments with side slopes.
  decks.forEach((d, di) => {
    const mode = modes[di];
    const ch = clearH(d);
    const n = d.pts.length;
    walkDeck(d, d.hw + 0.5, 0.5, ox, X1, oz, Z1, (x, z, k, w, h) => {
      if (!inCrop(x, z)) return;
      const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
      const y = deckY(h);
      const y0 = deckY(d.pts[k].h), y1 = k + 1 < n ? deckY(d.pts[k + 1].h) : y0;
      const yLo = Math.min(y, y0, y1), yHi = Math.max(y, y0, y1);
      for (let yy = Math.max(0, yLo); yy <= Math.min(ceiling - 1, yHi + ch); yy++) bore[lx + lz * width + yy * layer] = 1;
      const t = tmap[lx + lz * width];
      const top = mode[k] === MODE_TUNNEL ? yHi + ch + 1 : Math.min(t, ceiling - 1);
      for (let yy = yLo + 1; yy <= top; yy++) {
        const i = lx + lz * width + yy * layer;
        if (terrainId[cells[i]] || palette[cells[i]].material === 'translucent' && mode[k] !== MODE_ELEV) cells[i] = 0;
      }
    });
  });
  decks.forEach((d, di) => {
    const mode = modes[di];
    walkDeck(d, d.hw + 5, 0.5, ox, X1, oz, Z1, (x, z, k, w, h) => {
      if (!inCrop(x, z)) return;
      const m = mode[k];
      if (m === MODE_TUNNEL || m === MODE_ELEV) return;
      const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
      const col = lx + lz * width;
      const t = tmap[col];
      const y = deckY(h);
      const aw = Math.abs(w);
      // Fill under the deck; beyond it a 1:1 grassy batter down to natural ground.
      const top = aw <= d.hw ? y - 1 : y - Math.ceil(aw - d.hw);
      if (top <= t) return;
      if (aw > d.hw && (maskAt(x, z) & BIT_ROAD)) return;
      for (let yy = Math.max(0, t + 1); yy <= Math.min(top, ceiling - 1); yy++) {
        const i = col + yy * layer;
        if (bore[i] && aw > d.hw) continue;
        if (!cells[i] || palette[cells[i]].material === 'translucent' || terrainId[cells[i]]) cells[i] = yy === top && aw > d.hw ? embankId : embankSoilId;
      }
      if (aw > d.hw) tmap[col] = Math.max(t, top);
    });
  });

  // 3b. 1 m deck surfaces (priority resolves junction overlaps), girders under bridges.
  decks.forEach((d, di) => {
    const mode = modes[di];
    const asp = asphaltFor(d);
    walkDeck(d, d.hw, 0.5, ox, X1, oz, Z1, (x, z, k, w, h) => {
      if (!inCrop(x, z)) return;
      const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
      const y = deckY(h);
      if (y < 0 || y >= ceiling) return;
      const idx = lx + lz * width + y * layer;
      if (lastDeck[idx] !== di) { lastDeck[idx] = di; if (deckCnt[idx] < 255) deckCnt[idx]++; }
      const s = surfOf(d, k, w);
      const pri = PRI[s];
      if (surfPri[idx] >= pri && !(s === 'median' && surfPri[idx] === 2)) return;
      surfPri[idx] = pri;
      const alt = ((lx + ox) + (lz + oz)) & 1;
      // Sidewalks are laid in slabs: alternate tones in 2 m bands along the street.
      const slab = transit && (Math.floor(d.pts[k].s / 2) & 1) === 1;
      cells[idx] = s === 'asphalt' ? asp : s === 'shoulder' ? shoulderId : s === 'median' ? medianId
        : s === 'plaza' ? (alt ? pavingId : pavingAltId) : slab ? pavingAltId : pavingId;
      const m = mode[k];
      if (m === MODE_ELEV || (m !== MODE_TUNNEL && tmap[lx + lz * width] < y - 1)) {
        // Girder under bridge decks (piers and arches are added per span below).
        for (let q = 1; q <= 2; q++) {
          const gi = idx - q * layer;
          if (y - q < 0 || surfPri[gi]) break;
          if (!cells[gi] || terrainId[cells[gi]] || palette[cells[gi]].material === 'translucent') cells[gi] = q === 1 ? girderId : girderShadeId;
        }
      }
    });
  });
  // Junction boxes: cells shared by two or more decks at the same level.
  const isJunctionCell = (x: number, y: number, z: number) => {
    const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
    if (lx < 0 || lz < 0 || lx >= width || lz >= depth || y < 0 || y >= ceiling) return false;
    return deckCnt[lx + lz * width + y * layer] >= 2;
  };

  // 3c. Arched bridge spans and piers under elevated runs.
  decks.forEach((d, di) => {
    const mode = modes[di];
    const n = d.pts.length;
    let k = 0;
    while (k < n) {
      if (mode[k] !== MODE_ELEV) { k++; continue; }
      let e = k;
      while (e + 1 < n && mode[e + 1] === MODE_ELEV) e++;
      const a = Math.max(0, k - 3), b = Math.min(n - 1, e + 3);
      const L = d.pts[b].s - d.pts[a].s;
      if (!near((d.pts[a].x + d.pts[b].x) / 2, (d.pts[a].z + d.pts[b].z) / 2, L / 2 + d.hw + 4)) { k = e + 1; continue; }
      // Spans of ~22-30 m between piers; arch rise limited by clearance underneath.
      const spans = Math.max(1, Math.round(L / 26));
      const spanLen = L / spans;
      for (let q = a; q <= b; q++) {
        const p = d.pts[q];
        const sRel = p.s - d.pts[a].s;
        const u = mod(sRel, spanLen) / spanLen;
        const y = deckY(p.h);
        const pierHere = Math.abs(u - 0.5) > 0.5 - 1.6 / spanLen && sRel > 0.8 && sRel < L - 0.8;
        // Clearance under the deck at this sample (lowest ground across the width).
        let gLo = Infinity;
        for (const w of [-d.hw + 1, 0, d.hw - 1]) gLo = Math.min(gLo, c.terrainAt(p.x - p.tz * w, p.z + p.tx * w));
        const clearance = y - 1 - Math.max(gLo, WATER);
        const rise = clamp(clearance - 3.5, 0, Math.min(7, spanLen * 0.24));
        // Elliptical arch: thin at the crown, deepening to the springings over each pier.
        const soffit = y - 2 - Math.round(rise * (1 - Math.sqrt(Math.max(0, 1 - (2 * u - 1) ** 2))));
        for (let w = -d.hw + 0.25; w <= d.hw - 0.25; w += 0.5) {
          const x = p.x - p.tz * w, z = p.z + p.tx * w;
          if (!inCrop(x, z)) continue;
          if (maskAt(x, z) & BIT_UNDER) continue;
          // Spandrel: solid masonry from the arch soffit up to the girder.
          for (let yy = soffit; yy <= y - 3; yy++) {
            const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz, i = lx + lz * width + yy * layer;
            if (yy < 0 || surfPri[i]) continue;
            if (!cells[i] || terrainId[cells[i]] || palette[cells[i]].material === 'translucent') cells[i] = Math.abs(Math.abs(w) - d.hw) < 0.8 ? limeShadeId : limeId;
          }
          if (pierHere) {
            const ground = Math.max(0, c.terrainAt(x, z) - (isWaterCol(x, z) ? 0 : 1));
            if ((maskAt(x, z) & BIT_ROAD) && !isWaterCol(x, z) && deckCntAt(x, z, ground) > 0) continue;
            for (let yy = ground; yy <= y - 2; yy++) {
              const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz, i = lx + lz * width + yy * layer;
              if (surfPri[i]) continue;
              if (!cells[i] || terrainId[cells[i]] || palette[cells[i]].material === 'translucent') cells[i] = yy < WATER + 1 ? limeShadeId : limeWarmId;
            }
          }
        }
      }
      k = e + 1;
    }
  });
  function deckCntAt(x: number, z: number, y: number) {
    const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
    let cnt = 0;
    for (let yy = Math.max(0, y - 2); yy <= Math.min(ceiling - 1, y + 3); yy++) cnt += deckCnt[lx + lz * width + yy * layer];
    return cnt;
  }

  // 3d. Tunnel linings, lights and Stalinist portals; retaining walls in cuts.
  decks.forEach((d, di) => {
    const mode = modes[di];
    const n = d.pts.length;
    const ch = clearH(d);
    for (let k = 0; k < n; k++) {
      const p = d.pts[k];
      if (!near(p.x, p.z, d.hw + 6)) continue;
      const y = deckY(p.h);
      const rx = -p.tz, rz = p.tx;
      if (mode[k] === MODE_TUNNEL) {
        // Vaulted lining: walls beyond the deck, a segmental vault above.
        for (let w = -(d.hw + 1); w <= d.hw + 1; w += 0.5) {
          const x = p.x + rx * w, z = p.z + rz * w;
          if (!inCrop(x, z)) continue;
          const aw = Math.abs(w);
          const vault = y + ch + 1 - Math.round(Math.max(0, aw - d.hw * 0.55) * 0.45);
          if (aw > d.hw) for (let yy = y; yy <= vault; yy++) c.putSoft(x, yy, z, liningId);
          c.putSoft(x, vault, z, liningId);
          c.putSoft(x, vault + 1, z, liningId);
          if (aw < 0.5 && mod(p.s, 8) < 1.2) c.put(x, vault - 1 < y + 2 ? vault : vault, z, tunnelLight);
        }
      } else if (mode[k] === MODE_CUT || mode[k] === 0) {
        // Dressed-stone retaining walls where the ground rises above the deck edge.
        for (const sg of [-1, 1]) {
          for (let w = d.hw + 0.25; w <= d.hw + 1.25; w += 0.5) {
            const x = p.x + rx * w * sg, z = p.z + rz * w * sg;
            if (!inCrop(x, z) || (maskAt(x, z) & BIT_ROAD)) continue;
            const t = c.terrainAt(x, z);
            if (t <= y) continue;
            for (let yy = y; yy <= t; yy++) {
              const i = (Math.floor(x) - ox) + (Math.floor(z) - oz) * width + yy * layer;
              if (terrainId[cells[i]] || !cells[i]) cells[i] = (yy + Math.floor(p.s / 2)) % 3 === 0 ? limeShadeId : limeWarmId;
            }
          }
        }
      }
      // Portal at each tunnel mouth.
      const prev = k > 0 ? mode[k - 1] : mode[k];
      if (mode[k] === MODE_TUNNEL && prev !== MODE_TUNNEL || mode[k] !== MODE_TUNNEL && prev === MODE_TUNNEL) {
        const out = mode[k] === MODE_TUNNEL ? -1 : 1;
        drawPortal(d, k, out, y, ch);
      }
    }
  });
  function drawPortal(d: AtomicDeck, k: number, out: number, y: number, ch: number) {
    const p = d.pts[k];
    const rx = -p.tz, rz = p.tx;
    const fw = d.hw + 3;
    const crown = y + ch + 4;
    const stone = limeId, dark = limeShadeId;
    for (let dep = 0; dep < 2; dep++) {
      const sx = p.x + p.tx * out * dep, sz = p.z + p.tz * out * dep;
      for (let w = -fw; w <= fw; w += 0.5) {
        const x = sx + rx * w, z = sz + rz * w;
        if (!inCrop(x, z)) continue;
        const aw = Math.abs(w);
        const archTop = y + ch - 1 + Math.sqrt(Math.max(0, 1 - (aw / (d.hw + 0.5)) ** 2)) * 2.2;
        for (let yy = y; yy <= crown + (aw < 3 ? 1 : 0); yy++) {
          const opening = aw <= d.hw + 0.5 && yy <= archTop;
          if (opening) continue;
          const id = yy === crown || yy === crown - 1 && dep === 1 ? dark : aw > fw - 1.2 ? dark : stone;
          c.put(x, yy, z, id);
        }
      }
      if (dep === 0 && includeDetails) {
        // Red five-pointed star medallion with a gilded rim over the keystone.
        const cx = sx - p.tx * out * 0.07, cz = sz - p.tz * out * 0.07, cy = crown - 1.6;
        const starVal = P(AC.crimson), rimVal = P(AC.gold, 'metal', 90);
        for (let a = 0; a < 360; a += 2) {
          const ang = a * Math.PI / 180;
          const t = mod(ang - Math.PI / 2, 2 * Math.PI / 5) / (2 * Math.PI / 5);
          const starR = lerp(0.45, 1.1, Math.abs(t * 2 - 1));
          for (let r = 0; r <= starR; r += M * 0.8) c.micro(cx + rx * Math.cos(ang) * r, cy + Math.sin(ang) * r, cz + rz * Math.cos(ang) * r, starVal);
          c.micro(cx + rx * Math.cos(ang) * 1.35, cy + Math.sin(ang) * 1.35, cz + rz * Math.cos(ang) * 1.35, rimVal);
        }
      }
    }
  }

  // 3e. Micro surfaces: 1/8 m sloped decks, kerbs, medians, markings and crosswalks.
  const vals = {
    white: P(AC.paint), yellow: P(AC.paintYellow), kerb: P(AC.kerb), kerbTop: P(AC.limeBright),
    paving: P(AC.paving), concrete: P(AC.concrete), concreteShade: P(AC.concreteShade), girder: P(AC.girder),
    median: P(AC.lawn), lime: P(AC.lime), limeShade: P(AC.limeShade), rail: P(AC.steel), railLight: P(AC.steelLight),
    iron: P(0x34383c), ironRim: P(0x52575c), grate: P(0x26292c),
  };
  const paintedCells = new Set<number>();
  const bands: Record<string, { w: number; dash: boolean; val: number }[]> = {
    trunk: [{ w: 0.18, dash: false, val: vals.yellow }, { w: 2.75, dash: true, val: vals.white }, { w: 5.2, dash: false, val: vals.white }],
    ring: [{ w: 0.18, dash: false, val: vals.yellow }, { w: 3, dash: true, val: vals.white }],
    avenue: [{ w: 4, dash: true, val: vals.white }],
    street: [{ w: 0, dash: true, val: vals.white }],
    plaza: [{ w: 0, dash: true, val: vals.white }],
    lane: [],
  };
  decks.forEach((d, di) => {
    const mode = modes[di];
    const pts = d.pts;
    const n = pts.length;
    const roadVal = P(asphaltColor(d));
    const myBands = bands[d.kind];
    // Crosswalk zones: just outside each junction box on town streets.
    const zebra = new Uint8Array(n);
    if (d.kind !== 'trunk' && d.kind !== 'lane') {
      for (let k = 1; k < n; k++) {
        if (d.jn[k - 1] && !d.jn[k]) for (let q = k + 1; q < Math.min(n, k + 5); q++) zebra[q] = 1;
        if (!d.jn[k - 1] && d.jn[k]) for (let q = Math.max(0, k - 5); q < k - 1; q++) zebra[q] = 1;
      }
    }
    const segs = d.closed ? n : n - 1;
    for (let k = 0; k < segs; k++) {
      const p = pts[k], q = pts[(k + 1) % n];
      if (!near((p.x + q.x) * 0.5, (p.z + q.z) * 0.5, d.hw + 2)) continue;
      if (mode[k] === MODE_TUNNEL && d.kind !== 'trunk') continue;
      const h8a = slopeH8(p.h), h8b = slopeH8(q.h);
      const hasSlope = (h8a & 7) !== 0 || (h8b & 7) !== 0 || h8a !== h8b;
      const dx = q.x - p.x, dz = q.z - p.z;
      const len2 = dx * dx + dz * dz || 1, len = Math.sqrt(len2);
      const rx = -dz / len, rz = dx / len;
      const dh = q.h - p.h;
      const elev = mode[k] === MODE_ELEV;
      const ix0 = Math.max(0, Math.floor((Math.min(p.x, q.x) - d.hw - 0.5 - ox) * 8));
      const ix1 = Math.min(mw - 1, Math.ceil((Math.max(p.x, q.x) + d.hw + 0.5 - ox) * 8));
      const iz0 = Math.max(0, Math.floor((Math.min(p.z, q.z) - d.hw - 0.5 - oz) * 8));
      const iz1 = Math.min(md - 1, Math.ceil((Math.max(p.z, q.z) + d.hw + 0.5 - oz) * 8));
      for (let iz = iz0; iz <= iz1; iz++) {
        const wz = oz + (iz + 0.5) * M, rz0 = wz - p.z;
        for (let ix = ix0; ix <= ix1; ix++) {
          const wx = ox + (ix + 0.5) * M, rx0 = wx - p.x;
          const t = (rx0 * dx + rz0 * dz) / len2;
          if (t < 0 || t >= 1) continue;
          const w = rx0 * rx + rz0 * rz;
          const aw = Math.abs(w);
          if (aw > d.hw) continue;
          const kk = t < 0.5 ? k : (k + 1) % n;
          const s = lerp(p.s, q.s, t);
          const h8 = hasSlope ? slopeH8(p.h + dh * t) : h8a;
          const sub = h8 & 7;
          const yCell = h8 >> 3;
          const iyTop = h8 + 7;
          const junction = d.jn[kk] || isJunctionCell(wx, yCell, wz);
          const surf = surfOf(d, kk, w);
          // Another deck's asphalt owns this cell at the junction.
          const cellIdx = (ix >> 3) + (iz >> 3) * width + yCell * layer;
          const ownsCell = yCell >= 0 && yCell < ceiling && surfPri[cellIdx] <= PRI[surf];
          if (!ownsCell && junction) continue;
          let paint = 0;
          if (!junction && surf === 'asphalt') {
            if (zebra[kk] && mod(w + 0.3, 1.2) < 0.6 && aw < d.road - 0.4) paint = vals.white;
            else if (!zebra[kk]) {
              for (const band of myBands) {
                // Dashes: 8 m painted, 4 m gap.
                if (band.dash && Math.floor(s / 4) % 3 === 2) continue;
                if (Math.abs(aw - band.w) < 0.075) { paint = band.val; break; }
              }
              if (transit && !paint && d.kind !== 'lane' && d.kind !== 'trunk') {
                // Cast-iron manhole covers in alternate lanes and gully grates along the kerbs.
                const mi = Math.floor(s / 37), ms = (mi + 0.5) * 37 - s, mw = w - ((mi & 1) ? 1 : -1) * d.road * 0.5;
                const mr = Math.hypot(ms, mw);
                if (mr < 0.42) paint = mr > 0.3 ? vals.ironRim : (Math.floor((ms + 1) * 8) + Math.floor((mw + 1) * 8)) & 1 ? vals.iron : vals.ironRim;
                else if (aw > d.road - 0.4 && aw < d.road - 0.05 && Math.abs(mod(s + 6, 25) - 12.5) < 0.4) {
                  paint = Math.floor(mod(s + 6, 25) * 8) & 1 ? vals.grate : vals.ironRim;
                }
              }
            }
          }
          let val = paint || (surf === 'asphalt' ? roadVal : surf === 'shoulder' ? vals.concrete : surf === 'median' ? vals.median : vals.paving);
          // Kerbs: a raised 1/8 m concrete line at the carriageway edge (and median edge).
          const kerbEdge = !junction && d.kind !== 'trunk' && d.kind !== 'lane'
            && (Math.abs(aw - d.road) < 0.07 || (d.median > 0 && Math.abs(aw - d.median) < 0.07));
          const fascia = elev && aw > d.hw - 0.3 && !junction;
          if (sub === 0 && !paint && !kerbEdge && !fascia) continue;
          if (sub === 0 && paint && ownsCell) {
            const key = cellIdx;
            if (isAsphalt(cells[key])) paintedCells.add(key);
            c.microRaw(ix, iyTop, iz, val);
            continue;
          }
          if (sub !== 0) {
            c.microRaw(ix, iyTop, iz, val);
            // Close step faces and the deck edge so slopes never show daylight.
            const prevH8 = slopeH8(p.h + dh * Math.max(0, t - 0.06));
            const nextH8 = slopeH8(p.h + dh * Math.min(1, t + 0.06));
            const lowN = Math.min(prevH8, nextH8);
            const fillTo = aw > d.hw - 0.3 ? (yCell << 3) + 8 : Math.min(iyTop - 1, lowN + 7);
            for (let yy = (yCell << 3) + 8; yy < iyTop; yy++) if (yy >= fillTo || aw > d.hw - 0.3) c.microRaw(ix, yy, iz, aw > d.hw - 0.3 ? vals.concreteShade : val);
          }
          if (kerbEdge) c.microRaw(ix, iyTop + 1, iz, vals.kerb);
          if (fascia && sub === 0) c.microRaw(ix, iyTop + 1, iz, vals.lime);
        }
      }
    }
  });

  // 3f. Bridge balustrades and lamp standards on elevated runs.
  decks.forEach((d, di) => {
    const mode = modes[di];
    const pts = d.pts;
    for (let k = 0; k + 1 < pts.length; k++) {
      if (mode[k] !== MODE_ELEV || d.jn[k]) continue;
      const p = pts[k], q = pts[k + 1];
      if (!near(p.x, p.z, d.hw + 2)) continue;
      for (let st = 0; st < 8; st++) {
        const t = (st + 0.5) / 8;
        const h = lerp(p.h, q.h, t);
        const h8 = slopeH8(h);
        const ySurf = (h8 >> 3) + 1 + (h8 & 7) * M;
        const s = lerp(p.s, q.s, t);
        const cx = lerp(p.x, q.x, t), cz = lerp(p.z, q.z, t);
        const rx = -lerp(p.tz, q.tz, t), rz = lerp(p.tx, q.tx, t);
        for (const sg of [-1, 1]) {
          const bx = cx + rx * sg * (d.hw - 0.2), bz = cz + rz * sg * (d.hw - 0.2);
          if (!inCrop(bx, bz)) continue;
          const post = mod(s, 1.5) < 0.3;
          c.micro(bx, ySurf, bz, vals.lime);
          c.micro(bx, ySurf + M, bz, vals.lime);
          for (let ly = 2; ly < 7; ly++) if (post || ly === 2 && mod(s, 0.5) < 0.2 || mod(s, 0.375) < 0.13) c.micro(bx, ySurf + ly * M, bz, post ? vals.lime : vals.limeShade);
          c.micro(bx, ySurf + 7 * M, bz, vals.lime);
          c.micro(bx - rx * sg * M, ySurf + 7 * M, bz - rz * sg * M, vals.lime);
        }
      }
    }
  });

  // -------------------------------------------------------------------------
  // 4. Architecture.
  // -------------------------------------------------------------------------
  for (const p of plazas) drawPlaza(c, p, world);
  for (const pk of parks) drawPark(c, pk, transit);
  for (const b of buildings) if (near((b.minX + b.maxX) / 2, (b.minZ + b.maxZ) / 2, (b.maxX - b.minX) / 2 + 4, (b.maxZ - b.minZ) / 2 + 4)) drawBuilding(c, b, transit);
  for (const l of landmarks) if (near(l.x, l.z, l.r * 2.2 + 12)) drawLandmark(c, l, world);
  const isRoadMask = (x: number, z: number) => (maskAt(x, z) & (BIT_ROAD | BIT_BUFFER)) !== 0;
  for (const pl of plan.plans) if (pl.node.lake) drawLakesideFeatures(c, pl.node, world, isRoadMask);

  // -------------------------------------------------------------------------
  // 5. Vegetation.
  // -------------------------------------------------------------------------
  const veg = makeVegetation(c);
  const occupiedCol = (x: number, z: number, top: number) => {
    // A column is plantable when its ground is the topmost natural cell.
    const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
    if (lx < 0 || lz < 0 || lx >= width || lz >= depth) return true;
    const above = cells[lx + lz * width + (top + 1) * layer];
    return !!above || !terrainId[cells[lx + lz * width + top * layer]];
  };
  // Street trees along town roads (lawn verges).
  for (const d of decks) {
    if (d.kind === 'trunk' || d.kind === 'plaza') continue;
    const spacing = d.kind === 'lane' ? 11 : 9;
    const style = (d.nodeKey ? d.nodeKey.length : 0) + (d.kind === 'avenue' ? 1 : 0);
    for (let k = 0; k < d.pts.length; k += 1) {
      const p = d.pts[k];
      if (mod(p.s, spacing) >= 1 || d.jn[k]) continue;
      for (const sg of [-1, 1]) {
        if (d.innerPlaza && sg > 0) continue;
        const off = d.hw + 2.2;
        const x = p.x - p.tz * off * sg, z = p.z + p.tx * off * sg;
        if (!near(x, z, 6)) continue;
        const m = maskAt(x, z);
        if (m & (BIT_ROAD | BIT_BUILD | BIT_PLAZA | BIT_RAIL)) continue;
        const t = c.terrainAt(x, z);
        if (t < WATER + 1 || Math.abs(t - p.h) > 1.5) continue;
        if (occupiedCol(x, z, t)) continue;
        const kind = d.kind === 'avenue' ? (style % 2 ? 'cypress' : 'linden') : d.kind === 'lane' ? 'apple' : style % 3 === 0 ? 'birch' : style % 3 === 1 ? 'linden' : 'cypress';
        veg.tree(Math.floor(x) + 0.5, t + 1, Math.floor(z) + 0.5, kind, 1, c.hashAt(x, z, 301));
      }
    }
    // Median cypresses / clipped shrubs on avenues.
    if (d.median > 0) {
      for (let k = 0; k < d.pts.length; k++) {
        const p = d.pts[k];
        if (d.jn[k] || mod(p.s, 22) >= 1 || mod(p.s, 44) < 2) continue;
        if (!near(p.x, p.z, 4)) continue;
        veg.tree(Math.floor(p.x) + 0.5, Math.round(p.h) + 1, Math.floor(p.z) + 0.5, 'cypress', 0.8, c.hashAt(p.x, p.z, 302));
      }
    }
  }
  const baleA = P(0xd9c47e), baleB = P(0xc2ab62), baleEnd = P(0xe6d494);
  /** A round hay bale lying on its side (1.5 m across, 1.25 m long). */
  const hayBale = (x: number, y: number, z: number, ang: number) => {
    const ax = Math.cos(ang), az = Math.sin(ang);
    for (let a = -0.625; a <= 0.625; a += M) for (let r = 0.75; r >= (Math.abs(a) > 0.5 ? 0 : 0.5); r -= M * 0.8) for (let t = 0; t < Math.PI * 2; t += 0.18) {
      const px = x + ax * a - az * Math.cos(t) * r, pz = z + az * a + ax * Math.cos(t) * r, py = y + 0.75 + Math.sin(t) * r;
      const end = Math.abs(a) > 0.5;
      c.microIfEmpty(px, py, pz, end ? baleEnd : (Math.floor(t * 3) & 1) ? baleA : baleB);
    }
  };
  // Natural & ornamental trees on a jittered lattice (world-addressed, crop + reach).
  // The lattice period must divide both world sizes so the wrapped seam lines up.
  const TG = 8;
  for (let gz = Math.floor((oz - 8) / TG); gz <= Math.ceil((Z1 + 8) / TG); gz++) {
    for (let gx = Math.floor((ox - 8) / TG); gx <= Math.ceil((X1 + 8) / TG); gx++) {
      const cx0 = gx * TG, cz0 = gz * TG;
      const hh = c.hashAt(cx0, cz0, 311);
      const x = Math.floor(cx0 + 1 + c.hashAt(cx0, cz0, 312) * (TG - 2)) + 0.5;
      const z = Math.floor(cz0 + 1 + c.hashAt(cx0, cz0, 313) * (TG - 2)) + 0.5;
      if (!near(x, z, 6)) continue;
      const m = maskAt(x, z);
      if (m & (BIT_ROAD | BIT_BUFFER | BIT_BUILD | BIT_PLAZA | BIT_RAIL)) continue;
      const g = world.sampleGround(x, z);
      const t = Math.round(g.h);
      if (t <= WATER + (g.lake > 0.02 ? 1 : 0)) continue;
      const treeLine = ATOMIC_SNOW - 22 + (pnoise(x, z, 64, 323, seed) - 0.5) * 16;
      if (t > treeLine) continue;
      const lx = Math.floor(x) - ox, lz = Math.floor(z) - oz;
      const slope = lx >= 0 && lz >= 0 && lx < width && lz < depth ? slopeAt[lx + lz * width]
        : Math.hypot(world.terrain(x + 1, z) - world.terrain(x - 1, z), world.terrain(x, z + 1) - world.terrain(x, z - 1)) * 0.5;
      if (slope > 1.05) continue;
      const forest = pnoise(x, z, 128, 321, seed) * 0.7 + pnoise(x, z, 32, 322, seed) * 0.3;
      let dens: number;
      let kind: TreeKind;
      const r2 = c.hashAt(cx0, cz0, 314);
      if (g.town > 0.5) {
        dens = 0.26;
        kind = r2 < 0.35 ? 'linden' : r2 < 0.6 ? 'birch' : r2 < 0.85 ? 'cypress' : 'apple';
      } else if (t > 46 || g.M > 0.35) {
        // Montane belt: dense spruce forest on the lower flanks, thinning towards the tree line.
        dens = forest > 0.42 ? 0.9 : 0.35;
        kind = r2 < 0.86 ? 'spruce' : 'birch';
        dens *= 1 - smooth((t - (treeLine - 18)) / 18) * 0.8;
      } else {
        dens = forest > 0.58 ? 0.92 : forest > 0.5 ? 0.45 : 0.06;
        kind = forest > 0.58 ? (r2 < 0.42 ? 'spruce' : r2 < 0.78 ? 'birch' : 'oak') : (r2 < 0.5 ? 'birch' : r2 < 0.72 ? 'oak' : r2 < 0.86 ? 'apple' : 'cypress');
        if (g.lake > 0.01 && t < WATER + 3) { kind = 'willow'; dens = 0.25; }
      }
      if (g.hill > 0.4) dens *= 0.15;
      const view = spawnViewZone(x, z);
      if (view === 1) dens = 0;
      else if (view === 2) { dens = 0.75; kind = r2 < 0.75 ? 'birch' : 'apple'; }
      if (g.town < 0.05 && world.farmland(x, z) > 0.5 && t < 58 && g.M < 0.05) {
        // Collective-farm patchwork: shelterbelts of poplar-like cypress and birch line the
        // parcel borders; the open fields themselves stay treeless.
        const f = world.field(x, z);
        if (f.edge > 4) {
          dens = 0;
          // Round hay bales left on mown meadows.
          if (f.crop === 4 && f.edge > 6 && hh < 0.4 && c.includeDetails) {
            const lx2 = Math.floor(x) - ox, lz2 = Math.floor(z) - oz;
            const ty = lx2 >= 0 && lz2 >= 0 && lx2 < width && lz2 < depth ? tmap[lx2 + lz2 * width] : t;
            hayBale(x, ty + 1, z, c.hashAt(cx0, cz0, 317) * Math.PI);
          }
        } else { dens = 0.8; kind = (f.id & 3) === 0 ? 'birch' : (f.id & 3) === 1 ? 'linden' : 'cypress'; }
      }
      if (hh > dens) continue;
      if (lx >= 0 && lz >= 0 && lx < width && lz < depth && occupiedCol(x, z, tmap[lx + lz * width])) continue;
      const size = 0.8 + c.hashAt(cx0, cz0, 315) * 0.55;
      veg.tree(x, (lx >= 0 && lz >= 0 && lx < width && lz < depth ? tmap[lx + lz * width] : t) + 1, z, kind, size, c.hashAt(cx0, cz0, 316));
    }
  }
  // Wildflowers, grass tufts and boulders (inside the crop only; they never overhang).
  if (includeDetails) {
    const flowerCols = [AC.poppy, AC.poppy, AC.daisy, AC.buttercup, AC.cornflower, AC.clover, AC.poppy];
    const wheatA = P(0xe3c76c), wheatB = P(0xcfa94e), wheatStem = P(0xb99a45);
    const sunStem = P(0x4f7f2c), sunLeaf = P(0x5f9236), sunPetal = P(0xf2c42c), sunCore = P(0x5a3a1c);
    const rowLeaf = P(0x5a9636), rowLeafDark = P(0x447a2a), hay = P(0xd8c27a), hayDark = P(0xb9a35e);
    const flaxStem = P(0x6f9a48), flaxBloom = P(0x8ea4e2), flaxPale = P(0xb3c3ef);
    const furrow = P(0x86664a), furrowDark = P(0x5e442e);
    /** Micro crop detail on one field column (rows follow the parcel's row coordinate). */
    const drawCrop = (lx: number, lz: number, t: number, crop: number, u: number) => {
      const iy = (t + 1) * 8, wx = lx + ox, wz = lz + oz;
      const row = mod(u, 2.4);
      for (let q = 0; q < 8; q++) {
        const fx = (q * 5 + (lz & 3)) & 7, fz = (q * 3 + (lx & 3) + 1) & 7;
        const ix = lx * 8 + fx, iz = lz * 8 + fz;
        const h = c.hashAt(wx * 8 + fx, wz * 8 + fz, 355);
        if (crop === 0) {
          // Wheat: dense 3-4 voxel stalks with paler ears.
          const n = 3 + (h < 0.4 ? 1 : 0);
          for (let k = 0; k < n - 1; k++) c.microRaw(ix, iy + k, iz, wheatStem);
          c.microRaw(ix, iy + n - 1, iz, h < 0.5 ? wheatA : wheatB);
        } else if (crop === 1) {
          if (row > 1.0 || q > 1) continue;
          // Sunflowers: tall stalk, a leaf, a 2x2 head facing the morning sun with a dark core.
          if (h > 0.85) continue;
          for (let k = 0; k < 10; k++) c.microRaw(ix, iy + k, iz, sunStem);
          c.microRaw(ix + 1 < lx * 8 + 8 ? ix + 1 : ix - 1, iy + 5, iz, sunLeaf);
          for (let a = 0; a < 2; a++) for (let b = 0; b < 2; b++) c.microRaw(Math.max(lx * 8, ix - 1 + a), iy + 10 + b, iz, a === 1 && b === 0 ? sunCore : sunPetal);
        } else if (crop === 2) {
          if (row > 1.1) continue;
          c.microRaw(ix, iy, iz, h < 0.5 ? rowLeafDark : rowLeaf);
          if (h < 0.6) c.microRaw(ix, iy + 1, iz, rowLeaf);
        } else if (crop === 3) {
          // Ploughed furrows.
          if (mod(u + fx * 0.02, 1.2) < 0.45) c.microRaw(ix, iy, iz, h < 0.5 ? furrow : furrowDark);
        } else if (crop === 4) {
          // Mown hay meadow: windrows of cut grass.
          if (row > 0.5 || q > 4) continue;
          c.microRaw(ix, iy, iz, h < 0.5 ? hayDark : hay);
        } else if (crop === 5) {
          if (h > 0.8) continue;
          c.microRaw(ix, iy, iz, flaxStem);
          c.microRaw(ix, iy + 1, iz, flaxStem);
          c.microRaw(ix, iy + 2, iz, h < 0.45 ? flaxBloom : flaxPale);
        }
      }
    };
    const poppyCols = [AC.poppy, AC.poppy, AC.poppy, 0xe8452c, AC.poppy, AC.daisy, 0xf28a2e];
    const stem = P(0x4f8a33), stemDark = P(0x3d7028), tuft = P(AC.grassSun), tuftDark = P(AC.grassLush);
    for (let lz = 0; lz < depth; lz++) {
      for (let lx = 0; lx < width; lx++) {
        const col = lx + lz * width;
        const t = tmap[col];
        const top = cells[col + t * layer];
        if (!terrainId[top] || cells[col + (t + 1) * layer]) continue;
        const color = palette[top].color;
        const isGrass = GRASS_COLORS.has(color);
        const wx = lx + ox, wz = lz + oz;
        const m = maskAt(wx, wz);
        if (m & (BIT_ROAD | BIT_BUILD | BIT_PLAZA)) continue;
        const crop = cropAt[col];
        if (crop >= 0 && crop < 6) { drawCrop(lx, lz, t, crop, rowU[col]); continue; }
        if (!isGrass) {
          if ((color === AC.rockMid || color === AC.rockLight) && c.hashAt(wx, wz, 341) < 0.02) veg.boulder(wx + 0.5, t + 1, wz + 0.5, c.hashAt(wx, wz, 342));
          continue;
        }
        const town = fTown[col] > 0.5;
        const meadow = Math.max(pnoise(wx, wz, 64, 343, seed), spawnViewZone(wx, wz) ? 0.62 : 0);
        const fDens = town ? 0.04 : meadow > 0.55 ? 0.45 : meadow > 0.45 ? 0.18 : 0.05;
        const nFlowers = fDens > 0.3 ? 3 : 1;
        for (let f = 0; f < nFlowers; f++) {
          if (c.hashAt(wx, wz, 350 + f) > fDens) continue;
          const fx = Math.floor(c.hashAt(wx, wz, 360 + f) * 8), fz = Math.floor(c.hashAt(wx, wz, 370 + f) * 8);
          const ix = lx * 8 + fx, iz = lz * 8 + fz, iy = (t + 1) * 8;
          const hgt = 1 + Math.floor(c.hashAt(wx, wz, 380 + f) * 3);
          for (let q = 0; q < hgt; q++) c.microRaw(ix, iy + q, iz, q & 1 ? stemDark : stem);
          const poppies = meadow > 0.6 && pnoise(wx, wz, 32, 344, seed) > 0.42;
          const cols = poppies ? poppyCols : flowerCols;
          const fc = P(cols[Math.floor(c.hashAt(wx, wz, 390 + f) * cols.length) % cols.length]);
          c.microRaw(ix, iy + hgt, iz, fc);
          if (c.hashAt(wx, wz, 395 + f) < 0.5 && fx < 7) c.microRaw(ix + 1, iy + hgt, iz, fc);
        }
        const tDens = town ? 0.25 : 0.55;
        if (c.hashAt(wx, wz, 345) < tDens) {
          const fx = Math.floor(c.hashAt(wx, wz, 346) * 7), fz = Math.floor(c.hashAt(wx, wz, 347) * 7);
          const ix = lx * 8 + fx, iz = lz * 8 + fz, iy = (t + 1) * 8;
          c.microRaw(ix, iy, iz, tuftDark);
          c.microRaw(ix + 1, iy, iz, tuft);
          c.microRaw(ix, iy + 1, iz, tuft);
        }
        if (!town && fM[col] > 0.1 && c.hashAt(wx, wz, 348) < 0.006) veg.boulder(wx + 0.5, t + 1, wz + 0.5, c.hashAt(wx, wz, 349));
      }
    }
  }

  // -------------------------------------------------------------------------
  // 6. Street furniture: retro lamps and red banner avenues.
  // -------------------------------------------------------------------------
  const lampPost = P(0x3d4a44), lampPostLight = P(0x56655d), globe = P(AC.lampGlow, 'emissive', 62), gilt = P(AC.gold, 'metal', 90);
  const drawLamp = (x: number, y: number, z: number, ax: number, az: number, double: boolean) => {
    if (!includeDetails || !near(x, z, 2)) return;
    // Fluted base, slim post, scrolled crossarm, two opal globes.
    for (let q = 0; q < 4; q++) c.microBox(x - 0.25, y + q * M, z - 0.25, x + 0.25, y + (q + 1) * M, z + 0.25, lampPost);
    c.microBox(x - 0.125, y + 0.5, z - 0.125, x + 0.125, y + 5.5, z + 0.125, lampPost);
    for (let q = 0; q < 4; q++) c.micro(x, y + 1.5 + q * 1.0, z, lampPostLight);
    const top = y + 5.5;
    const arms = double ? [-1, 1] : [1];
    for (const sg of arms) {
      for (let q = 0; q <= 8; q++) {
        const u = q / 8;
        c.micro(x + ax * sg * u * 0.9, top + Math.sin(u * Math.PI) * 0.25, z + az * sg * u * 0.9, lampPost);
      }
      const gx = x + ax * sg * 0.9, gz = z + az * sg * 0.9;
      c.microBox(gx - 0.25, top - 0.5, gz - 0.25, gx + 0.25, top, gz + 0.25, globe);
      c.micro(gx, top - 0.625, gz, lampPost);
    }
    c.micro(x, top + M, z, gilt);
    c.micro(x, top + 2 * M, z, gilt);
  };
  const bannerRed = P(AC.crimson), bannerDark = P(AC.crimsonDark), bannerGold = P(AC.gold, 'metal', 90), poleVal = P(0xd8dde2, 'metal', 70);
  const drawBanner = (x: number, y: number, z: number, nx: number, nz: number, salt: number) => {
    if (!includeDetails || !near(x, z, 2)) return;
    const hgt = 9;
    c.microBox(x - M, y, z - M, x + M, y + hgt, z + M, poleVal);
    c.micro(x, y + hgt, z, bannerGold);
    c.micro(x, y + hgt + M, z, bannerGold);
    // Crossbar and a vertical banner hanging along the road normal, with a gold emblem.
    for (let u = -0.6; u <= 0.6; u += M) c.micro(x + nx * u, y + hgt - 0.5, z + nz * u, poleVal);
    for (let v = 0; v < 3.6; v += M) {
      for (let u = -0.5; u <= 0.5; u += M) {
        const tail = v > 3.0 && Math.abs(u) < (v - 3.0) * 0.9;
        if (tail) continue;
        const emblem = Math.abs(v - 1.0) < 0.3 && Math.abs(u) < 0.25 && (salt & 1);
        c.micro(x + nx * u + 0.13 * -nz, y + hgt - 0.625 - v, z + nz * u + 0.13 * nx, emblem ? bannerGold : (Math.abs(u) > 0.42 ? bannerDark : bannerRed));
      }
    }
  };
  for (const d of decks) {
    if (d.kind === 'trunk') {
      // Bridge lamps only (rural trunks stay dark and quiet).
      for (let k = 0; k < d.pts.length; k++) {
        const p = d.pts[k];
        if (d.mode[k] !== MODE_ELEV || mod(p.s, 30) >= 1 || d.jn[k]) continue;
        const sg = Math.floor(p.s / 30) % 2 ? 1 : -1;
        const off = d.hw - 0.45;
        drawLamp(p.x - p.tz * off * sg, (slopeH8(p.h) >> 3) + 1 + (slopeH8(p.h) & 7) * M, p.z + p.tx * off * sg, p.tz * sg, -p.tx * sg, false);
      }
      continue;
    }
    if (d.kind === 'lane') continue;
    const spacing = d.kind === 'ring' ? 24 : d.kind === 'plaza' ? 14 : 20;
    for (let k = 0; k < d.pts.length; k++) {
      const p = d.pts[k];
      if (mod(p.s + 4, spacing) >= 1 || d.jn[k]) continue;
      const y = Math.round(p.h) + 1;
      for (const sg of [-1, 1]) {
        if (d.innerPlaza && sg > 0) continue;
        if (d.kind !== 'plaza' && Math.floor((p.s + 4) / spacing) % 2 === (sg > 0 ? 0 : 1) && d.kind !== 'avenue') continue;
        const off = d.hw - 0.6;
        const x = p.x - p.tz * off * sg, z = p.z + p.tx * off * sg;
        if (isJunctionCell(x, y - 1, z)) continue;
        drawLamp(x, y, z, p.tz * sg, -p.tx * sg, d.kind === 'avenue' || d.kind === 'plaza');
      }
    }
    if (d.median > 0) {
      for (let k = 0; k < d.pts.length; k++) {
        const p = d.pts[k];
        if (d.jn[k] || mod(p.s + 11, 22) >= 1) continue;
        drawBanner(p.x, Math.round(p.h) + 1, p.z, -p.tz, p.tx, k);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 7. Monorail: slim box beam, Y-pylons, stations, plus static vehicles & aircraft.
  // -------------------------------------------------------------------------
  for (const sp of spans) drawMonorail(c, world, sp, maskAt, BIT_ROAD | BIT_BUILD);
  drawVehicles(c, world, decks, plan.plans, spans, maskAt, { road: BIT_ROAD, buffer: BIT_BUFFER, build: BIT_BUILD, plaza: BIT_PLAZA, rail: BIT_RAIL });
  if (transit) drawStreetLife(c, world, decks, plan.plans, spans, maskAt, { road: BIT_ROAD, buffer: BIT_BUFFER, build: BIT_BUILD, plaza: BIT_PLAZA, rail: BIT_RAIL });

  // -------------------------------------------------------------------------
  // 8. Inlay road paint at the asphalt height (flat 1 m cells become micro shells).
  // -------------------------------------------------------------------------
  const opq = new Uint8Array(palette.length);
  for (let q = 1; q < palette.length; q++) opq[q] = palette[q].material !== 'translucent' ? 1 : 0;
  for (const key of paintedCells) {
    if (!isAsphalt(cells[key])) continue;
    const asphalt = P(palette[cells[key]].color);
    const y = Math.floor(key / layer);
    const z = Math.floor((key % layer) / width);
    const x = key % width;
    const left = !opq[c.get(x - 1, y, z)], right = !opq[c.get(x + 1, y, z)];
    const front = !opq[c.get(x, y, z - 1)], back = !opq[c.get(x, y, z + 1)];
    const bottom = !opq[c.get(x, y - 1, z)];
    const brick = c.mBricks.get(key);
    if (!brick) continue;
    for (let dy = 0; dy < 8; dy++) for (let dz = 0; dz < 8; dz++) for (let dx = 0; dx < 8; dx++) {
      const slot = (dy << 6) | (dz << 3) | dx;
      const val = brick[slot];
      if (dy === 7 && val && val !== asphalt) continue;
      const exposed = dy === 7 || (dy === 0 && bottom) || (dx === 0 && left) || (dx === 7 && right) || (dz === 0 && front) || (dz === 7 && back);
      brick[slot] = exposed ? asphalt : 0;
    }
  }
  for (const key of paintedCells) if (isAsphalt(cells[key])) cells[key] = 0;

  return { width, depth, ceiling, halo, cells, palette, mBricks: c.mBricks };
}

// ---------------------------------------------------------------------------
// Vegetation
// ---------------------------------------------------------------------------

export type TreeKind = 'birch' | 'cypress' | 'spruce' | 'linden' | 'oak' | 'apple' | 'willow';

function makeVegetation(c: AtomicCanvas) {
  const P = c.pack;
  const leafSets: Record<TreeKind, number[]> = {
    birch: [0x4f8a32, 0x6ea740, 0x93c55a],
    cypress: [AC.cypDeep, AC.cypMid, AC.cypBright],
    spruce: [AC.pineDeep, AC.pineMid, AC.pineBright],
    linden: [AC.leafDeep, AC.leafMid, AC.leafBright],
    oak: [0x2f5a26, 0x467a32, 0x669c44],
    apple: [0x3d6e2c, 0x55893a, 0x76a84c],
    willow: [0x557f2f, 0x77a043, 0x9cc25c],
  };
  const leafVals = Object.fromEntries(Object.entries(leafSets).map(([k, v]) => [k, v.map(col => P(col))])) as Record<TreeKind, number[]>;
  const leafCells = Object.fromEntries(Object.entries(leafSets).map(([k, v]) => [k, c.normalMat(v[0])])) as Record<TreeKind, number>;
  const bark = { dark: P(AC.bark), mid: P(0x725a45), birch: P(AC.birchBark), mark: P(AC.birchMark) };
  const apple = P(AC.appleRed);

  const trunk = (x: number, y0: number, z: number, h: number, r: number, birch: boolean, lean = 0, ang = 0) => {
    const steps = Math.ceil(h / M);
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const rr = Math.max(M * 0.6, r * (1 - t * 0.55));
      const cx = x + Math.cos(ang) * lean * t * t, cz = z + Math.sin(ang) * lean * t * t;
      const span = Math.ceil(rr / M);
      for (let u = -span; u <= span; u++) for (let v = -span; v <= span; v++) {
        if ((u * u + v * v) * M * M > rr * rr + 0.004) continue;
        const val = birch ? ((s + u * 3) % 7 === 0 && (u + v) % 2 === 0 ? bark.mark : bark.birch) : ((u + v + s) % 3 === 0 ? bark.dark : bark.mid);
        c.micro(cx + u * M, y0 + s * M, cz + v * M, val);
      }
    }
  };

  /** Leafy ellipsoid lobe: dark 1 m core cells, dithered 0.125 m shell lit from the sun side. */
  const lobe = (px: number, py: number, pz: number, rx: number, ry: number, rz: number, kind: TreeKind, salt: number, density = 0.6) => {
    if (!c.near(px, pz, rx + 1, rz + 1)) return;
    const vals = leafVals[kind];
    const core = leafCells[kind];
    const x0 = Math.floor(px - rx), x1 = Math.floor(px + rx), z0 = Math.floor(pz - rz), z1 = Math.floor(pz + rz);
    const y0 = Math.max(0, Math.floor(py - ry)), y1 = Math.min(c.ceiling - 1, Math.floor(py + ry));
    const shell = 0.42;
    for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
      if (!c.inCrop(x, z)) continue;
      const dx = (x + 0.5 - px) / rx, dy = (y + 0.5 - py) / ry, dz = (z + 0.5 - pz) / rz;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const rmin = Math.min(rx, ry, rz);
      const dm = (d - 1) * rmin;
      if (dm > 0.9) continue;
      if (dm < -shell - 0.9) { if (c.includeDetails) c.putIfAir(x, y, z, core); else c.putIfAir(x, y, z, core); continue; }
      if (!c.includeDetails) { if (dm < -0.2) c.putIfAir(x, y, z, core); continue; }
      if (c.getW(x, y, z)) continue;
      for (let q = 0; q < 512; q++) {
        const mx = x + ((q & 7) + 0.5) * M, my = y + ((q >> 6) + 0.5) * M, mz = z + (((q >> 3) & 7) + 0.5) * M;
        const ex = (mx - px) / rx, ey = (my - py) / ry, ez = (mz - pz) / rz;
        const e = Math.sqrt(ex * ex + ey * ey + ez * ez);
        const em = (e - 1) * rmin;
        if (em > 0 || em < -shell) continue;
        // Clumped dither: leaves cluster in 0.25 m tufts.
        const g = c.hashAt(Math.floor(mx * 4), Math.floor(mz * 4) + Math.floor(my * 4) * 977, salt);
        if (g > density + (em < -0.25 ? 0.3 : 0)) continue;
        const light = ey * 0.6 - ex * 0.35 - ez * 0.45 + (g - 0.5) * 0.4;
        c.microRaw(Math.floor((mx - c.ox) * 8), Math.floor(my * 8), Math.floor((mz - c.oz) * 8), vals[light < -0.2 ? 0 : light > 0.35 ? 2 : 1]);
      }
    }
  };

  const tree = (x: number, y: number, z: number, kind: TreeKind, size: number, h0: number) => {
    if (y >= c.ceiling - 4 || !c.near(x, z, 6)) return;
    const r = (k: number) => c.hashAt(x * 7 + k, z * 13 - k, Math.floor(h0 * 1000) + k);
    const s = size;
    switch (kind) {
      case 'cypress': {
        const h = (7 + r(1) * 4) * s;
        trunk(x, y, z, h * 0.3, 0.18, false);
        lobe(x, y + h * 0.52, z, 0.95 * s, h * 0.48, 0.95 * s, kind, 401, 0.7);
        break;
      }
      case 'spruce': {
        const h = (9 + r(1) * 6) * s;
        trunk(x, y, z, h * 0.85, 0.24 * s, false);
        // Stacked skirts give the conical silhouette of an alpine spruce.
        const tiers = 4;
        for (let t = 0; t < tiers; t++) {
          const u = t / tiers;
          const rr = (2.6 - u * 1.9) * s;
          lobe(x, y + h * (0.22 + u * 0.68), z, rr, h * 0.16, rr, kind, 402 + t, 0.66);
        }
        break;
      }
      case 'birch': {
        const h = (8 + r(1) * 4) * s;
        const lean = 0.6 * r(2), ang = r(3) * 6.28;
        trunk(x, y, z, h * 0.8, 0.17 * s, true, lean, ang);
        const tx = x + Math.cos(ang) * lean * 0.6, tz = z + Math.sin(ang) * lean * 0.6;
        lobe(tx, y + h * 0.72, tz, 1.8 * s, h * 0.24, 1.6 * s, kind, 403, 0.5);
        lobe(tx + 0.7 * s, y + h * 0.52, tz - 0.4 * s, 1.4 * s, h * 0.16, 1.3 * s, kind, 404, 0.48);
        break;
      }
      case 'apple': {
        const h = (4.2 + r(1) * 1.4) * s;
        trunk(x, y, z, h * 0.45, 0.17 * s, false);
        lobe(x, y + h * 0.66, z, 2.0 * s, 1.5 * s, 2.0 * s, kind, 405, 0.62);
        if (c.includeDetails) {
          for (let q = 0; q < 14; q++) {
            const a = r(10 + q) * 6.28, e = (r(30 + q) - 0.3) * 1.2;
            c.micro(x + Math.cos(a) * 1.9 * s, y + h * 0.66 + e, z + Math.sin(a) * 1.9 * s, apple);
          }
        }
        break;
      }
      case 'willow': {
        const h = (6 + r(1) * 2) * s;
        trunk(x, y, z, h * 0.55, 0.26 * s, false, 0.5, r(2) * 6.28);
        lobe(x, y + h * 0.62, z, 2.6 * s, 1.9 * s, 2.6 * s, kind, 406, 0.55);
        lobe(x, y + h * 0.38, z, 2.4 * s, 1.4 * s, 2.4 * s, kind, 407, 0.36);
        break;
      }
      case 'oak': {
        const h = (6.5 + r(1) * 2.5) * s;
        trunk(x, y, z, h * 0.55, 0.3 * s, false);
        lobe(x, y + h * 0.68, z, 2.6 * s, 1.8 * s, 2.4 * s, kind, 408, 0.62);
        lobe(x + 1.3 * s, y + h * 0.58, z + 0.6 * s, 1.6 * s, 1.3 * s, 1.6 * s, kind, 409, 0.58);
        break;
      }
      default: { // linden: tall rounded crown
        const h = (7 + r(1) * 3) * s;
        trunk(x, y, z, h * 0.5, 0.24 * s, false);
        lobe(x, y + h * 0.66, z, 2.2 * s, h * 0.34, 2.2 * s, 'linden', 410, 0.62);
        break;
      }
    }
  };

  const boulder = (x: number, y: number, z: number, h: number) => {
    if (!c.includeDetails) return;
    const r = 0.35 + h * 0.6;
    const cols = [P(AC.rockLight), P(AC.rockMid), P(AC.rockDark)];
    for (let ix = -r; ix <= r; ix += M) for (let iz = -r; iz <= r; iz += M) for (let iy = 0; iy <= r; iy += M) {
      const d = Math.hypot(ix, iy * 1.4, iz);
      if (d > r || d < r - 0.3) continue;
      const tone = iy > r * 0.6 ? 0 : (ix + iz) > 0 ? 2 : 1;
      c.microIfEmpty(x + ix, y + iy, z + iz, cols[tone]);
    }
  };

  return { tree, boulder, lobe, trunk };
}

export { smooth };
