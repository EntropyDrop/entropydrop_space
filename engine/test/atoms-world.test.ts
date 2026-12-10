import test from 'node:test';
import assert from 'node:assert/strict';
import { TORUS_CHUNKS_X, TORUS_CHUNKS_Z, TORUS_SPAWN_X, TORUS_SPAWN_Z } from '../src/torus/TorusWorld.ts';
import { Chunk, CHUNK_SIZE_Y } from '../src/voxel/Chunk.ts';
import { VoxelMaterialIds } from '../src/voxel/VoxelMaterials.ts';
import { buildAtomsConfig, TERRAIN_GENERATOR_ATOMS } from '../src/worldgen/atoms/AtomsGenerator.ts';
import { ATOMS_C, ATOMS_WATER, HERO_ANCHORS, rasterizeAtoms, sampleAtomsTerrain } from '../src/worldgen/atoms/AtomsWorld.ts';
import { SPACE_MATERIAL_IDS } from '../src/worldgen/skyweave/SkyweaveInterchange.ts';
import { TerrainGenerator } from '../src/worldgen/TerrainGenerator.ts';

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

function countMicroColor(mBricks: Map<number, Uint32Array>, cells: Uint16Array, targetColors: ReadonlySet<number>): number {
  let count = 0;
  for (const [key, brick] of mBricks) {
    if (cells[key]) continue;
    for (let i = 0; i < brick.length; i++) {
      const value = brick[i];
      if (!value) continue;
      if (targetColors.has((value >>> 8) & 0xffffff)) count++;
    }
  }
  return count;
}

test('Atoms alpine valley renders solid spawn hill, crystal lake, snow-capped peaks, and every hero landmark in 0.125 m craft', () => {
  const generator = new TerrainGenerator(42, TERRAIN_GENERATOR_ATOMS);
  const spawn = new Chunk(512, 64, null);
  generator.generateChunk(spawn);
  assert.ok(spawn.getLocalBlock(1, 1, 1), 'Spawn terrain interior is solid');
  assert.ok(spawn.getLocalBlock(0, 18, 0), 'Spawn viewpoint hill is elevated above lake');
  assert.ok(spawn.terrainDetails.length > 0, 'Spawn meadow renders wildflowers, boulders & silver birch details');

  // Verify alpine lake depression & snow-capped background peaks in the heightfield.
  const lakeSample = sampleAtomsTerrain(HERO_ANCHORS.lakeCenter.x, HERO_ANCHORS.lakeCenter.z, 42, true);
  assert.ok(lakeSample.height < ATOMS_WATER - 1, `Expected alpine lake below water level, got ${lakeSample.height}`);
  const peakSample = sampleAtomsTerrain(-148, -252, 42, true);
  assert.ok(peakSample.height >= 120, `Expected towering snow-capped left peak, got ${peakSample.height}`);

  // 1. Colossal Twin Silver Statues holding the orbiting planet aloft at (+44, -172).
  const statueCrop = rasterizeAtoms(buildAtomsConfig(42, HERO_ANCHORS.statueHill.x, HERO_ANCHORS.statueHill.z, 48, 48), true);
  const stLayer = statueCrop.width * statueCrop.depth;
  const scx = HERO_ANCHORS.statueHill.x - Math.floor(HERO_ANCHORS.statueHill.x - statueCrop.width / 2);
  const scz = HERO_ANCHORS.statueHill.z - Math.floor(HERO_ANCHORS.statueHill.z - statueCrop.depth / 2);
  assert.ok(statueCrop.cells[scx + scz * statueCrop.width + 58 * stLayer] > 0, 'Monumental statue pedestal is solid');
  assert.ok(statueCrop.cells[scx + scz * statueCrop.width + 135 * stLayer] > 0, 'Held silver planet sphere core crowns the statues');
  const statueMicroMetal = countMicroColor(
    statueCrop.mBricks,
    statueCrop.cells,
    new Set([ATOMS_C.metalSpec, ATOMS_C.metalBright, ATOMS_C.metalMid, ATOMS_C.metalShade]),
  );
  assert.ok(statueMicroMetal >= 10000, `Expected finely sculpted 0.125 m brushed-chrome statue skin, got ${statueMicroMetal}`);

  // 2. Grand Sphere-in-Ring Science Palace at (-88, -152).
  const palaceCrop = rasterizeAtoms(buildAtomsConfig(42, HERO_ANCHORS.spherePalace.x, HERO_ANCHORS.spherePalace.z, 64, 48), true);
  let chromeBlocks = 0;
  for (let i = 0; i < palaceCrop.cells.length; i++) {
    const id = palaceCrop.cells[i];
    if (id && (palaceCrop.palette[id].color === ATOMS_C.metalBright || palaceCrop.palette[id].color === ATOMS_C.metalSpec)) {
      chromeBlocks++;
    }
  }
  assert.ok(chromeBlocks >= 300, `Expected solid recessed chrome sphere core inside palace arch, got ${chromeBlocks}`);
  const palaceMicroChrome = countMicroColor(
    palaceCrop.mBricks,
    palaceCrop.cells,
    new Set([ATOMS_C.metalSpec, ATOMS_C.metalBright, ATOMS_C.metalMid]),
  );
  assert.ok(palaceMicroChrome >= 10000, `Expected smooth 0.125 m chrome sphere skin & rotunda domes, got ${palaceMicroChrome}`);

  // 3. Giant Crystal Geodesic Glass Dome at (+46, -112): pure 0.125 m crystal glass shell + coarse 1 m LOD fallback.
  const domeCrop = rasterizeAtoms(buildAtomsConfig(42, HERO_ANCHORS.geodesicDome.x, HERO_ANCHORS.geodesicDome.z, 64, 64), true);
  const domeMicroGlass = countMicroColor(domeCrop.mBricks, domeCrop.cells, new Set([ATOMS_C.domeGlass]));
  assert.ok(domeMicroGlass >= 15000, `Expected smooth 0.125 m crystal glass geodesic dome shell, got ${domeMicroGlass}`);
  assert.ok(domeCrop.mBricks.size >= 1500, 'Expected rich 0.125 m geodesic glass shell & space-frame ribs');

  const domeCoarse = rasterizeAtoms(buildAtomsConfig(42, HERO_ANCHORS.geodesicDome.x, HERO_ANCHORS.geodesicDome.z, 64, 64), false);
  let coarseDomeGlass = 0;
  for (let i = 0; i < domeCoarse.cells.length; i++) {
    const id = domeCoarse.cells[i];
    if (id && domeCoarse.palette[id].color === ATOMS_C.domeGlass) coarseDomeGlass++;
  }
  assert.ok(coarseDomeGlass >= 1200, `Expected coarse 1 m glass fallback for distant LODs, got ${coarseDomeGlass}`);

  // 4. Atomic Fountain Plaza at (+46, -52): 0.125 m poppy/marigold parterres, waterfall spray & monorail train.
  const ftnCrop = rasterizeAtoms(buildAtomsConfig(42, HERO_ANCHORS.fountainPlaza.x, HERO_ANCHORS.fountainPlaza.z, 48, 48), true);
  const poppyMicros = countMicroColor(ftnCrop.mBricks, ftnCrop.cells, new Set([ATOMS_C.poppyRed, ATOMS_C.marigold]));
  assert.ok(poppyMicros >= 1200, `Expected dense 0.125 m crimson poppy & marigold parterres, got ${poppyMicros}`);
  const sprayMicros = countMicroColor(ftnCrop.mBricks, ftnCrop.cells, new Set([ATOMS_C.waterSpray]));
  assert.ok(sprayMicros >= 1500, `Expected cascading 0.125 m fountain water curtain & spray arcs, got ${sprayMicros}`);

  // 5. Pure 0.125 m red-and-silver bullet Monorail Train near (+76, -80).
  const trainCrop = rasterizeAtoms(buildAtomsConfig(42, 76, -80, 32, 32), true);
  const trainCrimsonMicros = countMicroColor(trainCrop.mBricks, trainCrop.cells, new Set([ATOMS_C.crimson, ATOMS_C.crimsonBright]));
  assert.ok(trainCrimsonMicros >= 1500, `Expected sleek 0.125 m red-and-silver monorail train cars, got ${trainCrimsonMicros}`);
});

