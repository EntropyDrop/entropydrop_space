import { MICRO_DIVISIONS, MICRO_SIZE } from '../voxel/MicroGrid.ts';
// =============================================================================
// TorusWorld — toroidal world geometry.
//
// Design: flat simulation plus bent rendering. World X wraps around the major ring
// (1024 chunks × 16 = 16384 cells), while Z wraps around the tube (128 × 16 =
// 2048 cells). Physics, collision, and mesh data remain in flat coordinates. The
// renderer bends vertices and the camera onto the torus, revealing the ring at range.
//
// Bend mapping (flat → bent):
//   θ = wx·2π/16384        major-ring angle
//   t = wz·2π/2048; φ = 2 atan2(√((R/r+1)/(R/r−1)) sin(t/2), cos(t/2))
//   s = (R + r·cosφ)/R; ρ = r + (wy − GREF)·s
//   P = ((R + ρ·cosφ)·cosθ, ρ·sinφ, (R + ρ·cosφ)·sinθ)
//   R = 16384/2π ≈ 2607.59, r = 2048/2π ≈ 325.95
//
// Performance: material.positionNode bends every vertex on the GPU. Per frame,
// the CPU bends one camera, frustum-culls chunk spheres, and unbends ray samples.
// =============================================================================
import * as THREE from 'three/webgpu';
import { Fn, If, uniform, reference, vec3, vec4, mat3, sin, cos, float, int, uint, storage, min, smoothstep, positionLocal, normalLocal, modelWorldMatrix, modelWorldMatrixInverse, cameraViewMatrix, varyingProperty, renderGroup } from 'three/tsl';
import { asNodeMaterial } from '../render/NodeMaterials.ts';
import { CHUNK_SIZE_Y } from '../voxel/Chunk.ts';
import type { CollisionBounds } from '../physics/CollisionGeometry.ts';

export interface BentSphereBounds {
  cx: number; cy: number; cz: number; radius: number;
  /** Half-extents of the bent chunk before camera-local flattening. */
  halfSize?: { x: number; y: number; z: number };
}

/** Rendering consumes a view of terrain residency, not a World instance. */
interface CullingWorld {
  nearTerrainBatches?: { sync(cameraId?: number): void };
  chunks: ReadonlyMap<string, {
    cx: number;
    cz: number;
    mesh: THREE.Object3D | null;
    getOccupiedYRange?(): { min: number; max: number } | null;
  }>;
  activeChunkKeys?: ReadonlySet<string>;
  distantSurface?: {
    updateHandoffs(): void;
    retainsDetailChunk(cx: number, cz: number): boolean;
    handoff: { hook(mesh: THREE.Object3D): void };
  };
  microVoxels?: {
    renderMeshes?: ReadonlyMap<string, THREE.Object3D>;
    meshChunks?: ReadonlyMap<string, THREE.Object3D>;
    syncRenderCommands?(): void;
  };
}

export const TORUS_CHUNKS_X = 1024;
export const TORUS_CHUNKS_Z = 128;
export const TORUS_SIZE_X = TORUS_CHUNKS_X * 16;    // 16384
export const TORUS_SIZE_Z = TORUS_CHUNKS_Z * 16;    // 2048
export const TORUS_R = TORUS_SIZE_X / (Math.PI * 2);   // Major radius ≈ 2607.59.
export const TORUS_RHO = TORUS_SIZE_Z / (Math.PI * 2); // Tube radius ≈ 325.95.
export const TORUS_GREF = 16;                         // Reference ground height on the torus surface.
export const TORUS_SPAWN_X = TORUS_SIZE_X / 2;        // θ=π, midpoint of the inner major ring.
export const TORUS_SPAWN_Z = TORUS_SIZE_Z / 2;        // φ=π, inner tube surface.
export const TORUS_MAX_RHO = TORUS_R - 1;             // Keep ρ ≤ R−1 so the embedding stays injective.
export const TORUS_K_THETA = (Math.PI * 2) / TORUS_SIZE_X;
export const TORUS_K_PHI = (Math.PI * 2) / TORUS_SIZE_Z;

export type WorldProjection = 'torus' | 'flat';
const projectionState = { torus: true };
let worldProjectionRevision = 1;

export function getWorldProjection(): WorldProjection { return projectionState.torus ? 'torus' : 'flat'; }

/** Changes presentation only; simulation, storage and coordinate wrapping stay unchanged. */
export function setWorldProjection(mode: WorldProjection): WorldProjection {
  const torus = mode !== 'flat';
  if (projectionState.torus !== torus) {
    projectionState.torus = torus;
    worldProjectionRevision++;
    setTorusViewCorrection(null);
  }
  return getWorldProjection();
}

/** Invalidates cached bounds and picking after a presentation-mode change. */
export function getWorldProjectionRevision(): number {
  return worldProjectionRevision;
}

// -----------------------------------------------------------------------------
// Coordinate wrapping into [0, size).
// -----------------------------------------------------------------------------
export function wrapX(x: number) {
  return ((x % TORUS_SIZE_X) + TORUS_SIZE_X) % TORUS_SIZE_X;
}
export function wrapZ(z: number) {
  return ((z % TORUS_SIZE_Z) + TORUS_SIZE_Z) % TORUS_SIZE_Z;
}
export function wrapChunkX(cx: number) {
  return ((cx % TORUS_CHUNKS_X) + TORUS_CHUNKS_X) % TORUS_CHUNKS_X;
}
export function wrapChunkZ(cz: number) {
  return ((cz % TORUS_CHUNKS_Z) + TORUS_CHUNKS_Z) % TORUS_CHUNKS_Z;
}
export function wrapMicroX(mx: number) {
  const m = TORUS_SIZE_X * MICRO_DIVISIONS;
  return ((mx % m) + m) % m;
}
export function wrapMicroZ(mz: number) {
  const m = TORUS_SIZE_Z * MICRO_DIVISIONS;
  return ((mz % m) + m) % m;
}

/**
 * Return the periodic equivalent of value that is nearest to anchor.
 *
 * Selection and interpolation code use this to keep a small range that crosses
 * a torus seam continuous (for example X 16383..16385 instead of 0..16383).
 * Storage and world lookup may still wrap the returned coordinate normally.
 */
export function unwrapPeriodicNear(value: number, anchor: number, period: number) {
  if (!Number.isFinite(value) || !Number.isFinite(anchor) || !Number.isFinite(period) || period <= 0) {
    return value;
  }
  let delta = ((value - anchor) % period + period) % period;
  if (delta > period / 2) delta -= period;
  return anchor + delta;
}

