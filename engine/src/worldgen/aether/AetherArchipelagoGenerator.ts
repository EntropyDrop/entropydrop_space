import { acceptsTerrainFeature, type TerrainFeaturePolicy } from '../TerrainFeaturePolicy.ts';
import { Chunk, CHUNK_SIZE_X, CHUNK_SIZE_Y, CHUNK_SIZE_Z } from '../../voxel/Chunk.ts';
import { BlockTypes } from '../../voxel/BlockTypes.ts';
import { VoxelMaterialIds } from '../../voxel/VoxelMaterials.ts';
import { TORUS_SIZE_X, TORUS_SIZE_Z, TORUS_SPAWN_X, TORUS_SPAWN_Z } from '../../torus/TorusWorld.ts';

/** Port of entropydrop_frontend/src/pages/terrainLab/aetherArchipelago.ts.
 * Preserves its world-addressed islands, castle grammar, bridges and vegetation.
 * Standard cells are solid 1m cubes; details use the authoritative 0.125m grid.
 * The nearest major island is aligned with the torus spawn for a safe landing.
 */
export interface AetherConfig extends TerrainFeaturePolicy {
  sizeX: number; sizeY: number; sizeZ: number;
  offsetX: number; offsetZ: number; yCutoff: number; seed: number;
  aetherScale: number; aetherDensity: number; aetherCastles: number;
  aetherForest: number; aetherCrystals: number; aetherWaterfalls: number;
  aetherBridges: number; aetherGlow: number;
}
export const AETHER_DEFAULTS = {
  aetherScale: 1, aetherDensity: 0.85, aetherCastles: 0.7,
  aetherForest: 0.7, aetherCrystals: 0.65, aetherWaterfalls: 0.7,
  aetherBridges: 0.75, aetherGlow: 0.35,
};
export interface AetherIsland {
  id: string; x: number; z: number; radius: number; stretch: number; angle: number;
  altitude: number; drop: number; priority: number; major: boolean;
  biome: number; role: 'citadel' | 'woodland' | 'village' | 'ruins' | 'sanctuary';
  style: number; rotation: number; landform: 'spire' | 'mesa' | 'ridge' | 'cleft';
}
type AetherPlanner = (config: AetherConfig, margin: number) => AetherIsland[];
type AetherPlanning = { layout?: 'classic' | 'citadels'; islands?: AetherPlanner; shore?: typeof aetherBridgeShore };

export function aetherPlanBounds(config: AetherConfig, margin: number, major: boolean) {
  const pitch = (major ? 168 : 52) * clamp(config.aetherScale, 0.75, 1.35);
  return {
    x0: Math.floor((config.offsetX - config.sizeX / 2 - margin) / pitch) - 1,
    x1: Math.ceil((config.offsetX + config.sizeX / 2 + margin) / pitch) + 1,
    z0: Math.floor((config.offsetZ - config.sizeZ / 2 - margin) / pitch) - 1,
    z1: Math.ceil((config.offsetZ + config.sizeZ / 2 + margin) / pitch) + 1,
  };
}
const M = 0.125;
const C = {
  stone: 0x73777c, strata: 0x555c68, deep: 0x3b4350, soil: 0x61523b,
  grass: 0x627d36, moss: 0x435c33, leaf: 0x365426, lightLeaf: 0x627833,
  limestone: 0xaaa38c, masonry: 0x757a7f, shadow: 0x343d4b, roof: 0x3c4656,
  wood: 0x68513b, bark: 0x4d4030, gold: 0xa38b53, water: 0x398ea7,
  foam: 0x91ccd2, cyan: 0x7ae1ef, violet: 0xc091fc, warm: 0xffcf83, pink: 0xd283a7,
};
const clamp = (x: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
function hash(x: number, z: number, salt: number, seed: number) {
  // Ordered mixing avoids the mirrored-coordinate collisions of x*A ^ z*B.
  let h = Math.imul((seed ^ 0x9e3779b9) ^ x, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 16) ^ z, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 13) ^ salt, 0x27d4eb2f);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function noise(x: number, z: number, seed: number, salt = 0) {
  const ix = Math.floor(x), iz = Math.floor(z), dx = x - ix, dz = z - iz;
  const u = dx * dx * (3 - 2 * dx), v = dz * dz * (3 - 2 * dz);
  const a = hash(ix, iz, salt, seed), b = hash(ix + 1, iz, salt, seed);
  const c = hash(ix, iz + 1, salt, seed), d = hash(ix + 1, iz + 1, salt, seed);
  return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v;
}
function fbm(x: number, z: number, seed: number, salt: number) {
  return noise(x, z, seed, salt) * 0.57 + noise(x * 2.13 + 41, z * 2.13 - 17, seed, salt + 1) * 0.28
    + noise(x * 4.37 - 13, z * 4.37 + 57, seed, salt + 2) * 0.15;
}
const shade = (color: number, factor: number) => {
  const channel = (shift: number) => Math.round(clamp(((color >> shift) & 255) * factor, 0, 255));
  return (channel(16) << 16) | (channel(8) << 8) | channel(0);
};

/** Variable-radius hard-core sampling. Cells only locate candidates; their
 * centres, acceptance and shapes do not repeat. Acceptance uses a fixed world
 * neighbourhood, so loading a different chunk cannot move an existing island. */
export function planAetherWorld(config: AetherConfig, margin = 160): AetherIsland[] {
  const seed = Math.floor(config.seed), scale = clamp(config.aetherScale, 0.75, 1.35);
  const density = clamp(config.aetherDensity), majorPitch = 168 * scale, minorPitch = 52 * scale;
  const majorCache = new Map<string, AetherIsland>(), minorCache = new Map<string, AetherIsland>();
  const make = (ix: number, iz: number, major: boolean) => {
    const cache = major ? majorCache : minorCache, key = `${ix}:${iz}`;
    const found = cache.get(key); if (found) return found;
    const r = (salt: number) => hash(ix, iz, salt + (major ? 0 : 500), seed);
    const pitch = major ? majorPitch : minorPitch;
    const x = Math.round((ix + (r(1) - 0.5) * 0.84) * pitch);
    const z = Math.round((iz + (r(2) - 0.5) * 0.84) * pitch);
    const biome = fbm(x / 850, z / 850, seed, 40);
    const population = fbm(x / 530 + 21, z / 530 - 37, seed, 70);
    const role = major && r(4) < config.aetherCastles ? 'citadel'
      : population > 0.58 && r(5) < 0.6 ? 'village' : r(6) < 0.26 ? 'ruins' : r(7) < 0.3 ? 'sanctuary' : 'woodland';
    const island: AetherIsland = {
      id: `${major ? 'L' : 'S'}:${ix}:${iz}`, x, z, major, role,
      radius: (major ? 40 + r(8) * 15 : 10 + r(8) * 10) * scale,
      stretch: 0.75 + r(9) * 0.35, angle: r(10) * Math.PI * 2,
      altitude: Math.floor((major ? 69 : 49) + r(11) * (major ? 13 : 25) + (biome - 0.5) * 12),
      drop: Math.floor((major ? 39 : 23) + r(12) * (major ? 19 : 14)),
      priority: r(13), biome, style: Math.floor(r(14) * 4), rotation: Math.floor(r(15) * 4),
      landform: (['spire', 'mesa', 'ridge', 'cleft'] as const)[Math.floor(r(16) * 4)],
    };
    cache.set(key, island); return island;
  };
  const majorPresent = (ix: number, iz: number) => {
    const a = make(ix, iz, true);
    if (a.priority > density * (0.6 + fbm(a.x / 1100, a.z / 1100, seed, 101) * 0.45)) return false;
    for (let j = iz - 1; j <= iz + 1; j++) for (let i = ix - 1; i <= ix + 1; i++) {
      const b = make(i, j, true);
      if (b.priority < a.priority && Math.hypot(b.x - a.x, b.z - a.z) < a.radius + b.radius + 20 * scale) return false;
    }
    return true;
  };
  const minorPresent = (ix: number, iz: number) => {
    const a = make(ix, iz, false);
    if (a.priority > density * (0.48 + fbm(a.x / 330, a.z / 330, seed, 110) * 0.62)) return false;
    const mx = Math.round(a.x / majorPitch), mz = Math.round(a.z / majorPitch);
    for (let j = mz - 1; j <= mz + 1; j++) for (let i = mx - 1; i <= mx + 1; i++) {
      const b = make(i, j, true);
      if (majorPresent(i, j) && Math.hypot(a.x - b.x, a.z - b.z) < a.radius + b.radius + 8 * scale) return false;
    }
    for (let j = iz - 1; j <= iz + 1; j++) for (let i = ix - 1; i <= ix + 1; i++) {
      const b = make(i, j, false);
      if (b.priority < a.priority && Math.hypot(b.x - a.x, b.z - a.z) < a.radius + b.radius + 7 * scale) return false;
    }
    return true;
  };
  const islands: AetherIsland[] = [];
  for (const major of [true, false]) {
    const { x0, x1, z0, z1 } = aetherPlanBounds(config, margin, major);
    for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
      if ((major ? majorPresent : minorPresent)(x, z)) islands.push(make(x, z, major));
    }
  }
  return islands.sort((a, b) => a.id.localeCompare(b.id));
}

/** Organic plan and fracture roots are sampled in absolute world coordinates. */
export function sampleAetherIsland(island: AetherIsland, x: number, z: number, seed: number) {
  const wx = x + (fbm(x / 31, z / 31, seed, 150) - 0.5) * 7;
  const wz = z + (fbm(x / 27 + 17, z / 27, seed, 160) - 0.5) * 7;
  const dx = wx - island.x, dz = wz - island.z, ca = Math.cos(island.angle), sa = Math.sin(island.angle);
  const u = (dx * ca + dz * sa) / island.radius, v = (-dx * sa + dz * ca) / (island.radius * island.stretch);
  const radial = Math.hypot(u, v);
  const lobes = 3 + Math.floor(hash(island.x, island.z, 175, seed) * 4);
  const phase = hash(island.x, island.z, 176, seed) * Math.PI * 2;
  const outline = 0.92 + (fbm(x / 12, z / 12, seed, 170) - 0.5) * 0.24 + Math.sin(Math.atan2(v, u) * lobes + phase) * 0.055;
  if (radial > outline) return null;
  if (!island.major && island.landform === 'cleft' && Math.abs(u + 0.13) < 0.12 && v > 0.22) return null;
  const inner = island.role === 'citadel' ? 0.6 : 0.22;
  const terraces = Math.floor((fbm(x / 17, z / 17, seed, 180) - 0.4) * 8);
  const surface = island.altitude + Math.round(terraces * clamp((radial - inner) / 0.3));
  const root1 = clamp(1 - Math.hypot(u + 0.18, v - 0.13));
  const root2 = clamp(1 - Math.hypot((u - 0.32) * 1.7, (v + 0.18) * 1.8));
  const keel = island.landform === 'mesa' ? clamp(1 - radial) ** 0.22 * 0.72
    : island.landform === 'ridge' ? clamp(1 - Math.abs(v) * 1.2) * clamp(1 - Math.abs(u)) ** 0.4
    : island.landform === 'cleft' ? Math.max(clamp(1 - Math.hypot(u + 0.38, v) * 1.45), clamp(1 - Math.hypot(u - 0.35, v - 0.15) * 1.6)) ** 0.6
    : Math.max(root1 ** 0.65, root2 ** 0.8 * 0.92);
  const fracture = fbm(x / 6, z / 6, seed, 190);
  const bottom = Math.max(3, Math.floor(surface - 4 - island.drop * keel - fracture * 6));
  return { surface, bottom, radial };
}

export function aetherBridgeShore(a: AetherIsland, b: AetherIsland, seed: number) {
  const length = Math.hypot(b.x - a.x, b.z - a.z), dx = (b.x - a.x) / length, dz = (b.z - a.z) / length;
  let result = { x: a.x, z: a.z, y: a.altitude };
  for (let t = 0; t < a.radius * 1.3; t++) {
    const x = Math.round(a.x + dx * t), z = Math.round(a.z + dz * t);
    if (!sampleAetherIsland(a, x + dx * 3, z + dz * 3, seed)) break;
    result = { x, z, y: sampleAetherIsland(a, x, z, seed)?.surface ?? a.altitude };
  }
  return result;
}

type AetherPoint = { x: number; y: number; z: number };
type TowerKind = 'spire' | 'battlement' | 'dome' | 'belfry';
interface AetherBridgePlan {
  from: string; to: string; start: AetherPoint; end: AetherPoint; length: number;
  ux: number; uz: number; nx: number; nz: number; rise: number;
  stone: boolean; half: number; sag: number; arch: number;
}
/** Inland approach pad beyond each shore point, and the level landing at each end of a flight. */
const BRIDGE_PAD = 3, BRIDGE_LANDING = 3;
const STONES = [[0x757a7f, 0xaaa38c], [0x8b806d, 0xb8a582], [0x69717b, 0x969dac], [0x807b70, 0xb4b095], [0xb9b3a5, 0xddd6c6], [0x8c6452, 0xc6a27c]];
const ROOFS = [0x3c4656, 0x4b8174, 0x8f4e37, 0x473f70, 0x30353b];
const METALS = [0xa38b53, 0x8c6b43, 0xb3b8c2];
const GLASS = [0x7ae1ef, 0x7ae1ef, 0xc091fc, 0x8fe3b0];
const HERALDRY = [0xa5313b, 0x2f4e9c, 0x2f8752, 0x77409a, 0xc79a3c];

