import * as THREE from 'three/webgpu';
import {
  Fn,
  If,
  abs,
  attribute,
  clamp,
  diffuseColor,
  dot,
  exp,
  float,
  floor,
  fract,
  length,
  max,
  mix,
  normalView,
  output,
  positionViewDirection,
  pow,
  reflectVector,
  renderGroup,
  sin,
  smoothstep,
  uniform,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import {
  VOXEL_METAL_POLISH_STEPS,
  VoxelMaterialIds,
  voxelMaterialMetalRoughness,
  voxelMaterialMetalness,
} from '../voxel/VoxelMaterials.ts';
import { voxelEmissionMask } from './VoxelEmission.ts';

// The lighting frame and clock are shared across the view. Putting them in
// each object's buffer forces a write for every stationary chunk on every
// frame. Keep material IDs and other per-object values in their own group.
export const voxelMetalSurfaceUp = uniform(new THREE.Vector3(0, 1, 0)).setGroup(renderGroup);
export const voxelMetalSurfaceEast = uniform(new THREE.Vector3(1, 0, 0)).setGroup(renderGroup);
export const voxelMetalSurfaceNorth = uniform(new THREE.Vector3(0, 0, 1)).setGroup(renderGroup);
export const voxelMetalSunDirection = uniform(new THREE.Vector3(0.5, 0.8, 0.25).normalize()).setGroup(renderGroup);
export const voxelMetalEnvIntensity = uniform(1.0).setGroup(renderGroup);
export const voxelMetalTime = uniform(0.0).setGroup(renderGroup);

const _tmpUp = new THREE.Vector3();
const _tmpEast = new THREE.Vector3();
const _tmpNorth = new THREE.Vector3();
const _fallbackRef = new THREE.Vector3();

/** Sync analytical metallic reflection frame with the bent local torus sky/sun/clouds. */
export function setVoxelMetalLighting(
  surfaceUp: THREE.Vector3Like,
  sunDirection: THREE.Vector3Like,
  envIntensity = 1.0,
  surfaceEast?: THREE.Vector3Like,
  surfaceNorth?: THREE.Vector3Like,
  time?: number,
) {
  _tmpUp.set(surfaceUp.x, surfaceUp.y, surfaceUp.z).normalize();
  voxelMetalSurfaceUp.value.copy(_tmpUp);
  voxelMetalSunDirection.value.set(sunDirection.x, sunDirection.y, sunDirection.z).normalize();
  voxelMetalEnvIntensity.value = envIntensity;

  if (surfaceEast && surfaceNorth) {
    voxelMetalSurfaceEast.value.set(surfaceEast.x, surfaceEast.y, surfaceEast.z).normalize();
    voxelMetalSurfaceNorth.value.set(surfaceNorth.x, surfaceNorth.y, surfaceNorth.z).normalize();
  } else {
    // Derive a stable orthonormal tangent frame perpendicular to surfaceUp.
    if (Math.abs(_tmpUp.y) < 0.92) _fallbackRef.set(0, 1, 0);
    else _fallbackRef.set(0, 0, 1);
    _tmpEast.crossVectors(_tmpUp, _fallbackRef).normalize();
    _tmpNorth.crossVectors(_tmpEast, _tmpUp).normalize();
    voxelMetalSurfaceEast.value.copy(_tmpEast);
    voxelMetalSurfaceNorth.value.copy(_tmpNorth);
  }

  if (time !== undefined && Number.isFinite(time)) {
    voxelMetalTime.value = time;
  }
}

const metalHash = (p: any) => fract(sin(dot(p, vec2(127.1, 311.7))).mul(43758.5453));
const metalNoise = (point: any) => {
  const p = vec2(point);
  const cell = floor(p);
  const fr = fract(p);
  const f = fr.mul(fr).mul(float(3).sub(fr.mul(2)));
  return mix(
    mix(metalHash(cell), metalHash(cell.add(vec2(1, 0))), f.x),
    mix(metalHash(cell.add(vec2(0, 1))), metalHash(cell.add(vec2(1, 1))), f.x),
    f.y,
  );
};

// Compact 3-octave value-noise FBM for reflected clouds & ground variation.
const metalFbm3 = (point: any) => Fn(() => {
  const p = vec2(point).toVar();
  const value = metalNoise(p).mul(0.55).toVar();
  p.assign(vec2(p.x.mul(1.6).add(p.y.mul(1.2)), p.x.mul(-1.2).add(p.y.mul(1.6))).add(vec2(11.3, 7.1)));
  value.addAssign(metalNoise(p).mul(0.30));
  p.assign(vec2(p.x.mul(1.6).add(p.y.mul(1.2)), p.x.mul(-1.2).add(p.y.mul(1.6))).add(vec2(11.3, 7.1)));
  value.addAssign(metalNoise(p).mul(0.15));
  return value;
})();

/**
 * High-contrast HDR analytical sky/cloud/horizon/ground mirror reflection for metallic voxels.
 * Works across all lighting presets (including thumbnails, distant LOD, and fallback outside
 * screen-space reflections), giving even flat cube faces unmistakable metallic mirror luster.
 */
export function voxelMetalIblRadiance(
  baseColor: any,
  roughness: any,
  metalness: any,
  metalMask: any,
) {
  return Fn(() => {
    // CRITICAL (Three.js r183 TSL): Evaluate normalView, positionViewDirection, and reflectVector
    // unconditionally at top-level fragment scope BEFORE any `If` branch. Referencing them only
    // inside `If` causes Three.js to emit their sole initialization inside the branch, leaving
    // normalView = (0,0,0) for non-metal pixels during the subsequent lighting pass.
    const refl = reflectVector.normalize().toVar();
    const nDotV = clamp(dot(normalView, positionViewDirection), 0, 1).toVar();
    const radiance = vec3(0).toVar();

    // Skip expensive procedural cloud/horizon/ground reflection work on non-metal terrain pixels.
    If(metalMask.greaterThan(0.5), () => {
      const up = voxelMetalSurfaceUp.normalize();
      const east = voxelMetalSurfaceEast.normalize();
      const north = voxelMetalSurfaceNorth.normalize();
      const sun = voxelMetalSunDirection.normalize();

      const h = dot(refl, up);
      const rx = dot(refl, east);
      const rz = dot(refl, north);
      const sunDot = dot(refl, sun);

      // Polish clarity: 1.0 on Chrome mirror (roughness 0.03), fading smoothly toward Cast (0.72).
      const clarity = clamp(float(1).sub(roughness.mul(1.38)), 0, 1);
      const claritySq = clarity.mul(clarity);

      // High-contrast HDR sky dome: deep cobalt zenith against a crisp luminous horizon so
      // reflected clouds and dark/light chrome transitions read vividly without blowing out to white.
      const skyColor = mix(
        vec3(1.02, 1.16, 1.38),
        vec3(0.05, 0.16, 0.44),
        pow(max(h, 0.0001), 0.44),
      ).toVar();

      // Projected sunlit cumulus clouds synced with Space's local sky dome orientation & drift.
      const wind = vec2(voxelMetalTime.mul(0.008), voxelMetalTime.mul(0.003));
      const cloudUv = vec2(rx, rz).div(max(h, 0.06).add(0.14)).mul(1.75).add(wind);
      const cloudVal = metalFbm3(cloudUv);
      const cloudLit = metalNoise(cloudUv.add(vec2(dot(sun, east), dot(sun, north)).mul(0.24)));
      const cloudEdgeLo = mix(0.34, 0.49, clarity);
      const cloudEdgeHi = mix(0.84, 0.61, clarity);
      const cloudFade = smoothstep(0.01, 0.15, h).mul(mix(0.16, 0.94, clarity));
      const cloudMask = smoothstep(cloudEdgeLo, cloudEdgeHi, cloudVal).mul(cloudFade);
      const cloudShade = clamp(cloudVal.sub(cloudLit).mul(3.4).add(0.54), 0, 1);
      const cloudColor = mix(vec3(0.22, 0.31, 0.46), vec3(1.78, 1.74, 1.66), cloudShade);
      skyColor.assign(mix(skyColor, cloudColor, cloudMask));

      // Subtle high-altitude sky streaks / reflected opposite-ring glow add detail to flat top faces.
      const skyStreak = smoothstep(
        0.58,
        0.78,
        metalNoise(cloudUv.mul(vec2(0.45, 2.4)).add(vec2(17.3, 9.1))),
      ).mul(smoothstep(0.12, 0.45, h)).mul(claritySq).mul(0.34);
      skyColor.addAssign(vec3(1.18, 1.28, 1.48).mul(skyStreak));

      // Contoured distant horizon / skyline silhouette breaks up flat vertical mirror walls.
      const horizLen = max(length(vec2(rx, rz)), 0.0001);
      const ax = rx.div(horizLen);
      const az = rz.div(horizLen);
      const skyline = float(0.012)
        .add(ax.mul(az).mul(0.055))
        .add(ax.mul(ax).sub(az.mul(az)).mul(0.032))
        .add(sin(ax.mul(6.0).add(az.mul(5.0))).mul(0.024));
      const relH = h.sub(skyline.mul(clarity));

      // Richly contrasted lower hemisphere: deep dark shadow core + sunlit ground patches so
      // downward-angled vertical cube faces exhibit unmistakable metallic reflections even without SSR.
      const groundUv = vec2(rx, rz).div(max(h.negate(), 0.08).add(0.18)).mul(1.85);
      const groundPatch = metalNoise(groundUv).mul(0.65).add(metalNoise(groundUv.mul(2.3).add(vec2(5.2, 8.7))).mul(0.35));
      const groundBase = mix(
        vec3(0.30, 0.28, 0.26),
        vec3(0.05, 0.06, 0.09),
        pow(max(h.negate(), 0.0001), 0.52),
      );
      const groundHighlight = smoothstep(0.46, 0.72, groundPatch).mul(clarity).mul(smoothstep(0.02, 0.28, h.negate()));
      const groundColor = mix(
        groundBase,
        vec3(0.58, 0.62, 0.66),
        groundHighlight.mul(0.62),
      ).toVar();
      // Crisp bright bounce strip right below the dark skyline silhouette.
      const belowHorizonBounce = exp(max(h.negate(), 0.0).mul(mix(7.5, 2.4, roughness)).negate())
        .mul(mix(0.36, 0.08, roughness));
      groundColor.addAssign(vec3(0.45, 0.52, 0.62).mul(belowHorizonBounce));

      // Razor-sharp chrome horizon transition (tight on Chrome, broad soft gradient on Cast).
      const horizonWidth = mix(0.014, 0.48, roughness);
      const sharpEnv = mix(groundColor, skyColor, smoothstep(horizonWidth.negate(), horizonWidth, relH)).toVar();

      // Crisp luminous horizon flare right along the skyline ("chrome band").
      const horizonBand = exp(abs(relH).mul(mix(30.0, 3.0, roughness)).negate())
        .mul(mix(0.85, 0.14, roughness));
      sharpEnv.addAssign(vec3(1.06, 1.05, 1.02).mul(horizonBand));

      // Warm sun-side vs cool shadow-side directional split separates adjacent orthogonal cube faces.
      const azimuthTint = mix(
        vec3(0.82, 0.92, 1.08),
        vec3(1.16, 1.04, 0.90),
        sunDot.mul(0.5).add(0.5),
      );
      sharpEnv.mulAssign(azimuthTint);

      // Rough cast/brushed metals converge smoothly toward hemispherical studio average radiance.
      const avgEnv = mix(
        vec3(0.24, 0.25, 0.28),
        vec3(0.70, 0.80, 0.96),
        h.mul(0.5).add(0.5),
      );
      const env = mix(sharpEnv, avgEnv, roughness.mul(0.62)).toVar();

      // Dual-lobe solar reflection: razor-sharp HDR sun disc on Chrome + broad metallic glint
      // that sweeps across angled flat cube faces as the camera moves.
      const sunDisc = smoothstep(mix(0.9965, 0.88, roughness), 0.9994, sunDot).mul(claritySq);
      env.addAssign(vec3(6.5, 5.5, 4.0).mul(sunDisc));
      const sunExp = mix(52.0, 6.0, roughness);
      const sunGain = mix(2.15, 0.32, roughness);
      env.addAssign(vec3(1.0, 0.91, 0.75).mul(pow(max(sunDot, 0.0001), sunExp)).mul(sunGain));
      // Broad warm directional sheen catches flat faces within ~45 degrees of reflection alignment.
      const broadSheen = pow(max(sunDot, 0.0001), 4.0).mul(mix(0.38, 0.10, roughness));
      env.addAssign(vec3(1.0, 0.94, 0.86).mul(broadSheen));

      // Conductor Fresnel with subtle mirror-polish lift so dark metals (Gunmetal, obsidian)
      // gleam like smoked black chrome instead of collapsing to matte charcoal.
      const f0Base = mix(vec3(0.07), baseColor, 0.93);
      const mirrorLift = float(0.11).mul(claritySq);
      const f0 = f0Base.add(vec3(1).sub(f0Base).mul(mirrorLift));
      const grazingMax = max(vec3(float(1).sub(roughness.mul(0.75))), f0);
      const fresnelPow = pow(max(nDotV.oneMinus(), 0.0001), 4.0);
      const fresnel = f0.add(grazingMax.sub(f0).mul(fresnelPow));

      radiance.assign(fresnel.mul(env).mul(metalness).mul(voxelMetalEnvIntensity));
    });

    return radiance;
  })();
}

/**
 * Decode a voxel material ID node (0..255) into per-fragment roughness, metalness,
 * high-contrast HDR analytical IBL, and negative-alpha SSR tag on a MeshStandardNodeMaterial.
 * Non-metal IDs preserve the exact historical default parameters (0.65 / 0.15 / 0 IBL / alpha 1).
 */
export function applyVoxelMetalNodes(
  material: THREE.MeshStandardNodeMaterial,
  materialIdNode: any,
  baseColorNode: any,
  defaultRoughness = 0.65,
  defaultMetalness = 0.15,
  encodeSsrMask = true,
) {
  const isMetal = materialIdNode
    .greaterThanEqual(VoxelMaterialIds.METAL_MIN - 0.5)
    .and(materialIdNode.lessThanEqual(VoxelMaterialIds.METAL_MAX + 0.5));
  const polish = clamp(
    materialIdNode.sub(VoxelMaterialIds.METAL_MIN).div(VOXEL_METAL_POLISH_STEPS),
    0,
    1,
  );
  const metalRoughness = Fn(() => {
    const r = float(defaultRoughness).toVar();
    If(isMetal, () => {
      r.assign(float(0.03).add(pow(max(polish.oneMinus(), 0.0001), 1.45).mul(0.69)));
    });
    return r;
  })();
  const metalMetalness = float(0.82).add(polish.mul(0.16));

  material.roughnessNode = metalRoughness;
  material.metalnessNode = isMetal.select(metalMetalness, float(defaultMetalness));
  material.emissiveNode = voxelMetalIblRadiance(
    baseColorNode,
    metalRoughness,
    metalMetalness,
    isMetal.select(float(1), float(0)),
  );

  // Encode metallic polish into negative HDR alpha (-(0.1 + polish) in [-1.1, -0.1]) when
  // rendering into an HDR scene target (voxelEmissionMask == 1). Non-metal stays 1.0, emissive
  // stays > 1.0 (clamp(a - 1, 0, 1) == 0 for negative alpha), and direct canvas / translucent
  // renders leave output.a completely untouched.
  if (encodeSsrMask && !material.transparent) {
    const metalAlpha = float(-0.1).sub(polish);
    material.outputNode = vec4(
      output.rgb,
      voxelEmissionMask.greaterThan(0.5).and(isMetal).select(metalAlpha, output.a),
    );
  }
  return material;
}

export interface VoxelSolidMaterialOptions {
  flatShading?: boolean;
  shadowSide?: THREE.Side;
  defaultRoughness?: number;
  defaultMetalness?: number;
}

/**
 * Shared Bucket-0 opaque voxel material supporting both default lit voxels
 * (color.a = 255/255) and metallic voxels (color.a = 202..212 / 255) in one draw call.
 */
export function createVoxelSolidMaterial(options: VoxelSolidMaterialOptions = {}) {
  const {
    flatShading = true,
    shadowSide,
    defaultRoughness = 0.65,
    defaultMetalness = 0.15,
  } = options;
  const material = new THREE.MeshStandardNodeMaterial({
    vertexColors: false,
    flatShading,
    roughness: defaultRoughness,
    metalness: defaultMetalness,
    ...(shadowSide !== undefined ? { shadowSide } : {}),
  });
  // Explicit vec4 color attribute prevents Three from copying the packed material byte into diffuse alpha.
  const vertexColor = attribute<'vec4'>('color', 'vec4');
  const materialId = vertexColor.w.mul(255).round();
  material.colorNode = vertexColor.xyz;
  applyVoxelMetalNodes(material, materialId, vertexColor.xyz, defaultRoughness, defaultMetalness);
  return material;
}

export interface VoxelMetalMaterialOptions {
  vertexColors?: boolean;
  flatShading?: boolean;
  transparent?: boolean;
  opacity?: number;
  depthTest?: boolean;
  depthWrite?: boolean;
  side?: THREE.Side;
  color?: THREE.ColorRepresentation;
}

/** Standalone metallic material for single-material meshes (unbatched decorations, text previews, thumbnails). */
export function createVoxelMetalMaterial(
  materialId: number,
  options: VoxelMetalMaterialOptions = {},
) {
  const roughness = voxelMaterialMetalRoughness(materialId);
  const metalness = voxelMaterialMetalness(materialId);
  const idUniform = uniform(materialId);
  const material = new THREE.MeshStandardNodeMaterial({
    vertexColors: options.vertexColors ?? false,
    flatShading: options.flatShading ?? true,
    roughness,
    metalness,
    ...(options.color !== undefined ? { color: options.color } : {}),
    ...(options.transparent !== undefined ? { transparent: options.transparent } : {}),
    ...(options.opacity !== undefined ? { opacity: options.opacity } : {}),
    ...(options.depthTest !== undefined ? { depthTest: options.depthTest } : {}),
    ...(options.depthWrite !== undefined ? { depthWrite: options.depthWrite } : {}),
    ...(options.side !== undefined ? { side: options.side } : {}),
  });
  // diffuseColor.rgb resolves material.color, vertexColors, and InstancedMesh instanceColor automatically.
  applyVoxelMetalNodes(material, idUniform, diffuseColor.rgb, roughness, metalness);
  material.userData.voxelMetalMaterialId = idUniform;
  return material;
}
