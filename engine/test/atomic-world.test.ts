import test from 'node:test';
import assert from 'node:assert/strict';
import { Chunk } from '../src/voxel/Chunk.ts';
import {
  isEmissiveVoxelMaterial, isMetalVoxelMaterial, isTranslucentVoxelMaterial, VoxelMaterialIds,
} from '../src/voxel/VoxelMaterials.ts';
import { TORUS_CHUNKS_X, TORUS_CHUNKS_Z } from '../src/torus/TorusWorld.ts';
import { TerrainGenerator, TERRAIN_GENERATOR_ATOMIC } from '../src/worldgen/TerrainGenerator.ts';
import { buildAtomicConfig } from '../src/worldgen/atomic/AtomicGenerator.ts';
import { rasterizeAtomic } from '../src/worldgen/atomic/AtomicRaster.ts';
import {
  ATOMIC_D, ATOMIC_W, ATOMIC_WATER, BUILD, LANDMARK, MODE_TUNNEL, getAtomicWorld, wrapAtomicX, wrapAtomicZ,
} from '../src/worldgen/atomic/AtomicPlan.ts';
import { planDeckTraffic, planSpanTrains } from '../src/worldgen/atomic/AtomicVehicles.ts';

const SEED = 42;
type Raster = ReturnType<typeof rasterizeAtomic>;

function origin(cx: number, cz: number, r: Raster) {
  return [Math.floor(wrapAtomicX(cx) - r.width / 2), Math.floor(wrapAtomicZ(cz) - r.depth / 2)];
}

/** Cell id colour+material and micro brick checksum at a raster-local position. */
function sample(r: Raster, lx: number, y: number, lz: number) {
  const key = lx + lz * r.width + y * r.width * r.depth;
  const id = r.cells[key];
  if (id) return `c${r.palette[id].color}:${r.palette[id].materialId}`;
  const b = r.mBricks.get(key);
  if (!b) return '';
  let h = 0;
  for (let s = 0; s < 512; s++) if (b[s]) h = (Math.imul(h, 31) + b[s] + s) | 0;
  return h ? `m${h}` : '';
}

/** Compares the overlapping (halo) region of two tiles; offsets may straddle the wrapped edges. */
function seamDiff(ax: number, az: number, bx: number, bz: number) {
  const A = rasterizeAtomic(buildAtomicConfig(SEED, ax, az), true);
  const B = rasterizeAtomic(buildAtomicConfig(SEED, bx, bz), true);
  const [aox, aoz] = origin(ax, az, A), [box, boz] = origin(bx, bz, B);
  let dx = box - aox, dz = boz - aoz;
  dx -= Math.round(dx / ATOMIC_W) * ATOMIC_W;
  dz -= Math.round(dz / ATOMIC_D) * ATOMIC_D;
  let compared = 0, differ = 0;
  for (let lz = 3; lz < A.depth - 3; lz++) for (let lx = 3; lx < A.width - 3; lx++) {
    const blx = lx - dx, blz = lz - dz;
    if (blx < 3 || blz < 3 || blx >= B.width - 3 || blz >= B.depth - 3) continue;
    for (let y = 0; y < A.ceiling; y++) {
      compared++;
      if (sample(A, lx, y, lz) !== sample(B, blx, y, blz)) differ++;
    }
  }
  return { compared, differ };
}

test('Atomic terrain is exactly periodic on the torus (no fault lines at the wrapped edges)', () => {
  const world = getAtomicWorld(SEED);
  for (const [x, z] of [[0.5, 0.5], [1234.5, 333.5], [-5000.5, -900.5], [8191.5, 1023.5], [-8192.5, -1024.5]]) {
    const h = world.terrain(x, z);
    assert.equal(world.terrain(x + ATOMIC_W, z), h);
    assert.equal(world.terrain(x, z - ATOMIC_D), h);
    assert.equal(world.terrain(x - 3 * ATOMIC_W, z + 2 * ATOMIC_D), h);
  }
  // Continuity across the chart edge: neighbouring columns never jump like a cliff seam.
  for (let z = -1024; z < 1024; z += 37) {
    const a = world.terrain(8191.5, z + 0.5), b = world.terrain(-8191.5, z + 0.5);
    const c = world.terrain(8190.5, z + 0.5);
    assert.ok(Math.abs(a - b) <= Math.abs(a - c) + 3, `x-seam jump at z=${z}: ${a} vs ${b}`);
  }
  for (let x = -8192; x < 8192; x += 401) {
    const a = world.terrain(x + 0.5, 1023.5), b = world.terrain(x + 0.5, -1023.5);
    const c = world.terrain(x + 0.5, 1022.5);
    assert.ok(Math.abs(a - b) <= Math.abs(a - c) + 3, `z-seam jump at x=${x}: ${a} vs ${b}`);
  }
});