function createAetherCanvas(config: AetherConfig, includeDetails: boolean, planning?: AetherPlanning) {
  const citadels = planning?.layout === 'citadels';
  const width = Math.max(1, Math.floor(config.sizeX)), depth = Math.max(1, Math.floor(config.sizeZ));
  const ceiling = Math.max(1, Math.floor(Math.min(config.sizeY, config.yCutoff)));
  const ox = Math.floor(config.offsetX - width / 2), oz = Math.floor(config.offsetZ - depth / 2), seed = Math.floor(config.seed);
  const layer = width * depth, cells = new Uint16Array(layer * ceiling);
  const palette = [{ color: 0, emission: 0 }], ids = new Map<string, number>();
  const micros = new Map<number, number>();
  const islands = (planning?.islands ?? planAetherWorld)(config, 170)
    .filter(i => acceptsTerrainFeature(config, i.x, i.z, i.radius * 1.4 + 12));
  const bridges: { from: string; to: string; start: AetherPoint; end: AetherPoint }[] = [];
  const waterfalls: { island: string; x: number; z: number; top: number; bottom: number }[] = [];
  const castles: { island: string; style: number; towers: number; rotation: number }[] = [];
  let frame: { x: number; z: number; rotation: number } | null = null;
  let architecturalColors: Map<number, number> | null = null;
  const setFrame = (island: AetherIsland | null, colors: Map<number, number> | null = null) => {
    frame = island;
    architecturalColors = colors;
  };
  const transform = (x: number, z: number, w: number, d: number) => {
    if (!frame) return { x, z, w, d };
    const { x: cx, z: cz, rotation: r } = frame;
    return r === 1 ? { x: cx - z - d, z: cz + x, w: d, d: w }
      : r === 2 ? { x: cx - x - w, z: cz - z - d, w, d }
      : r === 3 ? { x: cx + z, z: cz - x - w, w: d, d: w } : { x: cx + x, z: cz + z, w, d };
  };
  const near = (x: number, z: number, w: number, d: number) => x < ox + width && x + w > ox && z < oz + depth && z + d > oz;
  const inside = (x: number, y: number, z: number) => x >= 0 && x < width && z >= 0 && z < depth && y >= 0 && y < ceiling;
  const get = (x: number, y: number, z: number) => inside(x, y, z) ? cells[x + z * width + y * layer] : 0;
  const colorId = (color: number, emission: number) => {
    if (!color) return 0;
    const key = `${color}:${emission}`;
    let id = ids.get(key);
    if (id === undefined) { id = palette.length; palette.push({ color, emission }); ids.set(key, id); }
    return id;
  };
  /** Four quantized brightness steps keep the palette small while breaking up flat surfaces. */
  const tone = (color: number, h: number) => shade(color, Math.round((0.88 + h * 0.18) * 16) / 16);
  const box = (x: number, y: number, z: number, w: number, h: number, d: number, color: number, emission = 0) => {
    const r = transform(x, z, w, d);
    const x0 = Math.max(0, Math.floor(r.x - ox)), x1 = Math.min(width, Math.floor(r.x + r.w - ox));
    const z0 = Math.max(0, Math.floor(r.z - oz)), z1 = Math.min(depth, Math.floor(r.z + r.d - oz));
    const y0 = Math.max(0, Math.floor(y)), y1 = Math.min(ceiling, Math.floor(y + h));
    if (x0 >= x1 || z0 >= z1 || y0 >= y1) return;
    const id = colorId(architecturalColors?.get(color) ?? color, emission);
    for (let iy = y0; iy < y1; iy++) for (let iz = z0; iz < z1; iz++) cells.fill(id, x0 + iz * width + iy * layer, x1 + iz * width + iy * layer);
  };
  // World-addressed single cells, used by bridges that are not built in an island frame.
  const put = (x: number, y: number, z: number, color: number, emission = 0) => {
    const lx = x - ox, lz = z - oz;
    if (inside(lx, y, lz)) cells[lx + lz * width + y * layer] = colorId(color, emission);
  };
  const at = (x: number, y: number, z: number) => get(x - ox, y, z - oz);
  const micro = (x: number, y: number, z: number, color: number, intensity = 0) => {
    if (!includeDetails) return;
    const r = transform(x, z, M, M);
    x = Math.round(r.x * 8) / 8; z = Math.round(r.z * 8) / 8; y = Math.round(y * 8) / 8;
    if (!near(x, z, M, M) || x < ox || z < oz || x + M > ox + width || z + M > oz + depth || y < 0 || y + M > ceiling) return;
    const key = (x - ox) * 8 + (z - oz) * 8 * width * 8 + y * 8 * layer * 64;
    // RGB occupies the low 24 bits; the high byte carries the voxel material.
    micros.set(key, ((architecturalColors?.get(color) ?? color) | ((intensity > 0 ? 1 : 0) << 24)) >>> 0);
  };
  const detail = (x: number, y: number, z: number, w: number, h: number, d: number, color: number, emission = 0) => {
    if (!includeDetails) return;
    const r = transform(x, z, w, d);
    if (!near(r.x, r.z, r.w, r.d) || y >= ceiling || y + h <= 0) return;
    for (let iy = 0; iy < h; iy += M) for (let iz = 0; iz < d; iz += M) for (let ix = 0; ix < w; ix += M) {
      if (ix && iy && iz && ix + M < w && iy + M < h && iz + M < d) continue;
      micro(x + ix, y + iy, z + iz, color, emission);
    }
  };
  const stroke = (a: AetherPoint, b: AetherPoint, color: number, emission = 0) => {
    if (!includeDetails) return;
    const x = Math.min(a.x, b.x) - M, z = Math.min(a.z, b.z) - M;
    const w = Math.abs(b.x - a.x) + M * 2, d = Math.abs(b.z - a.z) + M * 2;
    const r = citadels ? transform(x, z, w, d) : { x, z, w, d };
    if (!near(r.x, r.z, r.w, r.d)) return;
    const length = Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y), Math.abs(b.z - a.z));
    for (let t = 0; t <= length; t += M) {
      const f = length ? t / length : 0;
      micro(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f, a.z + (b.z - a.z) * f, color, emission);
    }
  };
  const cylinder = (x: number, y: number, z: number, radius: number, height: number, color: number, hollow = false) => {
    for (let dz = -radius; dz <= radius; dz++) for (let dx = -radius; dx <= radius; dx++) {
      const distance = Math.hypot(dx, dz);
      if (distance > radius + 0.3 || (hollow && distance < radius - 1.5)) continue;
      box(x + dx, y, z + dz, 1, height, 1, color);
    }
  };
  // Like cylinder, but accepts fractional radii for domes and boulders.
  const disc = (x: number, y: number, z: number, radius: number, height: number, color: number) => {
    const n = Math.ceil(radius);
    for (let dz = -n; dz <= n; dz++) for (let dx = -n; dx <= n; dx++) {
      if (Math.hypot(dx, dz) <= radius + 0.3) box(x + dx, y, z + dz, 1, height, 1, color);
    }
  };
  const ringBox = (x: number, y: number, z: number, w: number, h: number, d: number, color: number) => {
    box(x, y, z, w, h, 1, color); box(x, y, z + d - 1, w, h, 1, color);
    box(x, y, z + 1, 1, h, d - 2, color); box(x + w - 1, y, z + 1, 1, h, d - 2, color);
  };
  // Alternate merlons on the perimeter of a rectangle.
  const crenels = (x: number, y: number, z: number, w: number, d: number, color: number) => {
    for (let u = 0; u < w; u += 2) { box(x + u, y, z, 1, 1, 1, color); box(x + u, y, z + d - 1, 1, 1, 1, color); }
    for (let v = 2; v < d - 1; v += 2) { box(x, y, z + v, 1, 1, 1, color); box(x + w - 1, y, z + v, 1, 1, 1, color); }
  };
  /** A small caged lantern standing on top of cell (x, y-1, z). */
  const lantern = (x: number, y: number, z: number) => {
    detail(x + 0.375, y, z + 0.375, 0.25, M, 0.25, C.shadow);
    detail(x + 0.375, y + M, z + 0.375, 0.25, 0.25, 0.25, C.warm, 1);
    detail(x + 0.375, y + 0.375, z + 0.375, 0.25, M, 0.25, C.shadow);
    micro(x + 0.375, y + 0.5, z + 0.375, C.gold);
  };
  /** Pole and swallow-tailed pennant in the frame's x/y plane. */
  const banner = (x: number, y: number, z: number, color: number) => {
    if (!includeDetails) return;
    stroke({ x: x + 0.5, y, z: z + 0.5 }, { x: x + 0.5, y: y + 5, z: z + 0.5 }, C.gold);
    for (let i = 0; i < 12; i++) for (let j = 0; j < 8; j++) {
      if (i >= 9 && Math.abs(j - 3.5) < (i - 8) * 0.9) continue;
      micro(x + 0.625 + i * M, y + 4.875 - j * M, z + 0.5 + ((i >> 2) & 1 ? M : 0), j === 0 ? C.gold : shade(color, (i >> 2) & 1 ? 0.82 : 1));
    }
  };
  const crystal = (x: number, y: number, z: number, height: number, radius: number, violet: boolean) => {
    const color = violet ? C.violet : C.cyan;
    const r = transform(x - radius * 1.5, z - radius * 1.5, radius * 3 + 1, radius * 3 + 1);
    if (!near(r.x, r.z, r.w, r.d)) return;
    // Standard-block core, with 1/8m faceted surfaces and a tapering mineral tip.
    box(x, y, z, 1, Math.floor(height * 0.4), 1, color, 1.1);
    if (!includeDetails) return;
    const extent = Math.ceil(radius * 1.5 * 8) / 8;
    const crossSection = (dy: number) => Math.max(0, radius * Math.min(1, (height - dy) / (height * 0.52)) * 1.35);
    for (let dy = 0; dy < height; dy += M) {
      const limit = crossSection(dy), next = crossSection(dy + M);
      for (let dz = -extent; dz <= extent; dz += M) for (let dx = -extent; dx <= extent; dx += M) {
        const distance = Math.abs(dx + M / 2) + Math.abs(dz + M / 2);
        if (distance > limit || (dy > 0 && distance + M < limit && distance < next)) continue;
        const lit = dx + dz > 0;
        micro(x + 0.5 + dx, y + dy, z + 0.5 + dz, shade(color, lit ? 0.85 : 0.48), lit ? 1.25 : 0);
      }
    }
    stroke({ x: x + 0.5, y: y + height * 0.48, z: z + radius * 1.35 + 0.5 }, { x: x + 0.5, y: y + height - M, z: z + 0.5 }, color, 1.8);
  };
  const tree = (x: number, y: number, z: number, tall: boolean, salt: number, blossom = false) => {
    const random = (s: number) => hash(x, z, salt + s, seed);
    const h = 5 + Math.floor(random(1) * 5), radius = 2 + Math.floor(random(2) * 2);
    const leaf = blossom ? 0xc77a9b : C.leaf, light = blossom ? 0xe6a9c3 : C.lightLeaf;
    box(x, y, z, 1, h, 1, C.bark);
    if (tall) {
      for (let dy = 2; dy < h + 4; dy++) {
        const r = Math.max(0, Math.floor((h + 4 - dy) * 0.42));
        for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) if (Math.abs(dx) + Math.abs(dz) <= r * 1.5) box(x + dx, y + dy, z + dz, 1, 1, 1, dy % 3 ? C.leaf : C.lightLeaf);
      }
    } else {
      for (let branch = 0; branch < 3; branch++) {
        const bx = x + Math.round((random(10 + branch) - 0.5) * 5), bz = z + Math.round((random(20 + branch) - 0.5) * 5);
        const by = y + h - 2 + branch;
        box(Math.min(x, bx), by, Math.min(z, bz), Math.abs(x - bx) + 1, 1, Math.abs(z - bz) + 1, C.bark);
        for (let dy = -1; dy <= 2; dy++) for (let dz = -radius; dz <= radius; dz++) for (let dx = -radius; dx <= radius; dx++) {
          if ((dx * dx + dz * dz) / (radius * radius) + dy * dy / 5 > 1.3 + random(30 + dx + dz * 11) * 0.3) continue;
          box(bx + dx, by + dy, bz + dz, 1, 1, 1, shade(dy > 0 ? light : leaf, 0.85 + random(dx + dz * 7 + dy * 13 + 50) * 0.3));
        }
      }
      // Fallen petals or leaf litter around the trunk.
      if (blossom) for (let j = 0; j < 10; j++) detail(x + Math.round((random(60 + j) - 0.5) * 6 * 8) / 8, y, z + Math.round((random(80 + j) - 0.5) * 6 * 8) / 8, M, M, M, light);
    }
  };
  const cottage = (x: number, y: number, z: number, salt: number) => {
    const w = 5 + salt % 3, d = 6 + salt % 2;
    box(x, y - 3, z, w, 3, d, C.masonry);
    box(x, y, z, w, 5, d, C.limestone);
    box(x + 1, y + 1, z + 1, w - 2, 3, d - 2, 0);
    box(x + 2, y, z + d - 1, 1, 3, 1, C.wood);
    for (let u = 1; u < w - 1; u += 3) {
      box(x + u, y + 2, z + d - 1, 1, 1, 1, C.warm, 0.8);
      if (!citadels) continue;
      // Window box with a few blooms.
      detail(x + u, y + 1.75, z + d, 1, 0.25, 0.25, C.wood);
      detail(x + u + M, y + 2, z + d + M, 0.75, M, M, salt % 2 ? C.pink : C.warm);
    }
    // Half-timbered fronts on some houses.
    if (citadels && salt % 3 === 0) for (let u = 0; u <= w; u += 2) detail(x + Math.min(u, w - M), y, z + d, M, 5, M, C.wood);
    for (let dy = 0; dy < 5; dy++) {
      const inset = Math.floor(dy * 0.7);
      if (w + 2 - inset * 2 > 0) box(x - 1 + inset, y + 5 + dy, z - 1, w + 2 - inset * 2, 1, d + 2, salt % 2 ? C.roof : C.wood);
    }
    box(x + w - 2, y + 5, z + 1, 1, 5, 1, C.masonry);
    if (citadels) lantern(x + 3, y + 3, z + d);
  };

  // Hanging vines on the cliff faces bordering an air column.
  const vines = (island: AetherIsland, x: number, z: number) => {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const salt = 241 + (dx + 1) * 3 + dz;
      if (hash(x, z, salt, seed) > 0.3) continue;
      const n = sampleAetherIsland(island, x + dx, z + dz, seed); if (!n) continue;
      const length = 1.5 + hash(x, z, salt + 20, seed) * 4.5;
      const offset = 0.125 + Math.floor(hash(x, z, salt + 40, seed) * 6) * M;
      const fx = dx > 0 ? x + 1 - M : dx < 0 ? x : x + offset;
      const fz = dz > 0 ? z + 1 - M : dz < 0 ? z : z + offset;
      const flower = hash(x, z, salt + 60, seed) < 0.25;
      for (let t = M; t <= length; t += M) {
        const color = noise(x * 3 + t, z * 3, seed, 250) > 0.5 ? C.leaf : C.moss;
        micro(fx, n.surface - t, fz, color);
        if (Math.round(t * 8) % 5 === 2) micro(fx + (dx ? 0 : M), n.surface - t, fz + (dz ? 0 : M), C.lightLeaf);
      }
      if (flower) micro(fx, n.surface - length - M, fz, C.pink);
    }
  };

  // Rock, strata, overhangs and topsoil. There is deliberately no ground plane.
  const visibleIslands = islands.filter(i => {
    const margin = citadels ? i.radius * 1.45 + 14 : i.radius + 8;
    return near(i.x - margin, i.z - margin, margin * 2, margin * 2);
  });
  for (const island of visibleIslands) {
    const radius = Math.ceil(island.radius + 6);
    for (let z = Math.max(oz, island.z - radius); z < Math.min(oz + depth, island.z + radius); z++) {
      for (let x = Math.max(ox, island.x - radius); x < Math.min(ox + width, island.x + radius); x++) {
        const sample = sampleAetherIsland(island, x, z, seed);
        if (!sample) { if (citadels && includeDetails) vines(island, x, z); continue; }
        const { surface } = sample;
        let bottom = sample.bottom;
        // Clustered stalactites under the keel, some tipped with glowing aether crystal.
        const drip = citadels && sample.radial < 0.85 ? noise(x / 3.3, z / 3.3, seed, 230) : 0;
        if (drip > 0.64) {
          const extra = Math.min(9, Math.floor((drip - 0.64) * 36));
          bottom = Math.max(3, bottom - extra);
          if (extra >= 4 && hash(x, z, 231, seed) < config.aetherGlow * 0.6) detail(x + 0.375, bottom - 0.625, z + 0.375, 0.25, 0.625, 0.25, C.cyan, 1);
        }
        for (let y = bottom; y < Math.min(ceiling, surface); y++) {
          const strata = Math.floor((y + fbm(x / 21, z / 21, seed, 205) * 5) / 4);
          const fracture = noise(x / 5 + y * 0.09, z / 6 - y * 0.07, seed, 208);
          if (y < surface - 7 && y > bottom + 3 && fracture > 0.83) continue;
          const base = y === surface - 1 ? (island.biome > 0.53 ? C.moss : C.grass)
            : y > surface - 4 ? C.soil : strata % 6 === 0 ? C.strata : y < bottom + 4 ? C.deep : C.stone;
          const factor = Math.round((0.82 + hash(x, z, y + 200, seed) * 0.16 + noise(x / 7, z / 7, seed, strata) * 0.14) * 16) / 16;
          cells[x - ox + (z - oz) * width + y * layer] = colorId(shade(base, factor), 0);
        }
      }
    }
  }

  return {
    config, includeDetails, seed, width, depth, ox, oz, layer, cells, palette, micros, get,
    islands, visibleIslands, shore: planning?.shore ?? aetherBridgeShore, bridges, waterfalls, castles,
    setFrame, transform, near, box, put, at, micro, detail, stroke, cylinder, crystal, tree, cottage,
    tone, disc, ringBox, crenels, lantern, banner,
  };
}

