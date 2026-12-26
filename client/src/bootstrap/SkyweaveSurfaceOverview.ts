import { TORUS_SIZE_X, TORUS_SIZE_Z, TORUS_SPAWN_X, TORUS_SPAWN_Z } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { CHUNK_SIZE_X, CHUNK_SIZE_Y } from '@entropydrop/space-engine/voxel/Chunk.ts';
import { MICRO_DIVISIONS } from '@entropydrop/space-engine/voxel/MicroGrid.ts';
import type { SurfaceZoneSnapshot } from '@entropydrop/space-engine/voxel/SurfaceZoneSnapshot.ts';
import { TERRAIN_GENERATOR_ATOMS } from '@entropydrop/space-engine/worldgen/atoms/AtomsGenerator.ts';
import { ATOMS_WATER, sampleAtomsTerrain } from '@entropydrop/space-engine/worldgen/atoms/AtomsWorld.ts';
import { TERRAIN_GENERATOR_ASTRA, astraHeight, astraCover } from '@entropydrop/space-engine/worldgen/astra63/AstraTerrain.ts';
import { atomicLayoutForVersion } from '@entropydrop/space-engine/worldgen/atomic/AtomicGenerator.ts';
import { ATOMIC_SNOW, ATOMIC_WATER, getAtomicWorld } from '@entropydrop/space-engine/worldgen/atomic/AtomicPlan.ts';
import { TERRAIN_GENERATOR_SKYWEAVE } from '@entropydrop/space-engine/worldgen/skyweave/SkyweaveGenerator.ts';
import { skyweaveTerrainHeight, WEAVE_CONSTANTS, WEAVE_DEFAULTS } from '@entropydrop/space-engine/worldgen/skyweave/SkyweaveInterchange.ts';
import { SURFACE_ZONE_SIZE_CHUNKS } from './SpaceSurfaceSnapshot.ts';

const SAMPLE_SIZE = 32;
const ZONE_WIDTH = SURFACE_ZONE_SIZE_CHUNKS * CHUNK_SIZE_X;
const SAMPLES = ZONE_WIDTH / SAMPLE_SIZE;
const GRASS = [74, 130, 51];
const ATOMS_GRASS = [86, 136, 49];
const ATOMS_ROCK = [147, 157, 166];
const ATOMS_SNOW = [235, 242, 248];
const WATER = [47, 143, 176];
const ATOMS_WATER_COLOR = [53, 135, 168];
const ATOMIC_GRASS = [99, 145, 55];
const ATOMIC_TOWN = [196, 186, 168];
const ATOMIC_ROCK = [150, 159, 168];
const ATOMIC_SNOW_COLOR = [240, 245, 250];
const ATOMIC_WATER_COLOR = [47, 127, 166];

/** Fill missing remote zones with the seeded landscape until their voxel LODs arrive. */
export function installSkyweaveOverview(seed: number, resident: ReadonlySet<string>,
  installZone: (snapshot: SurfaceZoneSnapshot) => void,
  version = TERRAIN_GENERATOR_SKYWEAVE) {
  const isAtoms = version === TERRAIN_GENERATOR_ATOMS;
  const layout = atomicLayoutForVersion(version);
  const atomic = layout ? getAtomicWorld(seed, layout) : null;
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
        const index = x * SAMPLES + z;
        if (version === TERRAIN_GENERATOR_ASTRA) {
          const h = Math.round(astraHeight(wx,wz,seed));
          heightsMicro[index] = h * MICRO_DIVISIONS;
          const rgb = astraCover(wx,wz,h,0,seed);
          colors.set([rgb >>> 16, rgb >>> 8 & 255, rgb & 255],index*3);
        } else if (atomic) {
          const ground = atomic.sampleGround(wx, wz);
          const height = Math.round(ground.h);
          heightsMicro[index] = (Math.max(ATOMIC_WATER, height) + 1) * MICRO_DIVISIONS;
          const col = height < ATOMIC_WATER ? ATOMIC_WATER_COLOR
            : height >= ATOMIC_SNOW ? ATOMIC_SNOW_COLOR
            : height >= 70 || ground.M > 0.7 ? ATOMIC_ROCK
            : ground.town > 0.5 ? ATOMIC_TOWN
            : ATOMIC_GRASS;
          colors.set(col, index * 3);
        } else if (isAtoms) {
          const sample = sampleAtomsTerrain(wx, wz, seed, true);
          const height = Math.round(sample.height);
          heightsMicro[index] = (Math.max(ATOMS_WATER, height) + 1) * MICRO_DIVISIONS;
          const col = height < ATOMS_WATER ? ATOMS_WATER_COLOR
            : height >= 76 ? ATOMS_SNOW
            : height >= 50 ? ATOMS_ROCK
            : ATOMS_GRASS;
          colors.set(col, index * 3);
        } else {
          const height = Math.round(skyweaveTerrainHeight(wx, wz, terrain));
          heightsMicro[index] = (Math.max(WEAVE_CONSTANTS.WATER, height) + 1) * MICRO_DIVISIONS;
          colors.set(height < WEAVE_CONSTANTS.WATER ? WATER : GRASS, index * 3);
        }
      }
      installZone({ zoneX, zoneZ, seed, sourceTerrainRevision: 0,
        terrainGeneratorVersion: version, sampleSize: SAMPLE_SIZE,
        zoneSizeChunks: SURFACE_ZONE_SIZE_CHUNKS, samplesPerChunkAxis: CHUNK_SIZE_X / SAMPLE_SIZE,
        heightsMicro, colors });
    }
  }
}
