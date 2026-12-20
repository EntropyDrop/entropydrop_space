import * as THREE from 'three/webgpu';
import { texture3D, uniform, wgsl, wgslFn } from 'three/tsl';
import {
  copyTorusViewInverse, getWorldProjection, TORUS_GREF, TORUS_K_PHI, TORUS_K_THETA, TORUS_R, TORUS_RHO, unbendDirection,
} from '@entropydrop/space-engine/torus/TorusWorld.ts';
import type { World } from '@entropydrop/space-engine/voxel/World.ts';
import { VOXEL_EMISSIVE_SURFACE_LUMINANCE } from '@entropydrop/space-engine/voxel/VoxelMaterials.ts';
import { RAY_VOLUME_REACH, RAY_VOLUME_SIZE, VoxelRayVolume } from './VoxelRayVolume.ts';

// The camera-local correction is linear throughout the trace volume. Undo it
// first, then invert the ring and tube angles relative to the eye. Subtracting
// absolute world coordinates would lose precision and jump across either seam.
const gridOffset = wgsl(`
fn spaceGridOffset(viewPoint: vec3f, radial: mat3x3f, ring: vec4f, eyeHeight: f32) -> vec3f {
  let d = radial * viewPoint;
  if (ring.x == 0.0) { return d; }
  let r = ring.x + d.y;
  let u = length(vec2f(r, d.x)) - ${TORUS_R};
  let h = ring.y + d.z;
  let rho = length(vec2f(u, h));
  let e = ${TORUS_RHO / TORUS_R};
  // Inverse of torusTubeAngle, with the common denominator cancelled.
  let tube = vec2f(u + e * rho, h * ${Math.sqrt(1 - (TORUS_RHO / TORUS_R) ** 2)});
  let dz = atan2(dot(tube, vec2f(-ring.w, ring.z)), dot(tube, ring.zw)) / ${TORUS_K_PHI};
  let dy = (rho - ${TORUS_RHO}) / (1.0 + e * u / max(rho, 0.01)) + ${TORUS_GREF}.0 - eyeHeight;
  return vec3f(atan2(d.x, r) / ${TORUS_K_THETA}, dy, dz);
}`);

// Amanatides-Woo traversal. Each step crosses one voxel boundary (all
// tied axes at corners). The travel budget always ends before a clip edge.
// Hits carry a locally lit linear colour and distance. A miss has zero alpha.
const traceGrid = wgsl(`
fn spaceTraceGrid(volume: texture_3d<f32>, origin: vec3f, dir: vec3f, limit: f32, sun: vec3f, paired: bool) -> vec4f {
  let positive = dir >= vec3f(0.0);
  let stepDir = select(vec3i(-1), vec3i(1), positive);
  let delta = 1.0 / max(abs(dir), vec3f(1e-7));
  let within = fract(origin);
  var next = select(within, 1.0 - within, positive) * delta;
  var cell = vec3i(floor(origin));
  for (var i = 0; i < 32; i += select(1, 2, paired)) {
    var t = min(min(next.x, next.y), next.z);
    if (t >= limit) { break; }
    let crossed = next <= vec3f(t);
    var step = select(vec3i(0), stepDir, crossed);
    cell += step;
    next += select(vec3f(0.0), delta, crossed);
    var block = textureLoad(volume, cell.xzy & vec3i(${RAY_VOLUME_SIZE - 1}), 0);
    // Long mirror rays issue two independent loads before waiting on the
    // first hit. Short lighting rays use the same traversal one cell at a time.
    if (paired) {
      let t2 = min(min(next.x, next.y), next.z);
      let crossed2 = next <= vec3f(t2);
      let step2 = select(vec3i(0), stepDir, crossed2);
      cell += step2;
      next += select(vec3f(0.0), delta, crossed2);
      let second = textureLoad(volume, cell.xzy & vec3i(${RAY_VOLUME_SIZE - 1}), 0);
      let useSecond = block.a == 0.0 && t2 < limit;
      block = select(block, second, useSecond);
      step = select(step, step2, useSecond);
      t = select(t, t2, useSecond);
    }
    if (block.a > 0.0) {
      let emission = select(max(block.a * 255.0 - 1.0, 0.0) * 0.02, 0.0, block.a > 0.5);
      let daylight = 0.38 + 0.18 * f32(-step.y) + 0.93 * clamp(dot(-vec3f(step), sun), 0.0, 1.0);
      // The sRGB texture decodes into the same linear space as the HDR surface.
      let luminance = dot(block.rgb, vec3f(0.2126, 0.7152, 0.0722));
      let glow = emission * ${VOXEL_EMISSIVE_SURFACE_LUMINANCE} / max(luminance, 0.000001);
      return vec4f(block.rgb * select(daylight, glow, emission > 0.001), max(t, 0.0001));
    }
  }
  return vec4f(0.0);
}`);