test('Atomic tiles agree voxel-for-voxel across interior and wrapped seams', () => {
  const world = getAtomicWorld(SEED);
  // A settlement straddling the X seam (site column 16 sits on x = +-8192).
  const seamNode = world.node(16, 1);
  const sx = Math.floor(seamNode.x / 32) * 32 + 16, sz = Math.floor(seamNode.z / 32) * 32 + 16;
  const spawnTown = world.node(0, 0);
  const tx = Math.floor(spawnTown.x / 32) * 32 + 16, tz = Math.floor(spawnTown.z / 32) * 32 + 16;
  const spawnPark = spawnTown.park!;
  const px = Math.floor(spawnPark.x / 32) * 32 + 16, pz = Math.floor(spawnPark.z / 32) * 32 + 16;
  const mono0 = world.span(0, 0)!;
  const st0 = mono0.stations[0];
  const mx = Math.floor(st0.x / 32) * 32 + 16, mz = Math.floor(st0.z / 32) * 32 + 16;
  const pairs: [number, number, number, number][] = [
    [16, 16, 48, 16],
    [16, 16, 16, 48],
    [tx, tz, tx + 32, tz],
    [px, pz, px, pz + 32],
    [mx, mz, mx + 32, mz],
    [8176, 112, -8176, 112],
    [-208, 1008, -208, -1008],
    [8176, 1008, -8176, -1008],
    [sx, sz, sx + 32, sz],
  ];
  for (const [ax, az, bx, bz] of pairs) {
    const { compared, differ } = seamDiff(ax, az, bx, bz);
    assert.ok(compared > 20000, `expected an overlap for ${ax},${az} / ${bx},${bz}`);
    assert.equal(differ, 0, `tiles ${ax},${az} and ${bx},${bz} disagree in ${differ} of ${compared} cells`);
  }
});

test('Atomic trunk roads connect settlements at grade with bounded grades and separated crossings', () => {
  const world = getAtomicWorld(SEED);
  const edges: { id: string; pts: { x: number; z: number; h: number; s: number }[]; mode: Uint8Array }[] = [];
  for (let i = 0; i < 32; i++) for (let j = 0; j < 4; j++) {
    // East-west trunks always exist, so the network wraps all the way round the torus.
    assert.ok(world.edge(0, i, j), `missing east-west trunk ${i},${j}`);
    for (const ax of [0, 1] as const) {
      const e = world.edge(ax, i, j);
      if (!e) continue;
      edges.push(e);
      const n0 = world.node(i, j), n1 = ax === 0 ? world.node(i + 1, j) : world.node(i, j + 1);
      const p0 = e.pts[0], p1 = e.pts[e.pts.length - 1];
      // Ends sit on the node's ring boulevard (or waypoint) at exactly the node level.
      assert.ok(Math.abs(Math.hypot(p0.x - n0.x, p0.z - n0.z) - n0.R) < 0.6, `${e.id} start off ring`);
      assert.ok(Math.abs(Math.hypot(p1.x - n1.x, p1.z - n1.z) - n1.R) < 0.6, `${e.id} end off ring`);
      assert.equal(p0.h, n0.H);
      assert.equal(p1.h, n1.H);
      for (let k = 1; k < e.pts.length; k++) {
        const g = Math.abs(e.pts[k].h - e.pts[k - 1].h) / (e.pts[k].s - e.pts[k - 1].s);
        assert.ok(g < 0.16, `${e.id} too steep at ${k}: ${g}`);
      }
    }
  }
  // Wrapped copies are translations of the canonical trunk.
  const a = world.edge(0, 31, 1)!, b = world.edge(0, -1, 1)!;
  assert.equal(a.pts.length, b.pts.length);
  assert.ok(Math.abs(a.pts[10].x - ATOMIC_W - b.pts[10].x) < 1e-6 && a.pts[10].h === b.pts[10].h);
  let tunnels = 0, total = 0;
  for (const e of edges) for (const m of e.mode) { total++; if (m === MODE_TUNNEL) tunnels++; }
  assert.ok(tunnels / total < 0.3, `tunnels dominate: ${tunnels / total}`);
  // Two trunks only cross with a full level separation.
  for (let p = 0; p < edges.length; p++) for (let q = p + 1; q < edges.length; q++) {
    const A = edges[p].pts, B = edges[q].pts;
    for (let k = 40; k + 2 < A.length - 40; k += 2) for (let r = 40; r + 2 < B.length - 40; r += 2) {
      const a0 = A[k], a1 = A[k + 2], b0 = B[r], b1 = B[r + 2];
      const rx = a1.x - a0.x, rz = a1.z - a0.z, sx = b1.x - b0.x, sz = b1.z - b0.z;
      const den = rx * sz - rz * sx;
      if (Math.abs(den) < 1e-9) continue;
      const t = ((b0.x - a0.x) * sz - (b0.z - a0.z) * sx) / den, u = ((b0.x - a0.x) * rz - (b0.z - a0.z) * rx) / den;
      if (t < 0 || t >= 1 || u < 0 || u >= 1) continue;
      assert.ok(Math.abs(a0.h - b0.h) >= 7.5, `${edges[p].id} x ${edges[q].id} only ${Math.abs(a0.h - b0.h)} m apart`);
    }
  }
});

