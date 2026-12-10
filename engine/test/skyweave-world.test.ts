import test from 'node:test';
import assert from 'node:assert/strict';
import { TORUS_CHUNKS_X, TORUS_CHUNKS_Z, TORUS_SPAWN_X, TORUS_SPAWN_Z } from '../src/torus/TorusWorld.ts';
import { Chunk, CHUNK_SIZE_Y } from '../src/voxel/Chunk.ts';
import { VoxelMaterialIds } from '../src/voxel/VoxelMaterials.ts';
import { TERRAIN_GENERATOR_SKYWEAVE, TerrainGenerator } from '../src/worldgen/TerrainGenerator.ts';
import { planSkyweaveRoads, planSkyweaveSpans, rasterizeSkyweave, SPACE_MATERIAL_IDS, WEAVE_DEFAULTS, WEAVE_MODE, type WeaveRoadPoint } from '../src/worldgen/skyweave/SkyweaveInterchange.ts';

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

test('Skyweave sky-tubes glow and integrate periodic building- and sidewalk-connected stations seamlessly across chunks', () => {
  const cfg = { ...WEAVE_DEFAULTS, seed: 42, sizeX: 32, sizeZ: 32, sizeY: CHUNK_SIZE_Y, yCutoff: CHUNK_SIZE_Y };

  // 1. Verify glowing sky-tube lighting outside stations (collars, ribs, keel, and rails).
  const tubeCrop = rasterizeSkyweave({ ...cfg, offsetX: 32, offsetZ: 96 }, true);
  let tubeEmissiveMicros = 0;
  for (const [key, brick] of tubeCrop.mBricks) {
    const y = Math.floor(key / (tubeCrop.width * tubeCrop.depth));
    if (y < 55 || y > 82) continue;
    for (let i = 0; i < brick.length; i++) {
      const v = brick[i];
      if (!v) continue;
      if ((v & 255) - 1 >= SPACE_MATERIAL_IDS.EMISSIVE_MIN) tubeEmissiveMicros++;
    }
  }
  assert.ok(tubeEmissiveMicros >= 500, `Expected luminous sky-tube micro-voxels, got ${tubeEmissiveMicros}`);

  // 2. Verify a building-connected station (-356, -198) and a sidewalk-connected station (138, 164).
  const bldgCrop = rasterizeSkyweave({ ...cfg, sizeX: 80, sizeZ: 80, offsetX: -356, offsetZ: -198 }, true);
  const bldgStation = bldgCrop.stations.find(st => st.accesses.some(a => a.kind === 'building' && a.buildingDock === 'mid'));
  assert.ok(bldgStation, 'Expected a mid-tower building-connected sky-tube station near (-356, -198)');
  const swCrop = rasterizeSkyweave({ ...cfg, sizeX: 64, sizeZ: 64, offsetX: 138, offsetZ: 164 }, true);
  const swStation = swCrop.stations.find(st => st.accesses.some(a => a.kind === 'sidewalk'));
  assert.ok(swStation, 'Expected a sidewalk-connected sky-tube station near (138, 164)');

  // Check walkable platform deck + clear headroom on both stations.
  for (const [label, crop, st] of [
    ['building-station', bldgCrop, bldgStation],
    ['sidewalk-station', swCrop, swStation],
  ] as const) {
    const ox = Math.floor(Math.round(label === 'building-station' ? -356 : 138) - crop.width / 2);
    const oz = Math.floor(Math.round(label === 'building-station' ? -198 : 164) - crop.depth / 2);
    const layer = crop.width * crop.depth;
    const platX = Math.floor(st.x + st.bx * st.accesses[0].side * 6.0) - ox;
    const platZ = Math.floor(st.z + st.bz * st.accesses[0].side * 6.0) - oz;
    assert.ok(crop.cells[platX + platZ * crop.width + st.floorY * layer] > 0, `${label}: solid boarding platform`);
    for (let dy = 1; dy <= 3; dy++) {
      assert.equal(crop.cells[platX + platZ * crop.width + (st.floorY + dy) * layer], 0, `${label}: clear platform headroom dy=${dy}`);
    }
  }

  // Check sidewalk vertical transfer tower has flush lobby floor, clear entrance, and stair treads.
  const swAcc = swStation.accesses.find(a => a.kind === 'sidewalk')!;
  const swOx = Math.floor(138 - swCrop.width / 2);
  const swOz = Math.floor(164 - swCrop.depth / 2);
  const swLayer = swCrop.width * swCrop.depth;
  const entX = Math.floor(swAcc.towerX! + swAcc.towerDirX! * 3.8) - swOx;
  const entZ = Math.floor(swAcc.towerZ! + swAcc.towerDirZ! * 3.8) - swOz;
  assert.ok(swCrop.cells[entX + entZ * swCrop.width + swAcc.sidewalkY! * swLayer] > 0, 'Sidewalk apron floor is solid');
  for (let dy = 1; dy <= 3; dy++) {
    assert.equal(swCrop.cells[entX + entZ * swCrop.width + (swAcc.sidewalkY! + dy) * swLayer], 0, `Sidewalk entrance clear at dy=${dy}`);
  }
  let stairMicros = 0;
  for (const [key, brick] of swCrop.mBricks) {
    const y = Math.floor(key / swLayer);
    if (y <= swAcc.sidewalkY! || y >= swStation.floorY) continue;
    const wx = (key % swCrop.width) + swOx + 0.5;
    const wz = Math.floor((key % swLayer) / swCrop.width) + swOz + 0.5;
    if (Math.hypot(wx - swAcc.towerX!, wz - swAcc.towerZ!) > 3.2) continue;
    for (let i = 0; i < brick.length; i++) if (brick[i]) stairMicros++;
  }
  assert.ok(stairMicros >= 500, `Expected walkable spiral stair micro-voxels in transfer tower, got ${stairMicros}`);

  // 3. Verify chunk-by-chunk TerrainGenerator across a 2x2 generator tile seam matches monolithic crop byte-for-byte.
  const generator = new TerrainGenerator(42, TERRAIN_GENERATOR_SKYWEAVE);
  const baseCX = Math.floor((swStation.x + TORUS_SPAWN_X) / 16) | 1;
  const baseCZ = Math.floor((swStation.z + TORUS_SPAWN_Z) / 16) | 1;
  const monoOffX = baseCX * 16 + 16 - TORUS_SPAWN_X;
  const monoOffZ = baseCZ * 16 + 16 - TORUS_SPAWN_Z;
  const mono = rasterizeSkyweave({ ...cfg, sizeX: 32, sizeZ: 32, offsetX: monoOffX, offsetZ: monoOffZ }, true);
  const mLayer = mono.width * mono.depth;
  for (let dz = 0; dz < 2; dz++) for (let dx = 0; dx < 2; dx++) {
    const chunk = new Chunk(baseCX + dx, baseCZ + dz, null);
    generator.generateChunk(chunk);
    const actualDetails = detailsByPosition(chunk.terrainDetails);
    const x0 = mono.halo + dx * 16, z0 = mono.halo + dz * 16;
    let micros = 0;
    for (let y = 0; y < mono.ceiling; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
      const key = x0 + x + (z0 + z) * mono.width + y * mLayer;
      const id = mono.cells[key], index = Chunk.getIndex(x, y, z);
      assert.equal(Boolean(chunk.blocks[index]), Boolean(id), `Block mismatch at chunk (${dx},${dz}) local (${x},${y},${z})`);
      if (id) {
        assert.equal(chunk.colors[index], mono.palette[id].color);
        continue;
      }
      const brick = mono.mBricks.get(key);
      if (!brick) continue;
      for (let slot = 0; slot < brick.length; slot++) {
        const value: number = brick[slot];
        if (!value) continue;
        const microIndex = x * 8 + (slot & 7) + (z * 8 + ((slot >> 3) & 7)) * 128 + (y * 8 + (slot >> 6)) * 128 ** 2;
        const materialId = (value & 255) - 1;
        const normalized = materialId >= SPACE_MATERIAL_IDS.EMISSIVE_MIN ? VoxelMaterialIds.EMISSIVE : materialId;
        assert.equal(actualDetails.get(microIndex), ((value >>> 8) | (normalized << 24)) >>> 0);
        micros++;
      }
    }
    assert.equal(actualDetails.size, micros);
  }
});

