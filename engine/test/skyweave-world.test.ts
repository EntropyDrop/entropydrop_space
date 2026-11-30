import test from 'node:test';
import assert from 'node:assert/strict';
import { TORUS_CHUNKS_X, TORUS_CHUNKS_Z, TORUS_SPAWN_X, TORUS_SPAWN_Z } from '../src/torus/TorusWorld.ts';
import { Chunk, CHUNK_SIZE_Y } from '../src/voxel/Chunk.ts';
import { VoxelMaterialIds } from '../src/voxel/VoxelMaterials.ts';
import { TERRAIN_GENERATOR_SKYWEAVE, TerrainGenerator } from '../src/worldgen/TerrainGenerator.ts';
import { rasterizeSkyweave, SPACE_MATERIAL_IDS, WEAVE_DEFAULTS } from '../src/worldgen/SkyweaveInterchange.ts';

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