test('Atoms chunks match a monolithic crop byte-for-byte across both torus seams and hero monument seams', () => {
  const generator = new TerrainGenerator(42, TERRAIN_GENERATOR_ATOMS);

  // 1. Both wrapped torus seams at (-TORUS_SPAWN_X, -TORUS_SPAWN_Z).
  const seamCrop = rasterizeAtoms(buildAtomsConfig(42, -TORUS_SPAWN_X, -TORUS_SPAWN_Z, 32, 32), true);
  const sLayer = seamCrop.width * seamCrop.depth;
  for (const cz of [-1, 0]) for (const cx of [-1, 0]) {
    const chunk = new Chunk(cx + TORUS_CHUNKS_X, cz + TORUS_CHUNKS_Z, null);
    generator.generateChunk(chunk);
    const x0 = seamCrop.halo + (cx + 1) * 16, z0 = seamCrop.halo + (cz + 1) * 16;
    const actualDetails = detailsByPosition(chunk.terrainDetails);
    let micros = 0;
    for (let y = 0; y < seamCrop.ceiling; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
      const key = x0 + x + (z0 + z) * seamCrop.width + y * sLayer;
      const id = seamCrop.cells[key], index = Chunk.getIndex(x, y, z);
      assert.equal(Boolean(chunk.blocks[index]), Boolean(id), `Seam block mismatch (${cx},${cz}) at (${x},${y},${z})`);
      if (id) {
        assert.equal(chunk.colors[index], seamCrop.palette[id].color);
        const materialId = seamCrop.palette[id].materialId;
        assert.equal(chunk.materials[index], materialId >= SPACE_MATERIAL_IDS.EMISSIVE_MIN ? VoxelMaterialIds.EMISSIVE : materialId);
        continue;
      }
      const brick = seamCrop.mBricks.get(key);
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

  // 2. Cross-2x2-tile-seam parity directly straddling the Atomic Fountain & Monorail curve (+46, -52).
  const baseCX = Math.floor((HERO_ANCHORS.fountainPlaza.x + TORUS_SPAWN_X) / 16) | 1;
  const baseCZ = Math.floor((HERO_ANCHORS.fountainPlaza.z + TORUS_SPAWN_Z) / 16) | 1;
  const mono = rasterizeAtoms(buildAtomsConfig(
    42,
    baseCX * 16 + 16 - TORUS_SPAWN_X,
    baseCZ * 16 + 16 - TORUS_SPAWN_Z,
    32,
    32,
  ), true);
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
      assert.equal(Boolean(chunk.blocks[index]), Boolean(id), `Fountain seam mismatch (${dx},${dz}) at (${x},${y},${z})`);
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