test('Skyweave sky-tube pylons and station towers never pierce lower maglev guideways', () => {
  const cfg = { ...WEAVE_DEFAULTS, seed: 42, sizeX: 64, sizeZ: 64, sizeY: CHUNK_SIZE_Y, yCutoff: CHUNK_SIZE_Y };
  const tracks = planSkyweaveSpans({ ...cfg, offsetX: 0, offsetZ: 0 }, -1400, 1000, -800, 600).filter(s => s.kind === 'track');

  // Verify tube pylons, station support piers, and station towers stay clear of every lower track crossing.
  for (const [ox, oz] of [[20, 97], [-462, -218], [-1128, -517], [736, 325]] as const) {
    const crop = rasterizeSkyweave({ ...cfg, offsetX: ox, offsetZ: oz }, ox === 20);
    for (const py of crop.pylons) {
      if (py.kind !== 'tube') continue;
      for (const tr of tracks) {
        for (const tp of tr.pts) {
          if (tp.h >= py.y) continue;
          const dist = Math.hypot(tp.x - py.x, tp.z - py.z);
          assert.ok(dist >= 11.5, `Tube pylon ${py.id} pierces track ${tr.id} at dist=${dist.toFixed(2)}`);
        }
      }
    }
    for (const st of crop.stations) {
      for (const sup of st.support) {
        for (const tr of tracks) {
          for (const tp of tr.pts) {
            if (tp.h >= st.floorY) continue;
            const dist = Math.hypot(tp.x - sup.x, tp.z - sup.z);
            assert.ok(dist >= 9.0, `Station support ${st.id} pierces track ${tr.id} at dist=${dist.toFixed(2)}`);
          }
        }
      }
      for (const acc of st.accesses) {
        if (acc.towerX === undefined || acc.towerZ === undefined) continue;
        for (const tr of tracks) {
          for (const tp of tr.pts) {
            if (tp.h >= st.floorY + 8) continue;
            const dist = Math.hypot(tp.x - acc.towerX, tp.z - acc.towerZ);
            assert.ok(dist >= 9.0, `Station tower ${st.id} pierces track ${tr.id} at dist=${dist.toFixed(2)}`);
          }
        }
      }
    }

    // Verify unobstructed headroom above the track:0:0 guideway directly under tube:0:0 near (20, 97).
    if (ox === 20) {
      const tr00 = tracks.find(t => t.id === 'track:0:0');
      assert.ok(tr00, 'Expected track:0:0 near spawn');
      const gx0 = Math.floor(ox - crop.width / 2);
      const gz0 = Math.floor(oz - crop.depth / 2);
      const layer = crop.width * crop.depth;
      let checked = 0;
      for (const tp of tr00.pts) {
        if (Math.hypot(tp.x - 20.5, tp.z - 97.3) > 22) continue;
        const rx = -tp.tz, rz = tp.tx;
        const yTrack = Math.floor(Math.round(tp.h * 8) / 8);
        for (let w = -3.5; w <= 3.5; w += 1) {
          const lx = Math.floor(tp.x + rx * w) - gx0;
          const lz = Math.floor(tp.z + rz * w) - gz0;
          if (lx < 0 || lx >= crop.width || lz < 0 || lz >= crop.depth) continue;
          checked++;
          for (let dy = 1; dy <= 6; dy++) {
            assert.equal(crop.cells[lx + lz * crop.width + (yTrack + dy) * layer], 0,
              `Track track:0:0 obstructed above rail at (${Math.round(tp.x)}, ${yTrack + dy}, ${Math.round(tp.z)})`);
          }
        }
      }
      assert.ok(checked > 80, 'Checked headroom samples across track:0:0 under tube:0:0');
    }
  }
});
