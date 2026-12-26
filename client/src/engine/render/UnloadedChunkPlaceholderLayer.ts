import * as THREE from 'three/webgpu';
import {
  Fn,
  attribute,
  clamp,
  float,
  floor,
  fract,
  fwidth,
  max,
  min,
  mix,
  positionGeometry,
  positionView,
  sin,
  smoothstep,
  texture,
  uniform,
  varying,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { CHUNK_SIZE_X, CHUNK_SIZE_Z } from '@entropydrop/space-engine/voxel/Chunk.ts';
import {
  TORUS_CHUNKS_X,
  TORUS_CHUNKS_Z,
  TORUS_GREF,
  TORUS_SIZE_X,
  TORUS_SIZE_Z,
  computeBentBoundsSphere,
  getWorldProjectionRevision,
  hookSceneMaterials,
  projectBentSphereForView,
} from '@entropydrop/space-engine/torus/TorusWorld.ts';
import {
  TERRAIN_GENERATOR_AETHER_ARCHIPELAGO, TERRAIN_GENERATOR_AETHER_CITADELS,
  TERRAIN_GENERATOR_ATOMS,
  TERRAIN_GENERATOR_COPPER_METROPOLIS,
} from '@entropydrop/space-engine/worldgen/TerrainGenerator.ts';

const ZONE_COUNT_X = 32;
const ZONE_COUNT_Z = 4;
const ZONE_WORLD_SIZE = 512;
const TILE_WORLD_SIZE = 128;
const TILES_PER_ZONE_AXIS = 4;
const TILES_PER_ZONE = TILES_PER_ZONE_AXIS * TILES_PER_ZONE_AXIS;
const MAX_DISTANT_TILES = ZONE_COUNT_X * ZONE_COUNT_Z * TILES_PER_ZONE;
const INITIAL_NEAR_CAPACITY = 1024;
const TILE_CHUNKS = TILE_WORLD_SIZE / CHUNK_SIZE_X;

export interface PlaceholderWorldView {
  terrainGen?: { version?: number };
  chunks: ReadonlyMap<string, { mesh: THREE.Object3D | null }>;
  activeChunkKeys: ReadonlySet<string>;
  distantSurface?: {
    isEnabled(): boolean;
    getSettings?(): { renderDistanceChunks: number };
    getZoneReadyTileMask?(zoneX: number, zoneZ: number): number;
    isChunkCoveredByDistant?(chunkX: number, chunkZ: number): boolean;
    getDetailMaskData?(): Readonly<Uint8Array>;
    detailMaskTexture?: { version: number };
  };
}

export interface UnloadedPlaceholderStats {
  nearCount: number;
  distantCount: number;
  elevation: number;
}

/** Choose a continuous world-appropriate reference altitude for unloaded chunk pads. */
export function placeholderElevationForWorld(terrainGeneratorVersion?: number | null): number {
  if (terrainGeneratorVersion === TERRAIN_GENERATOR_AETHER_ARCHIPELAGO || terrainGeneratorVersion === TERRAIN_GENERATOR_AETHER_CITADELS) return 64.08;
  if (terrainGeneratorVersion === TERRAIN_GENERATOR_COPPER_METROPOLIS) return 2.08;
  if (terrainGeneratorVersion === TERRAIN_GENERATOR_ATOMS) return 12.08;
  return TORUS_GREF + 0.08;
}

function createSubdividedUnitPlane(segments: number, capacity: number): {
  geometry: THREE.InstancedBufferGeometry;
  boundsAttr: THREE.InstancedBufferAttribute;
} {
  const geometry = new THREE.InstancedBufferGeometry();
  const stride = segments + 1;
  const positions = new Float32Array(stride * stride * 3);
  const normals = new Float32Array(stride * stride * 3);
  let v = 0;
  for (let iz = 0; iz <= segments; iz++) {
    const z = iz / segments;
    for (let ix = 0; ix <= segments; ix++) {
      const x = ix / segments;
      positions[v] = x;
      positions[v + 1] = 0;
      positions[v + 2] = z;
      normals[v] = 0;
      normals[v + 1] = 1;
      normals[v + 2] = 0;
      v += 3;
    }
  }
  const indices: number[] = [];
  for (let iz = 0; iz < segments; iz++) {
    for (let ix = 0; ix < segments; ix++) {
      const a = iz * stride + ix;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setIndex(indices);

  const boundsAttr = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
  boundsAttr.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('placeholderBounds', boundsAttr);
  geometry.instanceCount = 0;
  return { geometry, boundsAttr };
}

const createFloatUniform = () => uniform(0);
type FloatUniformNode = ReturnType<typeof createFloatUniform>;

function createPlaceholderMaterial(
  timeNode: FloatUniformNode,
  isDistant: boolean,
  exclusionMaskTexture: THREE.DataTexture | null,
): THREE.MeshBasicNodeMaterial {
  const material = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.NormalBlending,
    fog: false,
    toneMapped: false,
  });

  const bounds = attribute<'vec4'>('placeholderBounds', 'vec4');
  const localUv = positionGeometry.xz;
  const flatPos = vec3(
    bounds.x.add(localUv.x.mul(bounds.w)),
    bounds.y,
    bounds.z.add(localUv.y.mul(bounds.w)),
  );
  material.positionNode = flatPos;

  const vUv = varying(localUv);
  const vFlatXZ = varying(flatPos.xz);
  const vTileCell = varying(bounds.xz.div(max(bounds.w, float(1))));

  const visual = Fn(() => {
    const uv = vUv;
    const uvDeriv = fwidth(uv);
    const pixelStep = max(uvDeriv.x, uvDeriv.y);

    const edgeX = min(uv.x, uv.x.oneMinus());
    const edgeY = min(uv.y, uv.y.oneMinus());
    const edgeDist = min(edgeX, edgeY);

    // Calm spatial breathing wave across unloaded regions (~3.0 s cycle).
    const phase = timeNode.mul(2.1).sub(vTileCell.x.mul(0.55).add(vTileCell.y.mul(0.75)));
    const breath = smoothstep(0.0, 1.0, sin(phase).mul(0.5).add(0.5));

    // Anti-aliased luminous perimeter frame.
    const physicalBorderUv = isDistant ? float(2.2 / TILE_WORLD_SIZE) : float(0.42 / CHUNK_SIZE_X);
    const borderWidth = max(physicalBorderUv, pixelStep.mul(1.35));
    const aa = max(pixelStep.mul(1.15), float(0.002));
    const borderAliasingFade = smoothstep(0.42, 0.06, pixelStep);
    const outerBorder = smoothstep(
      borderWidth.add(aa),
      max(borderWidth.sub(aa), float(0)),
      edgeDist,
    ).mul(borderAliasingFade);

    const innerBezelGlow = smoothstep(0.22, 0.0, edgeDist);
    const viewDist = positionView.length();

    const padColor = vec3(0.26, 0.80, 0.80);
    const rimColor = vec3(0.78, 0.98, 1.0);

    let edgeEmphasis: any = outerBorder;
    let totalAlpha: any = mix(0.055, 0.145, breath)
      .add(innerBezelGlow.mul(mix(0.04, 0.125, breath)))
      .add(outerBorder.mul(mix(0.28, 0.70, breath)));

    if (isDistant) {
      // Align an 8x8 internal grid with 16 m chunks near the AOI boundary,
      // dissolving smoothly with distance to prevent far moire.
      const subCoord = uv.mul(float(TILE_CHUNKS));
      const subDeriv = fwidth(subCoord);
      const subStep = max(subDeriv.x, subDeriv.y);
      const subUv = fract(subCoord);
      const subEdge = min(
        min(subUv.x, subUv.x.oneMinus()),
        min(subUv.y, subUv.y.oneMinus()),
      );
      const subWidth = max(float(0.32 / CHUNK_SIZE_X), subStep.mul(1.2));
      const subAa = max(subStep.mul(1.1), float(0.004));
      const subFade = smoothstep(520.0, 160.0, viewDist).mul(smoothstep(0.36, 0.05, subStep));
      const subGrid = smoothstep(
        subWidth.add(subAa),
        max(subWidth.sub(subAa), float(0)),
        subEdge,
      ).mul(subFade);

      edgeEmphasis = max(outerBorder, subGrid.mul(0.55));
      totalAlpha = totalAlpha.add(subGrid.mul(mix(0.11, 0.30, breath)));
    } else {
      // Near 16 m streaming chunks get a gentle center pulse and corner accents.
      const centerDist = uv.sub(vec2(0.5, 0.5)).length();
      const centerPulse = smoothstep(0.5, 0.0, centerDist);
      const cornerAccent = smoothstep(0.24, 0.08, max(edgeX, edgeY)).mul(outerBorder);
      edgeEmphasis = clamp(outerBorder.add(cornerAccent.mul(0.3)), 0, 1);
      totalAlpha = totalAlpha
        .add(centerPulse.mul(mix(0.025, 0.085, breath)))
        .add(cornerAccent.mul(mix(0.08, 0.18, breath)));
    }

    const distFade = isDistant
      ? smoothstep(5600.0, 1400.0, viewDist).mul(0.84).add(0.16)
      : smoothstep(720.0, 180.0, viewDist).mul(0.85).add(0.15);

    let maskFactor: any = float(1);
    if (isDistant && exclusionMaskTexture) {
      const worldSpan = vec2(TORUS_SIZE_X, TORUS_SIZE_Z);
      const wrapped = vFlatXZ.mod(worldSpan).add(worldSpan).mod(worldSpan);
      const chunkUv = floor(wrapped.div(float(CHUNK_SIZE_X)))
        .add(0.5)
        .div(vec2(TORUS_CHUNKS_X, TORUS_CHUNKS_Z));
      const excluded = texture(exclusionMaskTexture, chunkUv).r;
      // Zero-discard alpha cutout keeps fwidth() in strictly uniform WGSL control flow.
      maskFactor = excluded.lessThan(0.25).select(float(1), float(0));
    }

    const finalColor = mix(
      padColor,
      rimColor,
      clamp(edgeEmphasis.mul(0.85).add(innerBezelGlow.mul(0.22)).add(breath.mul(0.2)), 0, 1),
    );
    const finalAlpha = clamp(totalAlpha.mul(distFade), 0, 0.82).mul(maskFactor);
    return vec4(finalColor, finalAlpha);
  })();

  // MeshBasicNodeMaterial consumes vec4 colorNode directly for RGB + alpha in one pass.
  material.colorNode = visual;
  material.userData.retainProgram = true;
  return material;
}

/**
 * Renders translucent breathing-light pads and borders for terrain regions that
 * currently have neither a loaded near chunk mesh nor rendered distant terrain.
 *
 * - Near layer: 16x16 m streaming chunks in `world.activeChunkKeys`.
 * - Distant layer: 128x128 m tiles across unloaded distant zones, masked at
 *   16 m chunk resolution so active near chunks and authored chunks never overlap.
 */
export class UnloadedChunkPlaceholderLayer {
  readonly group = new THREE.Group();
  readonly nearMesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.MeshBasicNodeMaterial>;
  readonly distantMesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.MeshBasicNodeMaterial>;

  private readonly timeUniform = createFloatUniform();
  private nearBoundsAttr: THREE.InstancedBufferAttribute;
  private nearCapacity = INITIAL_NEAR_CAPACITY;
  private readonly distantBoundsAttr: THREE.InstancedBufferAttribute;

  private readonly exclusionMaskData = new Uint8Array(TORUS_CHUNKS_X * TORUS_CHUNKS_Z);
  private readonly exclusionMaskTexture: THREE.DataTexture;

  private readonly projScreen = new THREE.Matrix4();
  private readonly frustum = new THREE.Frustum();
  private readonly scratchSphere = new THREE.Sphere();
  private readonly scratchNearSphere = new THREE.Sphere();

  private readonly zoneBounds: THREE.Sphere[] = Array.from(
    { length: ZONE_COUNT_X * ZONE_COUNT_Z },
    () => new THREE.Sphere(),
  );
  private readonly tileBounds: THREE.Sphere[] = Array.from(
    { length: MAX_DISTANT_TILES },
    () => new THREE.Sphere(),
  );

  private cachedBoundsProjectionRevision = -1;
  private cachedBoundsElevation = NaN;
  private lastWorld: PlaceholderWorldView | null = null;
  private lastActiveChunkKeys: ReadonlySet<string> | null = null;
  private lastActiveChunkCount = -1;
  private lastDetailMaskVersion = -1;
  private lastNearCount = 0;
  private lastDistantCount = 0;
  private currentElevation = TORUS_GREF + 0.08;

  constructor() {
    this.group.name = 'UnloadedChunkPlaceholders';
    this.group.visible = false;
    this.group.userData.skipShadowTraversal = true;

    this.exclusionMaskTexture = new THREE.DataTexture(
      this.exclusionMaskData,
      TORUS_CHUNKS_X,
      TORUS_CHUNKS_Z,
      THREE.RedFormat,
      THREE.UnsignedByteType,
    );
    this.exclusionMaskTexture.name = 'UnloadedPlaceholderExclusionMask';
    this.exclusionMaskTexture.magFilter = THREE.NearestFilter;
    this.exclusionMaskTexture.minFilter = THREE.NearestFilter;
    this.exclusionMaskTexture.wrapS = THREE.RepeatWrapping;
    this.exclusionMaskTexture.wrapT = THREE.RepeatWrapping;
    this.exclusionMaskTexture.generateMipmaps = false;
    this.exclusionMaskTexture.needsUpdate = true;

    const nearPlane = createSubdividedUnitPlane(2, this.nearCapacity);
    this.nearBoundsAttr = nearPlane.boundsAttr;
    const nearMaterial = createPlaceholderMaterial(this.timeUniform, false, null);
    this.nearMesh = new THREE.Mesh(nearPlane.geometry, nearMaterial);
    this.nearMesh.name = 'UnloadedNearChunkPlaceholders';
    this.nearMesh.frustumCulled = false;
    this.nearMesh.castShadow = false;
    this.nearMesh.receiveShadow = false;
    this.nearMesh.renderOrder = -50;
    this.nearMesh.visible = false;
    this.nearMesh.userData.skipShadowTraversal = true;

    const distantPlane = createSubdividedUnitPlane(4, MAX_DISTANT_TILES);
    this.distantBoundsAttr = distantPlane.boundsAttr;
    const distantMaterial = createPlaceholderMaterial(
      this.timeUniform,
      true,
      this.exclusionMaskTexture,
    );
    this.distantMesh = new THREE.Mesh(distantPlane.geometry, distantMaterial);
    this.distantMesh.name = 'UnloadedDistantTilePlaceholders';
    this.distantMesh.frustumCulled = false;
    this.distantMesh.castShadow = false;
    this.distantMesh.receiveShadow = false;
    this.distantMesh.renderOrder = -51;
    this.distantMesh.visible = false;
    this.distantMesh.userData.skipShadowTraversal = true;

    this.group.add(this.distantMesh, this.nearMesh);
    hookSceneMaterials(this.group);
  }

  private ensureNearCapacity(required: number) {
    if (required <= this.nearCapacity) return;
    let nextCapacity = this.nearCapacity;
    while (nextCapacity < required) nextCapacity *= 2;
    const nextArray = new Float32Array(nextCapacity * 4);
    nextArray.set(this.nearBoundsAttr.array as Float32Array);
    const nextAttr = new THREE.InstancedBufferAttribute(nextArray, 4);
    nextAttr.setUsage(THREE.DynamicDrawUsage);
    this.nearMesh.geometry.setAttribute('placeholderBounds', nextAttr);
    this.nearBoundsAttr = nextAttr;
    this.nearCapacity = nextCapacity;
  }

  private ensureDistantBounds(elevation: number) {
    const revision = getWorldProjectionRevision();
    if (
      this.cachedBoundsProjectionRevision === revision
      && this.cachedBoundsElevation === elevation
    ) {
      return;
    }
    this.cachedBoundsProjectionRevision = revision;
    this.cachedBoundsElevation = elevation;
    const minY = elevation - 0.5;
    const maxY = elevation + 0.5;

    for (let zx = 0; zx < ZONE_COUNT_X; zx++) {
      const zoneMinX = zx * ZONE_WORLD_SIZE;
      for (let zz = 0; zz < ZONE_COUNT_Z; zz++) {
        const zoneMinZ = zz * ZONE_WORLD_SIZE;
        const zoneIndex = zx * ZONE_COUNT_Z + zz;
        computeBentBoundsSphere(
          {
            minX: zoneMinX,
            maxX: zoneMinX + ZONE_WORLD_SIZE,
            minY,
            maxY,
            minZ: zoneMinZ,
            maxZ: zoneMinZ + ZONE_WORLD_SIZE,
          },
          this.zoneBounds[zoneIndex],
        );

        const tileBase = zoneIndex * TILES_PER_ZONE;
        for (let tile = 0; tile < TILES_PER_ZONE; tile++) {
          const tx = tile >> 2;
          const tz = tile & 3;
          const tileMinX = zoneMinX + tx * TILE_WORLD_SIZE;
          const tileMinZ = zoneMinZ + tz * TILE_WORLD_SIZE;
          computeBentBoundsSphere(
            {
              minX: tileMinX,
              maxX: tileMinX + TILE_WORLD_SIZE,
              minY,
              maxY,
              minZ: tileMinZ,
              maxZ: tileMinZ + TILE_WORLD_SIZE,
            },
            this.tileBounds[tileBase + tile],
          );
        }
      }
    }
  }

  private syncExclusionMask(world: PlaceholderWorldView) {
    const detailVersion = world.distantSurface?.detailMaskTexture?.version ?? -1;
    if (
      world === this.lastWorld
      && world.activeChunkKeys === this.lastActiveChunkKeys
      && world.activeChunkKeys.size === this.lastActiveChunkCount
      && detailVersion === this.lastDetailMaskVersion
    ) {
      return;
    }

    this.lastWorld = world;
    this.lastActiveChunkKeys = world.activeChunkKeys;
    this.lastActiveChunkCount = world.activeChunkKeys.size;
    this.lastDetailMaskVersion = detailVersion;

    const detailData = world.distantSurface?.getDetailMaskData?.();
    if (detailData && detailData.length === this.exclusionMaskData.length) {
      this.exclusionMaskData.set(detailData);
    } else {
      this.exclusionMaskData.fill(0);
    }

    for (const key of world.activeChunkKeys) {
      const comma = key.indexOf(',');
      if (comma <= 0) continue;
      const cx = Number(key.slice(0, comma));
      const cz = Number(key.slice(comma + 1));
      if (!Number.isFinite(cx) || !Number.isFinite(cz)) continue;
      const wx = ((cx % TORUS_CHUNKS_X) + TORUS_CHUNKS_X) % TORUS_CHUNKS_X;
      const wz = ((cz % TORUS_CHUNKS_Z) + TORUS_CHUNKS_Z) % TORUS_CHUNKS_Z;
      this.exclusionMaskData[wz * TORUS_CHUNKS_X + wx] = 255;
    }

    this.exclusionMaskTexture.needsUpdate = true;
  }

  private isTileFullyExcluded(startCx: number, startCz: number): boolean {
    const mask = this.exclusionMaskData;
    for (let dz = 0; dz < TILE_CHUNKS; dz++) {
      const row = (((startCz + dz) % TORUS_CHUNKS_Z) + TORUS_CHUNKS_Z) % TORUS_CHUNKS_Z * TORUS_CHUNKS_X;
      for (let dx = 0; dx < TILE_CHUNKS; dx++) {
        const col = (((startCx + dx) % TORUS_CHUNKS_X) + TORUS_CHUNKS_X) % TORUS_CHUNKS_X;
        if (mask[row + col] === 0) return false;
      }
    }
    return true;
  }

  /**
   * Synchronize active unloaded near chunks and distant tiles for the bent
   * camera of the current frame.
   */
  sync(world: PlaceholderWorldView | null, camera: THREE.Camera, elapsedSeconds: number) {
    this.timeUniform.value = Number.isFinite(elapsedSeconds) ? elapsedSeconds : 0;
    if (!world) {
      this.lastNearCount = 0;
      this.lastDistantCount = 0;
      this.nearMesh.geometry.instanceCount = 0;
      this.distantMesh.geometry.instanceCount = 0;
      this.nearMesh.visible = false;
      this.distantMesh.visible = false;
      this.group.visible = false;
      return;
    }

    const elevation = placeholderElevationForWorld(world.terrainGen?.version);
    this.currentElevation = elevation;

    this.projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projScreen, camera.coordinateSystem);

    // 1. Unloaded near 16x16 m chunks inside the active streaming window.
    let nearCount = 0;
    let nearChanged = false;
    this.ensureNearCapacity(world.activeChunkKeys.size);
    const nearArray = this.nearBoundsAttr.array as Float32Array;
    const minY = elevation - 0.5;
    const maxY = elevation + 0.5;

    for (const key of world.activeChunkKeys) {
      if (world.chunks.get(key)?.mesh) continue;
      const comma = key.indexOf(',');
      if (comma <= 0) continue;
      const cx = Number(key.slice(0, comma));
      const cz = Number(key.slice(comma + 1));
      if (!Number.isFinite(cx) || !Number.isFinite(cz)) continue;
      if (world.distantSurface?.isChunkCoveredByDistant?.(cx, cz)) continue;

      const worldX = cx * CHUNK_SIZE_X;
      const worldZ = cz * CHUNK_SIZE_Z;
      computeBentBoundsSphere(
        { minX: worldX, maxX: worldX + CHUNK_SIZE_X, minY, maxY, minZ: worldZ, maxZ: worldZ + CHUNK_SIZE_Z },
        this.scratchNearSphere,
      );
      projectBentSphereForView(this.scratchNearSphere, this.scratchSphere);
      if (!this.frustum.intersectsSphere(this.scratchSphere)) continue;

      const base = nearCount * 4;
      if (
        nearArray[base] !== worldX
        || nearArray[base + 1] !== elevation
        || nearArray[base + 2] !== worldZ
        || nearArray[base + 3] !== CHUNK_SIZE_X
      ) {
        nearArray[base] = worldX;
        nearArray[base + 1] = elevation;
        nearArray[base + 2] = worldZ;
        nearArray[base + 3] = CHUNK_SIZE_X;
        nearChanged = true;
      }
      nearCount++;
    }

    if (nearCount !== this.lastNearCount) {
      this.lastNearCount = nearCount;
      this.nearMesh.geometry.instanceCount = nearCount;
      nearChanged = nearCount > 0;
    }
    if (nearChanged && nearCount > 0) {
      this.nearBoundsAttr.clearUpdateRanges();
      this.nearBoundsAttr.addUpdateRange(0, nearCount * 4);
      this.nearBoundsAttr.needsUpdate = true;
    }
    this.nearMesh.visible = nearCount > 0;

    // 2. Unloaded distant 128x128 m tiles when distant terrain is enabled.
    let distantCount = 0;
    let distantChanged = false;
    const distant = world.distantSurface;
    if (distant?.isEnabled?.()) {
      this.syncExclusionMask(world);
      this.ensureDistantBounds(elevation);
      const maxDistance = (distant.getSettings?.().renderDistanceChunks ?? 2048) * CHUNK_SIZE_X;
      const distantArray = this.distantBoundsAttr.array as Float32Array;

      for (let zx = 0; zx < ZONE_COUNT_X; zx++) {
        for (let zz = 0; zz < ZONE_COUNT_Z; zz++) {
          const readyMask = distant.getZoneReadyTileMask?.(zx, zz) ?? 0;
          if (readyMask === 0xffff) continue;

          const zoneIndex = zx * ZONE_COUNT_Z + zz;
          projectBentSphereForView(this.zoneBounds[zoneIndex], this.scratchSphere);
          if (
            !this.frustum.intersectsSphere(this.scratchSphere)
            || camera.position.distanceTo(this.scratchSphere.center) - this.scratchSphere.radius > maxDistance
          ) {
            continue;
          }

          const tileBase = zoneIndex * TILES_PER_ZONE;
          const zoneWorldX = zx * ZONE_WORLD_SIZE;
          const zoneWorldZ = zz * ZONE_WORLD_SIZE;
          for (let tile = 0; tile < TILES_PER_ZONE; tile++) {
            if ((readyMask & (1 << tile)) !== 0) continue;
            const tx = tile >> 2;
            const tz = tile & 3;
            const startCx = zx * 32 + tx * TILE_CHUNKS;
            const startCz = zz * 32 + tz * TILE_CHUNKS;
            if (this.isTileFullyExcluded(startCx, startCz)) continue;

            projectBentSphereForView(this.tileBounds[tileBase + tile], this.scratchSphere);
            if (
              !this.frustum.intersectsSphere(this.scratchSphere)
              || camera.position.distanceTo(this.scratchSphere.center) - this.scratchSphere.radius > maxDistance
            ) {
              continue;
            }

            const worldX = zoneWorldX + tx * TILE_WORLD_SIZE;
            const worldZ = zoneWorldZ + tz * TILE_WORLD_SIZE;
            const base = distantCount * 4;
            if (
              distantArray[base] !== worldX
              || distantArray[base + 1] !== elevation
              || distantArray[base + 2] !== worldZ
              || distantArray[base + 3] !== TILE_WORLD_SIZE
            ) {
              distantArray[base] = worldX;
              distantArray[base + 1] = elevation;
              distantArray[base + 2] = worldZ;
              distantArray[base + 3] = TILE_WORLD_SIZE;
              distantChanged = true;
            }
            distantCount++;
          }
        }
      }
    }

    if (distantCount !== this.lastDistantCount) {
      this.lastDistantCount = distantCount;
      this.distantMesh.geometry.instanceCount = distantCount;
      distantChanged = distantCount > 0;
    }
    if (distantChanged && distantCount > 0) {
      this.distantBoundsAttr.clearUpdateRanges();
      this.distantBoundsAttr.addUpdateRange(0, distantCount * 4);
      this.distantBoundsAttr.needsUpdate = true;
    }
    this.distantMesh.visible = distantCount > 0;
    this.group.visible = nearCount > 0 || distantCount > 0;
  }

  getStats(): UnloadedPlaceholderStats {
    return {
      nearCount: this.lastNearCount,
      distantCount: this.lastDistantCount,
      elevation: this.currentElevation,
    };
  }

  dispose() {
    this.group.removeFromParent();
    this.nearMesh.geometry.dispose();
    this.nearMesh.material.dispose();
    this.distantMesh.geometry.dispose();
    this.distantMesh.material.dispose();
    this.exclusionMaskTexture.dispose();
  }
}