type AetherCanvas = ReturnType<typeof createAetherCanvas>;

// Version 3 is the persisted terrain for the published archipelago, Mixed
// biome regions and comparison fixtures. Preserve its original draw order.
function drawArchipelagoV3(canvas: AetherCanvas) {
  const {
    config, includeDetails, seed,
    islands, visibleIslands, shore, bridges, waterfalls, castles,
    setFrame, near, box, micro, detail, stroke, cylinder, crystal, tree, cottage,
  } = canvas;

  const archWindow = (x: number, y: number, z: number, w: number, h: number, glow: number, color: number) => {
    for (let dy = 0; dy < h; dy++) {
      const inset = Math.max(0, dy - h + 3);
      const span = w - inset * 2; if (span <= 0) continue;
      box(x + inset, y + dy, z, span, 1, 1, C.shadow);
      detail(x + inset + 0.25, y + dy + 0.125, z + 1, Math.max(0.125, span - 0.5), 0.75, M, color, glow);
    }
    for (let u = 0; u <= w; u += Math.max(1, Math.floor(w / 2))) detail(x + u - M, y, z + 1.125, M, h - Math.max(0, u === w / 2 ? 1 : 2), M, C.limestone);
  };
  const tower = (x: number, y: number, z: number, radius: number, height: number, salt: number) => {
    cylinder(x, y - 4, z, radius + 1, 6, C.masonry);
    cylinder(x, y + 2, z, radius, height - 2, C.masonry, true);
    for (let dy = 6; dy < height - 3; dy += 7) {
      cylinder(x, y + dy, z, radius + 1, 1, C.limestone, true);
      archWindow(x - 1, y + dy + 1, z + radius, 3, 5, 0.7, (dy + salt) % 3 ? C.warm : C.cyan);
      // Slit windows on all four elevations, not only the camera-facing facade.
      box(x + radius, y + dy + 2, z, 1, 3, 1, C.shadow);
      detail(x + radius + 1, y + dy + 2.25, z + 0.25, M, 1.5, 0.5, C.warm, 0.8);
      box(x - radius, y + dy + 2, z, 1, 3, 1, C.shadow);
      detail(x - radius - M, y + dy + 2.25, z + 0.25, M, 1.5, 0.5, C.warm, 0.8);
    }
    cylinder(x, y + height, z, radius + 1, 2, C.limestone);
    const spire = 10 + radius * 2 + salt % 6;
    for (let dy = 0; dy < spire; dy++) cylinder(x, y + height + 2 + dy, z, Math.max(0, Math.floor((radius + 1) * (1 - dy / spire))), 1, dy % 6 ? C.roof : C.gold);
    detail(x + 0.375, y + height + spire + 2, z + 0.375, 0.25, 3, 0.25, C.gold);
    for (const [dx, dz] of [[radius, 0], [-radius, 0], [0, radius], [0, -radius]]) {
      box(x + dx, y + height - 1, z + dz, 1, 4, 1, C.limestone);
    }
  };
  const castle = (island: AetherIsland) => {
    const b = island.altitude, rand = (s: number) => hash(island.x, island.z, s, seed);
    const stonePalette = [[0x757a7f, 0xaaa38c, 0x3c4656], [0x8b806d, 0xb8a582, 0x445458], [0x69717b, 0x969dac, 0x494158], [0x807b70, 0xb4b095, 0x5e4940]][Math.floor(rand(309) * 4)];
    setFrame(island, new Map([[C.masonry, stonePalette[0]], [C.limestone, stonePalette[1]], [C.roof, stonePalette[2]]]));
    const w = island.style === 0 ? 22 : island.style === 1 ? 12 : 16;
    const d = island.style === 0 ? 18 : island.style === 1 ? 28 : 22 + Math.floor(rand(308) * 3) * 2;
    const wallHeight = (island.style === 0 ? 17 : 23) + Math.floor(rand(310) * 10);
    box(-w / 2 - 2, b - 2, -d / 2 - 3, w + 4, 6, d + 6, C.masonry);
    box(-w / 2, b + 4, -d / 2, w, wallHeight, d, C.masonry);
    box(-w / 2 + 2, b + 5, -d / 2 + 2, w - 4, wallHeight - 2, d - 4, 0);
    for (let dy = 0; dy < 8; dy++) box(-2 + Math.max(0, dy - 5), b + 4 + dy, d / 2 - 2, 4 - Math.max(0, dy - 5) * 2, 1, 2, 0);
    for (let x = -w / 2 + 1; x < w / 2; x += 5) archWindow(x, b + 15, d / 2 - 1, 3, 8, 1, C.cyan);
    for (let z = -d / 2; z < d / 2; z += 6) {
      box(-w / 2 - 2, b, z, 2, wallHeight + 5, 2, C.limestone);
      box(w / 2, b, z, 2, wallHeight + 5, 2, C.limestone);
      // Side aisle glazing and stepped flying buttresses.
      box(w / 2 - 1, b + 9, z + 2, 1, 8, 2, C.shadow);
      detail(w / 2, b + 9.25, z + 2.25, M, 6, 1.25, C.cyan, 0.75);
      for (let j = 0; j < 5; j++) {
        box(w / 2 + j, b + 15 - j, z, 1, 2, 2, C.limestone);
        box(-w / 2 - j - 1, b + 15 - j, z, 1, 2, 2, C.limestone);
      }
      box(w / 2 + 4, b, z, 2, 13, 2, C.masonry);
      box(-w / 2 - 6, b, z, 2, 13, 2, C.masonry);
    }
    for (let dy = 0; dy < (island.style === 0 ? 2 : 11); dy++) {
      const inset = Math.floor(dy * 0.7);
      if (w + 2 > inset * 2) box(-w / 2 - 1 + inset, b + wallHeight + 4 + dy, -d / 2 - 1, w + 2 - inset * 2, 1, d + 2, dy % 4 ? C.roof : C.gold);
    }
    if (island.style === 0) {
      for (let x = -w / 2; x < w / 2; x += 3) {
        box(x, b + wallHeight + 6, -d / 2, 1, 2, 1, C.limestone);
        box(x, b + wallHeight + 6, d / 2, 1, 2, 1, C.limestone);
      }
    }
    // Rose window: coloured glass sectors and stone tracery assembled from micro cubes.
    const roseY = b + wallHeight - 1;
    if (includeDetails) for (let v = -2.5; v <= 2.5; v += M) for (let u = -2.5; u <= 2.5; u += M) {
      const r = Math.hypot(u, v); if (r > 2.5) continue;
      const spoke = Math.abs(Math.sin(Math.atan2(v, u) * 4)) < 0.18;
      micro(u, roseY + v, d / 2 + M, r > 2.2 || spoke ? C.limestone : u * v > 0 ? C.cyan : C.violet, r > 2.2 || spoke ? 0 : 1.2);
    }
    const towers = 4 + island.style;
    const positions = [[-11, -11, 4], [11, -9, 4], [-11, 11, 3], [11, 12, 3], [0, -7, 4], [-18, 0, 3], [18, -2, 3]];
    for (let i = 0; i < towers; i++) {
      const [px, pz, radius] = positions[i];
      const x = px + Math.floor(rand(335 + i) * 3) - 1, z = pz + Math.floor(rand(345 + i) * 3) - 1;
      const height = i === 0 ? 45 + Math.floor(rand(330) * 10) : 25 + Math.floor(rand(331 + i) * 17);
      tower(x, b, z, radius, height, i + island.style);
    }
    // Asymmetric lower wings and arcaded terraces make a inhabited compound,
    // not a ring of identical turrets. The wing dimensions are independently seeded.
    const wings = [
      { x: w / 2 + 5, z: -13, w: 9 + Math.floor(rand(390) * 5), d: 18, h: 13 + Math.floor(rand(391) * 5) },
      { x: -w / 2 - 16, z: 1, w: 12, d: 13 + Math.floor(rand(392) * 6), h: 10 + Math.floor(rand(393) * 5) },
    ];
    if (island.style > 1) wings.push({ x: -12, z: -27, w: 25, d: 9, h: 12 });
    for (const wing of wings) {
      box(wing.x - 1, b - 5, wing.z - 1, wing.w + 2, 7, wing.d + 2, C.masonry);
      box(wing.x, b + 2, wing.z, wing.w, wing.h, wing.d, C.masonry);
      box(wing.x + 2, b + 3, wing.z + 2, wing.w - 4, wing.h - 2, wing.d - 4, 0);
      for (let u = 1; u < wing.w - 2; u += 4) archWindow(wing.x + u, b + 5, wing.z + wing.d - 1, 3, 6, 0.65, C.warm);
      for (let dy = 0; dy < 7; dy++) {
        const inset = Math.floor(dy * 0.7);
        if (wing.w + 2 > inset * 2) box(wing.x - 1 + inset, b + wing.h + 2 + dy, wing.z - 1, wing.w + 2 - inset * 2, 1, wing.d + 2, C.roof);
      }
      box(wing.x - 1, b + wing.h + 1, wing.z - 1, wing.w + 2, 1, wing.d + 2, C.limestone);
    }
    // A raised arched walk joins two unequal gate towers across the courtyard.
    const terraceZ = 22 + island.style % 2;
    for (let u = -19; u <= 17; u += 6) {
      box(u, b - 3, terraceZ, 2, 10, 3, C.masonry);
      for (let step = 0; step < 3; step++) {
        box(u + 2 + step, b + 3 + step, terraceZ, 1, 1, 3, C.limestone);
        box(u + 5 - step, b + 3 + step, terraceZ, 1, 1, 3, C.limestone);
      }
    }
    box(-19, b + 7, terraceZ, 40, 2, 3, C.limestone);
    for (let u = -19; u < 21; u += 3) box(u, b + 9, terraceZ + 2, 1, 1, 1, C.masonry);
    tower(-20, b, terraceZ, 2, 17 + island.style, 5);
    tower(20, b, terraceZ, 2, 22 + Math.floor(rand(398) * 7), 7);
    // A paved round forecourt carries an inset luminous seal and low stone rim.
    cylinder(0, b - 1, 22, 7, 1, C.limestone);
    for (let a = 0; a < Math.PI * 2; a += 0.025) {
      for (const r of [4, 5.5]) micro(Math.cos(a) * r, b, 22 + Math.sin(a) * r, C.violet, 0.8);
    }
    // Approach stair, terraced courtyard and a luminous circular waystone.
    for (let i = 0; i < 5; i++) box(-3, b + 3 - i, d / 2 + i, 6, 1, 1, C.limestone);
    setFrame(null);
    castles.push({ island: island.id, style: island.style, towers: towers + 2, rotation: island.rotation });
  };

  for (const island of visibleIslands) {
    const rand = (s: number) => hash(island.x, island.z, s, seed), sample = (x: number, z: number) => sampleAetherIsland(island, x, z, seed);
    if (island.role === 'citadel') castle(island);
    // Plants are scattered through a hashed fine grid, with canopy-safe spacing.
    const r = Math.ceil(island.radius + 5);
    for (let gz = Math.floor((island.z - r) / 7); gz <= Math.ceil((island.z + r) / 7); gz++) for (let gx = Math.floor((island.x - r) / 7); gx <= Math.ceil((island.x + r) / 7); gx++) {
      const x = gx * 7 + Math.floor(hash(gx, gz, 350, seed) * 5), z = gz * 7 + Math.floor(hash(gx, gz, 351, seed) * 5);
      const s = sample(x, z); if (!s || s.radial > 0.8 || (island.role === 'citadel' && s.radial < 0.76)) continue;
      const choice = hash(gx, gz, 352, seed);
      if (island.role === 'village' && choice < 0.2 && s.radial < 0.55) cottage(x - 2, s.surface, z - 2, gx + gz + 10000);
      else if (choice < config.aetherForest * (island.role === 'woodland' ? 0.95 : 0.6)) tree(x, s.surface, z, island.biome > 0.55, 360);
    }
    // Ruins and sanctuaries have their own footprints rather than smaller castles.
    if (island.role === 'ruins') {
      const b = island.altitude;
      for (let j = 0; j < 5; j++) {
        const a = j * Math.PI * 0.4, x = Math.round(island.x + Math.cos(a) * 5), z = Math.round(island.z + Math.sin(a) * 5);
        cylinder(x, b, z, 1, 4 + Math.floor(rand(370 + j) * 6), C.limestone);
      }
      box(island.x - 5, b, island.z - 1, 10, 2, 3, C.masonry);
      box(island.x - 5, b + 7, island.z - 1, 4, 2, 3, C.limestone);
    } else if (island.role === 'sanctuary') {
      for (let z = -6; z <= 6; z++) for (let x = -6; x <= 6; x++) if (Math.hypot(x, z) < 6) box(island.x + x, island.altitude - 1, island.z + z, 1, 1, 1, C.masonry);
      for (let a = 0; a < Math.PI * 2; a += 0.025) {
        for (const radius of [3.5, 5]) micro(island.x + Math.cos(a) * radius, island.altitude, island.z + Math.sin(a) * radius, C.violet, 1.1);
      }
      crystal(island.x, island.altitude, island.z, 8, 1.5, true);
    }
    if (rand(380) < config.aetherCrystals) {
      const a = rand(381) * Math.PI * 2;
      const x = Math.round(island.x + Math.cos(a) * island.radius * 0.66), z = Math.round(island.z + Math.sin(a) * island.radius * 0.5);
      const s = sample(x, z);
      if (s) {
        crystal(x, s.surface, z, 7 + Math.floor(rand(382) * 7), 1.5, rand(383) > 0.5);
        crystal(x + 2, s.surface, z + 2, 5, 1, rand(383) > 0.5);
      }
    }
    // Moss and flowers occupy tiny patches, with site-dependent colour mixtures.
    for (let j = 0; j < island.radius * 4; j++) {
      const x = Math.round(island.x + (rand(410 + j) - 0.5) * island.radius * 2), z = Math.round(island.z + (rand(610 + j) - 0.5) * island.radius * 2);
      const s = sample(x, z); if (!s || (island.role === 'citadel' && s.radial < 0.72)) continue;
      detail(x, s.surface, z, 0.25, 0.5, 0.25, C.moss);
      detail(x - M, s.surface + 0.5, z - M, 0.5, 0.125, 0.5, j % 3 ? C.warm : C.pink);
    }
    if (rand(800) < config.aetherWaterfalls) {
      const a = rand(801) * Math.PI * 2, dx = Math.cos(a), dz = Math.sin(a);
      let last: { x: number; z: number; surface: number } | null = null;
      for (let t = island.radius * 0.55; t < island.radius * 1.3; t += 0.75) {
        const x = Math.round(island.x + dx * t), z = Math.round(island.z + dz * t), s = sample(x, z);
        if (!s) break;
        last = { x, z, surface: s.surface };
        box(x, s.surface - 1, z, 2, 1, 2, C.water);
        if (Math.floor(t) % 3 === 0) detail(x, s.surface, z, 1.5, M, M, C.foam);
      }
      if (last) {
        const x = last.x + Math.round(dx), z = last.z + Math.round(dz), bottom = Math.max(2, last.surface - island.drop - 13);
        box(x, bottom, z, 2, last.surface - bottom, 1, C.water);
        for (let j = 0; j < 6; j++) stroke({ x: x + j * 0.375, y: bottom + j * 0.25, z: z + 1 }, { x: x + j * 0.375, y: last.surface, z: z + 1 }, j % 2 ? C.foam : C.cyan, j % 3 ? 0 : 0.45);
        waterfalls.push({ island: island.id, x, z, top: last.surface, bottom });
      }
    }
  }

  // At most two locally selected links per island; no global spanning-tree state
  // that would change already loaded chunks when more of the world is explored.
  const edgeIds = new Set<string>();
  for (const a of islands) {
    const neighbours = islands.filter(b => b !== a && Math.abs(b.altitude - a.altitude) < 19 && Math.hypot(b.x - a.x, b.z - a.z) < 108)
      .sort((b, c) => Math.hypot(b.x - a.x, b.z - a.z) - Math.hypot(c.x - a.x, c.z - a.z)).slice(0, 2);
    for (const b of neighbours) {
      const key = [a.id, b.id].sort().join('/'); if (edgeIds.has(key)) continue;
      edgeIds.add(key);
      const first = a.id < b.id ? a : b, second = first === a ? b : a;
      if (hash(first.x, second.z, 850, seed) > config.aetherBridges) continue;
      const start = shore(first, second, seed), end = shore(second, first, seed);
      if (!near(Math.min(start.x, end.x) - 2, Math.min(start.z, end.z) - 2, Math.abs(end.x - start.x) + 4, Math.abs(end.z - start.z) + 4)) continue;
      const length = Math.hypot(end.x - start.x, end.z - start.z);
      if (length < 4 || length > 65 || !acceptsTerrainFeature(config, (start.x + end.x) / 2, (start.z + end.z) / 2, length / 2 + 5)) continue;
      const nx = -(end.z - start.z) / length, nz = (end.x - start.x) / length;
      const stone = first.major && second.major || hash(first.x, second.x, 851, seed) < 0.3;
      let previous: { x: number; y: number; z: number }[] | null = null;
      for (let i = 0; i <= Math.ceil(length); i++) {
        const t = Math.min(1, i / length), x = start.x + (end.x - start.x) * t, z = start.z + (end.z - start.z) * t;
        const y = Math.floor(start.y + (end.y - start.y) * t - (stone ? 0 : Math.sin(t * Math.PI) * 2));
        for (let side = -1; side <= 1; side++) box(Math.round(x + nx * side), y - 1, Math.round(z + nz * side), 1, 1, 1, stone ? C.limestone : C.wood);
        const rails = [-1.6, 1.6].map(side => ({ x: x + nx * side + 0.5, y: y + 1.25, z: z + nz * side + 0.5 }));
        rails.forEach((p, index) => {
          if (previous) stroke(previous[index], p, stone ? C.gold : C.wood);
          if (i % 3 === 0) stroke({ ...p, y: y - 1 }, p, stone ? C.masonry : C.wood);
        });
        previous = rails;
        if (stone && (t < 0.14 || t > 0.86)) box(Math.round(x), y - 5, Math.round(z), 2, 4, 2, C.masonry);
      }
      bridges.push({ from: first.id, to: second.id, start, end });
    }
  }
}

