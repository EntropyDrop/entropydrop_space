import * as THREE from 'three/webgpu';
import { CHUNK_SIZE_X, CHUNK_SIZE_Z, type Chunk } from '@entropydrop/space-engine/voxel/Chunk.ts';
import { isMetalVoxelMaterial, isTranslucentVoxelMaterial, voxelMaterialEmission } from '@entropydrop/space-engine/voxel/VoxelMaterials.ts';
import { TORUS_CHUNKS_X, TORUS_CHUNKS_Z, wrapChunkX, wrapChunkZ } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import type { World } from '@entropydrop/space-engine/voxel/World.ts';

export const RAY_VOLUME_SIZE = 64;
const SIZE = RAY_VOLUME_SIZE, MASK = SIZE - 1;
const COLUMNS = SIZE / CHUNK_SIZE_X;
// Reserve one metre for camera bob and ray origin bias at the clip edge.
export const RAY_VOLUME_REACH = (SIZE - CHUNK_SIZE_X) / 2 - 1;
function snapCenter(value: number, previous: number) {
  return Math.abs(value - previous) <= CHUNK_SIZE_X / 2 + .75
    ? previous : Math.round(value / CHUNK_SIZE_X) * CHUNK_SIZE_X;
}
type Column = { generation: number; chunk: Chunk | null; version: number; occupied: number };
type Source = Pick<World, 'getChunk'>;

/**
 * A camera-centred clip of published standard terrain. X/Z use the low six
 * world-coordinate bits, so moving by one chunk replaces only the entering
 * strip. A small dead band avoids repeated uploads when straddling a boundary.
 * Alpha stores 0 for air, 1 for opaque, 2..101 for glow and 255 for metal.
 */
export class VoxelRayVolume {
  private readonly data = new Uint8Array(SIZE ** 3 * 4);
  readonly texture = new THREE.Data3DTexture(this.data, SIZE, SIZE, SIZE);
  private readonly columns: Column[] = Array.from({ length: COLUMNS ** 2 },
    () => ({ generation: -1, chunk: null, version: -1, occupied: 0 }));
  private readonly center = new THREE.Vector3(NaN, NaN, NaN);
  private occupied = 0;
  readonly eye = new THREE.Vector3();

  constructor() {
    this.texture.name = 'Space.UltraRT.Voxels';
    this.texture.format = THREE.RGBAFormat;
    this.texture.type = THREE.UnsignedByteType;
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.needsUpdate = true;
  }

  update(world: Source | null, position: THREE.Vector3, torus: boolean) {
    const c = this.center, oldY = c.y;
    c.set(snapCenter(position.x, c.x), snapCenter(position.y, c.y), snapCenter(position.z, c.z));
    const x0 = c.x / CHUNK_SIZE_X - COLUMNS / 2, z0 = c.z / CHUNK_SIZE_Z - COLUMNS / 2;
    const y0 = c.y - SIZE / 2;
    this.eye.set(position.x - Math.floor(position.x / SIZE) * SIZE, position.y - y0,
      position.z - Math.floor(position.z / SIZE) * SIZE);
    let dirty = false;
    for (let cz = z0; cz < z0 + COLUMNS; cz++) for (let cx = x0; cx < x0 + COLUMNS; cx++) {
      const sx = cx & (COLUMNS - 1), sz = cz & (COLUMNS - 1);
      const slot = this.columns[sz * COLUMNS + sx];
      const outside = !torus && (cx < 0 || cx >= TORUS_CHUNKS_X || cz < 0 || cz >= TORUS_CHUNKS_Z);
      const chunk = outside ? null : world?.getChunk(wrapChunkX(cx), wrapChunkZ(cz)) ?? null;
      // During remeshing retain the old published column until the replacement
      // is drawn. Never sample an unrelated chunk occupying a recycled slot.
      const version = chunk?.publishedDataVersion ?? -1;
      const generation = chunk?.reuseGeneration ?? -1;
      const same = oldY === c.y && slot.chunk === chunk && slot.generation === generation;
      // Intermediate mesh publications can lag a second edit. Keep the last
      // complete column until the live array matches the published mesh.
      if (same && (slot.version === version || (version >= 0 && version !== chunk?.dataVersion))) continue;
      const valid = chunk && version >= 0 && version === chunk.dataVersion;
      const previous = slot.occupied;
      if (valid || previous) {
        slot.occupied = this.writeColumn(valid ? chunk : null, sx * CHUNK_SIZE_X, sz * CHUNK_SIZE_Z, y0);
        this.occupied += slot.occupied - previous;
        dirty ||= previous !== 0 || slot.occupied !== 0;
      }
      slot.chunk = chunk;
      slot.generation = generation;
      slot.version = valid ? version : -1;
    }
    if (dirty) this.texture.needsUpdate = true;
    return this.occupied > 0;
  }

  private writeColumn(chunk: Chunk | null, x: number, z: number, y0: number) {
    const data = this.data, bounds = chunk?.getOccupiedYRange();
    let occupied = 0;
    // X,Z,Y ordering follows Chunk's contiguous X rows.
    for (let dy = 0; dy < SIZE; dy++) {
      const y = y0 + dy;
      for (let dz = 0; dz < CHUNK_SIZE_Z; dz++) {
        let dst = ((dy * SIZE + z + dz) * SIZE + x) * 4;
        if (!chunk || !bounds || y < bounds.min || y > bounds.max) {
          data.fill(0, dst, dst + CHUNK_SIZE_X * 4);
          continue;
        }
        let src = (y * CHUNK_SIZE_Z + dz) * CHUNK_SIZE_X;
        for (let dx = 0; dx < CHUNK_SIZE_X; dx++, src++, dst += 4) {
          const material = chunk.materialAtIndex(src);
          if (!chunk.blockAtIndex(src) || isTranslucentVoxelMaterial(material)) {
            data[dst + 3] = 0;
            continue;
          }
          const color = chunk.colorAtIndex(src);
          data[dst] = color >>> 16;
          data[dst + 1] = color >>> 8;
          data[dst + 2] = color;
          data[dst + 3] = isMetalVoxelMaterial(material) ? 255 : 1 + voxelMaterialEmission(material);
          occupied++;
        }
      }
    }
    return occupied;
  }

  dispose() {
    for (const slot of this.columns) slot.chunk = null;
    this.texture.dispose();
  }
}
