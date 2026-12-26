import { TORUS_SPAWN_X, TORUS_SPAWN_Z, wrapChunkX, wrapChunkZ } from '../../torus/TorusWorld.ts';
import { BlockTypes } from '../../voxel/BlockTypes.ts';
import { Chunk, CHUNK_SIZE_X, CHUNK_SIZE_Y, CHUNK_SIZE_Z } from '../../voxel/Chunk.ts';
import { MICRO_DIVISIONS } from '../../voxel/MicroGrid.ts';
import { VoxelMaterialIds } from '../../voxel/VoxelMaterials.ts';
import { rasterizeAtomic, type AtomicConfig } from './AtomicRaster.ts';

/** Atomic: sunlit Soviet retro-futurist alpine naukograds linked by a planned road network. */
export const TERRAIN_GENERATOR_ATOMIC = 16;
export const TERRAIN_GENERATOR_ATOMIC_TRANSIT = 19;

export function atomicLayoutForVersion(version: number | undefined) {
  if (version === TERRAIN_GENERATOR_ATOMIC) return 'classic';
  if (version === TERRAIN_GENERATOR_ATOMIC_TRANSIT) return 'transit';
  return undefined;
}

const TILE_CHUNKS = 2;
const TILE_WIDTH = TILE_CHUNKS * CHUNK_SIZE_X;
const TILE_DEPTH = TILE_CHUNKS * CHUNK_SIZE_Z;
type Raster = ReturnType<typeof rasterizeAtomic>;

function atomicMaterialId(id: number) {
  return id >= VoxelMaterialIds.DEFAULT && id <= VoxelMaterialIds.METAL_MAX ? id : VoxelMaterialIds.DEFAULT;
}

export function buildAtomicConfig(seed: number, offsetX: number, offsetZ: number, sizeX = TILE_WIDTH, sizeZ = TILE_DEPTH): AtomicConfig {
  return { seed, sizeX, sizeZ, sizeY: CHUNK_SIZE_Y, yCutoff: CHUNK_SIZE_Y, offsetX, offsetZ };
}

/** Reuse the 2x2 chunk raster across adjacent requests so planning is amortised. */
export class AtomicGenerator {
  private readonly tiles = new Map<string, Raster>();

  private readonly seed: number;

  private readonly rasterize: typeof rasterizeAtomic;

  constructor(seed: number, rasterize: typeof rasterizeAtomic = rasterizeAtomic) {
    this.seed = seed;
    this.rasterize = rasterize;
  }

  private getTile(cx: number, cz: number, includeDetails: boolean): Raster {
    const key = `${cx}:${cz}:${includeDetails}`;
    let raster = this.tiles.get(key);
    if (raster) {
      this.tiles.delete(key);
    } else {
      raster = this.rasterize(buildAtomicConfig(
        this.seed,
        cx * CHUNK_SIZE_X + TILE_WIDTH / 2 - TORUS_SPAWN_X,
        cz * CHUNK_SIZE_Z + TILE_DEPTH / 2 - TORUS_SPAWN_Z,
      ), includeDetails);
      if (this.tiles.size >= TILE_CHUNKS) this.tiles.delete(this.tiles.keys().next().value!);
    }
    this.tiles.set(key, raster);
    return raster;
  }

  generateChunk(chunk: Chunk, includeDetails: boolean): Uint32Array {
    const cx = wrapChunkX(chunk.cx), cz = wrapChunkZ(chunk.cz);
    const tileCX = Math.floor(cx / TILE_CHUNKS) * TILE_CHUNKS;
    const tileCZ = Math.floor(cz / TILE_CHUNKS) * TILE_CHUNKS;
    const { width, depth, ceiling, halo, cells, palette, mBricks } = this.getTile(tileCX, tileCZ, includeDetails);
    const x0 = (cx - tileCX) * CHUNK_SIZE_X + halo, z0 = (cz - tileCZ) * CHUNK_SIZE_Z + halo;
    const layer = width * depth;
    let minY = CHUNK_SIZE_Y, maxY = -1;

    for (let y = 0; y < ceiling; y++) for (let z = 0; z < CHUNK_SIZE_Z; z++) {
      const start = x0 + (z + z0) * width + y * layer;
      const index = Chunk.getIndex(0, y, z);
      for (let x = 0; x < CHUNK_SIZE_X; x++) {
        const id = cells[start + x];
        if (!id) continue;
        const voxel = palette[id];
        chunk.blocks[index + x] = BlockTypes.COLOR_BLOCK;
        chunk.colors[index + x] = voxel.color;
        chunk.materials[index + x] = atomicMaterialId(voxel.materialId);
        minY = Math.min(minY, y);
        maxY = y;
      }
    }

    const details: number[] = [];
    const bricks: number[] = [];
    for (const [key, brick] of mBricks) {
      if (cells[key]) continue;
      const x = key % width - x0, z = Math.floor(key / width) % depth - z0;
      if (x < 0 || x >= CHUNK_SIZE_X || z < 0 || z >= CHUNK_SIZE_Z) continue;
      const y = Math.floor(key / layer);
      const start = details.length;
      let materials = 0;
      for (let slot = 0; slot < brick.length; slot++) {
        const value = brick[slot];
        if (!value) continue;
        const material = atomicMaterialId((value & 255) - 1);
        if (material) materials++;
        details.push(
          x * MICRO_DIVISIONS + (slot & 7), y * MICRO_DIVISIONS + (slot >> 6),
          z * MICRO_DIVISIONS + ((slot >> 3) & 7), (value >>> 8) | (material << 24),
        );
      }
      if (details.length > start) bricks.push(Chunk.getIndex(x, y, z), details.length, materials);
    }
    chunk.terrainDetailBricks = new Uint32Array(bricks);
    chunk.setGeneratedOccupiedYRange(minY, maxY);
    chunk.hasGenerated = true;
    chunk.terrainDetails = new Uint32Array(details);
    return chunk.terrainDetails;
  }
}