function drawCitadels(canvas: AetherCanvas) {
  const {
    config, includeDetails, seed, width, depth, ox, oz,
    islands, visibleIslands, shore, bridges, waterfalls, castles,
    setFrame, transform, near, box, put, at, micro, detail, stroke, cylinder, crystal, tree, cottage,
    tone, disc, ringBox, crenels, lantern, banner,
  } = canvas;
  let variety = seed;

  // Bridge network. At most two locally selected links per island, with no
  // global spanning-tree state that would change already loaded chunks. Plans
  // are made before any drawing so trees and rocks can keep decks clear.
  const plans: AetherBridgePlan[] = [];
  const edgeIds = new Set<string>();
  for (const a of islands) {
    const neighbours = islands.filter(b => b !== a && Math.abs(b.altitude - a.altitude) < 19 && Math.hypot(b.x - a.x, b.z - a.z) < 108)
      .sort((b, c) => Math.hypot(b.x - a.x, b.z - a.z) - Math.hypot(c.x - a.x, c.z - a.z)).slice(0, 2);
    for (const b of neighbours) {
      const key = [a.id, b.id].sort().join('/'); if (edgeIds.has(key)) continue;
      edgeIds.add(key);
      const first = a.id < b.id ? a : b, second = first === a ? b : a;
      if (hash(first.x, second.z, 850, seed) > config.aetherBridges) continue;
      let start: AetherPoint = shore(first, second, seed), end: AetherPoint = shore(second, first, seed);
      let length = Math.hypot(end.x - start.x, end.z - start.z);
      if (length < 4 || length > 65 || !acceptsTerrainFeature(config, (start.x + end.x) / 2, (start.z + end.z) / 2, length / 2 + 5)) continue;
      const ux = (end.x - start.x) / length, uz = (end.z - start.z) / length, rise = end.y - start.y;
      // treadY advances one row on the dominant axis, which is more than one
      // metre along a diagonal. Reserve a full row per riser between landings.
      const flight = Math.abs(rise) / Math.max(Math.abs(ux), Math.abs(uz));
      const deficit = Math.max(0, Math.ceil(flight + BRIDGE_LANDING * 2 - length));
      if (deficit && rise > 0) end = { x: end.x + ux * deficit, y: end.y, z: end.z + uz * deficit };
      else if (deficit) start = { x: start.x - ux * deficit, y: start.y, z: start.z - uz * deficit };
      length += deficit;
      const stone = first.major && second.major || hash(first.x, second.x, 851, seed) < 0.3;
      const x0 = Math.min(start.x, end.x) - BRIDGE_PAD - 4, z0 = Math.min(start.z, end.z) - BRIDGE_PAD - 4;
      const x1 = Math.max(start.x, end.x) + BRIDGE_PAD + 5, z1 = Math.max(start.z, end.z) + BRIDGE_PAD + 5;
      if (!near(x0 - 24, z0 - 24, x1 - x0 + 48, z1 - z0 + 48)) continue;
      plans.push({ from: first.id, to: second.id, start, end, length, ux, uz, nx: -uz, nz: ux, rise, stone,
        half: stone ? 2.5 : 1.5, sag: !stone && Math.abs(rise) <= 2 ? Math.min(2, length / 14) : 0, arch: Math.min(7, length * 0.22) });
      if (near(Math.min(start.x, end.x) - 2, Math.min(start.z, end.z) - 2, Math.abs(end.x - start.x) + 4, Math.abs(end.z - start.z) + 4)) {
        bridges.push({ from: first.id, to: second.id, start, end });
      }
    }
  }
  const along = (p: AetherBridgePlan, x: number, z: number) => {
    const rx = x - p.start.x - 0.5, rz = z - p.start.z - 0.5;
    return [rx * p.ux + rz * p.uz, rx * p.nx + rz * p.nz];
  };
  // Continuous deck profile: level landings, then a uniform flight (or a rope sag).
  const railY = (p: AetherBridgePlan, s: number) => {
    const sc = clamp(s, 0, p.length);
    if (p.sag) return p.start.y + p.rise * sc / p.length - p.sag * Math.sin(Math.PI * sc / p.length);
    return p.start.y + p.rise * clamp((sc - BRIDGE_LANDING) / Math.max(1, p.length - BRIDGE_LANDING * 2));
  };
  const walkY = (p: AetherBridgePlan, s: number) => Math.round(railY(p, s));
  // Treads are parameterised along the dominant axis only, so every riser is a
  // straight row of cells even when the bridge runs diagonally.
  const treadY = (p: AetherBridgePlan, x: number, z: number) => walkY(p, Math.abs(p.ux) >= Math.abs(p.uz)
    ? (Math.floor(x) - p.start.x) / p.ux : (Math.floor(z) - p.start.z) / p.uz);
  const nearBridge = (x: number, z: number, pad: number) => plans.some(p => {
    const [s, d] = along(p, x + 0.5, z + 0.5);
    return s >= -BRIDGE_PAD - pad && s <= p.length + BRIDGE_PAD + pad && Math.abs(d) <= p.half + 1 + pad;
  });

  // Bridges: every cell within the deck band is filled from its distance to the
  // centre line, so diagonal decks have no gaps, and each tread sits on solid
  // stone or a timber stringer, so stepped flights have no open risers.
  for (const p of plans) {
    const reach = p.half + 1.5;
    const ax = p.start.x - p.ux * BRIDGE_PAD, az = p.start.z - p.uz * BRIDGE_PAD;
    const bx = p.end.x + p.ux * BRIDGE_PAD, bz = p.end.z + p.uz * BRIDGE_PAD;
    const x0 = Math.max(ox, Math.floor(Math.min(ax, bx) - reach - 1)), x1 = Math.min(ox + width - 1, Math.ceil(Math.max(ax, bx) + reach + 1));
    const z0 = Math.max(oz, Math.floor(Math.min(az, bz) - reach - 1)), z1 = Math.min(oz + depth - 1, Math.ceil(Math.max(az, bz) + reach + 1));
    const fillDown = (x: number, y: number, z: number, limit: number, color: number) => {
      for (let k = 0; k < limit && y - k >= 0 && !at(x, y - k, z); k++) put(x, y - k, z, color);
    };
    // A cell is on the parapet when one of its four neighbours leaves the band:
    // a closed, single-cell border at any heading instead of a jagged strip.
    const border = p.half - Math.max(Math.abs(p.nx), Math.abs(p.nz));
    for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
      const [s, d] = along(p, x + 0.5, z + 0.5), ad = Math.abs(d);
      if (s < -BRIDGE_PAD || s > p.length + BRIDGE_PAD || ad > p.half + 1) continue;
      const y = treadY(p, x, z), pad = s < 0 || s > p.length, edge = Math.min(s, p.length - s);
      if (ad > p.half) {
        // Retaining curb wherever the approach is cut below the neighbouring ground.
        for (let yy = y; yy < y + 4; yy++) if (at(x, yy, z)) put(x, yy, z, C.masonry);
        continue;
      }
      // Headroom through terrain: the approach becomes a cutting, lined where it tunnels.
      for (let yy = y; yy < y + 4; yy++) put(x, yy, z, 0);
      if (at(x, y + 4, z)) put(x, y + 4, z, C.masonry);
      if (p.stone) {
        const parapet = ad > border && !pad;
        put(x, y - 1, z, parapet ? C.limestone : tone(C.limestone, (Math.floor(s) & 1) * 0.6));
        if (parapet) {
          put(x, y, z, C.limestone);
          const post = Math.abs(s - Math.round(s / 6) * 6) < 0.5 && edge > 1;
          if (post) put(x, y + 1, z, C.limestone);
          if (post && Math.round(s / 6) % 2 === 0) lantern(x, y + 2, z);
        }
        if (pad) fillDown(x, y - 2, z, 5, C.masonry);
        else {
          // Segmental arch: deep spandrels at the abutments, a slender crown.
          const u = 2 * clamp(s / p.length) - 1;
          const thick = 1 + Math.round(p.arch * (1 - Math.sqrt(Math.max(0, 1 - u * u))));
          for (let k = 2; k <= thick + 1; k++) put(x, y - k, z, C.masonry);
          if (edge < 2.5) fillDown(x, y - thick - 2, z, 7, C.masonry);
        }
      } else {
        put(x, y - 1, z, Math.floor(s) & 1 ? C.wood : shade(C.wood, 0.86));
        if (pad) fillDown(x, y - 2, z, 4, C.bark);
        else if (!p.sag || ad > p.half - 1 || Math.floor(s) % 3 === 0) put(x, y - 2, z, C.bark);
      }
    }
    // Newel posts with lanterns on both landings anchor the deck to the islands.
    for (const [s, sign] of [[-1, -1], [-1, 1], [p.length + 1, -1], [p.length + 1, 1]]) {
      const px = p.start.x + 0.5 + p.ux * s + p.nx * sign * (p.half + 0.5), pz = p.start.z + 0.5 + p.uz * s + p.nz * sign * (p.half + 0.5);
      const x = Math.floor(px), z = Math.floor(pz), y = s < 0 ? walkY(p, 0) : walkY(p, p.length);
      if (x < ox || x >= ox + width || z < oz || z >= oz + depth) continue;
      put(x, y, z, p.stone ? C.limestone : C.bark); put(x, y + 1, z, p.stone ? C.limestone : C.bark);
      for (let k = 1; k < 5 && !at(x, y - k, z); k++) put(x, y - k, z, p.stone ? C.masonry : C.bark);
      lantern(x, y + 2, z);
    }
    // Timber bridges get posts every two metres and a continuous rope handrail.
    if (!p.stone && includeDetails) for (const sign of [-1, 1]) {
      let previous: AetherPoint | null = null;
      for (let s = 0; s <= p.length + 0.01; s = Math.min(p.length, s + 2) + (s >= p.length ? 1 : 0)) {
        const px = p.start.x + 0.5 + p.ux * s + p.nx * sign * 1.2, pz = p.start.z + 0.5 + p.uz * s + p.nz * sign * 1.2;
        const top = { x: px, y: railY(p, s) + 1.125, z: pz };
        stroke({ x: px, y: treadY(p, px, pz), z: pz }, top, C.bark);
        if (previous) stroke(previous, top, C.wood);
        previous = top;
      }
    }
  }

  const archWindow = (x: number, y: number, z: number, w: number, h: number, glow: number, color: number) => {
    for (let dy = 0; dy < h; dy++) {
      const inset = Math.max(0, dy - h + 3);
      const span = w - inset * 2; if (span <= 0) continue;
      box(x + inset, y + dy, z, span, 1, 1, C.shadow);
      detail(x + inset + 0.25, y + dy + 0.125, z + 1, Math.max(0.125, span - 0.5), 0.75, M, color, glow);
    }
    for (let u = 0; u <= w; u += Math.max(1, Math.floor(w / 2))) detail(x + u - M, y, z + 1.125, M, h - Math.max(0, u === w / 2 ? 1 : 2), M, C.limestone);
  };
  const tower = (x: number, y: number, z: number, radius: number, height: number, salt: number, kind: TowerKind = 'spire', square = false, flag = 0) => {
    const r2 = radius * 2 + 1;
    if (square) {
      box(x - radius - 1, y - 4, z - radius - 1, r2 + 2, 6, r2 + 2, C.masonry);
      ringBox(x - radius, y + 2, z - radius, r2, height - 2, r2, C.masonry);
      // Quoins: alternating dressed stones up every corner.
      for (let dy = 2; dy < height; dy += 2) for (const [cx, cz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) box(x + cx * radius, y + dy, z + cz * radius, 1, 1, 1, C.limestone);
    } else {
      cylinder(x, y - 4, z, radius + 1, 6, C.masonry);
      cylinder(x, y + 2, z, radius, height - 2, C.masonry, true);
    }
    const band = 6 + salt % 3;
    for (let dy = 6; dy < height - 3; dy += band) {
      if (square) ringBox(x - radius - 1, y + dy, z - radius - 1, r2 + 2, 1, r2 + 2, C.limestone);
      else cylinder(x, y + dy, z, radius + 1, 1, C.limestone, true);
      archWindow(x - 1, y + dy + 1, z + radius, 3, Math.min(5, band - 1), 0.7, (dy + salt) % 3 ? C.warm : C.cyan);
      // Slit windows on all four elevations, not only the camera-facing facade.
      box(x + radius, y + dy + 2, z, 1, 3, 1, C.shadow);
      detail(x + radius + 1, y + dy + 2.25, z + 0.25, M, 1.5, 0.5, C.warm, 0.8);
      box(x - radius, y + dy + 2, z, 1, 3, 1, C.shadow);
      detail(x - radius - M, y + dy + 2.25, z + 0.25, M, 1.5, 0.5, C.warm, 0.8);
    }
    const top = y + height;
    const finial = (yy: number, h = 3) => detail(x + 0.375, yy, z + 0.375, 0.25, h, 0.25, C.gold);
    const cap = (yy: number, h: number) => square ? box(x - radius - 1, yy, z - radius - 1, r2 + 2, h, r2 + 2, C.limestone) : cylinder(x, yy, z, radius + 1, h, C.limestone);
    if (kind === 'spire') {
      cap(top, 2);
      const spire = Math.round((10 + radius * 2 + salt % 6) * (0.8 + hash(x, z, salt + 370, variety) * 0.5));
      for (let dy = 0; dy < spire; dy++) {
        const r = Math.max(0, Math.floor((radius + 1) * (1 - dy / spire)));
        if (square) box(x - r, top + 2 + dy, z - r, r * 2 + 1, 1, r * 2 + 1, dy % 6 ? C.roof : C.gold);
        else cylinder(x, top + 2 + dy, z, r, 1, dy % 6 ? C.roof : C.gold);
      }
      finial(top + spire + 2);
      // Lucarnes: little gabled windows breaking the cone.
      const ly = top + 2 + Math.floor(spire * 0.22), lr = Math.floor((radius + 1) * 0.78);
      if (lr >= 2) for (const [dx, dz] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) {
        box(x + dx * lr, ly, z + dz * lr, 1, 2, 1, C.limestone);
        box(x + dx * lr, ly + 2, z + dz * lr, 1, 1, 1, C.roof);
        detail(x + dx * lr + (dx > 0 ? 1 : dx < 0 ? -M : 0.375), ly + 0.375, z + dz * lr + (dz > 0 ? 1 : dz < 0 ? -M : 0.375),
          dx ? M : 0.25, 0.875, dz ? M : 0.25, C.warm, 0.8);
      }
      if (square) for (const [cx, cz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        box(x + cx * (radius + 1), top + 2, z + cz * (radius + 1), 1, 2, 1, C.limestone);
        detail(x + cx * (radius + 1) + 0.375, top + 4, z + cz * (radius + 1) + 0.375, 0.25, 1, 0.25, C.gold);
      } else for (const [dx, dz] of [[radius, 0], [-radius, 0], [0, radius], [0, -radius]]) box(x + dx, top - 1, z + dz, 1, 4, 1, C.limestone);
    } else if (kind === 'battlement') {
      if (square) {
        box(x - radius - 1, top - 1, z - radius - 1, r2 + 2, 1, r2 + 2, C.limestone);
        ringBox(x - radius - 1, top, z - radius - 1, r2 + 2, 1, r2 + 2, C.masonry);
        crenels(x - radius - 1, top + 1, z - radius - 1, r2 + 2, r2 + 2, C.masonry);
        // Corbelled bartizans with conical caps on every corner.
        for (const [cx, cz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
          const tx = x + cx * (radius + 2), tz = z + cz * (radius + 2);
          box(tx, top - 3, tz, 1, 4, 1, C.masonry);
          detail(tx + 0.25, top - 3.5, tz + 0.25, 0.5, 0.5, 0.5, C.limestone);
          box(tx, top + 1, tz, 1, 2, 1, C.roof);
          detail(tx + 0.375, top + 3, tz + 0.375, 0.25, 1, 0.25, C.gold);
        }
      } else {
        cylinder(x, top - 1, z, radius + 1, 1, C.limestone);
        for (let dz = -radius - 2; dz <= radius + 2; dz++) for (let dx = -radius - 2; dx <= radius + 2; dx++) {
          const distance = Math.hypot(dx, dz);
          if (distance > radius + 1.6 || distance < radius + 0.6) continue;
          box(x + dx, top, z + dz, 1, 1, 1, C.masonry);
          if (((dx + dz) & 1) === 0) box(x + dx, top + 1, z + dz, 1, 1, 1, C.masonry);
        }
        // Machicolation corbels under the overhanging parapet.
        for (let k = 0; k < 12; k++) {
          const a = k * Math.PI / 6;
          detail(Math.round((x + 0.375 + Math.cos(a) * (radius + 1.3)) * 8) / 8, top - 0.75, Math.round((z + 0.375 + Math.sin(a) * (radius + 1.3)) * 8) / 8, 0.25, 0.75, 0.25, C.limestone);
        }
        if (radius >= 3) {
          const tx = x + radius - 1, tz = z - radius + 1;
          cylinder(tx, top, tz, 1, 4, C.masonry);
          cylinder(tx, top + 4, tz, 1, 1, C.roof);
          box(tx, top + 5, tz, 1, 3, 1, C.roof);
          detail(tx + 0.375, top + 8, tz + 0.375, 0.25, 1.5, 0.25, C.gold);
        }
      }
      if (flag) banner(x, top, z, flag);
    } else if (kind === 'dome') {
      cap(top, 1);
      cylinder(x, top + 1, z, radius, 2, C.masonry);
      for (const [dx, dz] of [[0, radius], [0, -radius], [radius, 0], [-radius, 0]]) box(x + dx, top + 1, z + dz, 1, 1, 1, C.shadow);
      const dh = radius * 2 + 5;
      for (let dy = 0; dy < dh; dy++) {
        const t = dy / dh;
        const profile = t < 0.38 ? 1 + 0.3 * Math.sin(t / 0.38 * Math.PI / 2) : 1.3 * Math.cos((t - 0.38) / 0.62 * Math.PI / 2);
        disc(x, top + 3 + dy, z, (radius + 0.4) * profile, 1, dy % 4 === 3 ? C.gold : C.roof);
      }
      finial(top + 3 + dh, 2.5);
      detail(x + 0.25, top + 4 + dh, z + 0.25, 0.5, 0.5, 0.5, C.gold);
    } else {
      // Belfry: open arched stage with a bell, under a low pyramid or cone.
      cap(top, 1);
      if (square) ringBox(x - radius, top + 1, z - radius, r2, 4, r2, C.masonry);
      else cylinder(x, top + 1, z, radius, 4, C.masonry, true);
      box(x - 1, top + 1, z + radius - 1, 3, 3, 2, 0); box(x - 1, top + 1, z - radius, 3, 3, 2, 0);
      box(x + radius - 1, top + 1, z - 1, 2, 3, 3, 0); box(x - radius, top + 1, z - 1, 2, 3, 3, 0);
      detail(x + 0.125, top + 2.125, z + 0.125, 0.75, 0.875, 0.75, C.gold);
      cap(top + 5, 1);
      const rh = radius + 3;
      for (let dy = 0; dy < rh; dy++) {
        const r = Math.floor((radius + 1) * (1 - dy / rh));
        if (square) box(x - r, top + 6 + dy, z - r, r * 2 + 1, 1, r * 2 + 1, C.roof);
        else cylinder(x, top + 6 + dy, z, r, 1, C.roof);
      }
      finial(top + 6 + rh, 2);
    }
  };
  const castlePaths = new Map<string, { ax: number; az: number; bx: number; bz: number }>();
  const castle = (island: AetherIsland) => {
    const b = island.altitude, rand = (s: number) => hash(island.x, island.z, s, seed);
    const pick = <T,>(list: T[], salt: number) => list[Math.floor(rand(salt) * list.length)];
    variety = Math.floor(rand(300) * 0x7fffffff);
    const stone = pick(STONES, 309), heraldry = pick(HERALDRY, 315);
    setFrame(island, new Map([[C.masonry, stone[0]], [C.limestone, stone[1]], [C.roof, pick(ROOFS, 312)],
      [C.gold, pick(METALS, 313)], [C.cyan, pick(GLASS, 314)]]));
    // Theme: 0 gothic spires, 1 fortress, 2 domed, 3 eclectic.
    const theme = Math.floor(rand(311) * 4), mirror = rand(316) < 0.5 ? -1 : 1;
    const kinds = ([['spire', 'spire', 'belfry', 'spire'], ['battlement', 'battlement', 'spire', 'battlement'],
      ['dome', 'spire', 'dome', 'belfry'], ['spire', 'battlement', 'dome', 'belfry']] as TowerKind[][])[theme];
    const squareChance = [0.1, 0.6, 0.15, 0.35][theme];
    const localSample = (x: number, z: number) => { const r = transform(x, z, 1, 1); return sampleAetherIsland(island, r.x, r.z, seed); };
    const w = island.style === 0 ? 22 : island.style === 1 ? 12 : 16;
    const d = island.style === 0 ? 18 : island.style === 1 ? 28 : 22 + Math.floor(rand(308) * 3) * 2;
    const wallHeight = (island.style === 0 ? 17 : 23) + Math.floor(rand(310) * 10);
    // Plinth with a dressed top course and a parapet; merlons on fortresses.
    box(-w / 2 - 2, b - 2, -d / 2 - 3, w + 4, 6, d + 6, C.masonry);
    ringBox(-w / 2 - 2, b + 3, -d / 2 - 3, w + 4, 1, d + 6, C.limestone);
    ringBox(-w / 2 - 2, b + 4, -d / 2 - 3, w + 4, 1, d + 6, C.masonry);
    if (theme === 1 || theme === 3) crenels(-w / 2 - 2, b + 5, -d / 2 - 3, w + 4, d + 6, C.masonry);
    box(-4, b + 4, d / 2 + 2, 8, 2, 1, 0);
    // Nave: hollow hall on the plinth floor, with string courses outside.
    box(-w / 2, b + 4, -d / 2, w, wallHeight, d, C.masonry);
    box(-w / 2 + 2, b + 4, -d / 2 + 2, w - 4, wallHeight - 1, d - 4, 0);
    ringBox(-w / 2, b + 13, -d / 2, w, 1, d, C.limestone);
    ringBox(-w / 2, b + wallHeight + 3, -d / 2, w, 1, d, C.limestone);
    // Interior arcade, chandeliers and a crystal altar for visitors.
    const crossing = 4 + island.style > 4;
    for (let z = -d / 2 + 4; z <= d / 2 - 5; z += 5) for (const x of [-w / 2 + 3, w / 2 - 4]) {
      if (!crossing || Math.abs(z + 7) >= 6 || Math.abs(x) >= 6) box(x, b + 4, z, 1, wallHeight - 1, 1, C.limestone);
    }
    crystal(0, b + 4, d / 2 - 6, 5, 1, true);
    if (includeDetails) for (const cz of crossing ? [d / 4] : [-d / 4, d / 4]) {
      const cy = b + wallHeight - 4;
      stroke({ x: 0, y: cy, z: cz }, { x: 0, y: b + wallHeight + 2.875, z: cz }, C.gold);
      for (let a = 0; a < Math.PI * 2; a += 0.2) micro(Math.cos(a) * 1.25, cy, cz + Math.sin(a) * 1.25, C.warm, 1);
    }
    // Portal: pointed opening, projecting archivolt, open timber leaves.
    for (let dy = 0; dy < 8; dy++) box(-2 + Math.max(0, dy - 5), b + 4 + dy, d / 2 - 2, 4 - Math.max(0, dy - 5) * 2, 1, 2, 0);
    for (let dy = 0; dy < 7; dy++) { box(-3, b + 4 + dy, d / 2, 1, 1, 1, C.limestone); box(2, b + 4 + dy, d / 2, 1, 1, 1, C.limestone); }
    box(-2, b + 11, d / 2, 1, 1, 1, C.limestone); box(1, b + 11, d / 2, 1, 1, 1, C.limestone);
    box(-1, b + 12, d / 2, 2, 1, 1, C.gold);
    detail(-2, b + 4, d / 2 - 2, 0.25, 5.5, 1.75, C.wood); detail(1.75, b + 4, d / 2 - 2, 0.25, 5.5, 1.75, C.wood);
    lantern(-3, b + 11, d / 2); lantern(2, b + 11, d / 2);
    for (let x = -w / 2 + 1; x < w / 2; x += 5) archWindow(x, b + 15, d / 2 - 1, 3, 8, 1, C.cyan);
    for (let z = -d / 2; z < d / 2; z += 6) {
      box(-w / 2 - 2, b, z, 2, wallHeight + 5, 2, C.limestone);
      box(w / 2, b, z, 2, wallHeight + 5, 2, C.limestone);
      // Side aisle glazing and stepped flying buttresses.
      box(w / 2 - 1, b + 9, z + 2, 1, 8, 2, C.shadow);
      detail(w / 2, b + 9.25, z + 2.25, M, 6, 1.25, C.cyan, 0.75);
      box(-w / 2, b + 9, z + 2, 1, 8, 2, C.shadow);
      detail(-w / 2 - M, b + 9.25, z + 2.25, M, 6, 1.25, C.cyan, 0.75);
      for (let j = 0; j < 5; j++) {
        box(w / 2 + j, b + 15 - j, z, 1, 2, 2, C.limestone);
        box(-w / 2 - j - 1, b + 15 - j, z, 1, 2, 2, C.limestone);
      }
      box(w / 2 + 4, b, z, 2, 13, 2, C.masonry);
      box(-w / 2 - 6, b, z, 2, 13, 2, C.masonry);
      detail(w / 2 + 4.375, b + 13, z + 0.375, 1.25, 1.5, 1.25, C.gold);
      detail(-w / 2 - 5.625, b + 13, z + 0.375, 1.25, 1.5, 1.25, C.gold);
    }
    let roofTop = b + wallHeight + 4;
    for (let dy = 0; dy < (island.style === 0 ? 2 : 11); dy++) {
      const inset = Math.floor(dy * 0.7);
      if (w + 2 > inset * 2) { box(-w / 2 - 1 + inset, b + wallHeight + 4 + dy, -d / 2 - 1, w + 2 - inset * 2, 1, d + 2, dy % 4 ? C.roof : C.gold); roofTop = b + wallHeight + 5 + dy; }
    }
    if (island.style === 0) {
      for (let x = -w / 2; x < w / 2; x += 3) {
        box(x, b + wallHeight + 6, -d / 2, 1, 2, 1, C.limestone);
        box(x, b + wallHeight + 6, d / 2, 1, 2, 1, C.limestone);
      }
    } else {
      // Dormers along both roof slopes.
      for (let z = -d / 2 + 3; z < d / 2 - 3; z += 6) for (const side of [-1, 1]) {
        const x = side < 0 ? -w / 2 + 1 : w / 2 - 2;
        box(x, b + wallHeight + 6, z, 1, 2, 2, C.limestone);
        box(x, b + wallHeight + 8, z, 1, 1, 2, C.roof);
        detail(side < 0 ? x - M : x + 1, b + wallHeight + 6.375, z + 0.5, M, 1.125, 1, C.warm, 0.8);
      }
      if (theme !== 1) {
        // Crossing flèche on the ridge.
        box(-1, roofTop, -1, 2, 3, 2, C.limestone);
        detail(-0.75, roofTop + 0.5, 1, 1.5, 1.75, M, C.warm, 0.8);
        detail(-0.75, roofTop + 0.5, -1 - M, 1.5, 1.75, M, C.warm, 0.8);
        box(-1, roofTop + 3, -1, 2, 4, 2, C.roof);
        box(-1, roofTop + 5, -1, 2, 1, 2, C.gold);
        detail(-0.25, roofTop + 7, -0.25, 0.5, 2.5, 0.5, C.roof);
        detail(-0.125, roofTop + 9.5, -0.125, 0.25, 1.5, 0.25, C.gold);
      }
    }
    // Rose window: coloured glass sectors and stone tracery assembled from micro cubes.
    const roseY = b + wallHeight - 1;
    if (includeDetails) for (let v = -2.5; v <= 2.5; v += M) for (let u = -2.5; u <= 2.5; u += M) {
      const r = Math.hypot(u, v); if (r > 2.5) continue;
      const spoke = Math.abs(Math.sin(Math.atan2(v, u) * 4)) < 0.18;
      micro(u, roseY + v, d / 2 + M, r > 2.2 || spoke ? C.limestone : u * v > 0 ? C.cyan : C.violet, r > 2.2 || spoke ? 0 : 1.2);
    }
    const towers = 4 + island.style;
    let towerCount = towers;
    const positions = [[-11, -11, 4], [11, -9, 4], [-11, 11, 3], [11, 12, 3], [0, -7, 4], [-18, 0, 3], [18, -2, 3]];
    for (let i = 0; i < towers; i++) {
      const [px, pz, radius] = positions[i];
      const x = px + Math.floor(rand(335 + i) * 3) - 1, z = pz + Math.floor(rand(345 + i) * 3) - 1;
      const height = i === 0 ? 45 + Math.floor(rand(330) * 10) : 25 + Math.floor(rand(331 + i) * 17);
      const kind = i === 0 ? kinds[0] : kinds[Math.floor(rand(1000 + i) * kinds.length)];
      const square = rand(1010 + i) < (i === 0 && theme === 1 ? 1 : squareChance);
      tower(mirror * x, b, z, radius, height, i + island.style, kind, square, heraldry);
    }
    // Asymmetric lower wings with their own doors, steps and chimneys.
    const wings = [
      { x: w / 2 + 5, z: -13, w: 9 + Math.floor(rand(390) * 5), d: 18, h: 13 + Math.floor(rand(391) * 5) },
      { x: -w / 2 - 16, z: 1, w: 12, d: 13 + Math.floor(rand(392) * 6), h: 10 + Math.floor(rand(393) * 5) },
    ];
    if (island.style > 1) wings.push({ x: -12, z: -27, w: 25, d: 9, h: 12 });
    for (const [index, wing] of wings.entries()) {
      const wx = mirror > 0 ? wing.x : -wing.x - wing.w;
      box(wx - 1, b - 5, wing.z - 1, wing.w + 2, 7, wing.d + 2, C.masonry);
      box(wx, b + 2, wing.z, wing.w, wing.h, wing.d, C.masonry);
      box(wx + 2, b + 3, wing.z + 2, wing.w - 4, wing.h - 2, wing.d - 4, 0);
      for (let u = 1; u < wing.w - 2; u += 4) archWindow(wx + u, b + 5, wing.z + wing.d - 1, 3, 6, 0.65, C.warm);
      const flat = theme === 1 && index === 0;
      if (flat) {
        box(wx - 1, b + wing.h + 2, wing.z - 1, wing.w + 2, 1, wing.d + 2, C.limestone);
        crenels(wx - 1, b + wing.h + 3, wing.z - 1, wing.w + 2, wing.d + 2, C.masonry);
      } else for (let dy = 0; dy < 7; dy++) {
        const inset = Math.floor(dy * 0.7);
        if (wing.w + 2 > inset * 2) box(wx - 1 + inset, b + wing.h + 2 + dy, wing.z - 1, wing.w + 2 - inset * 2, 1, wing.d + 2, C.roof);
      }
      box(wx - 1, b + wing.h + 1, wing.z - 1, wing.w + 2, 1, wing.d + 2, C.limestone);
      const chimney = wx + (index % 2 ? 2 : wing.w - 3);
      box(chimney, b + wing.h + 2, wing.z + 2, 1, 7, 1, C.masonry);
      detail(chimney - M, b + wing.h + 9, wing.z + 2 - M, 1.25, 0.25, 1.25, C.limestone);
      // Side door in the wing's outer wall, reached from its base ledge by one step.
      if (index < 2) {
        const east = wx > 0, doorZ = wing.z + Math.floor(wing.d / 2) - 1;
        box(east ? wx + wing.w - 2 : wx, b + 2, doorZ, 2, 3, 2, 0);
        box(east ? wx + wing.w + 1 : wx - 2, b - 2, doorZ, 1, 3, 2, C.limestone);
        lantern(east ? wx + wing.w : wx - 1, b + 2, doorZ - 1);
      }
    }
    // Grand stair: three one-metre risers from the plinth deck down to the court,
    // built solid to the ground and framed by stepped cheek walls and newel lanterns.
    const stairZ = d / 2 + 3;
    for (let k = 0; k < 3; k++) {
      box(-4, b - 3, stairZ + k, 8, 6 - k, 1, k % 2 ? C.limestone : tone(C.limestone, 0.3));
      box(-5, b - 3, stairZ + k, 1, 7 - k, 1, C.masonry);
      box(4, b - 3, stairZ + k, 1, 7 - k, 1, C.masonry);
      box(-4, b + 3 - k, stairZ + k, 8, 4, 1, 0);
    }
    // Paved court between the stair and the gate arcade.
    const courtZ = stairZ + 3, terraceZ = Math.max(22 + island.style % 2, courtZ + 7);
    for (let z = courtZ; z < terraceZ; z++) for (let x = -6; x < 6; x++) {
      box(x, b - 3, z, 1, 2, 1, C.masonry);
      box(x, b - 1, z, 1, 1, 1, (x + z) & 1 ? C.limestone : tone(C.masonry, 0.8));
      box(x, b, z, 1, 4, 1, 0);
    }
    for (const x of [-5, 4]) { box(x, b - 3, stairZ + 3, 1, 4, 1, C.limestone); lantern(x, b + 1, stairZ + 3); }
    const centreZ = Math.floor((courtZ + terraceZ) / 2);
    if (rand(1020) < 0.5) {
      // Fountain: stone basin, pool and a four-way spray.
      for (let z = centreZ - 3; z < centreZ + 3; z++) for (let x = -3; x < 3; x++) {
        const r = Math.hypot(x + 0.5, z + 0.5 - centreZ);
        if (r < 1.6) box(x, b - 1, z, 1, 1, 1, C.water);
        else if (r < 2.7) box(x, b, z, 1, 1, 1, C.limestone);
      }
      box(-1, b - 1, centreZ - 1, 2, 3, 2, C.limestone);
      if (includeDetails) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        for (let t = 0; t <= 1.9; t += M) micro(dx * t, b + 2.25 + t * 0.9 - t * t * 0.95, centreZ + dz * t, t % 0.5 < M ? C.foam : C.water, 0.3);
      }
    } else {
      const ring = Math.min(5, (terraceZ - courtZ) / 2 - 0.5);
      for (let a = 0; a < Math.PI * 2; a += 0.025) {
        for (const r of [ring - 1.5, ring]) micro(Math.cos(a) * r, b, centreZ + Math.sin(a) * r, C.violet, 0.8);
      }
    }
    // Gate arcade: symmetric piers leave a wide central arch over the approach.
    if ([-21, 0, 20].every(x => localSample(x, terraceZ + 1))) {
      for (const u of [-18, -12, -6, 4, 10, 16]) box(u, b - 3, terraceZ, 2, 10, 3, C.masonry);
      const arch = (x0: number, x1: number, spring: number) => {
        const mid = (x0 + x1) / 2, half = (x1 - x0) / 2;
        for (let x = x0; x < x1; x++) {
          const open = spring + Math.round(Math.sqrt(Math.max(0, half * half - (x + 0.5 - mid) ** 2)));
          box(x, open, terraceZ, 1, b + 7 - open, 3, C.limestone);
        }
      };
      arch(-16, -12, b + 4); arch(-10, -6, b + 4); arch(-4, 4, b + 2); arch(6, 10, b + 4); arch(12, 16, b + 4);
      box(-20, b + 7, terraceZ, 40, 2, 3, C.limestone);
      for (let u = -20; u < 20; u += 2) { box(u, b + 9, terraceZ, 1, 1, 1, C.masonry); box(u, b + 9, terraceZ + 2, 1, 1, 1, C.masonry); }
      detail(-0.75, b + 4.25, terraceZ + 3, 1.5, 2.5, M, heraldry);
      detail(-0.75, b + 6.5, terraceZ + 3, 1.5, 0.25, M, C.gold);
      tower(-20, b, terraceZ + 1, 2, 17 + island.style, 5, kinds[Math.floor(rand(1030) * kinds.length)], false, heraldry);
      tower(20, b, terraceZ + 1, 2, 22 + Math.floor(rand(398) * 7), 7, kinds[Math.floor(rand(1031) * kinds.length)], false, heraldry);
      towerCount += 2;
    }
    // A worn path leads from the gate to the island rim, following the terrain.
    let pathEnd = terraceZ;
    for (let z = terraceZ; z < terraceZ + 60; z++) {
      const row = [-2, -1, 0, 1].map(x => localSample(x, z));
      if (!row.every(s => s !== null)) break;
      for (const [i, s] of row.entries()) {
        const x = i - 2;
        box(x, s.surface - 1, z, 1, 1, 1, tone(0x8c8170, hash(island.x + x, island.z + z, 1040, seed)));
      }
      pathEnd = z;
    }
    const a = transform(0, terraceZ, 0, 0), e = transform(0, pathEnd, 0, 0);
    castlePaths.set(island.id, { ax: a.x, az: a.z, bx: e.x, bz: e.z });
    setFrame(null);
    castles.push({ island: island.id, style: island.style, towers: towerCount, rotation: island.rotation });
  };
  // Ruins: cracked pavement, a broken colonnade, a fallen column and a rune stone.
  const ruins = (island: AetherIsland) => {
    setFrame(island);
    const rand = (s: number) => hash(island.x, island.z, s, seed);
    const ground = (x: number, z: number) => { const r = transform(x, z, 1, 1); return sampleAetherIsland(island, r.x, r.z, seed)?.surface; };
    const span = island.radius > 24 ? 4 : 3;
    for (let z = -span * 2; z <= span * 2; z++) for (let x = -4; x <= 4; x++) {
      const h = hash(island.x + x, island.z + z, 1100, seed), g = ground(x, z);
      if (g !== undefined && h > 0.25) box(x, g - 1, z, 1, 1, 1, h < 0.4 ? C.moss : tone(C.limestone, h));
    }
    for (const side of [-1, 1]) {
      let previous: number | null = null;
      for (let k = -1; k <= 1; k++) {
        const x = side * 3, z = k * span, g = ground(x, z); if (g === undefined) { previous = null; continue; }
        const intact = rand(1110 + k * 2 + side) < 0.55, h = intact ? 6 : 2 + Math.floor(rand(1120 + k * 2 + side) * 3);
        box(x - 1, g, z - 1, 3, 1, 3, C.limestone);
        box(x, g + 1, z, 1, h - 1, 1, C.limestone);
        if (intact) {
          box(x - 1, g + h, z - 1, 3, 1, 3, C.limestone);
          if (previous !== null) box(x, Math.max(previous, g + h) + 1, z - span, 1, 1, span + 1, C.limestone);
          previous = g + h;
        } else {
          detail(x, g + h, z, 0.625, 0.375, 0.5, C.limestone);
          detail(x + 0.25, g + h + 0.375, z + 0.125, 0.5, 0.25, 0.375, C.moss);
          previous = null;
        }
      }
    }
    // Broken arch closing the far end of the nave.
    const az = span * 2 + 1, ag = ground(0, az);
    if (ag !== undefined) {
      box(-3, ag, az, 1, 6, 1, C.limestone); box(2, ag, az, 1, 3 + Math.floor(rand(1130) * 3), 1, C.limestone);
      box(-2, ag + 5, az, 2, 1, 1, C.limestone); detail(0, ag + 5, az, 0.5, 0.5, 1, C.limestone);
    }
    // Fallen drums of a toppled column, mossy on top.
    for (let j = 0; j < 3; j++) {
      const x = -6 - (j % 2), z = -2 + j * 2, g = ground(x, z); if (g === undefined) continue;
      box(x, g, z, 1, 1, 2 - (j === 2 ? 1 : 0), C.limestone);
      detail(x, g + 1, z + 0.25, 1, M, 1.25, C.moss);
    }
    // Rune stone with glowing glyphs.
    const rg = ground(0, 0);
    if (rg !== undefined) {
      box(0, rg, 0, 1, 3, 1, C.strata);
      for (let j = 0; j < 6; j++) {
        micro(0.25 + (j % 2) * 0.375, rg + 0.5 + Math.floor(j / 2) * 0.75, 1, C.violet, 1);
        micro(0.25 + (j % 2) * 0.375, rg + 0.625 + Math.floor(j / 2) * 0.75, 1, C.violet, 1);
      }
    }
    for (let j = 0; j < 8; j++) {
      const x = Math.round((rand(1140 + j) - 0.5) * 14), z = Math.round((rand(1150 + j) - 0.5) * 14), g = ground(x, z);
      if (g !== undefined) box(x, g, z, 1, 1, 1, j % 3 ? tone(C.limestone, rand(1160 + j)) : C.moss);
    }
    setFrame(null);
  };
  const well = (x: number, y: number, z: number) => {
    box(x - 1, y - 1, z - 1, 3, 2, 3, C.masonry);
    box(x, y - 1, z, 1, 1, 1, C.water); box(x, y, z, 1, 1, 1, 0);
    box(x - 1, y + 1, z, 1, 2, 1, C.wood); box(x + 1, y + 1, z, 1, 2, 1, C.wood);
    box(x - 1, y + 3, z, 3, 1, 1, C.wood);
    box(x - 2, y + 4, z - 1, 5, 1, 3, C.roof); box(x - 1, y + 5, z - 1, 3, 1, 3, C.roof);
    stroke({ x: x + 0.5, y: y + 3, z: z + 0.5 }, { x: x + 0.5, y: y + 1.5, z: z + 0.5 }, C.bark);
    detail(x + 0.375, y + 1.125, z + 0.375, 0.25, 0.375, 0.25, C.wood);
  };
  const segmentDistance = (px: number, pz: number, s: { ax: number; az: number; bx: number; bz: number }) => {
    const vx = s.bx - s.ax, vz = s.bz - s.az, l2 = vx * vx + vz * vz || 1;
    const t = clamp(((px - s.ax) * vx + (pz - s.az) * vz) / l2);
    return Math.hypot(px - s.ax - vx * t, pz - s.az - vz * t);
  };

  for (const island of visibleIslands) {
    const rand = (s: number) => hash(island.x, island.z, s, seed), sample = (x: number, z: number) => sampleAetherIsland(island, x, z, seed);
    if (island.role === 'citadel') castle(island);
    else if (island.role === 'ruins') ruins(island);
    else if (island.role === 'village') { const s = sample(island.x, island.z); if (s) well(island.x, s.surface, island.z); }
    const path = castlePaths.get(island.id);
    const clearing = island.role === 'ruins' || island.role === 'sanctuary' ? Math.min(10, island.radius * 0.45) : island.role === 'village' ? 5 : 0;
    const blocked = (x: number, z: number, pad: number) => nearBridge(x, z, pad)
      || (path !== undefined && segmentDistance(x + 0.5, z + 0.5, path) < 2.5 + pad)
      || Math.hypot(x - island.x, z - island.z) < clearing + pad;
    // Plants are scattered through a hashed fine grid, with canopy-safe spacing.
    const r = Math.ceil(island.radius + 5);
    for (let gz = Math.floor((island.z - r) / 7); gz <= Math.ceil((island.z + r) / 7); gz++) for (let gx = Math.floor((island.x - r) / 7); gx <= Math.ceil((island.x + r) / 7); gx++) {
      const x = gx * 7 + Math.floor(hash(gx, gz, 350, seed) * 5), z = gz * 7 + Math.floor(hash(gx, gz, 351, seed) * 5);
      const s = sample(x, z); if (!s || s.radial > 0.8 || (island.role === 'citadel' && s.radial < 0.76)) continue;
      const choice = hash(gx, gz, 352, seed);
      if (island.role === 'village' && choice < 0.2 && s.radial < 0.55) { if (!blocked(x - 2, z - 2, 5)) cottage(x - 2, s.surface, z - 2, gx + gz + 10000); }
      else if (choice < config.aetherForest * (island.role === 'woodland' ? 0.95 : 0.6) && !blocked(x, z, 3)) {
        const tall = island.biome > 0.55;
        const blossom = !tall && hash(gx, gz, 353, seed) < (island.role === 'sanctuary' ? 0.6 : island.biome < 0.42 ? 0.18 : 0);
        tree(x, s.surface, z, tall, 360, blossom);
      }
    }
    if (island.role === 'sanctuary') {
      for (let z = -6; z <= 6; z++) for (let x = -6; x <= 6; x++) if (Math.hypot(x, z) < 6) box(island.x + x, island.altitude - 1, island.z + z, 1, 1, 1, C.masonry);
      for (let a = 0; a < Math.PI * 2; a += 0.025) {
        for (const radius of [3.5, 5]) micro(island.x + Math.cos(a) * radius, island.altitude, island.z + Math.sin(a) * radius, C.violet, 1.1);
      }
      crystal(island.x, island.altitude, island.z, 8, 1.5, true);
      // A ring of standing stones, each crowned with a faint glow.
      for (let j = 0; j < 7; j++) {
        const a = j * Math.PI * 2 / 7 + rand(1170), x = Math.round(island.x + Math.cos(a) * 8), z = Math.round(island.z + Math.sin(a) * 8);
        const s = sample(x, z); if (!s) continue;
        const h = 2 + Math.floor(rand(1180 + j) * 3);
        box(x, s.surface - 1, z, 1, h + 1, 1, C.strata);
        detail(x + 0.25, s.surface + h, z + 0.25, 0.5, 0.25, 0.5, C.violet, 0.9);
      }
    }
    if (rand(380) < config.aetherCrystals) {
      const a = rand(381) * Math.PI * 2;
      const x = Math.round(island.x + Math.cos(a) * island.radius * 0.66), z = Math.round(island.z + Math.sin(a) * island.radius * 0.5);
      const s = sample(x, z);
      if (s && !(island.role === 'citadel' && s.radial < 0.7) && !blocked(x, z, 2)) {
        crystal(x, s.surface, z, 7 + Math.floor(rand(382) * 7), 1.5, rand(383) > 0.5);
        crystal(x + 2, s.surface, z + 2, 5, 1, rand(383) > 0.5);
      }
    }
    // Moss and flowers occupy tiny patches, with site-dependent colour mixtures.
    for (let j = 0; j < island.radius * 4; j++) {
      const x = Math.round(island.x + (rand(410 + j) - 0.5) * island.radius * 2), z = Math.round(island.z + (rand(610 + j) - 0.5) * island.radius * 2);
      const s = sample(x, z); if (!s || (island.role === 'citadel' && s.radial < 0.72) || nearBridge(x, z, 0)) continue;
      detail(x, s.surface, z, 0.25, 0.5, 0.25, C.moss);
      detail(x - M, s.surface + 0.5, z - M, 0.5, 0.125, 0.5, j % 3 ? C.warm : C.pink);
    }
    if (rand(800) < config.aetherWaterfalls) {
      const a = rand(801) * Math.PI * 2, dx = Math.cos(a), dz = Math.sin(a);
      let last: { x: number; z: number; surface: number } | null = null;
      for (let t = island.radius * 0.55; t < island.radius * 1.3; t += 0.75) {
        const x = Math.round(island.x + dx * t), z = Math.round(island.z + dz * t), s = sample(x, z);
        if (!s) break;
        last = { x, z, surface: s.surface };
        box(x, s.surface - 1, z, 2, 1, 2, C.water);
        if (Math.floor(t) % 3 === 0) detail(x, s.surface, z, 1.5, M, M, C.foam);
      }
      if (last) {
        const x = last.x + Math.round(dx), z = last.z + Math.round(dz), bottom = Math.max(2, last.surface - island.drop - 13);
        box(x, bottom, z, 2, last.surface - bottom, 1, C.water);
        for (let j = 0; j < 6; j++) stroke({ x: x + j * 0.375, y: bottom + j * 0.25, z: z + 1 }, { x: x + j * 0.375, y: last.surface, z: z + 1 }, j % 2 ? C.foam : C.cyan, j % 3 ? 0 : 0.45);
        // Spray where the fall frays into mist.
        for (let j = 0; j < 24; j++) {
          micro(x - 0.5 + hash(j, x, 805, seed) * 3, bottom - hash(j, z, 806, seed) * 1.5, z - 0.5 + hash(z, j, 807, seed) * 2, C.foam, j % 4 ? 0 : 0.3);
        }
        waterfalls.push({ island: island.id, x, z, top: last.surface, bottom });
      }
    }
    // Floating boulders drift around the island, clear of decks and neighbours.
    const rockCount = 1 + Math.floor(rand(1200) * (island.major ? 5 : 3));
    for (let j = 0; j < rockCount; j++) {
      const a = rand(1210 + j) * Math.PI * 2, size = 0.9 + rand(1220 + j) * (island.major ? 1.9 : 1.1);
      const dist = island.radius * (1.15 + rand(1230 + j) * 0.22) + size + 3;
      const rx = Math.round(island.x + Math.cos(a) * dist), rz = Math.round(island.z + Math.sin(a) * dist);
      const ry = island.altitude - 3 - Math.floor(rand(1240 + j) * island.drop * 0.55);
      if (nearBridge(rx, rz, size + 3) || islands.some(o => o !== island && Math.hypot(rx - o.x, rz - o.z) < o.radius * 1.2 + size + 3)) continue;
      const n = Math.ceil(size), top = Math.ceil(size * 0.6);
      for (let dy = -Math.ceil(size * 1.7); dy <= top; dy++) for (let dz = -n; dz <= n; dz++) for (let dx = -n; dx <= n; dx++) {
        const flat = (dx * dx + dz * dz) / (size * size);
        const v = flat + dy * dy / ((dy < 0 ? size * 1.7 : size * 0.6) ** 2);
        const h = hash(rx + dx, rz + dz, 1250 + dy, seed);
        if (v > 1 + (h - 0.5) * 0.5) continue;
        const surfaceCell = dy === top || (dy === top - 1 && flat > 0.45);
        box(rx + dx, ry + dy, rz + dz, 1, 1, 1, tone(surfaceCell ? C.grass : dy < -size ? C.deep : C.stone, h));
      }
      if (rand(1260 + j) < config.aetherGlow) crystal(rx, ry + top + 1, rz, 3, 0.6, rand(1270 + j) < 0.5);
    }
  }
}

export function generateAetherRegion(config: AetherConfig, includeDetails = true, planning?: AetherPlanning) {
  const canvas = createAetherCanvas(config, includeDetails, planning);
  if (planning?.layout === 'citadels') drawCitadels(canvas);
  else drawArchipelagoV3(canvas);
  const {
    seed, width, depth, ox, oz, layer, cells, palette, micros, get,
    islands, visibleIslands, bridges, waterfalls, castles,
    near, box, detail, stroke,
  } = canvas;

  // Sparse airships use another world-addressed field, independent of island
  // templates. Their envelopes stay out of citadel airspace.
  for (let gz = Math.floor((oz - 20) / 140); gz <= Math.ceil((oz + depth + 20) / 140); gz++) {
    for (let gx = Math.floor((ox - 20) / 140); gx <= Math.ceil((ox + width + 20) / 140); gx++) {
      if (hash(gx, gz, 901, seed) > config.aetherDensity * 0.42) continue;
      const x = gx * 140 + Math.floor(hash(gx, gz, 902, seed) * 90);
      const z = gz * 140 + Math.floor(hash(gx, gz, 903, seed) * 90);
      const y = 100 + Math.floor(hash(gx, gz, 904, seed) * 33);
      if (!acceptsTerrainFeature(config, x, z, 15)) continue;
      if (!near(x - 11, z - 5, 23, 11) || islands.some(i => i.major && Math.hypot(x - i.x, z - i.z) < i.radius + 18)) continue;
      for (let dz = -4; dz <= 4; dz++) for (let dy = -4; dy <= 4; dy++) for (let dx = -10; dx <= 10; dx++) {
        if (dx * dx / 100 + dy * dy / 16 + dz * dz / 16 > 1) continue;
        box(x + dx, y + dy, z + dz, 1, 1, 1, dx % 4 === 0 ? C.wood : 0xc6b59c);
      }
      box(x - 6, y - 9, z - 1, 12, 2, 3, C.wood);
      box(x - 3, y - 7, z, 5, 2, 2, C.limestone);
      for (const dx of [-5, 5]) for (const dz of [-1, 2]) stroke({ x: x + dx, y: y - 7, z: z + dz }, { x: x + dx, y: y - 2, z: z + dz * 1.5 }, C.wood);
      detail(x + 3, y - 6.5, z + 2, 0.5, 0.5, 0.25, C.warm, 0.8);
    }
  }

  // Keep interiors solid: the lab preview only exports the visible shell, but
  // playable terrain must retain rock after mining and for collision queries.
  const details: number[] = [];
  for (const [key, colorMaterial] of micros) {
    const mx = key % (width * 8);
    const mz = Math.floor(key / (width * 8)) % (depth * 8);
    const my = Math.floor(key / (layer * 64));
    if (!get(Math.floor(mx / 8), Math.floor(my / 8), Math.floor(mz / 8))) {
      details.push(mx, my, mz, colorMaterial);
    }
  }
  return { cells, palette, details: new Uint32Array(details), islands: visibleIslands, castles, bridges, waterfalls };
}

const spawnAnchors = new Map<number, { x: number; z: number }>();
export function aetherSpawnAnchor(seed: number) {
  let anchor = spawnAnchors.get(seed);
  if (!anchor) {
    const sites = planAetherWorld({ ...AETHER_DEFAULTS, seed, sizeX: 16, sizeZ: 16,
      sizeY: CHUNK_SIZE_Y, yCutoff: CHUNK_SIZE_Y, offsetX: 0, offsetZ: 0 }, 512);
    const candidates = sites.filter(site => site.major);
    candidates.sort((a, b) => Math.hypot(a.x, a.z) - Math.hypot(b.x, b.z) || a.id.localeCompare(b.id));
    if (!candidates.length) throw new Error('Aether spawn island not found');
    anchor = { x: candidates[0].x, z: candidates[0].z };
    if (spawnAnchors.size >= 16) spawnAnchors.clear();
    spawnAnchors.set(seed, anchor);
  }
  return anchor;
}

export function generateAetherArchipelagoChunk(chunk: Chunk, seed: number, includeDetails = true, planning?: AetherPlanning) {
  const anchor = aetherSpawnAnchor(seed);
  const origin = chunk.getWorldOrigin();
  const centered = (value: number, spawn: number, period: number) =>
    ((value - spawn + period / 2) % period + period) % period - period / 2;
  const region = generateAetherRegion({ ...AETHER_DEFAULTS, seed,
    sizeX: CHUNK_SIZE_X, sizeZ: CHUNK_SIZE_Z, sizeY: CHUNK_SIZE_Y, yCutoff: CHUNK_SIZE_Y,
    offsetX: centered(origin.x, TORUS_SPAWN_X, TORUS_SIZE_X) + anchor.x + CHUNK_SIZE_X / 2,
    offsetZ: centered(origin.z, TORUS_SPAWN_Z, TORUS_SIZE_Z) + anchor.z + CHUNK_SIZE_Z / 2,
  }, includeDetails, planning);
  let minY = CHUNK_SIZE_Y, maxY = -1;
  for (let index = 0; index < region.cells.length; index++) {
    const id = region.cells[index];
    if (!id) continue;
    const { color, emission } = region.palette[id];
    chunk.blocks[index] = BlockTypes.COLOR_BLOCK;
    chunk.colors[index] = color;
    chunk.materials[index] = emission > 0 ? VoxelMaterialIds.EMISSIVE : VoxelMaterialIds.DEFAULT;
    const y = Math.floor(index / (CHUNK_SIZE_X * CHUNK_SIZE_Z));
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  for (let i = 3; i < region.details.length; i += 4) {
    if ((region.details[i] >>> 24) === VoxelMaterialIds.LEGACY_EMISSIVE) {
      region.details[i] = ((region.details[i] & 0xffffff) | (VoxelMaterialIds.EMISSIVE << 24)) >>> 0;
    }
  }
  chunk.setGeneratedOccupiedYRange(minY, maxY);
  chunk.hasGenerated = true;
  return region.details;
}