// -----------------------------------------------------------------------------
// Bend and unbend.
// -----------------------------------------------------------------------------
const TORUS_ASPECT = TORUS_R / TORUS_RHO;
const TORUS_TUBE_ANGLE_FACTOR = Math.sqrt((TORUS_ASPECT + 1) / (TORUS_ASPECT - 1));
const TORUS_TUBE_ANGLE_FACTOR_SQUARED = TORUS_TUBE_ANGLE_FACTOR ** 2;
const TORUS_TUBE_INVERSE_FACTOR = 1 / TORUS_TUBE_ANGLE_FACTOR;
const _tubeTrig = new THREE.Vector2();
const _vA = new THREE.Vector3();
const _vB = new THREE.Vector3();
const _vC = new THREE.Vector3();
const _basis = new THREE.Matrix4();
const _quatA = new THREE.Quaternion();
const _quatB = new THREE.Quaternion();
const _viewOrigin = new THREE.Vector3();
const _viewMatrix = new THREE.Matrix3();
const _viewInverse = new THREE.Matrix3();
const _viewEnabled = { value: 0 };
const _viewCamera = new THREE.Vector3();
let viewCorrectionRevision = 0;

/**
 * One unfolded copy of the map centred near the viewer. Its outer cuts always
 * follow 512 m source-zone boundaries. A building on the storage seam keeps
 * the very same neighbour, even as the player position wraps to the other end.
 * The immutable centre also travels with asynchronous LOD requests.
 */
export type FlatViewWindow = Readonly<{ x: number; z: number }>;
let flatWindow: FlatViewWindow | undefined;
const flatWindowUniform = new THREE.Vector3();
export function getFlatViewWindow() { return flatWindow; }

function updateFlatWindow(eye: THREE.Vector3 | null) {
  if (!eye) {
    if (!flatWindow) return;
    flatWindow = undefined;
    flatWindowUniform.set(0, 0, 0);
  } else {
    const x = Math.round(eye.x / 512) * 512, z = Math.round(eye.z / 512) * 512;
    if (flatWindow?.x === x && flatWindow.z === z) return;
    flatWindow = { x, z };
    flatWindowUniform.set(x, 1, z);
  }
  viewCorrectionRevision++;
}

export function flatViewOffset(center: number, point: number, period: number) {
  return Math.floor((center - point) / period + .5) * period;
}

export function flatViewDistance(eye: THREE.Vector3, point: THREE.Vector3) {
  if (!flatWindow) return eye.distanceTo(point);
  const x = flatViewOffset(flatWindow.x, point.x, TORUS_SIZE_X);
  const z = flatViewOffset(flatWindow.z, point.z, TORUS_SIZE_Z);
  return Math.hypot(eye.x - point.x - x, eye.y - point.y, eye.z - point.z - z);
}

/** Changes when the camera-local deformation changes, including preview views. */
export function getTorusViewCorrectionRevision() { return viewCorrectionRevision; }
/** Undo the linear part of the camera-local deformation for near-field depth samples. */
export function copyTorusViewInverse(out: THREE.Matrix3) {
  return _viewEnabled.value ? out.copy(_viewInverse) : out.identity();
}
const VIEW_FLAT_RADIUS = 96;
const VIEW_TORUS_RADIUS = 256;
const VIEW_OFFSET_EPSILON = .02;
// Maximise (a + w*t) * (1 - smoothstep(t)) on [0, 1]. Its derivative
// factors as (1 - t) * (w + (w - 6*a)*t - 8*w*t*t).
const VIEW_BLEND_PEAK = (() => {
  const a = VIEW_FLAT_RADIUS, w = VIEW_TORUS_RADIUS - a, b = w - 6 * a;
  const t = (b + Math.sqrt(b * b + 32 * w * w)) / (16 * w);
  return a + w * t;
})();
function viewBlendReach(distance: number) {
  if (distance >= VIEW_TORUS_RADIUS) return 0;
  const t = Math.max(0, (distance - VIEW_FLAT_RADIUS) / (VIEW_TORUS_RADIUS - VIEW_FLAT_RADIUS));
  return distance * (1 - t * t * (3 - 2 * t));
}
const VIEW_BLEND_REACH = Math.ceil(viewBlendReach(VIEW_BLEND_PEAK));
const _viewJacobian = new THREE.Matrix3();
const _viewFrame = new THREE.Matrix3();
const _viewDx = new THREE.Vector3();
const _viewDy = new THREE.Vector3();
const _viewDz = new THREE.Vector3();
const _viewSample = new THREE.Vector3();
const _viewProjected = new THREE.Vector3();
let _viewNearBoundScale = 1;
let _viewTransitionBoundScale = 1;
let _viewOffsetBound = 0;

/** The shader displaces a point by (M - I) * delta * (1 - smoothstep).
 * Bound the displacement of any corner, including in the blend annulus.
 * An unrelated camera (e.g. a preview) cannot use this bound. */
export function torusViewOffsetBound(camera: THREE.Vector3) {
  return _viewEnabled.value && _viewOrigin.equals(camera) ? _viewOffsetBound : Infinity;
}

/** Restrict the displacement bound to the radial interval swept by a
 * block sphere and the camera's entire translation guard. The blend
 * reaches its maximum at the peak or the endpoint closest to it. */
export function torusBlockOffsetBound(bound: number, distance: number, extent: number) {
  if (bound === Infinity || Math.abs(distance - VIEW_BLEND_PEAK) <= extent) return bound;
  const closest = distance < VIEW_BLEND_PEAK ? distance + extent : distance - extent;
  return VIEW_OFFSET_EPSILON + (bound - VIEW_OFFSET_EPSILON) * (viewBlendReach(closest) / VIEW_BLEND_REACH);
}

function matrixOperatorBound(matrix: THREE.Matrix3, subtractIdentity = false) {
  const e = matrix.elements;
  const a = e.map((value: number, index) => value - (subtractIdentity && index % 4 === 0 ? 1 : 0));
  const row = Math.max(
    Math.abs(a[0]) + Math.abs(a[3]) + Math.abs(a[6]),
    Math.abs(a[1]) + Math.abs(a[4]) + Math.abs(a[7]),
    Math.abs(a[2]) + Math.abs(a[5]) + Math.abs(a[8]),
  );
  const column = Math.max(
    Math.abs(a[0]) + Math.abs(a[1]) + Math.abs(a[2]),
    Math.abs(a[3]) + Math.abs(a[4]) + Math.abs(a[5]),
    Math.abs(a[6]) + Math.abs(a[7]) + Math.abs(a[8]),
  );
  return Math.sqrt(row * column);
}