test('Atomic settlements vary across the ring (layouts, landmarks, hero buildings, lakes)', () => {
  const world = getAtomicWorld(SEED);
  const layouts = new Set<string>(), landmarks = new Set<number>(), heroes = new Set<number>();
  let towns = 0, lakeside = 0, withHero = 0, repeats = 0;
  for (let i = 0; i < 32; i++) for (let j = 0; j < 4; j++) {
    const n = world.node(i, j);
    if (n.kind !== 'town') continue;
    towns++;
    layouts.add(n.layout);
    landmarks.add(n.landmark);
    heroes.add(n.hero);
    if (n.lake) lakeside++;
    const plan = world.nodePlan(i, j);
    if (plan.landmarks.some(l => l.id.startsWith('hero:'))) withHero++;
    assert.ok(plan.buildings.length > 10, `town ${i},${j} is empty`);
    const e = world.node(i + 1, j);
    if (e.kind === 'town' && e.landmark === n.landmark) repeats++;
  }
  assert.ok(towns >= 30, `only ${towns} towns`);
  assert.equal(layouts.size, 2);
  assert.ok(landmarks.size >= 4 && heroes.size >= 6);
  assert.ok(lakeside >= 5, `only ${lakeside} lakeside towns`);
  assert.ok(withHero >= towns * 0.85, `hero buildings in ${withHero}/${towns}`);
  assert.ok(repeats <= towns * 0.15, `${repeats} neighbouring towns repeat their landmark`);
  // The spawn sits on dry meadow beside the spawn town's lake.
  const spawn = world.sampleGround(0.5, 0.5);
  assert.ok(spawn.h > ATOMIC_WATER + 2 && spawn.lake < 0.05);
});

test('Atomic generator streams solid spawn terrain with micro detail and stays within budget', () => {
  const generator = new TerrainGenerator(SEED, TERRAIN_GENERATOR_ATOMIC);
  assert.equal(generator.version, TERRAIN_GENERATOR_ATOMIC);
  const t0 = performance.now();
  let micro = 0, chunks = 0;
  for (const [cx, cz] of [[512, 64], [513, 64], [512, 65], [513, 65], [TORUS_CHUNKS_X - 1, TORUS_CHUNKS_Z - 1], [0, 0]]) {
    const chunk = new Chunk(cx, cz, null);
    generator.generateChunk(chunk);
    assert.ok(chunk.hasGenerated);
    assert.ok(chunk.getLocalBlock(1, 1, 1), `chunk ${cx},${cz} has a solid base`);
    micro += chunk.terrainDetails.length / 4;
    chunks++;
  }
  assert.ok(micro / chunks > 500, 'micro-voxel detail is present');
  assert.ok(micro / chunks < 120000, `micro budget exceeded: ${micro / chunks}`);
  assert.ok(performance.now() - t0 < 30000);
  // LOD generation (no details) yields standard cells only.
  const lod = new Chunk(512, 60, null);
  generator.generateChunk(lod, false);
  assert.equal(lod.terrainDetails.length, 0);
});

