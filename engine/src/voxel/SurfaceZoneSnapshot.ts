export interface SurfaceZoneSnapshot {
  /** v4/v5/v6 use a zone-wide X-major lattice; absent for legacy chunk-major data. */
  sampleSize?: number;
  zoneX: number;
  zoneZ: number;
  seed: number;
  terrainGeneratorVersion: number;
  sourceTerrainRevision: number;
  zoneSizeChunks: number;
  samplesPerChunkAxis: number;
  heightsMicro: Uint16Array;
  colors: Uint8Array;
  /** Conservative errors measured from the finest source, including in downloaded mips. */
  minHeightsMicro?: Uint16Array;
  colorErrors?: Uint8Array;
  /** Full vertical occupancy for authored chunks, independent of terrain LOD. */
  detailChunks?: DistantChunkSnapshot[];
  /** v7: closed 3D surface meshes at every available voxel resolution. */
  voxelMips?: VoxelSurfaceMip[];
  /** Worker-decoded local VXL7 levels. Immutable byte ranges can be
   * replayed after a worker restart without keeping face arrays on the page. */
  voxelBlobMips?: { cellSize: number; faces: Blob }[];
  /** Optional derived data prepared by the decoder. Never serialized in EDSZ. */
  voxelSummary?: { low: number; high: number; bounds?: Uint16Array };
}

export interface VoxelSurfaceMip {
  cellSize: number;
  /** 16-byte directed quads in zone-local micro units; see VoxelSurfaceGenerator. */
  faces: Uint8Array;
}

export interface DistantChunkSnapshot {
  chunkX: number;
  chunkZ: number;
  revision: number;
  /** Chunk-local micro units: x, bottom, z, width, height, depth per solid run. */
  boxes: Uint16Array;
  colors: Uint8Array;
}
