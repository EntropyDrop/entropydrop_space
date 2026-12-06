// Shared engine entry for the backend's Node build. No hosting policy or IPC lives here.
// Export Three from the same dependency graph as the engine to avoid duplicate instances.
export * as THREE from 'three';
export { World } from './voxel/World.ts';
export { ContraptionManager } from './contraption/ContraptionManager.ts';
export { ContraptionPhysics } from './physics/ContraptionPhysics.ts';
export {
  portableEntityToRuntime, runtimeEntityToPortable, decodeInventoryResource, encodeInventoryResource,
} from './storage/InventoryProtobuf.ts';
export { preloadAssemblyScriptRuntime } from './scripting/AssemblyScriptRuntimeService.ts';
export {
  wrapX, wrapZ, wrapChunkX, wrapChunkZ, unwrapPeriodicNear, TORUS_SIZE_X, TORUS_SIZE_Z,
} from './torus/TorusWorld.ts';

export { MICRO_DIVISIONS, MICRO_SIZE, MICRO_CELLS_PER_BLOCK } from './voxel/MicroGrid.ts';
export {
  VoxelMaterialIds, VOXEL_EMISSIVE_INTENSITY, VOXEL_METAL_POLISH_STEPS, VOXEL_METAL_COLOR_PRESETS,
  isTranslucentVoxelMaterial, isEmissiveVoxelMaterial, isMetalVoxelMaterial,
  voxelMaterialTransparency, voxelMaterialEmission, voxelMaterialEmissionStrength,
  voxelMaterialMetalPolish, voxelMaterialMetalRoughness, voxelMaterialMetalness,
  emissiveVoxelMaterialId, metalVoxelMaterialId, migrateLegacyVoxelMaterialId,
  voxelMaterialRenderBucket, voxelMaterialAlphaByte, voxelMaterialOpacityByte, voxelMaterialOpacity,
  normalizeVoxelMaterialId, parseVoxelMaterialId,
} from './voxel/VoxelMaterials.ts';
export * from './constants/SpaceConstants.ts';