test('Atomic emits valid PBR metal, translucent, and graded emissive voxel materials and periodic monorails', () => {
  const world = getAtomicWorld(SEED);
  // Spawn town central plaza (spire tower) + surrounding avenue have metal, translucent glass, and emissive lamps.
  const spawnTown = world.node(0, 0);
  const plazaTile = rasterizeAtomic(buildAtomicConfig(SEED, spawnTown.x, spawnTown.z, 64, 64), true);
  let hasMetal = false, hasGlass = false, hasEmissive = false;
  for (const entry of plazaTile.palette) {
    if (isMetalVoxelMaterial(entry.materialId)) hasMetal = true;
    if (isTranslucentVoxelMaterial(entry.materialId)) hasGlass = true;
    if (isEmissiveVoxelMaterial(entry.materialId)) hasEmissive = true;
    assert.ok(entry.materialId >= 0 && entry.materialId <= VoxelMaterialIds.METAL_MAX);
  }
  for (const brick of plazaTile.mBricks.values()) {
    for (let s = 0; s < brick.length; s++) {
      const v = brick[s];
      if (!v) continue;
      const mid = (v & 255) - 1;
      if (isMetalVoxelMaterial(mid)) hasMetal = true;
      if (isTranslucentVoxelMaterial(mid)) hasGlass = true;
      if (isEmissiveVoxelMaterial(mid)) hasEmissive = true;
      assert.ok(mid >= 0 && mid <= VoxelMaterialIds.METAL_MAX);
    }
  }
  assert.ok(hasMetal, 'expected PBR metallic voxels (202-212) on chrome/gold landmarks');
  assert.ok(hasGlass, 'expected translucent voxels (2-101) on water/glazing');
  assert.ok(hasEmissive, 'expected graded emissive voxels (102-201) on lamps/windows');

  // Monorail spans (E-W and N-S) wrap periodically and stay clear of ground.
  let ewSpans = 0, nsSpans = 0;
  for (let i = 0; i < 32; i++) for (let j = 0; j < 4; j++) {
    const ew = world.span(i, j);
    if (ew) {
      ewSpans++;
      for (let k = 0; k < ew.pts.length; k += 8) {
        assert.ok(ew.pts[k].h > world.terrain(ew.pts[k].x, ew.pts[k].z) + 4, `${ew.id} clips terrain`);
      }
    }
    const ns = world.spanNS(i, j);
    if (ns) {
      nsSpans++;
      for (let k = 0; k < ns.pts.length; k += 8) {
        assert.ok(ns.pts[k].h > world.terrain(ns.pts[k].x, ns.pts[k].z) + 4, `${ns.id} clips terrain`);
      }
    }
  }
  assert.ok(ewSpans >= 10, `expected east-west monorail spans, got ${ewSpans}`);
  assert.ok(nsSpans >= 1, `expected north-south valley monorail spans, got ${nsSpans}`);
  // A wrapped N-S span copy translates by exactly ATOMIC_D (and ATOMIC_W) from its canonical span.
  let ns: [number, number] | null = null;
  for (let i = 0; i < 32 && !ns; i++) for (let j = 0; j < 4 && !ns; j++) if (world.spanNS(i, j)) ns = [i, j];
  assert.ok(ns);
  const nsA = world.spanNS(ns[0], ns[1])!, nsB = world.spanNS(ns[0] - 32, ns[1] - 4)!;
  assert.ok(nsA && nsB);
  assert.equal(nsA.pts.length, nsB.pts.length);
  assert.ok(Math.abs(nsA.pts[10].z - ATOMIC_D - nsB.pts[10].z) < 1e-6 && Math.abs(nsA.pts[10].x - ATOMIC_W - nsB.pts[10].x) < 1e-6);
  assert.equal(nsA.pts[10].h, nsB.pts[10].h);
});

test('Atomic generates road traffic, monorail trains, lakeside parks, kolkhoz farmsteads, telescopes, and high-rises', () => {
  const world = getAtomicWorld(SEED);
  const spawnPlan = world.nodePlan(0, 0);
  const roadVehicles = spawnPlan.decks.reduce((sum, d) => sum + planDeckTraffic(d, SEED).length, 0);
  assert.ok(roadVehicles >= 15, `expected static road vehicles in spawn town, got ${roadVehicles}`);
  const mono0 = world.span(0, 0)!;
  const spawnTrains = planSpanTrains(world, mono0, SEED);
  assert.ok(spawnTrains.length >= 1 && spawnTrains[0].cars.length >= 2, 'expected dwell train on spawn monorail span');

  let parks = 0, barns = 0, silos = 0, greenhouses = 0, telescopes = 0, highrises = 0;
  for (let i = 0; i < 32; i++) for (let j = 0; j < 4; j++) {
    const plan = world.nodePlan(i, j);
    parks += plan.parks.length;
    for (const b of plan.buildings) {
      if (b.kind === BUILD.BARN) barns++;
      if (b.kind === BUILD.SILO) silos++;
      if (b.kind === BUILD.GREENHOUSE) greenhouses++;
    }
    for (const l of plan.landmarks) {
      if (l.type === LANDMARK.TELESCOPE) telescopes++;
      if (l.type === LANDMARK.HIGHRISE) highrises++;
    }
  }
  assert.ok(parks >= 5, `expected lakeside parks, got ${parks}`);
  assert.ok(barns >= 1 && silos >= 2, `expected kolkhoz farmsteads, got ${barns} barns, ${silos} silos, ${greenhouses} greenhouses`);
  assert.ok(telescopes >= 2, `expected rural radio telescopes, got ${telescopes}`);
  assert.ok(highrises >= 2, `expected Stalinist high-rises, got ${highrises}`);
});
