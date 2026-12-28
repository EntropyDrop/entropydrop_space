import * as THREE from 'three/webgpu';
import {
  attribute, clamp, dot, float, floor, fract, max, mix, normalView, pow, positionViewDirection, reflectVector,
  renderGroup, sin, smoothstep, uniform, vec2, vec3,
} from 'three/tsl';
import {
  voxelMetalSunDirection, voxelMetalSurfaceEast, voxelMetalSurfaceNorth, voxelMetalSurfaceUp, voxelMetalTime,
} from './VoxelMetal.ts';

/** RGBA8 alpha is an opacity percentage, shared by all 100 glass IDs. */
export const voxelOpacityNode = () => attribute<'vec4'>('color', 'vec4').w.mul(255 / 100);

/** Per-world Fresnel sky reflection on water and glass (0 keeps plain tinted glass). */
export const voxelGlassReflectivity = uniform(0).setGroup(renderGroup);
export const voxelGlassSkyZenith = uniform(new THREE.Vector3(0.06, 0.2, 0.56)).setGroup(renderGroup);
export const voxelGlassSkyHorizon = uniform(new THREE.Vector3(0.46, 0.66, 0.9)).setGroup(renderGroup);

export function setVoxelGlassSky(reflectivity: number, zenith: readonly number[], horizon: readonly number[]) {
  voxelGlassReflectivity.value = reflectivity;
  voxelGlassSkyZenith.value.set(zenith[0], zenith[1], zenith[2]);
  voxelGlassSkyHorizon.value.set(horizon[0], horizon[1], horizon[2]);
}

const hash = (p: any) => fract(sin(dot(p, vec2(127.1, 311.7))).mul(43758.5453));
const noise = (point: any) => {
  const p = vec2(point), cell = floor(p), f = fract(p).mul(fract(p)).mul(float(3).sub(fract(p).mul(2)));
  return mix(mix(hash(cell), hash(cell.add(vec2(1, 0))), f.x), mix(hash(cell.add(vec2(0, 1))), hash(cell.add(1)), f.x), f.y);
};

/** Dielectric reflection of the local sky (gradient, soft clouds, sun glint) and its Fresnel weight. */
function glassReflection() {
  // Evaluate view-dependent nodes unconditionally at fragment scope (see VoxelMetal.ts).
  const refl = reflectVector.normalize();
  const nDotV = clamp(dot(normalView, positionViewDirection), 0, 1);
  const up = voxelMetalSurfaceUp.normalize(), sun = voxelMetalSunDirection.normalize();
  const h = dot(refl, up);
  // Grazing reflections pick up the deeper sky (a water surface never mirrors pure haze).
  const gradient = mix(voxelGlassSkyHorizon.mul(0.82), voxelGlassSkyZenith, pow(clamp(h, 0, 1), 0.45));
  const uv = vec2(dot(refl, voxelMetalSurfaceEast), dot(refl, voxelMetalSurfaceNorth)).div(max(h, 0.05).add(0.1)).mul(1.1)
    .add(vec2(voxelMetalTime.mul(0.004), voxelMetalTime.mul(0.0015)));
  const cloud = smoothstep(0.55, 0.78, noise(uv.mul(1.3)).mul(0.65).add(noise(uv.mul(3.1).add(7.3)).mul(0.35)))
    .mul(smoothstep(0.02, 0.2, h));
  const clouded = mix(gradient, vec3(1.1, 1.1, 1.08), cloud.mul(0.7));
  // Below the horizon the reflection sees the far shore and hills.
  const shore = mix(clouded, vec3(0.2, 0.3, 0.24), smoothstep(0.01, -0.12, h));
  const sunDot = max(dot(refl, sun), 0);
  const sky = shore.add(vec3(1, 0.92, 0.75).mul(pow(sunDot, 900).mul(16).add(pow(sunDot, 60).mul(0.6))));
  const fresnel = float(0.03).add(pow(nDotV.oneMinus(), 5).mul(0.72));
  return { color: sky, fresnel: fresnel.mul(voxelGlassReflectivity) };
}

/** Cheap tinted glass: no transmission render target, refraction, or extra pass. */
export function createVoxelTranslucentMaterial(vertexColors = true, opacity = 1) {
  const material = new THREE.MeshStandardNodeMaterial({
    vertexColors: false, flatShading: true, roughness: 0.65, metalness: 0.15,
    transparent: true, opacity, depthWrite: false,
    side: THREE.FrontSide, forceSinglePass: true,
  });
  if (vertexColors) {
    // Explicit RGB avoids Three multiplying diffuse alpha by color.a a second time.
    // AttributeNode caches by name: RGB and opacity must share the vec4 type.
    material.colorNode = attribute<'vec4'>('color', 'vec4').xyz;
    const reflection = glassReflection();
    const baseOpacity = voxelOpacityNode();
    // Reflection replaces transmitted light: raise coverage by the Fresnel weight and add the
    // reflected radiance (divided by the final alpha because blending multiplies it back).
    const alpha = mix(baseOpacity, float(1), reflection.fresnel.mul(0.85));
    material.opacityNode = alpha;
    material.emissiveNode = reflection.color.mul(reflection.fresnel).div(max(alpha, 0.05));
    material.roughnessNode = mix(float(0.65), float(0.08), voxelGlassReflectivity);
  }
  material.userData.voxelTranslucent = true;
  return material;
}

/** Cached entity proxies own their materials and switch once on AOI exit. */
export function makeVoxelMaterialOpaque(material: THREE.Material) {
  if (!material.userData.voxelTranslucent) return;
  material.transparent = false;
  material.opacity = 1;
  (material as THREE.NodeMaterial).opacityNode = null;
  material.depthWrite = true;
  material.side = THREE.FrontSide;
  material.needsUpdate = true;
}

/** NodeMaterial.copy omits some subclass fields and callbacks in Three r183. */
export function cloneVoxelMaterial(source: THREE.NodeMaterial) {
  const clone = source.clone();
  for (const key of Object.keys(source)) {
    if (['id', 'uuid', 'type', 'version', '_listeners'].includes(key)) continue;
    (clone as any)[key] = (source as any)[key];
  }
  return clone;
}
