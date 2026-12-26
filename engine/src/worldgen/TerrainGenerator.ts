import { buildPermutationTable, createNoise3D } from 'simplex-noise';
import { getTerrainKernels } from '../wasm/TerrainKernels.ts';
import { Chunk, CHUNK_SIZE_X, CHUNK_SIZE_Y, CHUNK_SIZE_Z } from '../voxel/Chunk.ts';
import { BlockTypes } from '../voxel/BlockTypes.ts';
import {
  TORUS_SIZE_X, TORUS_SIZE_Z, TORUS_R, TORUS_RHO, TORUS_GREF,
  TORUS_SPAWN_X, TORUS_SPAWN_Z
} from '../torus/TorusWorld.ts';
import { generateCopperMetropolisChunk } from './copper/CopperMetropolisGenerator.ts';
import { generateMatchedChunk } from './MatchedTerrainGenerator.ts';
import { TERRAIN_GENERATOR_MATCHED, matchedHeight, MATCHED_ORIGIN_X, MATCHED_ORIGIN_Z } from './MatchedTerrainSpec.ts';
import { generateAetherArchipelagoChunk } from './aether/AetherArchipelagoGenerator.ts';
import { generateMixedChunk, TERRAIN_GENERATOR_MIXED } from './terrain-lab/MixedBiomeGenerator.ts';
import { AtomsGenerator, TERRAIN_GENERATOR_ATOMS } from './atoms/AtomsGenerator.ts';
import { TERRAIN_GENERATOR_ASTRA, astraHeight } from './astra63/AstraTerrain.ts';
import { rasterizeAstra } from './astra63/AstraRaster.ts';
import { rasterizeAtomic, rasterizeAtomicV16 } from './atomic/AtomicRaster.ts';
import { AtomicGenerator, atomicLayoutForVersion, TERRAIN_GENERATOR_ATOMIC, TERRAIN_GENERATOR_ATOMIC_TRANSIT } from './atomic/AtomicGenerator.ts';
import { SkyweaveGenerator, TERRAIN_GENERATOR_SKYWEAVE } from './skyweave/SkyweaveGenerator.ts';
import { generateTutorialChunk, TERRAIN_GENERATOR_TUTORIAL, TUTORIAL_GROUND_HEIGHT } from './TutorialGenerator.ts';
export { atomicLayoutForVersion, TERRAIN_GENERATOR_ASTRA, TERRAIN_GENERATOR_ATOMIC, TERRAIN_GENERATOR_ATOMIC_TRANSIT,
  TERRAIN_GENERATOR_ATOMS, TERRAIN_GENERATOR_MIXED, TERRAIN_GENERATOR_SKYWEAVE };
import { generateTerrainLabChunk, TERRAIN_GENERATOR_COLOSSUS_HARBOR, TERRAIN_GENERATOR_TITAN_CANYON,
  TERRAIN_GENERATOR_ASTRAL_FOUNDRY, TERRAIN_GENERATOR_BRUTALIST_DUSK } from './terrain-lab/TerrainLabGenerator.ts';
export { TERRAIN_GENERATOR_COLOSSUS_HARBOR, TERRAIN_GENERATOR_TITAN_CANYON, TERRAIN_GENERATOR_ASTRAL_FOUNDRY,
  TERRAIN_GENERATOR_BRUTALIST_DUSK };

export const TERRAIN_GENERATOR_NATURE = 1;
export const TERRAIN_GENERATOR_COPPER_METROPOLIS = 2;
export const TERRAIN_GENERATOR_AETHER_ARCHIPELAGO = 3;
export const TERRAIN_GENERATOR_AETHER_CITADELS = 18;

const TERRAIN_COLORS = {
  deep: 0x66707d,
  middle: 0x806b5c,
  surface: 0x718f61
};

// Terrain-flattening radius around the inner-ring spawn at flat coordinates (8192, 1024).
const SPAWN_PAD_RADIUS = 26;
// Favor broad gentle slopes with minimal detail; constrain elevation to ±5 m from the reference surface.
const TERRAIN_BROAD_FREQUENCY = 0.018;
const TERRAIN_DETAIL_FREQUENCY = 0.052;
const TERRAIN_BROAD_AMPLITUDE = 3.4;
const TERRAIN_DETAIL_AMPLITUDE = 1.2;
const TERRAIN_MIN_HEIGHT = TORUS_GREF - 5;
const TERRAIN_MAX_HEIGHT = TORUS_GREF + 5;

/**
 * Seamless terrain generation for the torus world.
 *
 * Flat coordinates map to torus angles (θ = wx·2π/16384,
 * φ = wz·2π/2048). Sampling 3D simplex noise at the embedded torus point
 * makes both seams continuous without explicit periodic noise.
 * Elevation stays near TORUS_GREF=16 (ρ = r ± 5), preserving the round tube
 * silhouette with only broad slopes. A separate flat pad surrounds the spawn point.
 */