// Integrate a small world-locked hemisphere. No animated random samples,
// history reprojection, extra scene render or frame-to-frame accumulation.
const indirectLight = wgslFn(`
fn spaceIndirectLight(volume: texture_3d<f32>, viewPoint: vec3f, viewNormal: vec3f,
  radial: mat3x3f, ring: vec4f, eye: vec4f, frame: mat3x3f, light: vec4f) -> vec4f {
  if (dot(viewPoint, viewPoint) >= 18.0 * 18.0 || light.w < 0.0) { return vec4f(0.0); }
  let offset = spaceGridOffset(viewPoint, radial, ring, eye.w);
  let distance = length(offset);
  if (distance >= 18.0) { return vec4f(0.0); }
  let n = normalize(frame * viewNormal);
  let origin = eye.xyz + offset + n * 0.045;
  let axis = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(n.y) > 0.85);
  let u = normalize(cross(n, axis));
  let v = cross(n, u);
  let a = (u * 0.924 + v * 0.383) * 0.84;
  let b = (v * 0.924 - u * 0.383) * 0.84;
  let offsets = array<vec3f, 4>(a, b, -a, -b);
  var irradiance = vec3f(0.0);
  var occlusion = 0.0;
  for (var i = 0; i < 4; i++) {
    let ray = normalize(n * 0.54 + offsets[i]);
    let hit = spaceTraceGrid(volume, origin, ray, 3.5, light.xyz, false);
    if (hit.a > 0.0) {
      let falloff = 1.0 - smoothstep(0.0, 3.5, hit.a);
      irradiance += min(hit.rgb, vec3f(2.0)) * (falloff * 0.14);
      occlusion += falloff * 0.07;
    }
  }
  // A short direct ray fills contact gaps inside the raster shadow bias.
  let cosine = dot(n, light.xyz);
  if (light.w > 0.5 && cosine > 0.05) {
    let reach = min(9.0, ${RAY_VOLUME_REACH}.0 - distance);
    let blocker = spaceTraceGrid(volume, origin, light.xyz, reach, light.xyz, false);
    if (blocker.w > 0.0) {
      occlusion += 0.17 * cosine * (1.0 - smoothstep(0.5, reach, blocker.w));
    }
  }
  return vec4f(irradiance, occlusion) * (1.0 - smoothstep(12.0, 18.0, distance));
}`, [gridOffset, traceGrid]);

