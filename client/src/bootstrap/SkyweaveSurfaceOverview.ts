import { TORUS_SIZE_X, TORUS_SIZE_Z, TORUS_SPAWN_X, TORUS_SPAWN_Z } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { CHUNK_SIZE_X, CHUNK_SIZE_Y } from '@entropydrop/space-engine/voxel/Chunk.ts';
import { MICRO_DIVISIONS } from '@entropydrop/space-engine/voxel/MicroGrid.ts';
import type { SurfaceZoneSnapshot } from '@entropydrop/space-engine/voxel/SurfaceZoneSnapshot.ts';
import { TERRAIN_GENERATOR_SKYWEAVE } from '@entropydrop/space-engine/worldgen/SkyweaveGenerator.ts';
import { skyweaveTerrainHeight, WEAVE_CONSTANTS, WEAVE_DEFAULTS } from '@entropydrop/space-engine/worldgen/SkyweaveInterchange.ts';
import { SURFACE_ZONE_SIZE_CHUNKS } from './SpaceSurfaceSnapshot.ts';

const SAMPLE_SIZE = 32;
const ZONE_WIDTH = SURFACE_ZONE_SIZE_CHUNKS * CHUNK_SIZE_X;
const SAMPLES = ZONE_WIDTH / SAMPLE_SIZE;
const GRASS = [74, 130, 51];
const WATER = [47, 143, 176];

/** Fill missing remote zones with the seeded landscape until their voxel LODs arrive. */
export function installSkyweaveOverview(seed: number, resident: ReadonlySet<string>,
  installZone: (snapshot: SurfaceZoneSnapshot) => void) {
  const terrain = { ...WEAVE_DEFAULTS, seed, offsetX: 0, offsetZ: 0,
    sizeX: ZONE_WIDTH, sizeZ: ZONE_WIDTH, sizeY: CHUNK_SIZE_Y, yCutoff: CHUNK_SIZE_Y };
  for (let zoneX = 0; zoneX < TORUS_SIZE_X / ZONE_WIDTH; zoneX++) {
    for (let zoneZ = 0; zoneZ < TORUS_SIZE_Z / ZONE_WIDTH; zoneZ++) {
      if (resident.has(`${zoneX},${zoneZ}`)) continue;
      const heightsMicro = new Uint16Array(SAMPLES ** 2);
      const colors = new Uint8Array(SAMPLES ** 2 * 3);
      for (let x = 0; x < SAMPLES; x++) for (let z = 0; z < SAMPLES; z++) {
        const wx = zoneX * ZONE_WIDTH + (x + 0.5) * SAMPLE_SIZE - TORUS_SPAWN_X;
        const wz = zoneZ * ZONE_WIDTH + (z + 0.5) * SAMPLE_SIZE - TORUS_SPAWN_Z;
        const height = Math.round(skyweaveTerrainHeight(wx, wz, terrain));
        const index = x * SAMPLES + z;
        heightsMicro[index] = (Math.max(WEAVE_CONSTANTS.WATER, height) + 1) * MICRO_DIVISIONS;
        colors.set(height < WEAVE_CONSTANTS.WATER ? WATER : GRASS, index * 3);
      }
      installZone({ zoneX, zoneZ, seed, sourceTerrainRevision: 0,
        terrainGeneratorVersion: TERRAIN_GENERATOR_SKYWEAVE, sampleSize: SAMPLE_SIZE,
        zoneSizeChunks: SURFACE_ZONE_SIZE_CHUNKS, samplesPerChunkAxis: CHUNK_SIZE_X / SAMPLE_SIZE,
        heightsMicro, colors });
    }
  }
}