/** Redistribute the tube angle so ground-level X and Z lengths differ by under 1%. */
export function torusTubeAngle(z: number) {
  const halfAngle = z * TORUS_K_PHI * 0.5;
  return 2 * Math.atan2(
    TORUS_TUBE_ANGLE_FACTOR * Math.sin(halfAngle),
    Math.cos(halfAngle),
  );
}

/** Shared tube samples for CPU projection and the WASM LOD lookup tables. */
export function torusTubeTrig(z: number, out: THREE.Vector2) {
  const halfAngle = z * TORUS_K_PHI * 0.5;
  const sine = Math.sin(halfAngle);
  const cosine = Math.cos(halfAngle);
  const sineSquared = sine * sine;
  const cosineSquared = cosine * cosine;
  const denominator = cosineSquared + TORUS_TUBE_ANGLE_FACTOR_SQUARED * sineSquared;
  return out.set(
    (cosineSquared - TORUS_TUBE_ANGLE_FACTOR_SQUARED * sineSquared) / denominator,
    2 * TORUS_TUBE_ANGLE_FACTOR * sine * cosine / denominator,
  );
}

export function bendTorusPoint(x: number, y: number, z: number, out = new THREE.Vector3()) {
  const theta = x * TORUS_K_THETA;
  torusTubeTrig(z, _tubeTrig);
  const cp = _tubeTrig.x;
  const sp = _tubeTrig.y;
  const localScale = (TORUS_R + TORUS_RHO * cp) / TORUS_R;
  let rho = TORUS_RHO + (y - TORUS_GREF) * localScale;
  if (rho > TORUS_MAX_RHO) rho = TORUS_MAX_RHO;
  const ct = Math.cos(theta);
  const st = Math.sin(theta);
  const rad = TORUS_R + rho * cp;
  return out.set(rad * ct, rho * sp, rad * st);
}

// Reuse whole-metre angles across every block of distant geometry. Include both
// seam endpoints and leave off-grid samples on the analytic projection path.
let ringLut: Float64Array, tubeLut: Float64Array;
function initGridAngles() {
  ringLut = new Float64Array((TORUS_SIZE_X + 1) * 2);
  tubeLut = new Float64Array((TORUS_SIZE_Z + 1) * 3);
  for (let x = 0; x <= TORUS_SIZE_X; x++) {
    ringLut[x * 2] = Math.cos(x * TORUS_K_THETA);
    ringLut[x * 2 + 1] = Math.sin(x * TORUS_K_THETA);
  }
  const tube = new THREE.Vector2();
  for (let z = 0; z <= TORUS_SIZE_Z; z++) {
    torusTubeTrig(z, tube);
    tubeLut[z * 3] = tube.x;
    tubeLut[z * 3 + 1] = tube.y;
    tubeLut[z * 3 + 2] = (TORUS_R + TORUS_RHO * tube.x) / TORUS_R;
  }
}
export function bendTorusGridPoint(x: number, y: number, z: number, out = new THREE.Vector3()) {
  if (x < 0 || x > TORUS_SIZE_X || z < 0 || z > TORUS_SIZE_Z || !Number.isInteger(x) || !Number.isInteger(z))
    return bendTorusPoint(x, y, z, out);
  if (!ringLut) initGridAngles();
  const k = z * 3, i = x * 2;
  const rho = Math.min(TORUS_MAX_RHO, TORUS_RHO + (y - TORUS_GREF) * tubeLut[k + 2]);
  const radial = TORUS_R + rho * tubeLut[k];
  return out.set(radial * ringLut[i], rho * tubeLut[k + 1], radial * ringLut[i + 1]);
}

/** Map flat (x,y,z) to bent (bx,by,bz). Reuse out for zero-allocation hot paths. */
export function bendPoint(x: number, y: number, z: number, out = new THREE.Vector3()) {
  return projectionState.torus ? bendTorusPoint(x, y, z, out) : out.set(x, y, z);
}

/** Conservative sphere for every bent vertex/triangle in a flat AABB. The
 * maximum projection derivative bounds curvature between sampled vertices. */