const mirrorLight = wgslFn(`
fn spaceMirrorLight(volume: texture_3d<f32>, viewPoint: vec3f, viewNormal: vec3f, reflection: vec3f,
  radial: mat3x3f, ring: vec4f, eye: vec4f, frame: mat3x3f, light: vec4f) -> vec4f {
  if (dot(viewPoint, viewPoint) >= 324.0 || light.w < 0.0) { return vec4f(0.0); }
  let offset = spaceGridOffset(viewPoint, radial, ring, eye.w);
  let distance = length(offset);
  if (distance >= 18.0) { return vec4f(0.0); }
  var point = eye.xyz + offset;
  var n = normalize(frame * viewNormal);
  var ray = normalize(frame * reflection);
  // Depth differences amplify subpixel errors into ripples on flat mirrors.
  // Use an exact face plane only when the cell behind it really is metal.
  // Sloped, moving and micro-voxel surfaces retain their screen normal.
  let aligned = abs(n) > vec3f(0.997);
  let axis = select(vec3f(0.0), sign(n), aligned);
  let plane = dot(point, axis);
  let correction = round(plane) - plane;
  if (any(aligned) && abs(correction) < 0.06) {
    let cell = vec3i(floor(point - axis * 0.07));
    if (textureLoad(volume, cell.xzy & vec3i(${RAY_VOLUME_SIZE - 1}), 0).a > 0.5) {
      n = axis;
      point += n * correction;
      ray = reflect(normalize(point - eye.xyz), n);
    }
  }
  let origin = point + n * 0.045;
  let reach = min(16.0, ${RAY_VOLUME_REACH}.0 - distance);
  let hit = spaceTraceGrid(volume, origin, ray, reach, light.xyz, true);
  if (hit.a == 0.0) { return vec4f(0.0); }
  let weight = (1.0 - smoothstep(12.0, 18.0, distance)) * (1.0 - smoothstep(0.7 * reach, reach, hit.a));
  return vec4f(hit.rgb, weight);
}`, [gridOffset, traceGrid]);

/** Optional secondary rays for the Ultra RT HDR pipeline only. */
export class VoxelRayTracing {
  readonly volume = new VoxelRayVolume();
  private readonly grid = texture3D(this.volume.texture);
  private readonly radial = uniform(new THREE.Matrix3());
  private readonly ring = uniform(new THREE.Vector4());
  private readonly eye = uniform(new THREE.Vector4());
  private readonly frame = uniform(new THREE.Matrix3());
  private readonly light = uniform(new THREE.Vector4(0, 1, 0, -1));
  private readonly rotation = new THREE.Matrix4();
  private readonly transform = new THREE.Matrix3();
  private readonly sun = new THREE.Vector3();

  update(world: Pick<World, 'getChunk'> | null, position: THREE.Vector3, orientation: THREE.Quaternion,
    camera: THREE.PerspectiveCamera, bentSun: THREE.Vector3, shadows: boolean) {
    const torus = getWorldProjection() === 'torus';
    if (!this.volume.update(world, position, torus)) {
      this.light.value.w = -1;
      return;
    }
    const local = this.volume.eye;
    this.eye.value.set(local.x, local.y, local.z, position.y);
    this.frame.value.setFromMatrix4(this.rotation.makeRotationFromQuaternion(orientation));
    if (torus) {
      const { x, y, z } = camera.position;
      const r = Math.hypot(x, z), angle = position.z * TORUS_K_PHI;
      this.ring.value.set(r, y, Math.cos(angle), Math.sin(angle));
      // Eye-relative components along longitude, radial XZ and vertical Y.
      this.radial.value.set(-z / r, 0, x / r, x / r, 0, z / r, 0, 1, 0)
        .multiply(copyTorusViewInverse(this.transform))
        .multiply(this.transform.setFromMatrix4(camera.matrixWorld));
    } else {
      this.ring.value.set(0, 0, 0, 0);
      this.radial.value.copy(this.frame.value);
    }
    unbendDirection(position.x, position.y, position.z, bentSun, this.sun).normalize();
    this.light.value.set(this.sun.x, this.sun.y, this.sun.z, shadows ? 1 : 0);
  }

  indirect(point: THREE.Node<'vec3'>, normal: THREE.Node<'vec3'>) {
    return indirectLight(this.grid, point, normal, this.radial, this.ring, this.eye, this.frame, this.light) as THREE.Node<'vec4'>;
  }

  reflection(point: THREE.Node<'vec3'>, normal: THREE.Node<'vec3'>, direction: THREE.Node<'vec3'>) {
    return mirrorLight(this.grid, point, normal, direction, this.radial, this.ring, this.eye, this.frame, this.light) as THREE.Node<'vec4'>;
  }

  dispose() { this.volume.dispose(); }
}