export class TerrainGenerator {
  private noise3D: any;
  private permutation: Uint8Array;
  readonly seed: number;
  readonly version: number;
  private readonly comparisonGenerator?: TerrainGenerator;
  private readonly skyweaveGenerator?: SkyweaveGenerator;
  private readonly atomsGenerator?: AtomsGenerator;
  private readonly atomicGenerator?: AtomicGenerator;
  private astraSurface?: AtomicGenerator;

  constructor(seed = 42, version = TERRAIN_GENERATOR_NATURE) {
    this.seed = Number.isFinite(Number(seed)) ? Math.floor(Number(seed)) : 42;
    this.version = [TERRAIN_GENERATOR_COPPER_METROPOLIS, TERRAIN_GENERATOR_AETHER_ARCHIPELAGO, TERRAIN_GENERATOR_AETHER_CITADELS,
      TERRAIN_GENERATOR_COLOSSUS_HARBOR, TERRAIN_GENERATOR_TITAN_CANYON, TERRAIN_GENERATOR_ASTRAL_FOUNDRY,
      TERRAIN_GENERATOR_BRUTALIST_DUSK, TERRAIN_GENERATOR_MIXED, TERRAIN_GENERATOR_TUTORIAL, TERRAIN_GENERATOR_MATCHED,
      TERRAIN_GENERATOR_SKYWEAVE, TERRAIN_GENERATOR_ATOMS, TERRAIN_GENERATOR_ATOMIC, TERRAIN_GENERATOR_ATOMIC_TRANSIT, TERRAIN_GENERATOR_ASTRA, 11, 12, 13].includes(version)
      ? version
      : TERRAIN_GENERATOR_NATURE;
    // Versions 11–13 are bounded standard-cell fixtures for the native torus comparison.
    if (this.version >= 11 && this.version <= 13) this.comparisonGenerator = new TerrainGenerator(this.seed, this.version - 10);
    if (this.version === TERRAIN_GENERATOR_SKYWEAVE) this.skyweaveGenerator = new SkyweaveGenerator(this.seed);
    if (this.version === TERRAIN_GENERATOR_ATOMS) this.atomsGenerator = new AtomsGenerator(this.seed);
    const atomicLayout = atomicLayoutForVersion(this.version);
    if (atomicLayout) this.atomicGenerator = new AtomicGenerator(this.seed, atomicLayout === 'classic' ? rasterizeAtomicV16 : rasterizeAtomic);
    if (this.version === TERRAIN_GENERATOR_ASTRA) this.atomicGenerator = new AtomicGenerator(this.seed, rasterizeAstra);
    let state = this.seed;
    const random = () => {
      state = (state * 9301 + 49297) % 233280;
      return state / 233280;
    };
    this.noise3D = createNoise3D(random);
    state = this.seed;
    this.permutation = buildPermutationTable(random);
  }

  sampleHeight(wx: number, wz: number) {
    if (this.version === TERRAIN_GENERATOR_ASTRA) return Math.round(astraHeight(wx - TORUS_SIZE_X/2, wz - TORUS_SIZE_Z/2, this.seed))-1;
    if (this.version === TERRAIN_GENERATOR_MATCHED) return matchedHeight(wx - MATCHED_ORIGIN_X, wz - MATCHED_ORIGIN_Z, this.seed);
    if (this.version === TERRAIN_GENERATOR_TUTORIAL) return TUTORIAL_GROUND_HEIGHT;
    // Torus angular coordinates.
    const theta = (wx / TORUS_SIZE_X) * Math.PI * 2;
    const phi = (wz / TORUS_SIZE_Z) * Math.PI * 2;
    const ct = Math.cos(theta);
    const st = Math.sin(theta);
    const cp = Math.cos(phi);
    const sp = Math.sin(phi);

    // Embedded torus point near the tube's outer surface, radius R + r·cosφ.
    const px = (TORUS_R + TORUS_RHO * cp) * ct;
    const py = (TORUS_R + TORUS_RHO * cp) * st;
    const pz = TORUS_RHO * sp;

    // Two 3D noise layers: broad terrain around 55 m and low-amplitude detail around 19 m.
    // Separate their frequency and amplitude to avoid staircase artifacts and spikes.
    const broad = this.noise3D(
      px * TERRAIN_BROAD_FREQUENCY,
      py * TERRAIN_BROAD_FREQUENCY,
      pz * TERRAIN_BROAD_FREQUENCY
    );
    const detail = this.noise3D(
      px * TERRAIN_DETAIL_FREQUENCY,
      py * TERRAIN_DETAIL_FREQUENCY,
      pz * TERRAIN_DETAIL_FREQUENCY
    );
    let height = Math.round(
      TORUS_GREF
      + broad * TERRAIN_BROAD_AMPLITUDE
      + detail * TERRAIN_DETAIL_AMPLITUDE
    );

    // Flat spawn pad on the inner ring.
    const dSpawn = Math.hypot(wx - TORUS_SPAWN_X, wz - TORUS_SPAWN_Z);
    if (dSpawn < SPAWN_PAD_RADIUS) {
      const blend = Math.max(0, Math.min(1, (dSpawn - 10) / (SPAWN_PAD_RADIUS - 10)));
      height = Math.round(TORUS_GREF * (1 - blend) + height * blend);
    }

    return Math.max(TERRAIN_MIN_HEIGHT, Math.min(TERRAIN_MAX_HEIGHT, height));
  }

