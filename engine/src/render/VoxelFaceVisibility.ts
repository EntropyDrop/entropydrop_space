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
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), d = new THREE.Vector3();
  const reference = new THREE.Vector3();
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
      // AB follows the signed U edge. Add the V edge to get DC. Keep the
      // diagonal and winding even for fractional, non-square rectangles.
      const u0 = dir & 1 ? 0 : w, u1 = w - u0;
      const x0 = axis === 2 ? x + u0 : x, x1 = axis === 2 ? x + u1 : x;
      const y0 = axis === 0 ? y + u0 : y, y1 = axis === 0 ? y + u1 : y;
      const z0 = axis === 1 ? z + u0 : z, z1 = axis === 1 ? z + u1 : z;
      const dx = axis === 1 ? h : 0, dy = axis === 2 ? h : 0, dz = axis === 0 ? h : 0;
      flatMinX = Math.min(flatMinX, x); flatMaxX = Math.max(flatMaxX, x0 + dx, x1 + dx);
      flatMinZ = Math.min(flatMinZ, z); flatMaxZ = Math.max(flatMaxZ, z0 + dz, z1 + dz);
      project(x0, y0, z0, a); project(x1, y1, z1, b);
      project(x1 + dx, y1 + dy, z1 + dz, c); project(x0 + dx, y0 + dy, z0 + dz, d);
      // Reduce in pairs. Five-argument min/max slowed this worker down
      // in Firefox, even though the equivalent Chrome timings were close.
      minX = Math.min(minX, Math.min(a.x, b.x), Math.min(c.x, d.x));
      maxX = Math.max(maxX, Math.max(a.x, b.x), Math.max(c.x, d.x));
      minY = Math.min(minY, Math.min(a.y, b.y), Math.min(c.y, d.y));
      maxY = Math.max(maxY, Math.max(a.y, b.y), Math.max(c.y, d.y));
      minZ = Math.min(minZ, Math.min(a.z, b.z), Math.min(c.z, d.z));
      maxZ = Math.max(maxZ, Math.max(a.z, b.z), Math.max(c.z, d.z));
      // The shared AC diagonal gives AB × AC and DA × AC. Keep these
      // two products unrolled in this hot path. Accumulate the unit
      // normals in double precision before fitting the cone.
      const ex = c.x - a.x, ey = c.y - a.y, ez = c.z - a.z;
      {
        const sx = b.x - a.x, sy = b.y - a.y, sz = b.z - a.z;
        const nx = sy * ez - sz * ey, ny = sz * ex - sx * ez, nz = sx * ey - sy * ex;
        const sq = nx * nx + ny * ny + nz * nz;
        if (sq < 1e-12) degenerate = true;
        else {
          const k = 1 / Math.sqrt(sq), atNormal = normalCount++ * 3;
          blockNormals[atNormal] = nx * k;
          blockNormals[atNormal + 1] = ny * k;
          blockNormals[atNormal + 2] = nz * k;
          sumX += nx * k; sumY += ny * k; sumZ += nz * k;
        }
      }
      {
        const sx = a.x - d.x, sy = a.y - d.y, sz = a.z - d.z;
        const nx = sy * ez - sz * ey, ny = sz * ex - sx * ez, nz = sx * ey - sy * ex;
        const sq = nx * nx + ny * ny + nz * nz;
        if (sq < 1e-12) degenerate = true;
        else {
          const k = 1 / Math.sqrt(sq), atNormal = normalCount++ * 3;
          blockNormals[atNormal] = nx * k;
          blockNormals[atNormal + 1] = ny * k;
          blockNormals[atNormal + 2] = nz * k;
          sumX += nx * k; sumY += ny * k; sumZ += nz * k;
        }
      }
    }
    if (degenerate || normalCount === 0) {
      deviation = 2;
      if (normalCount > 0) reference.set(blockNormals[0], blockNormals[1], blockNormals[2]);
    } else {
      const meanLen = Math.sqrt(sumX * sumX + sumY * sumY + sumZ * sumZ);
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
    const dx = maxX - minX, dy = maxY - minY, dz = maxZ - minZ;
    result[at + 3] = Math.sqrt(dx * dx + dy * dy + dz * dz) / 2 + .01;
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
