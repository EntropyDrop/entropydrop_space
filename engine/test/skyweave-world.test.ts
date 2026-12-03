import test from 'node:test';
import assert from 'node:assert/strict';
import { TORUS_CHUNKS_X, TORUS_CHUNKS_Z, TORUS_SPAWN_X, TORUS_SPAWN_Z } from '../src/torus/TorusWorld.ts';
import { Chunk, CHUNK_SIZE_Y } from '../src/voxel/Chunk.ts';
import { VoxelMaterialIds } from '../src/voxel/VoxelMaterials.ts';
import { TERRAIN_GENERATOR_SKYWEAVE, TerrainGenerator } from '../src/worldgen/TerrainGenerator.ts';
import { planSkyweaveRoads, rasterizeSkyweave, SPACE_MATERIAL_IDS, WEAVE_DEFAULTS, WEAVE_MODE, type WeaveRoadPoint } from '../src/worldgen/SkyweaveInterchange.ts';

function detailsByPosition(details: Uint32Array) {
  const cells = new Map<number, number>();
  for (let i = 0; i < details.length; i += 4) {
    const x = details[i], y = details[i + 1], z = details[i + 2];
    assert.ok(x < 128 && z < 128 && y < 2048);
    cells.set(x + z * 128 + y * 128 ** 2, details[i + 3]);
  }
  assert.equal(cells.size, details.length / 4);
  return cells;
}

test('Skyweave keeps a solid spawn and inlays crosswalks flush with asphalt', () => {
  const generator = new TerrainGenerator(42, TERRAIN_GENERATOR_SKYWEAVE);
  const spawn = new Chunk(512, 64, null);
  generator.generateChunk(spawn);
  assert.ok(spawn.getLocalBlock(1, 1, 1), 'Interior terrain is solid');
  assert.ok(spawn.getOccupiedYRange()!.max < 218 && spawn.getLocalBlock(0, 12, 0));
  assert.ok(spawn.terrainDetails.length > 0);

  const detailed = new Chunk(512, 70, null), coarse = new Chunk(512, 70, null);
  generator.generateChunk(detailed);
  generator.generateChunk(coarse, false);
  assert.equal(coarse.terrainDetails.length, 0);

  let crosswalkCells = 0;
  for (let i = 0; i < detailed.terrainDetails.length; i += 4) {
    const [x, y, z, value] = detailed.terrainDetails.subarray(i, i + 4);
    if ((value & 0xffffff) !== 0xe9ede8 || (y & 7) !== 7) continue;
    const index = Chunk.getIndex(x >> 3, y >> 3, z >> 3);
    assert.equal(detailed.blocks[index], 0);
    if (coarse.blocks[index]) crosswalkCells++;
  }
  assert.ok(crosswalkCells > 0, 'Road paint replaces the top of the original asphalt cell');
});

test('Skyweave chunks match a single crop across both torus seams', () => {
  const generator = new TerrainGenerator(42, TERRAIN_GENERATOR_SKYWEAVE);
  const crop = rasterizeSkyweave({
    ...WEAVE_DEFAULTS, seed: 42, sizeX: 32, sizeZ: 32, sizeY: CHUNK_SIZE_Y, yCutoff: CHUNK_SIZE_Y,
    offsetX: -TORUS_SPAWN_X, offsetZ: -TORUS_SPAWN_Z,
  }, true);
  const { width, depth, ceiling, halo, cells, palette, mBricks } = crop;
  const layer = width * depth;
  for (const cz of [-1, 0]) for (const cx of [-1, 0]) {
    const chunk = new Chunk(cx + TORUS_CHUNKS_X, cz + TORUS_CHUNKS_Z, null);
    generator.generateChunk(chunk);
    const x0 = halo + (cx + 1) * 16, z0 = halo + (cz + 1) * 16;
    const actualDetails = detailsByPosition(chunk.terrainDetails);
    let micros = 0;
    for (let y = 0; y < ceiling; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
      const key = x0 + x + (z0 + z) * width + y * layer;
      const id = cells[key], index = Chunk.getIndex(x, y, z);
      assert.equal(Boolean(chunk.blocks[index]), Boolean(id));
      if (id) {
        assert.equal(chunk.colors[index], palette[id].color);
        const materialId = palette[id].materialId;
        assert.equal(chunk.materials[index], materialId >= SPACE_MATERIAL_IDS.EMISSIVE_MIN ? VoxelMaterialIds.EMISSIVE : materialId);
        continue;
      }
      const brick = mBricks.get(key);
      if (!brick) continue;
      for (let slot = 0; slot < brick.length; slot++) {
        const value: number = brick[slot];
        if (!value) continue;
        const microIndex = x * 8 + (slot & 7) + (z * 8 + ((slot >> 3) & 7)) * 128 + (y * 8 + (slot >> 6)) * 128 ** 2;
        const materialId = (value & 255) - 1;
        const normalized = materialId >= SPACE_MATERIAL_IDS.EMISSIVE_MIN ? VoxelMaterialIds.EMISSIVE : materialId;
        const packed = ((value >>> 8) | (normalized << 24)) >>> 0;
        assert.equal(actualDetails.get(microIndex), packed);
        micros++;
      }
    }
    assert.ok(micros > 0);
    assert.equal(actualDetails.size, micros);
  }
});

