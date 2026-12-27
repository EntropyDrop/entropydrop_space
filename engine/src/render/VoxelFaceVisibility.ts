import * as THREE from 'three';
import { bendPoint } from '../torus/TorusWorld.ts';

export const VOXEL_FACE_BLOCK = 16;
export const VOXEL_VISIBILITY_STRIDE = 12;
type Faces = { count: number; offset: Uint16Array; span: Uint16Array; direction: Uint8Array }
  | { count: number; records: Uint32Array };

/** Immutable bounds and normal cones for consecutive face blocks. Bounds cover
 * both triangles after bending; the cone encloses both geometric normals of
 * every quad, including coarse quads spanning a curved part of the ring. */
export function* voxelFaceVisibility(faces: Faces, originX: number, originZ: number,
  project: typeof bendPoint = bendPoint): Generator<void, Float32Array> {
  const packed = 'records' in faces ? faces.records : null;
  const attributes = 'records' in faces ? null : faces;
  const result = new Float32Array(Math.ceil(faces.count / VOXEL_FACE_BLOCK) * VOXEL_VISIBILITY_STRIDE);
  const corners = Array.from({ length: 4 }, () => new THREE.Vector3());
  const edge = new THREE.Vector3(), normal = new THREE.Vector3(), reference = new THREE.Vector3();
  const blockNormals = new Float32Array(VOXEL_FACE_BLOCK * 2 * 3);
  for (let first = 0; first < faces.count; first += VOXEL_FACE_BLOCK) {
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let flatMinX = Infinity, flatMaxX = -Infinity, flatMinZ = Infinity, flatMaxZ = -Infinity, deviation = 0;
    let normalCount = 0, sumX = 0, sumY = 0, sumZ = 0, degenerate = false;
    reference.set(0, 0, 0);
    for (let i = first; i < Math.min(faces.count, first + VOXEL_FACE_BLOCK); i++) {
      const dir = (packed ? packed[i*4+2] >>> 16 : attributes!.direction[i]) & 7, axis = dir >> 1;
      const x = (packed ? packed[i*4] & 65535 : attributes!.offset[i*3]) / 8 + originX;
      const y = (packed ? packed[i*4] >>> 16 : attributes!.offset[i*3+1]) / 8;
      const z = (packed ? packed[i*4+1] & 65535 : attributes!.offset[i*3+2]) / 8 + originZ;
      const w = (packed ? packed[i*4+1] >>> 16 : attributes!.span[i*2]) / 8;
      const h = (packed ? packed[i*4+2] & 65535 : attributes!.span[i*2+1]) / 8;
      for (let c = 0; c < 4; c++) {
        let u = c === 1 || c === 2 ? 1 : 0; const v = c >= 2 ? 1 : 0;
        if (!(dir & 1)) u = 1 - u;
        const px = x + (axis === 0 ? 0 : axis === 1 ? v * h : u * w);
        const py = y + (axis === 1 ? 0 : axis === 0 ? u * w : v * h);
        const pz = z + (axis === 2 ? 0 : axis === 0 ? v * h : u * w);
        const p = project(px, py, pz, corners[c]);
        minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
        minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z);
        flatMinX = Math.min(flatMinX, px); flatMaxX = Math.max(flatMaxX, px);
        flatMinZ = Math.min(flatMinZ, pz); flatMaxZ = Math.max(flatMaxZ, pz);
      }
      for (let b = 1; b <= 2; b++) {
        const c = b + 1;
        normal.subVectors(corners[b], corners[0]).cross(edge.subVectors(corners[c], corners[0]));
        if (normal.lengthSq() < 1e-12) { degenerate = true; continue; }
        normal.normalize();
        const atNormal = normalCount++ * 3;
        blockNormals[atNormal] = normal.x;
        blockNormals[atNormal + 1] = normal.y;
        blockNormals[atNormal + 2] = normal.z;
        sumX += normal.x; sumY += normal.y; sumZ += normal.z;
      }
    }
    if (degenerate || normalCount === 0) {
      deviation = 2;
      if (normalCount > 0) reference.set(blockNormals[0], blockNormals[1], blockNormals[2]);
    } else {
      const meanLen = Math.hypot(sumX, sumY, sumZ);
      if (meanLen < 1e-6) {
        reference.set(blockNormals[0], blockNormals[1], blockNormals[2]);
        deviation = 2;
      } else {
        // Centering the cone on the mean normal minimizes angular spread on curved torus patches.
        reference.set(sumX / meanLen, sumY / meanLen, sumZ / meanLen);
        // Unit normals have bounded components. Compare squared distances
        // and take one square root per cone instead of one hypot per triangle.
        let maxSquared = 0;
        for (let k = 0; k < normalCount; k++) {
          const dx = blockNormals[k * 3] - reference.x;
          const dy = blockNormals[k * 3 + 1] - reference.y;
          const dz = blockNormals[k * 3 + 2] - reference.z;
          maxSquared = Math.max(maxSquared, dx * dx + dy * dy + dz * dz);
        }
        deviation = Math.sqrt(maxSquared);
      }
    }
    const at = first / VOXEL_FACE_BLOCK * VOXEL_VISIBILITY_STRIDE;
    // Padding covers CPU/GPU float rounding, including the metre angle lookup.
    // Write directly into the transferable, avoiding a temporary array
    // for every 16 faces in a newly published mesh.
    result[at] = (minX + maxX) / 2;
    result[at + 1] = (minY + maxY) / 2;
    result[at + 2] = (minZ + maxZ) / 2;
    result[at + 3] = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2 + .01;
    result[at + 4] = reference.x; result[at + 5] = reference.y; result[at + 6] = reference.z;
    result[at + 7] = deviation + .00001;
    result[at + 8] = flatMinX; result[at + 9] = flatMaxX;
    result[at + 10] = flatMinZ; result[at + 11] = flatMaxZ;
    if ((first & 1023) === 0) yield;
  }
  return result;
}

/** A sphere plus a normal cone gives an upper bound on every facing test. */
export function voxelBlockBackFacing(data: Float32Array, at: number, x: number, y: number, z: number, motionPadding = 0) {
  const dx = x - data[at], dy = y - data[at + 1], dz = z - data[at + 2];
  const distance = Math.hypot(dx, dy, dz), radius = data[at + 3];
  // Inside camera-local flattening, use the ordinary rasterizer's facing test.
  if (distance - radius <= 256 + motionPadding) return false;
  return data[at + 4] * dx + data[at + 5] * dy + data[at + 6] * dz
    + distance * data[at + 7] + radius + motionPadding < 0;
}