export function computeBentBoundsSphere(bounds: CollisionBounds, out = new THREE.Sphere(), mode = getWorldProjection()) {
  if (mode === 'flat') {
    out.center.set((bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2, (bounds.minZ + bounds.maxZ) / 2);
    out.radius = Math.hypot(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY, bounds.maxZ - bounds.minZ) / 2 + 1e-6;
    return out;
  }
  bendTorusPoint((bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2,
    (bounds.minZ + bounds.maxZ) / 2, out.center);
  const maxHeightOffset = Math.max(
    Math.abs(bounds.minY - TORUS_GREF),
    Math.abs(bounds.maxY - TORUS_GREF),
  );
  const rho = Math.min(
    TORUS_RHO + maxHeightOffset * (1 + TORUS_RHO / TORUS_R),
    TORUS_MAX_RHO,
  );
  // Also cover the small radial component of the Z derivative above ground.
  const scale = Math.max(1, (TORUS_R + rho) / TORUS_R,
    rho / TORUS_RHO * 1.15 + maxHeightOffset * 0.0005);
  out.radius = Math.hypot(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY,
    bounds.maxZ - bounds.minZ) * 0.5 * scale + 1e-6;
  return out;
}

/** Map bent coordinates back to flat space. The outer solution is unique for ρ ≤ R−1. */
export function unbendPoint(bx: number, by: number, bz: number, out = new THREE.Vector3()) {
  if (!projectionState.torus) return out.set(bx, by, bz);
  const rxy = Math.hypot(bx, bz);
  let u = rxy - TORUS_R; // Outer solution for ρ·cosφ = ±rxy − R.
  if (u < -TORUS_MAX_RHO) u = -rxy - TORUS_R; // Hole fallback, outside the world and treated as air.
  const rho = Math.hypot(u, by);
  const phi = Math.atan2(by, u);
  const halfPhi = phi * 0.5;
  const tubeAngle = 2 * Math.atan2(
    TORUS_TUBE_INVERSE_FACTOR * Math.sin(halfPhi),
    Math.cos(halfPhi),
  );
  let theta = Math.atan2(bz, bx);
  let wx = (theta / (Math.PI * 2)) * TORUS_SIZE_X;
  let wz = (tubeAngle / (Math.PI * 2)) * TORUS_SIZE_Z;
  wx = ((wx % TORUS_SIZE_X) + TORUS_SIZE_X) % TORUS_SIZE_X;
  wz = ((wz % TORUS_SIZE_Z) + TORUS_SIZE_Z) % TORUS_SIZE_Z;
  const localScale = (TORUS_R + TORUS_RHO * Math.cos(phi)) / TORUS_R;
  const wy = (rho - TORUS_RHO) / localScale + TORUS_GREF;
  return out.set(wx, wy, wz);
}

// Local orthonormal frame: flat basis (X→eθ, Y→eρ, Z→eφ) to the bent tangent basis.
function torusFrameAxes(x: number, y: number, z: number) {
  const theta = x * TORUS_K_THETA;
  torusTubeTrig(z, _tubeTrig);
  const ct = Math.cos(theta);
  const st = Math.sin(theta);
  const cp = _tubeTrig.x;
  const sp = _tubeTrig.y;
  _vA.set(-st, 0, ct);           // e_θ
  _vB.set(cp * ct, sp, cp * st); // e_ρ is the surface normal.
  _vC.set(-sp * ct, cp, -sp * st); // e_φ
}

/** Map a flat direction to a bent direction using local linearization. */
export function bendDirection(x: number, y: number, z: number, dir: THREE.Vector3Like, out = new THREE.Vector3()) {
  if (!projectionState.torus) return out.copy(dir);
  torusFrameAxes(x, y, z);
  const ex = _vA, ey = _vB, ez = _vC;
  return out.set(
    ex.x * dir.x + ey.x * dir.y + ez.x * dir.z,
    ex.y * dir.x + ey.y * dir.y + ez.y * dir.z,
    ex.z * dir.x + ey.z * dir.y + ez.z * dir.z
  );
}

/** Map a bent direction to flat space for picking flat meshes. */
export function unbendDirection(x: number, y: number, z: number, dir: THREE.Vector3Like, out = new THREE.Vector3()) {
  if (!projectionState.torus) return out.copy(dir);
  torusFrameAxes(x, y, z);
  return out.set(
    dir.x * _vA.x + dir.y * _vA.y + dir.z * _vA.z,
    dir.x * _vB.x + dir.y * _vB.y + dir.z * _vB.z,
    dir.x * _vC.x + dir.y * _vC.y + dir.z * _vC.z
  );
}

/** Quaternion mapping the flat basis to the bent basis at a flat-space position. */
export function bendFrameQuaternion(x: number, y: number, z: number, out = _quatA) {
  if (!projectionState.torus) return out.identity();
  torusFrameAxes(x, y, z);
  _basis.makeBasis(_vA, _vB, _vC);
  return out.setFromRotationMatrix(_basis);
}

/** Keep the player's nearby cubic geometry in a flat tangent chart. The chart
 * smoothly rejoins the closed torus outside the interaction distance. */
export function setTorusViewCorrection(flatCamera: THREE.Vector3 | null, wrapFlat = false) {
  updateFlatWindow(wrapFlat && !projectionState.torus ? flatCamera : null);
  if (!flatCamera || !projectionState.torus) {
    if (_viewEnabled.value) viewCorrectionRevision++;
    _viewEnabled.value = 0;
    return;
  }
  if (_viewEnabled.value && _viewCamera.equals(flatCamera)) return;
  viewCorrectionRevision++;
  _viewCamera.copy(flatCamera);
  const { x, y, z } = flatCamera;
  bendPoint(x, y, z, _viewOrigin);
  const epsilon = 0.01;
  bendPoint(x + epsilon, y, z, _viewDx);
  bendPoint(x, y + epsilon, z, _viewDy);
  bendPoint(x, y, z + epsilon, _viewDz);
  _viewDx.sub(_viewOrigin).divideScalar(epsilon);
  _viewDy.sub(_viewOrigin).divideScalar(epsilon);
  _viewDz.sub(_viewOrigin).divideScalar(epsilon);
  _viewJacobian.set(
    _viewDx.x, _viewDy.x, _viewDz.x,
    _viewDx.y, _viewDy.y, _viewDz.y,
    _viewDx.z, _viewDy.z, _viewDz.z,
  );
  bendFrameQuaternion(x, y, z, _quatB);
  _viewDx.set(1, 0, 0).applyQuaternion(_quatB);
  _viewDy.set(0, 1, 0).applyQuaternion(_quatB);
  _viewDz.set(0, 0, 1).applyQuaternion(_quatB);
  _viewFrame.set(
    _viewDx.x, _viewDy.x, _viewDz.x,
    _viewDx.y, _viewDy.y, _viewDz.y,
    _viewDx.z, _viewDy.z, _viewDz.z,
  );
  _viewMatrix.copy(_viewFrame).multiply(_viewJacobian.invert());
  _viewInverse.copy(_viewMatrix).invert();
  _viewNearBoundScale = Math.max(1, matrixOperatorBound(_viewMatrix));
  const distortion = matrixOperatorBound(_viewMatrix, true);
  _viewOffsetBound = distortion * VIEW_BLEND_REACH + VIEW_OFFSET_EPSILON;
  _viewTransitionBoundScale = _viewNearBoundScale
    + distortion * VIEW_TORUS_RADIUS * 1.5
      / (VIEW_TORUS_RADIUS - VIEW_FLAT_RADIUS);
  _viewEnabled.value = 1;
}

export function projectBentPointForView(point: THREE.Vector3, out = new THREE.Vector3()) {
  return projectBentPosition(point, out);
}

function projectBentPosition(point: THREE.Vector3, out: THREE.Vector3, distance?: number) {
  if (flatWindow) {
    return out.set(point.x + flatViewOffset(flatWindow.x, point.x, TORUS_SIZE_X),
      point.y, point.z + flatViewOffset(flatWindow.z, point.z, TORUS_SIZE_Z));
  }
  if (!_viewEnabled.value) return out.copy(point);
  const dx = point.x - _viewOrigin.x;
  const dy = point.y - _viewOrigin.y;
  const dz = point.z - _viewOrigin.z;
  distance ??= Math.hypot(dx, dy, dz);
  if (distance >= VIEW_TORUS_RADIUS) return out.copy(point);
  const t = THREE.MathUtils.clamp(
    (distance - VIEW_FLAT_RADIUS) / (VIEW_TORUS_RADIUS - VIEW_FLAT_RADIUS), 0, 1,
  );
  const weight = 1 - t * t * (3 - 2 * t);
  const e = _viewMatrix.elements;
  return out.set(
    point.x + weight * (e[0] * dx + e[3] * dy + e[6] * dz - dx),
    point.y + weight * (e[1] * dx + e[4] * dy + e[7] * dz - dy),
    point.z + weight * (e[2] * dx + e[5] * dy + e[8] * dz - dz),
  );
}

export function bendPointForView(x: number, y: number, z: number, out = new THREE.Vector3()) {
  return projectBentPointForView(bendPoint(x, y, z, out), out);
}

export function unbendPointForView(bx: number, by: number, bz: number, out = new THREE.Vector3()) {
  if (!_viewEnabled.value) return unbendPoint(bx, by, bz, out);
  const dx = bx - _viewOrigin.x;
  const dy = by - _viewOrigin.y;
  const dz = bz - _viewOrigin.z;
  if (Math.hypot(dx, dy, dz) < VIEW_FLAT_RADIUS * 0.5) {
    const e = _viewInverse.elements;
    return unbendPoint(
      _viewOrigin.x + e[0] * dx + e[3] * dy + e[6] * dz,
      _viewOrigin.y + e[1] * dx + e[4] * dy + e[7] * dz,
      _viewOrigin.z + e[2] * dx + e[5] * dy + e[8] * dz,
      out,
    );
  }
  // A few fixed-point steps cover the 96–256 m blend zone used by previews.
  _viewSample.set(bx, by, bz);
  for (let i = 0; i < 6; i++) {
    projectBentPointForView(_viewSample, _viewProjected);
    _viewSample.x += bx - _viewProjected.x;
    _viewSample.y += by - _viewProjected.y;
    _viewSample.z += bz - _viewProjected.z;
  }
  return unbendPoint(_viewSample.x, _viewSample.y, _viewSample.z, out);
}

export function projectBentSphereForView(sphere: THREE.Sphere, out = new THREE.Sphere()) {
  const rawDistance = sphere.center.distanceTo(_viewOrigin);
  projectBentPosition(sphere.center, out.center, rawDistance);
  // The blend can enlarge a bound near its transition. This covers both the
  // local inverse Jacobian and the extra derivative of the blend weight.
  const scale = !_viewEnabled.value || rawDistance - sphere.radius >= VIEW_TORUS_RADIUS
    ? 1
    : rawDistance + sphere.radius <= VIEW_FLAT_RADIUS
      ? _viewNearBoundScale
      : _viewTransitionBoundScale;
  out.radius = sphere.radius * scale;
  return out;
}

/** Bend a flat-space camera position and orientation onto the torus. */
export function applyCameraBend(camera: THREE.Camera) {
  if (!projectionState.torus) { camera.updateMatrixWorld(true); return; }
  const px = camera.position.x;
  const py = camera.position.y;
  const pz = camera.position.z;
  const flatQuat = _quatA.copy(camera.quaternion);
  bendPoint(px, py, pz, camera.position);
  bendFrameQuaternion(px, py, pz, _quatB);
  camera.quaternion.copy(_quatB).multiply(flatQuat);
  camera.updateMatrixWorld(true);
}

const chunkSamples = new Float64Array(2 * 3 * 3 * 3);

/** Bent-space chunk bounding sphere used for correct frustum culling. */
export function computeChunkBentSphere(
  cx: number,
  cz: number,
  out: BentSphereBounds | null = null,
  minY = 0,
  maxY = CHUNK_SIZE_Y,
  span = 16,
) {
  const ox = cx * 16;
  const oz = cz * 16;
  const safeSpan = THREE.MathUtils.clamp(Number(span) || 16, 0.2, 16);
  const safeMinY = THREE.MathUtils.clamp(Number(minY) || 0, 0, CHUNK_SIZE_Y);
  const safeMaxY = THREE.MathUtils.clamp(Number(maxY) || 0, safeMinY, CHUNK_SIZE_Y);
  let boundsMinX = Infinity, boundsMinY = Infinity, boundsMinZ = Infinity;
  let boundsMaxX = -Infinity, boundsMaxY = -Infinity, boundsMaxZ = -Infinity;
  let count = 0;
  for (let yi = 0; yi < 2; yi++) {
    const ly = yi === 0 ? safeMinY : safeMaxY;
    for (let xi = 0; xi < 3; xi++) {
      const lx = ox + xi * safeSpan * 0.5;
      for (let zi = 0; zi < 3; zi++) {
        const lz = oz + zi * safeSpan * 0.5;
        const p = bendPoint(lx, ly, lz, _vA);
        chunkSamples[count++] = p.x; chunkSamples[count++] = p.y; chunkSamples[count++] = p.z;
        if (p.x < boundsMinX) boundsMinX = p.x;
        if (p.y < boundsMinY) boundsMinY = p.y;
        if (p.z < boundsMinZ) boundsMinZ = p.z;
        if (p.x > boundsMaxX) boundsMaxX = p.x;
        if (p.y > boundsMaxY) boundsMaxY = p.y;
        if (p.z > boundsMaxZ) boundsMaxZ = p.z;
      }
    }
  }
  const cx2 = (boundsMinX + boundsMaxX) / 2;
  const cy2 = (boundsMinY + boundsMaxY) / 2;
  const cz2 = (boundsMinZ + boundsMaxZ) / 2;
  let radiusSq = 0;
  for (let i = 0; i < count; i += 3) {
    const x = chunkSamples[i] - cx2, y = chunkSamples[i + 1] - cy2, z = chunkSamples[i + 2] - cz2;
    radiusSq = Math.max(radiusSq, x * x + y * y + z * z);
  }
  if (!out) out = { cx: 0, cy: 0, cz: 0, radius: 0 };
  out.cx = cx2;
  out.cy = cy2;
  out.cz = cz2;
  // Covers the small amount of curvature between the 3×3 samples.
  out.radius = Math.sqrt(radiusSq) + 1;
  const half = out.halfSize ??= { x: 0, y: 0, z: 0 };
  half.x = (boundsMaxX - boundsMinX) / 2 + 1;
  half.y = (boundsMaxY - boundsMinY) / 2 + 1;
  half.z = (boundsMaxZ - boundsMinZ) / 2 + 1;
  return out;
}

// -----------------------------------------------------------------------------
// GPU bending: inject the torus transform into every material vertex shader.
// -----------------------------------------------------------------------------
const hookedMaterials = new WeakSet<THREE.NodeMaterial>();
// All vertices of a distant primitive must use its owner's offset. Computing
// the nearest image per corner at the opposite cut can stretch a quad across
// the entire screen. Keep shader objects out of serializable material metadata.
const flatOwners = new WeakMap<THREE.Material, ReturnType<typeof vec3>>();
export function setFlatViewOwner(material: THREE.Material, owner: ReturnType<typeof vec3>) {
  flatOwners.set(material, owner);
}
const flatWindowNode = uniform(flatWindowUniform).setGroup(renderGroup);
const torusEnabledNode = reference('torus', 'bool', projectionState);
const viewEnabledNode = reference('value', 'float', _viewEnabled);
// The camera-local view correction is global per rendered view, not per
// object. TSL places plain uniforms in the per-object group, so every terrain
// and entity object would copy and upload it again whenever the camera moves
// (hundreds of tiny writeBuffer calls per frame, each a separate GPU-process
// message in Firefox). The shared render group uploads it once per render.
const viewOriginNode = uniform(_viewOrigin).setGroup(renderGroup), viewMatrixNode = uniform(_viewMatrix).setGroup(renderGroup);

// Natural surface vertices lie on the metre lattice. Reuse immutable angular
// coordinates instead of evaluating four transcendental functions per vertex.
let voxelAngles: { ring: any; tube: any } | undefined;
function voxelTorusBendNode(p: ReturnType<typeof vec3>) {
  if (!voxelAngles) {
    const ring = new Float32Array(TORUS_SIZE_X * 4), tube = new Float32Array(TORUS_SIZE_Z * 4);
    for (let x = 0; x < TORUS_SIZE_X; x++) { ring[x * 4] = Math.cos(x * TORUS_K_THETA); ring[x * 4 + 1] = Math.sin(x * TORUS_K_THETA); }
    for (let z = 0; z < TORUS_SIZE_Z; z++) {
      torusTubeTrig(z, _tubeTrig);
      tube[z * 4] = _tubeTrig.x; tube[z * 4 + 1] = _tubeTrig.y;
    }
    voxelAngles = {
      ring: storage(new THREE.StorageBufferAttribute(ring, 4), 'vec4', TORUS_SIZE_X).toReadOnly(),
      tube: storage(new THREE.StorageBufferAttribute(tube, 4), 'vec4', TORUS_SIZE_Z).toReadOnly(),
    };
  }
  const ring = voxelAngles.ring.element(uint(int(p.x).bitAnd(TORUS_SIZE_X - 1))).toVar();
  const tube = voxelAngles.tube.element(uint(int(p.z).bitAnd(TORUS_SIZE_Z - 1))).toVar();
  const ct = ring.x, st = ring.y, cp = tube.x, sp = tube.y;
  const rho = min(float(TORUS_RHO).add(p.y.sub(TORUS_GREF).mul(float(TORUS_R).add(cp.mul(TORUS_RHO))).div(TORUS_R)), TORUS_MAX_RHO).toVar();
  const radius = float(TORUS_R).add(rho.mul(cp));
  return { position: vec3(radius.mul(ct), rho.mul(sp), radius.mul(st)),
    frame: mat3(vec3(st.negate(), 0, ct), vec3(cp.mul(ct), sp, cp.mul(st)), vec3(sp.mul(ct).negate(), cp, sp.mul(st).negate())) };
}

/** Same rational tube mapping as bendPoint(), including camera-local correction. */
export const torusBendNode = (p: ReturnType<typeof vec3>) => {
  const half = p.z.mul(TORUS_K_PHI * .5), a = sin(half), b = cos(half);
  const denominator = b.mul(b).add(a.mul(a).mul(TORUS_TUBE_ANGLE_FACTOR ** 2));
  const cp = b.mul(b).sub(a.mul(a).mul(TORUS_TUBE_ANGLE_FACTOR ** 2)).div(denominator);
  const sp = a.mul(b).mul(2 * TORUS_TUBE_ANGLE_FACTOR).div(denominator);
  const theta = p.x.mul(TORUS_K_THETA), ct = cos(theta), st = sin(theta);
  const rho = min(float(TORUS_RHO).add(p.y.sub(TORUS_GREF).mul(float(TORUS_R).add(cp.mul(TORUS_RHO))).div(TORUS_R)), TORUS_MAX_RHO);
  const radius = float(TORUS_R).add(rho.mul(cp));
  return { position: vec3(radius.mul(ct), rho.mul(sp), radius.mul(st)),
    frame: mat3(vec3(st.negate(), 0, ct), vec3(cp.mul(ct), sp, cp.mul(st)), vec3(sp.mul(ct).negate(), cp, sp.mul(st).negate())) };
};

type TorusNodes = { position: any; normal: any };

function torusDeformationNodes(flatPosition: any, flatNormal: any, usesNormal: boolean,
  naturalVoxel: () => boolean, owner?: ReturnType<typeof vec3>): TorusNodes {
  const bentNormal = varyingProperty('vec3', 'spaceTorusNormal');
  const position = Fn(() => {
    // Instanced callers supply explicit flat attributes: automatic instance
    // transforms can be emitted after this position node by the shader builder.
    const natural = naturalVoxel();
    const world = (natural ? vec3(flatPosition) : modelWorldMatrix.mul(vec4(flatPosition, 1)).xyz).toVar();
    const projected = world.toVar();
    const worldNormal = natural ? flatNormal : modelWorldMatrix.mul(vec4(flatNormal, 0)).xyz.normalize();
    // A uniform branch skips torus lookup/trigonometry and view deformation in
    // flat mode. It also reaches existing clones and cached command bundles.
    If(torusEnabledNode, () => {
      const torus = natural ? voxelTorusBendNode(world) : torusBendNode(world);
      if (usesNormal) bentNormal.assign(cameraViewMatrix.mul(vec4(torus.frame.mul(worldNormal), 0)).xyz.normalize());
      const delta = torus.position.sub(viewOriginNode);
      const blend = smoothstep(VIEW_FLAT_RADIUS, VIEW_TORUS_RADIUS, delta.length()).oneMinus().mul(viewEnabledNode);
      projected.assign(torus.position.add(viewMatrixNode.mul(delta).sub(delta).mul(blend)));
    }).Else(() => {
      If(flatWindowNode.y.greaterThan(.5), () => {
        const anchor = owner ?? world;
        const periods = vec3(TORUS_SIZE_X, 1, TORUS_SIZE_Z);
        const shift = flatWindowNode.sub(anchor).div(periods).add(.5).floor();
        projected.assign(world.add(shift.mul(vec3(TORUS_SIZE_X, 0, TORUS_SIZE_Z))));
      });
      if (usesNormal) bentNormal.assign(cameraViewMatrix.mul(vec4(worldNormal, 0)).xyz.normalize());
    });
    return natural ? projected : modelWorldMatrixInverse.mul(vec4(projected, 1)).xyz;
  })();
  return { position, normal: usesNormal ? bentNormal.normalize() : null };
}

// Ordinary meshes (default local position/normal) share one deformation graph
// per lighting variant. A separate Fn per material gives every material a
// distinct program cache key, so three rebuilt the same shader for each of the
// hundreds of avatar, tool and gizmo materials: about 1.7 s of startup CPU.
const sharedTorusNodes = new Map<boolean, TorusNodes>();

function hookMaterialForTorus(source: THREE.Material) {
  const material = asNodeMaterial(source);
  // NodeMaterial.clone shares the already deformed nodes. Material variants
  // must not wrap that deformation again during the periodic scene scan.
  if (hookedMaterials.has(material) || material.userData.torusNode) return material;
  hookedMaterials.add(material);
  const sprite = 'isSpriteNodeMaterial' in material && material.isSpriteNodeMaterial;
  const usesNormal = material.lights && !('flatShading' in material && material.flatShading);
  let nodes: TorusNodes;
  const owner = flatOwners.get(material);
  if (!owner && !material.positionNode && !sprite && !material.userData.flatNormalNode
    && material.userData.voxelIntegerCoordinates !== true) {
    nodes = sharedTorusNodes.get(usesNormal)
      ?? torusDeformationNodes(positionLocal, normalLocal, usesNormal, () => false);
    sharedTorusNodes.set(usesNormal, nodes);
  } else {
    const flatPosition = material.positionNode ?? (sprite ? vec3(0) : positionLocal);
    const flatNormal = material.userData.flatNormalNode ?? normalLocal;
    nodes = torusDeformationNodes(flatPosition, flatNormal, usesNormal,
      () => material.userData.voxelIntegerCoordinates === true, owner);
  }
  material.positionNode = nodes.position;
  if (nodes.normal) material.normalNode = nodes.normal;
  material.userData.torusNode = true;
  material.needsUpdate = true;
  return material;
}

/** Node position deformation is reused automatically by WebGPU shadow passes. */
export function hookSceneMaterials(root: THREE.Object3D) {
  root.traverse(obj => {
    if (obj.userData?.torusPreBent || !hasMaterial(obj)) return;
    obj.frustumCulled = false;
    obj.material = Array.isArray(obj.material)
      ? obj.material.map(hookMaterialForTorus) : hookMaterialForTorus(obj.material);
  });
}

function hasMaterial(object: THREE.Object3D): object is THREE.Object3D & { material: THREE.Material | THREE.Material[] } {
  if (!('material' in object)) return false;
  return object.material instanceof THREE.Material
    || (Array.isArray(object.material) && object.material.every(material => material instanceof THREE.Material));
}

// -----------------------------------------------------------------------------
// Bent-space frustum culling for terrain chunks.
// -----------------------------------------------------------------------------
const _projScreen = new THREE.Matrix4();
const _frustum = new THREE.Frustum();
const _flattenedPlanes = new THREE.Frustum().planes;
const _cullingRawSphere = new THREE.Sphere();
const _cullingViewSphere = new THREE.Sphere();
const _cullingViewBounds = { cx: 0, cy: 0, cz: 0, radius: 0 };
const TERRAIN_SHADOW_CASTER_DISTANCE = 64;
const colorCullPhase = new WeakMap<THREE.Camera, number>();

function projectedCullingBounds(bs: BentSphereBounds) {
  _cullingRawSphere.center.set(bs.cx, bs.cy, bs.cz);
  _cullingRawSphere.radius = bs.radius;
  projectBentSphereForView(_cullingRawSphere, _cullingViewSphere);
  _cullingViewBounds.cx = _cullingViewSphere.center.x;
  _cullingViewBounds.cy = _cullingViewSphere.center.y;
  _cullingViewBounds.cz = _cullingViewSphere.center.z;
  _cullingViewBounds.radius = _cullingViewSphere.radius;
  return _cullingViewBounds;
}

function isLocalShadowCaster(camera: THREE.Camera, bs: BentSphereBounds, alreadyCasting = false): boolean {
  const hysteresis = alreadyCasting ? 6 : 0;
  const dx = camera.position.x - bs.cx, dy = camera.position.y - bs.cy, dz = camera.position.z - bs.cz;
  return dx * dx + dy * dy + dz * dz <= (bs.radius + TERRAIN_SHADOW_CASTER_DISTANCE + hysteresis) ** 2;
}

function inTerrainFrustum(bs: BentSphereBounds, alreadyVisible: boolean) {
  // Small exit hysteresis keeps peripheral chunks stable in recorded opaque
  // command bundles during fast flight yaw/pitch oscillation.
  const margin = bs.radius + (alreadyVisible ? 16 : 0);
  for (let i = 0; i < 6; i++) {
    const p = _frustum.planes[i];
    if (p.normal.x * bs.cx + p.normal.y * bs.cy + p.normal.z * bs.cz + p.constant < -margin) {
      return false;
    }
  }
  return true;
}

/** The shader blends a point with its affine image around the eye. Pull
 * each plane back through that affine map once for the whole camera. */
function updateFlattenedPlanes() {
  const e = _viewMatrix.elements;
  for (let i = 0; i < 6; i++) {
    const plane = _frustum.planes[i], flat = _flattenedPlanes[i], n = plane.normal;
    flat.normal.set(e[0] * n.x + e[1] * n.y + e[2] * n.z,
      e[3] * n.x + e[4] * n.y + e[5] * n.z, e[6] * n.x + e[7] * n.y + e[8] * n.z);
    flat.constant = plane.constant + n.dot(_viewOrigin) - flat.normal.dot(_viewOrigin);
  }
}

function boxOutside(plane: THREE.Plane, box: BentSphereBounds, half: NonNullable<BentSphereBounds['halfSize']>, margin: number) {
  const n = plane.normal;
  return n.x * box.cx + n.y * box.cy + n.z * box.cz + plane.constant
    + Math.abs(n.x) * half.x + Math.abs(n.y) * half.y + Math.abs(n.z) * half.z < -margin;
}

// A tall building's sphere can intersect the camera even when its entire
// footprint is behind it. Reject only when both endpoints of the shader's
// blend are outside the SAME plane. Every intermediate weight is then safe.
function chunkBoxVisible(bounds: BentSphereBounds, margin: number) {
  const half = bounds.halfSize!;
  for (let i = 0; i < 6; i++) {
    if (boxOutside(_frustum.planes[i], bounds, half, margin)
      && (!_viewEnabled.value || boxOutside(_flattenedPlanes[i], bounds, half, margin))) return false;
  }
  return true;
}

function setTerrainVisibility(mesh: THREE.Object3D, camera: THREE.Camera, raw: BentSphereBounds, bounds: BentSphereBounds,
  retainLocalShadowCasters: boolean, separateShadowCasters: boolean, refreshMargin: boolean) {
  // Parent visibility also gates the directional-light pass. Preserve exactly
  // the old caster ring, but let the color camera skip its offscreen members.
  // A camera ID avoids hiding a caster from shadow, mirror or preview views.
  const dx = camera.position.x - bounds.cx, dy = camera.position.y - bounds.cy, dz = camera.position.z - bounds.cz;
  const local = retainLocalShadowCasters && dx * dx + dy * dy + dz * dz <= (bounds.radius + 80) ** 2;
  const visible = local || inTerrainFrustum(bounds, mesh.visible);
  let inView = visible;
  if (visible && separateShadowCasters) {
    // Wrapped flat views choose a periodic image in the shader. Keep the
    // existing projected sphere for those and for custom bounds.
    if (raw.halfSize && !flatWindow) {
      // Reconcile the middle of the existing 0–4 m hysteresis band
      // periodically. Nearby edge crossings then share a recording.
      // Every call still admits a box touching the frustum immediately.
      const drawn = mesh.visible && mesh.userData.shadowOnlyCamera !== camera.id;
      inView = chunkBoxVisible(raw, refreshMargin ? 2 : drawn ? 4 : 0);
    } else if (local) inView = inTerrainFrustum(bounds, mesh.visible);
  }
  mesh.visible = visible;
  mesh.userData.shadowOnlyCamera = visible && !inView ? camera.id : undefined;
}

function setSubtreeCastShadow(root: THREE.Object3D, castShadow: boolean) {
  if (root.userData?.lastCastShadow === castShadow) return;
  if (root.userData) root.userData.lastCastShadow = castShadow;
  if ((root as THREE.Mesh).isMesh) root.castShadow = castShadow;
  const children = root.children;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if ((child as THREE.Mesh).isMesh) child.castShadow = castShadow;
    else if (child.children.length) child.traverse(node => { if ((node as THREE.Mesh).isMesh) node.castShadow = castShadow; });
  }
}

export function cullChunks(camera: THREE.Camera, world: CullingWorld | null | undefined,
  retainLocalShadowCasters = true, separateShadowCasters = false) {
  if (!world || !world.chunks) return;
  world.distantSurface?.updateHandoffs();
  _projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  _frustum.setFromProjectionMatrix(_projScreen, camera.coordinateSystem);
  if (separateShadowCasters && _viewEnabled.value) updateFlattenedPlanes();
  // At sprint speed the camera travels about 2 m in six frames. Offset
  // the two color bundles so their optional edge updates land apart.
  const phase = separateShadowCasters ? colorCullPhase.get(camera) ?? 0 : -1;
  if (separateShadowCasters) colorCullPhase.set(camera, (phase + 1) % 6);
  // Each view visits hundreds of standard and micro meshes. Visit Map
  // entries directly without allocating a [key, value] pair for each one.
  world.chunks.forEach((chunk, chunkKey) => {
    const mesh = chunk.mesh;
    if (!mesh) return;
    if (world.activeChunkKeys && !world.activeChunkKeys.has(chunkKey)
      && !world.distantSurface?.retainsDetailChunk(chunk.cx, chunk.cz)) {
      mesh.visible = false;
      return;
    }
    world.distantSurface?.handoff.hook(mesh);
    let bs = mesh.userData && mesh.userData.bentSphere;
    if (!bs || mesh.userData.bentSphereRevision !== worldProjectionRevision) {
      const occupiedRange = chunk.getOccupiedYRange?.();
      const minY = Number.isFinite(mesh.userData?.occupiedMinY)
        ? mesh.userData.occupiedMinY
        : occupiedRange?.min ?? 0;
      const maxY = Number.isFinite(mesh.userData?.occupiedMaxY)
        ? mesh.userData.occupiedMaxY
        : occupiedRange ? occupiedRange.max + 1 : CHUNK_SIZE_Y;
      bs = computeChunkBentSphere(chunk.cx, chunk.cz, bs, minY, maxY);
      mesh.userData.bentSphere = bs;
      mesh.userData.bentSphereRevision = worldProjectionRevision;
    }

    const projected = projectedCullingBounds(bs);
    setTerrainVisibility(mesh, camera, bs, projected, retainLocalShadowCasters, separateShadowCasters, phase === 0);
    const prevCast = mesh.userData?.lastCastShadow === true;
    const castShadow = mesh.visible && isLocalShadowCaster(camera, flatWindow ? projected : bs, prevCast);
    setSubtreeCastShadow(mesh, castShadow);
  });

  world.nearTerrainBatches?.sync(camera.id);

  // Micro voxels use independent horizontal meshes and bypass Three's native
  // flat-space frustum test. Apply the same coarse culling here so a large
  // authored area does not render every micro mesh around the torus.
  const microMeshes = world.microVoxels?.renderMeshes ?? world.microVoxels?.meshChunks;
  if (!microMeshes) return;
  microMeshes.forEach((mesh, chunkKey) => {
    const standardChunkKey = mesh.userData?.standardChunkKey ?? chunkKey;
    if (world.activeChunkKeys && !world.activeChunkKeys.has(standardChunkKey)) {
      const [cx, cz] = String(standardChunkKey).split(',').map(Number);
      if (!world.distantSurface?.retainsDetailChunk(cx, cz)) {
        mesh.visible = false;
        return;
      }
    }
    world.distantSurface?.handoff.hook(mesh);
    let bs = mesh.userData?.bentSphere;
    if (!bs || mesh.userData.bentSphereRevision !== worldProjectionRevision) {
      let cx = Number(mesh.userData?.projectionChunkCx);
      let cz = Number(mesh.userData?.projectionChunkCz);
      if (!Number.isFinite(cx) || !Number.isFinite(cz)) {
        [cx, cz] = String(chunkKey).split(',').map(Number);
      }
      const minY = Number.isFinite(mesh.userData?.occupiedMinY)
        ? mesh.userData.occupiedMinY
        : 0;
      const maxY = Number.isFinite(mesh.userData?.occupiedMaxY)
        ? mesh.userData.occupiedMaxY
        : CHUNK_SIZE_Y;
      const span = Number.isFinite(mesh.userData?.bentSpan) ? mesh.userData.bentSpan : 16;
      bs = computeChunkBentSphere(cx, cz, bs, minY, maxY, span);
      mesh.userData.bentSphere = bs;
      mesh.userData.bentSphereRevision = worldProjectionRevision;
    }
    const projected = projectedCullingBounds(bs);
    setTerrainVisibility(mesh, camera, bs, projected, retainLocalShadowCasters, separateShadowCasters, phase === 3);
    mesh.castShadow = mesh.visible && isLocalShadowCaster(camera, flatWindow ? projected : bs, mesh.castShadow);
  });
  world.microVoxels?.syncRenderCommands?.();
}