test('Skyweave keeps road grades smooth, tunnel bores unobstructed, and tree canopies diverse', () => {
  const cfg = {
    ...WEAVE_DEFAULTS, seed: 42, sizeX: 64, sizeZ: 64, sizeY: CHUNK_SIZE_Y, yCutoff: CHUNK_SIZE_Y,
    offsetX: 0, offsetZ: 0,
  };
  const plan = planSkyweaveRoads(cfg, -800, 800, -800, 800);
  for (const deck of plan.decks) {
    const pts = deck.pts;
    for (let k = 1; k < pts.length; k++) {
      const ds = Math.max(0.01, pts[k].s - pts[k - 1].s);
      const grade = Math.abs(pts[k].h - pts[k - 1].h) / ds;
      if (deck.kind === 'exp') assert.ok(grade <= 0.065, `${deck.id} exp grade ${grade}`);
      else if (deck.kind === 'art') assert.ok(grade <= 0.12, `${deck.id} art grade ${grade}`);
      else if (deck.kind === 'lane') assert.ok(grade <= 0.10, `${deck.id} lane grade ${grade}`);
      if (deck.kind === 'art') {
        const qGrade = Math.abs(Math.round(pts[k].h * 8) - Math.round(pts[k - 1].h * 8)) * 0.125 / ds;
        assert.ok(qGrade <= 0.15, `${deck.id} quantized step grade ${qGrade}`);
      }
      if (deck.kind === 'ramp' && k + 1 < pts.length) {
        const ds2 = Math.max(0.01, pts[k + 1].s - pts[k].s);
        const ddh = Math.abs((pts[k + 1].h - pts[k].h) / ds2 - (pts[k].h - pts[k - 1].h) / ds);
        assert.ok(ddh < 0.015, `${deck.id} ramp vertical kink ${ddh}`);
      }
    }
  }

  // Verify no mixed tunnel/open-cut intersections occur, preventing craters and floating lining rings.
  const jnMap = new Map<string, { count: number; tunnels: number }>();
  for (const deck of plan.decks) {
    if (deck.kind !== 'art' && deck.kind !== 'exp') continue;
    for (const end of [0, 1] as const) {
      const idx = end === 0 ? 0 : deck.pts.length - 1;
      const p = deck.pts[idx];
      const key = `${deck.kind}:${Math.round(p.x / 2)}:${Math.round(p.z / 2)}:${Math.round(p.h / 2)}`;
      const entry = jnMap.get(key) ?? { count: 0, tunnels: 0 };
      entry.count++;
      if (deck.mode![idx] === WEAVE_MODE.TUNNEL) entry.tunnels++;
      jnMap.set(key, entry);
    }
  }
  for (const [key, entry] of jnMap) {
    assert.ok(
      entry.tunnels === 0 || entry.tunnels === entry.count,
      `Mixed tunnel/open intersection at ${key}: ${entry.tunnels}/${entry.count}`,
    );
  }

  // Verify the underground junction tunnel a0:0:3 / a1:1:3 has clear headroom, an unbroken roof, and no floating lining.
  const tunnelDeck = plan.decks.find(d => d.id === 'a0:0:3');
  assert.ok(tunnelDeck, 'Expected tunnel deck a0:0:3 near spawn');
  const endPt = tunnelDeck.pts[tunnelDeck.pts.length - 1];
  const rTunnel = rasterizeSkyweave({ ...cfg, sizeX: 64, sizeZ: 64, offsetX: Math.round(endPt.x), offsetZ: Math.round(endPt.z) }, false);
  const ox = Math.floor(Math.round(endPt.x) - rTunnel.width / 2);
  const oz = Math.floor(Math.round(endPt.z) - rTunnel.depth / 2);
  const layer = rTunnel.width * rTunnel.depth;
  const endRoadY = Math.floor(Math.round(endPt.h * 8) / 8);
  for (let dz = -8; dz <= 8; dz++) {
    for (let dx = -8; dx <= 8; dx++) {
      if (dx * dx + dz * dz > 64) continue;
      const lx = Math.floor(endPt.x) + dx - ox;
      const lz = Math.floor(endPt.z) + dz - oz;
      let hasRoof = false;
      for (let y = endRoadY + 7; y < rTunnel.ceiling; y++) {
        if (rTunnel.cells[lx + lz * rTunnel.width + y * layer]) { hasRoof = true; break; }
      }
      assert.ok(hasRoof, `Sky hole above underground junction cavern at (${dx},${dz})`);
    }
  }
  let tunnelSamples = 0;
  for (let k = 0; k < tunnelDeck.pts.length; k++) {
    if (tunnelDeck.mode![k] !== WEAVE_MODE.TUNNEL) continue;
    const p: WeaveRoadPoint = tunnelDeck.pts[k];
    const rx = -p.tz, rz = p.tx;
    const roadY = Math.floor(Math.round(p.h * 8) / 8);
    for (let w = -6; w <= 6; w += 2) {
      const lx = Math.floor(p.x + rx * w) - ox;
      const lz = Math.floor(p.z + rz * w) - oz;
      if (lx < 0 || lx >= rTunnel.width || lz < 0 || lz >= rTunnel.depth) continue;
      tunnelSamples++;
      for (let dy = 2; dy <= 5; dy++) {
        const id = rTunnel.cells[lx + lz * rTunnel.width + (roadY + dy) * layer];
        assert.equal(id, 0, `Tunnel ${tunnelDeck.id} obstructed at k=${k}, w=${w}, dy=${dy}`);
      }
    }
  }
  assert.ok(tunnelSamples > 50, 'Verified tunnel interior headroom samples');

  // Verify hillside tunnel portal a0:2:-1 has no behind-portal trench or missing collar roof.
  const cliffDeck = plan.decks.find(d => d.id === 'a0:2:-1');
  assert.ok(cliffDeck, 'Expected hillside tunnel deck a0:2:-1 near spawn');
  const kPortal = cliffDeck.mode!.findIndex((v, i) => i > 0 && v === WEAVE_MODE.TUNNEL && cliffDeck.mode![i - 1] !== WEAVE_MODE.TUNNEL);
  assert.ok(kPortal >= 4, 'Expected entrance portal on a0:2:-1');
  const pPortal = cliffDeck.pts[kPortal];
  const rPortal = rasterizeSkyweave({ ...cfg, sizeX: 40, sizeZ: 40, offsetX: Math.round(pPortal.x), offsetZ: Math.round(pPortal.z) }, false);
  const pox = Math.floor(Math.round(pPortal.x) - rPortal.width / 2);
  const poz = Math.floor(Math.round(pPortal.z) - rPortal.depth / 2);
  const pLayer = rPortal.width * rPortal.depth;
  const topYAt = (pt: { x: number; z: number }) => {
    const lx = Math.floor(pt.x) - pox, lz = Math.floor(pt.z) - poz;
    for (let y = rPortal.ceiling - 1; y >= 0; y--) {
      if (rPortal.cells[lx + lz * rPortal.width + y * pLayer]) return y;
    }
    return 0;
  };
  const tHill = topYAt(cliffDeck.pts[kPortal + 2]);
  const tCollar = topYAt(cliffDeck.pts[kPortal - 1]);
  const tHead = topYAt(cliffDeck.pts[kPortal - 3]);
  assert.ok(tCollar >= Math.min(tHill, tHead) - 1, `Portal collar trench on a0:2:-1: hill=${tHill}, collar=${tCollar}, head=${tHead}`);

  // Verify diverse foliage and bark palettes across a spawn-area crop.
  const rTrees = rasterizeSkyweave({ ...cfg, sizeX: 128, sizeZ: 128, offsetX: 0, offsetZ: 0 }, true);
  const foliageTones = new Set([
    0x386830, 0x4f7f33, 0x6b983b, 0x2b5f49, 0x2f5a5d, 0x597450,
    0x5c8c40, 0xd48e9b, 0xd5cec1, 0xd1a22c, 0xba5126, 0x8571b8,
  ]);
  const barkTones = new Set([0x5c4637, 0x7a4e38, 0xd8d7cf, 0x8a8276, 0x54483f]);
  const seenLeaves = new Set<number>();
  const seenBarks = new Set<number>();
  for (const brick of rTrees.mBricks.values()) {
    for (let i = 0; i < brick.length; i++) {
      const v = brick[i];
      if (!v) continue;
      const col = v >>> 8;
      if (foliageTones.has(col)) seenLeaves.add(col);
      if (barkTones.has(col)) seenBarks.add(col);
    }
  }
  assert.ok(seenLeaves.size >= 7, `Expected at least 7 distinct foliage palettes, got ${seenLeaves.size}`);
  assert.ok(seenBarks.size >= 4, `Expected at least 4 distinct bark palettes, got ${seenBarks.size}`);
});