  /** Skip micro-ornament expansion for Astra's survey. The distant mesher
   * adds the casting to each brick separately at 4x the terrain resolution. */
  generateSurfaceChunk(chunk: Chunk): Uint32Array {
    if (this.version !== TERRAIN_GENERATOR_ASTRA) return this.generateChunk(chunk);
    this.astraSurface ??= new AtomicGenerator(this.seed, config => rasterizeAstra(config, false, true));
    chunk.resetForTerrainGeneration();
    return this.astraSurface.generateChunk(chunk, false);
  }

  generateChunk(chunk: Chunk, includeDetails = true): Uint32Array {
    chunk.resetForTerrainGeneration();
    if (this.skyweaveGenerator) return this.skyweaveGenerator.generateChunk(chunk, includeDetails);
    if (this.atomsGenerator) return this.atomsGenerator.generateChunk(chunk, includeDetails);
    if (this.atomicGenerator) return this.atomicGenerator.generateChunk(chunk, includeDetails);
    if (this.comparisonGenerator) {
      const origin = chunk.getWorldOrigin(), zoneX = Math.floor(origin.x / 512), zoneZ = Math.floor(origin.z / 512);
      if (![0, 15, 16, 31].includes(zoneX) || ![1, 2].includes(zoneZ)) return chunk.terrainDetails;
      return this.comparisonGenerator.generateChunk(chunk, false);
    }
    if (this.version === TERRAIN_GENERATOR_MATCHED) return generateMatchedChunk(chunk, this.seed);
    if (this.version === TERRAIN_GENERATOR_TUTORIAL) return generateTutorialChunk(chunk);
    if (this.version === TERRAIN_GENERATOR_MIXED) {
      chunk.terrainDetails = generateMixedChunk(chunk, this.seed, includeDetails);
      return chunk.terrainDetails;
    }
    if (this.version === TERRAIN_GENERATOR_AETHER_ARCHIPELAGO || this.version === TERRAIN_GENERATOR_AETHER_CITADELS) {
      const layout = this.version === TERRAIN_GENERATOR_AETHER_CITADELS ? 'citadels' : 'classic';
      chunk.terrainDetails = generateAetherArchipelagoChunk(chunk, this.seed, includeDetails, { layout });
      return chunk.terrainDetails;
    }
    if (this.version >= TERRAIN_GENERATOR_COLOSSUS_HARBOR) {
      chunk.terrainDetails = generateTerrainLabChunk(chunk, this.seed, this.version, includeDetails);
      return chunk.terrainDetails;
    }
    if (this.version === TERRAIN_GENERATOR_COPPER_METROPOLIS) {
      const details = generateCopperMetropolisChunk(chunk, this.seed, includeDetails);
      chunk.terrainDetails = details;
      return details;
    }

    const kernels = getTerrainKernels();
    if (kernels) {
      kernels.generateNature(chunk, this.permutation);
      return chunk.terrainDetails;
    }

    const origin = chunk.getWorldOrigin();
    let maxHeight = -1;

    for (let lx = 0; lx < CHUNK_SIZE_X; lx++) {
      for (let lz = 0; lz < CHUNK_SIZE_Z; lz++) {
        const wx = origin.x + lx;
        const wz = origin.z + lz;
        const height = this.sampleHeight(wx, wz);
        maxHeight = Math.max(maxHeight, height);

        for (let wy = 0; wy <= height; wy++) {
          const color = wy === height
            ? TERRAIN_COLORS.surface
            : wy >= height - 3
              ? TERRAIN_COLORS.middle
              : TERRAIN_COLORS.deep;
          const index = Chunk.getIndex(lx, wy, lz);
          chunk.blocks[index] = BlockTypes.COLOR_BLOCK;
          chunk.colors[index] = color;
        }
      }
    }
    chunk.setGeneratedOccupiedYRange(0, maxHeight);
    chunk.hasGenerated = true;
    return chunk.terrainDetails;
  }
}
