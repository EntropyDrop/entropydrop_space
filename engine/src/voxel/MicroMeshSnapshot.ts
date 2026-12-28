import { getTerrainKernels } from '../wasm/TerrainKernels.ts';

export type MicroMeshSnapshot = {
  requestId: number;
  height: number;
  minY: number;
  /** Sparse pairs of halo index and material/color token + 1. */
  cells: Uint32Array;
  linear: Float64Array;
};

/** A dedicated worker receives messages in order. Only the first request
 * and color mode changes need to carry the 2 KiB conversion table. */
export type MicroMeshRequest = Omit<MicroMeshSnapshot, 'linear'> & { linear?: Float64Array };

export type MicroMeshData = {
  positions: Uint16Array;
  normals: Int8Array;
  colors: Uint8Array;
  indices: Uint16Array | Uint32Array;
  materialIndexCounts: [number, number, number];
};

export type MicroMeshResult = {
  requestId: number;
  mesh?: MicroMeshData;
  error?: string;
};

/** The four returned attribute views share one transferable ArrayBuffer.
 * No live world, Three objects or WASM arena views cross the worker boundary. */
export function buildMicroMeshSnapshot(snapshot: MicroMeshSnapshot): MicroMeshData {
  const kernels = getTerrainKernels();
  if (!kernels) throw new Error('Micro mesh WASM is unavailable');
  const { height, minY, cells, linear } = snapshot;
  return kernels.meshMicroPartition(cells, height, minY, linear, 'sparse');
}
