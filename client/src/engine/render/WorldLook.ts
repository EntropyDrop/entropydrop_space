import { TERRAIN_GENERATOR_ASTRA } from '@entropydrop/space-engine/worldgen/astra63/AstraSpec.ts';
import { atomicLayoutForVersion } from '@entropydrop/space-engine/worldgen/atomic/AtomicGenerator.ts';

export const SKY_STYLE = { daylight: 0, cumulus: 1, banks: 2 } as const;

/** Per-world atmosphere: sky, clouds, distance haze, sun and a light colour grade. */
export interface WorldLook {
  /** Horizon/fog colour (sRGB); far terrain fades into it. */
  skyColor: number;
  holeColor: number;
  limbColor: number;
  /** FogExp2 density for the standard presets (Ultra uses its HDR haze instead). */
  fogDensity: number;
  skyStyle: keyof typeof SKY_STYLE;
  /** Linear zenith / horizon colours of the stylised sky. */
  zenith: [number, number, number];
  horizon: [number, number, number];
  /** Cloud noise threshold. Higher values leave more clear sky. */
  cloudCover: number;
  /** Projected cloud-layer frequency (larger = smaller clouds). */
  cloudScale: number;
  sunHour: number;
  ultraSunHour: number;
  /** Sun azimuth offset across the local north axis (flat z component). */
  sunSide: number;
  /** Ultra HDR haze: colour (linear), density and maximum blend. */
  hazeColor: [number, number, number];
  hazeDensity: number;
  hazeStrength: number;
  sunHazeColor?: [number, number, number];
  shaftColor?: [number, number, number];
  /** Saturation multiplier applied before tone mapping (1 = unchanged). */
  saturation: number;
  /** Scale the halo independently of the luminous voxel surface. */
  bloomScale?: number;
  emissionScale?: number;
  /** Fresnel sky reflection strength on water and glass voxels (0 = plain tinted glass). */
  glassReflectivity: number;
  /** Optional overrides of the active lighting preset. */
  sunColor?: number;
  sunIntensityScale?: number;
  hemisphereSkyColor?: number;
  hemisphereGroundColor?: number;
  exposureScale?: number;
  distantShadows?: boolean;
  metalSkyScale?: number;
  astraMetal?: boolean;
}

export const DEFAULT_WORLD_LOOK: Readonly<WorldLook> = Object.freeze<WorldLook>({
  skyColor: 0x74b9ff,
  holeColor: 0x3f7fc4,
  limbColor: 0xbfe3ff,
  fogDensity: 0.00018,
  skyStyle: 'daylight',
  zenith: [0.018, 0.09, 0.34],
  horizon: [0.35, 0.58, 0.94],
  cloudCover: 0.535,
  cloudScale: 1.65,
  sunHour: 10,
  ultraSunHour: 8.2,
  sunSide: 0.25,
  hazeColor: [0.18, 0.36, 0.66],
  hazeDensity: 0.00016,
  hazeStrength: 0.24,
  sunHazeColor: [.68, .54, .46],
  saturation: 1,
  bloomScale: .68,
  glassReflectivity: 0,
});

/** Atomic: a crisp alpine summer morning with towering cumulus and blue aerial perspective. */
export const ATOMIC_WORLD_LOOK: Readonly<WorldLook> = Object.freeze<WorldLook>({
  skyColor: 0xa9cdee,
  holeColor: 0x4f8fd6,
  limbColor: 0xd6eaff,
  fogDensity: 0.00042,
  skyStyle: 'cumulus',
  zenith: [0.06, 0.2, 0.56],
  horizon: [0.46, 0.66, 0.9],
  cloudCover: 0.47,
  cloudScale: 1.05,
  sunHour: 9.4,
  ultraSunHour: 8.8,
  sunSide: 0.42,
  hazeColor: [0.42, 0.58, 0.8],
  hazeDensity: 0.00034,
  hazeStrength: 0.46,
  saturation: 1.1,
  glassReflectivity: 1,
  sunColor: 0xfff1d8,
  sunIntensityScale: 1.08,
  hemisphereSkyColor: 0xcfe4ff,
  hemisphereGroundColor: 0x7f9a56,
  exposureScale: 1.02,
});

/** The sun crosses the valley, grazing the façade and the birches from the right. */
export const ASTRA_WORLD_LOOK = Object.freeze<WorldLook>({
  ...ATOMIC_WORLD_LOOK,
  distantShadows: true, metalSkyScale: .74, skyStyle: 'banks', astraMetal: true,
  zenith: [.043, .155, .39], horizon: [.47, .72, 1.12],
  cloudCover: .517, cloudScale: .72,
  sunHour: 10.02, ultraSunHour: 10.02, sunSide: -1.24,
  sunColor: 0xffeace, sunIntensityScale: 2.01,
  hemisphereSkyColor: 0xabc6ef, hemisphereGroundColor: 0x89754a,
  exposureScale: .987, saturation: 1.052,
  hazeColor: [.337,.488,.733], hazeDensity: .000365, hazeStrength: .435,
});

export function worldLookFor(terrainGeneratorVersion: number | undefined): Readonly<WorldLook> {
  if (terrainGeneratorVersion === TERRAIN_GENERATOR_ASTRA) return ASTRA_WORLD_LOOK;
  return atomicLayoutForVersion(terrainGeneratorVersion) ? ATOMIC_WORLD_LOOK : DEFAULT_WORLD_LOOK;
}
