import * as THREE from 'three/webgpu';
import { computeChunkBentSphere, getWorldProjectionRevision } from '../torus/TorusWorld.ts';
import { CHUNK_SIZE_X, CHUNK_SIZE_Z } from '../voxel/Chunk.ts';
import { MICRO_MESH_CHUNK_SIZE, MICRO_SIZE } from '../voxel/MicroGrid.ts';
import type { MicroMeshData } from '../voxel/MicroMeshSnapshot.ts';
import { alignedVertexAttribute } from './NodeMaterials.ts';

type Placement = {
  chunkKey: string; standardChunkKey: string;
  originMx: number; originMz: number; minMicroY: number; maxMicroY: number;
};

/** The mesher works in 16-cell cubes. Retain only the immutable CPU arrays
 * and their placement for opaque partitions consumed by a larger draw. */
export class MicroPartitionDraw {
  readonly key: string;
  readonly chunk: string;
  readonly position: { x: number; y: number; z: number };
  readonly userData: { occupiedMinY: number; occupiedMaxY: number; bentSpan: number };
  readonly data: MicroMeshData;
  private readonly materials: THREE.Material[];
  private readonly shared: boolean;
  mesh?: THREE.Mesh;

  constructor(job: Placement, data: MicroMeshData, materials: THREE.Material[], shared = false) {
    this.key = job.chunkKey;
    this.chunk = job.standardChunkKey;
    this.position = { x: job.originMx * MICRO_SIZE, y: 0, z: job.originMz * MICRO_SIZE };
    this.userData = {
      occupiedMinY: job.minMicroY * MICRO_SIZE,
      occupiedMaxY: (job.maxMicroY + 1) * MICRO_SIZE,
      bentSpan: MICRO_MESH_CHUNK_SIZE * MICRO_SIZE,
    };
    this.data = data;
    this.materials = materials;
    this.shared = shared;
  }

  /** Singletons, transparent splits, unbatched draws and inspection need an
   * actual mesh. Keep its identity until this partition is replaced. */
  draw() {
    if (this.mesh) return this.mesh;
    const { positions, normals, colors, indices, materialIndexCounts } = this.data;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', alignedVertexAttribute(positions, 3));
    geometry.setAttribute('normal', alignedVertexAttribute(normals, 3, true));
    // Position and normal alignment already copy the input. Never expose a
    // cached result through mutable color or index attributes either.
    geometry.setAttribute('color', alignedVertexAttribute(this.shared ? colors.slice() : colors, 4, true));
    geometry.setIndex(new THREE.BufferAttribute(this.shared ? indices.slice() : indices, 1));
    const [solid, emissive, glass] = materialIndexCounts;
    if (solid) geometry.addGroup(0, solid, 0);
    if (emissive) geometry.addGroup(solid, emissive, 1);
    if (glass) geometry.addGroup(solid + emissive, glass, 2);
    const mesh = new THREE.Mesh(geometry, this.materials);
    mesh.name = `MicroVoxelChunk:${this.key}`;
    const cx = this.position.x / CHUNK_SIZE_X, cz = this.position.z / CHUNK_SIZE_Z;
    const { occupiedMinY, occupiedMaxY, bentSpan } = this.userData;
    Object.assign(mesh.userData, this.userData, {
      microChunkKey: this.key, standardChunkKey: this.chunk,
      projectionChunkCx: cx, projectionChunkCz: cz,
      bentSphere: computeChunkBentSphere(cx, cz, null, occupiedMinY, occupiedMaxY, bentSpan),
      bentSphereRevision: getWorldProjectionRevision(),
    });
    mesh.position.set(this.position.x, 0, this.position.z);
    mesh.scale.setScalar(MICRO_SIZE);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.frustumCulled = false;
    mesh.castShadow = mesh.receiveShadow = true;
    return this.mesh = mesh;
  }
}

export type MicroBatchPart = MicroPartitionDraw | THREE.Mesh;

export function partitionMesh(part: MicroBatchPart) {
  return part instanceof MicroPartitionDraw ? part.draw() : part;
}
