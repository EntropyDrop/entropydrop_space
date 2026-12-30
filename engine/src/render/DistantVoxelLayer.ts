import * as THREE from 'three/webgpu';
import type { TerrainDepthPyramid } from './TerrainDepthPyramid.ts';
import { VoxelFaceArena, unpackVoxelAttributes, type ArenaInputs } from './VoxelFaceArena.ts';
import { StaticTerrainGroup } from './StaticTerrainGroup.ts';
import { SurfaceBatch } from './SurfaceBatch.ts';
import { alignedInstanceAttribute, terrainCoverage, terrainDither, discardWhen } from './NodeMaterials.ts';
import { Fn, If, attribute, clamp, uniform, reference, vec2, vec3, vec4, positionGeometry, varying, float, uint, screenCoordinate, output, texture } from 'three/tsl';
import { voxelEmissionColor, voxelEmissionMask, voxelEmissionTransmission } from './VoxelEmission.ts';
import { applyVoxelMetalNodes } from './VoxelMetal.ts';
import { VOXEL_METAL_POLISH_STEPS, VoxelMaterialIds } from '../voxel/VoxelMaterials.ts';
import { computeBentBoundsSphere, flatViewDistance, getFlatViewWindow, getWorldProjection, hookSceneMaterials,
  projectBentSphereForView, setFlatViewOwner, type WorldProjection } from '../torus/TorusWorld.ts';
import { voxelHandoffMode, voxelHandoffVersions } from './VoxelDrawCulling.ts';
import { VoxelLodPlanner, type PackedVoxelPart, type VoxelLodTile, type VoxelLodUpdate, type VoxelLodView } from './VoxelLodPlanner.ts';
import { createCooperativeVoxelLodPort, createWorkerVoxelLodPort, type VoxelLodPort, type VoxelLodResponse } from './VoxelLodService.ts';
import type { SurfaceZoneSnapshot, VoxelSurfaceMip } from '../voxel/SurfaceZoneSnapshot.ts';
import { DEFAULT_VOXEL_TEXTURE_BAKE, VOXEL_BAKE_SIZE, type VoxelTextureBakeSettings } from './VoxelTextureBake.ts';
import { VoxelTexturePool } from './VoxelTexturePool.ts';

type FaceMesh = THREE.Mesh<THREE.InstancedBufferGeometry, THREE.MeshStandardNodeMaterial>;
// Worker transport uses either 16-byte records or 15-byte attributes plus visibility data.
// Aligned publication attributes use 32 bytes per face.
export const MAX_VOXEL_LOD_FACES = 4 * 1024 * 1024;
export const VOXEL_GPU_BYTES_PER_FACE = 32;
// Keep the historical 48-byte budget so the smaller block index buffers do not
// silently select more faces. Actual settled storage is 16-byte records and
// one 4-byte map word per 16 faces (32 bytes for baked/foreign blocks)
// plus 768 bytes of indices per page. Slack and copies are extra.
export const VOXEL_RESIDENT_BYTES_PER_FACE = 48;
export const voxelFaceBudget = (mib: number) => Math.floor(mib * 1024 * 1024 / VOXEL_RESIDENT_BYTES_PER_FACE);

// The fallback quad never changes. Share only its CPU arrays. Each
// geometry still owns its GPU attributes and can dispose them independently.
const quadPositions = new Float32Array([0,0,0, 1,0,0, 1,1,0, 0,1,0]);
const quadNormals = new Float32Array([0,1,0, 0,1,0, 0,1,0, 0,1,0]);
const quadIndices = new Uint16Array([0,1,2,0,2,3]);
function geometry() {
  const result = new THREE.InstancedBufferGeometry();
  result.setAttribute('position', new THREE.BufferAttribute(quadPositions, 3));
  result.setAttribute('normal', new THREE.BufferAttribute(quadNormals, 3));
  result.setIndex(new THREE.BufferAttribute(quadIndices, 1));
  result.instanceCount = 0;
  return result;
}
const opaqueMaterials = new WeakMap<THREE.DataTexture, THREE.MeshStandardNodeMaterial>();
const voxelMaterials = new WeakMap<THREE.DataTexture, THREE.MeshStandardNodeMaterial>();
const bakedMaterials = new WeakMap<THREE.DataArrayTexture, { opaque: typeof opaqueMaterials; masked: typeof voxelMaterials }>();
export function createVoxelSurfaceMaterial(mask: THREE.DataTexture, coverage: THREE.Vector2, origin: THREE.Vector3,
  optimized: { value: boolean }, solid = false, arena?: ArenaInputs, bakedTexture?: THREE.DataArrayTexture) {
  let cache = solid ? opaqueMaterials : voxelMaterials;
  if (bakedTexture) {
    let caches = bakedMaterials.get(bakedTexture);
    if (!caches) { caches = { opaque: new WeakMap(), masked: new WeakMap() }; bakedMaterials.set(bakedTexture, caches); }
    cache = solid ? caches.opaque : caches.masked;
  }
  const cached = cache.get(mask);
  if (cached && !arena) return cached;
  const result = new THREE.MeshStandardNodeMaterial({ vertexColors: !arena, roughness: .65, metalness: .15 });
  const rawDir = arena?.direction ?? attribute<'float'>('voxelDirection', 'float');
  const dir = bakedTexture ? float(uint(rawDir).bitAnd(7)) : rawDir;
  const corner = arena?.quad ?? positionGeometry.xy;
  const surfaceUv = vec2(dir.mod(2).lessThan(.5).select(corner.x.oneMinus(), corner.x), corner.y);
  const span = arena?.span ?? attribute<'vec2'>('voxelSpan', 'vec2');
  const normal = dir.lessThan(2).select(vec3(1,0,0), dir.lessThan(4).select(vec3(0,1,0), vec3(0,0,1))).mul(dir.mod(2).mul(2).sub(1));
  const zoneOrigin = arena?.origin ?? uniform(new THREE.Vector3()).onObjectUpdate(({object}) => object?.userData.voxelOrigin ?? origin);
  setFlatViewOwner(result, zoneOrigin.add(vec3(256, 0, 256)));
  const flat = Fn(() => {
    const p = surfaceUv.mul(span).mul(.125).toVar();
    return zoneOrigin.add((arena?.offset ?? attribute<'vec3'>('voxelOffset', 'vec3')).mul(.125)).add(
      dir.lessThan(2).select(vec3(0,p.x,p.y), dir.lessThan(4).select(vec3(p.y,0,p.x), vec3(p.x,p.y,0))));
  })().toVar();
  // The arena clamps padded lanes to an in-bounds record. Collapse their
  // triangles without splitting record loads across conditional scopes.
  result.positionNode = arena ? flat.mul(float(arena.valid)) : flat;
  let surfaceColor: any = arena?.color ?? attribute<'vec3'>('color', 'vec3');
  if (bakedTexture) {
    const packed = arena?.bakeDescriptor ?? surfaceColor.mul(255).round();
    const layer: any = arena?.bakeLayer ?? uniform(0).onObjectUpdate(({ object }) => (object as FaceMesh | undefined)?.geometry.userData.voxelBakeLayer ?? 0);
    // Ordinary faces share the same draw, but do no atlas coordinate work.
    // The layer is zero for retained vertex-colored faces, so one vec3 replaces
    // separate UV, direction and layer varyings. Decode descriptors as bytes.
    const bakedCoordinates = varying(Fn(() => {
      const coordinates = vec3(0).toVar();
      If(rawDir.greaterThanEqual(128).and(layer.greaterThan(0)), () => {
        coordinates.assign(vec3(surfaceUv.mul(span).mul(.125 / 8).mul(packed.z).add(packed.xy).div(VOXEL_BAKE_SIZE), layer));
      });
      return coordinates;
    })());
    const sourceColor = surfaceColor;
    surfaceColor = Fn(() => {
      const color = sourceColor.toVar();
      If(bakedCoordinates.z.greaterThan(0), () => {
        color.assign((texture(bakedTexture, bakedCoordinates.xy) as any).depth(bakedCoordinates.z.sub(1)).level(float(0)).rgb);
      });
      return color;
    })();
    result.vertexColors = false;
    const release = () => result.dispose();
    bakedTexture.addEventListener('dispose', release);
    result.addEventListener('dispose', () => bakedTexture.removeEventListener('dispose', release));
  }
  if (arena || bakedTexture) result.colorNode = surfaceColor;
  result.userData.flatNormalNode = normal;
  // A separate pipeline without discard avoids handoff sampling/dithering and
  // lets the GPU reject hidden fragments early. Only proven unowned, settled
  // generations use it; mixed ownership and both sides of a fade stay masked.
  if (!solid) {
    const handoff = terrainCoverage(mask, flat.xz.sub(normal.xz.mul(.01)));
    const unoptimized = reference('value', 'bool', optimized).not();
    const mode = uniform(1).onObjectUpdate(({object}) => object?.userData.voxelHandoffMode?.value ?? 1);
    discardWhen(result, unoptimized.or(mode.greaterThan(.5))
      .and(handoff.g.greaterThan(.5).or(terrainDither().lessThan(handoff.r))));
    const transition = terrainDither(screenCoordinate.xy.add(vec2(37,19)));
    const range = uniform(new THREE.Vector2(0,1)).onObjectUpdate(({object}) => object?.userData.terrainCoverage ?? coverage);
    discardWhen(result, transition.lessThan(range.x).or(transition.greaterThanEqual(range.y)));
  }
  const rawMaterial = arena?.emission ?? varying(float(attribute<'float'>('voxelEmission', 'float')));
  applyVoxelMetalNodes(result, rawMaterial, surfaceColor, .65, .15, false);
  const isMetal = rawMaterial
    .greaterThanEqual(VoxelMaterialIds.METAL_MIN - 0.5)
    .and(rawMaterial.lessThanEqual(VoxelMaterialIds.METAL_MAX + 0.5));
  const metalPolish = clamp(rawMaterial.sub(VoxelMaterialIds.METAL_MIN).div(VOXEL_METAL_POLISH_STEPS), 0, 1);
  const metalOutput = vec4(
    output.rgb,
    voxelEmissionMask.greaterThan(0.5).and(isMetal).select(float(-0.1).sub(metalPolish), output.a),
  );
  const emissionLevel = rawMaterial.greaterThanEqual(101.5).and(rawMaterial.lessThanEqual(201.5))
    .select(rawMaterial.sub(101), rawMaterial.greaterThan(.5).and(rawMaterial.lessThan(1.5)).select(float(50), float(0)));
  const emissionStrength = emissionLevel.div(50).mul(voxelEmissionTransmission);
  result.outputNode = emissionLevel.greaterThan(.5)
    .select(vec4(voxelEmissionColor(surfaceColor, emissionStrength), voxelEmissionMask.mul(emissionStrength).add(1)), metalOutput);
  result.userData.sharedTerrainMaterial = true;
  // Source tiles draw with these only while they fade; keep their programs.
  result.userData.retainProgram = true;
  result.userData.voxelArenaPosition = true;
  result.userData.voxelIntegerCoordinates = true;
  if (!arena) {
    // Baked materials belong to their pool. Keeping them on the long-lived
    // handoff mask would retain every retired texture after a settings change.
    if (!bakedTexture) mask.addEventListener('dispose', () => result.dispose());
    cache.set(mask, result);
  }
  return result;
}

const material = createVoxelSurfaceMaterial;

export const VOXEL_PUBLICATION_BUDGET_MS = 1.25;
export const VOXEL_PUBLICATION_BUDGET_BYTES = 1024 * 1024;
const SOURCE_PART_BYTES = 256 * 1024;
const SOURCE_BUDGET_BYTES = 512 * 1024;
type SourceMips = VoxelSurfaceMip[] | NonNullable<SurfaceZoneSnapshot['voxelBlobMips']>;
function faceBytes(mip: SourceMips[number]) {
  return mip.faces instanceof Uint8Array ? mip.faces.byteLength : mip.faces.size;
}
type VoxelSource = Pick<SurfaceZoneSnapshot, 'zoneX' | 'zoneZ' | 'seed' | 'terrainGeneratorVersion'
  | 'sourceTerrainRevision'> & { voxelMips: SourceMips };
type RenderZone = { snapshot: VoxelSource; brickBounds?: Uint16Array; token: number; readyMask: number; splitMask: number; batches: Map<number, SurfaceBatch> };
type SourceUpload = { zone: RenderZone; level: number; offset: number; started: boolean };
type DrawState = { tight: THREE.Sphere; flatBounds: readonly number[]; looseFlatBounds: readonly number[];
  tileIndex: number; maskVersion: number; transitioning: boolean; inView: boolean; handoffMode: { value: number }; projection: WorldProjection };
export type VoxelLodOptions = { synchronous?: boolean; workerFactory?: () => VoxelLodPort };

/** Resident geometry is independent of camera rotation. Browser selection,
 * indexing and packing run in a worker; only bounded publication touches Three. */
export class DistantVoxelLayer {
  readonly group = new StaticTerrainGroup();
  private readonly submittedState = new WeakMap<FaceMesh, { visible: boolean; material: THREE.Material; version: number; count: number }>();
  private readonly zones = new Map<string, RenderZone>();
  private readonly cullCamera = new THREE.Vector3();
  private readonly cullFrustum = new THREE.Frustum();
  private readonly projectedBounds = new THREE.Sphere();
  private readonly drawStates = new WeakMap<SurfaceBatch, DrawState>();
  private readonly tileBatches: (SurfaceBatch[] | undefined)[] = new Array(128 * 16);
  private readonly cameraBatches = new Set<SurfaceBatch>();
  private readonly transitions = new Set<SurfaceBatch>();
  private readonly cleanup = new Set<SurfaceBatch>();
  private readonly drawOptimizations = { value: true };
  private drawCullingEnabled = true;
  private opaqueFastPath = true;
  private arena: VoxelFaceArena | null = null;
  private arenaDirty = true;
  private membershipDirty = false;
  private torusBackfaceCulling = false;
  private flatBlockCulling = true;
  private maskVersion = -1;
  private maskTiles?: Uint32Array;
  private idleMaintenanceEnabled = true;
  private nextBatchUpdate = Infinity;
  private cullDirty = true;
  private readonly lastSpeedCamera = new THREE.Vector3(NaN, NaN, NaN);
  private lastSpeedTime = 0;
  private smoothedSpeed = 0;
  private fastMotionFrames = 0;
  private publicationThrottleTick = 0;
  private readonly view: VoxelLodView = { camera: [0, 0, 0], focal: 720, area: 16,
    distance: 32768, faceBudget: MAX_VOXEL_LOD_FACES, hasView: false, projection: getWorldProjection() };
  private readonly uploads = new Map<string, SourceUpload>();
  private readonly sharedSources = new Map<SourceMips, { key: string; token: number }>();
  private packet: { id: number; tiles: (VoxelLodUpdate | null)[]; deferred?: boolean } | null = null;
  private readonly synchronous: boolean;
  private readonly planner: VoxelLodPlanner | null;
  private port: VoxelLodPort | null = null;
  private sourceScratch?: Uint8Array<ArrayBuffer>;
  private fallback = false;
  private halted = false;
  private active = true;
  private dirty = false;
  private busy = false;
  private nextToken = 0;
  private requestId = 0;
  private hasWorkerSources = false;
  private readonly options: VoxelLodOptions;
  private readonly mask: THREE.DataTexture;
  private textureSettings: VoxelTextureBakeSettings = { ...DEFAULT_VOXEL_TEXTURE_BAKE };
  private texturePool: VoxelTexturePool | null = null;
  private arenaPageFaces = 1024 * 1024;
  private unifiedBakedArena = false;
  private textureReconfigure = false;
  private readonly synchronousPending = new Map<string, VoxelLodTile>();

  constructor(mask: THREE.DataTexture, options: VoxelLodOptions = {}) {
    this.mask = mask; this.options = options;
    this.synchronous = options.synchronous ?? (typeof window === 'undefined' && !options.workerFactory);
    this.planner = this.synchronous ? new VoxelLodPlanner() : null;
    this.group.name = 'DistantVoxelTerrain';
    this.group.userData.spaceOpaqueTerrain = true;
    this.setCommandCachingEnabled(false);
    // Publications and finished fades change the arena's sources. They do not
    // call for re-culling every batch: publish() culls the new tile itself and
    // transitioning batches are culled each frame.
    this.group.addEventListener('childadded', () => { this.group.needsUpdate = true; this.membershipDirty = true; });
    this.group.addEventListener('childremoved', () => { this.group.needsUpdate = true; this.membershipDirty = true; });
    this.group.userData.voxelLodWorkStats = { backend: this.synchronous ? 'synchronous' : 'starting',
      publications: 0, pendingTiles: 0, queuedSources: 0, workMs: 0, publicationBytes: 0,
      sourceBytes: 0, oversizedTiles: 0, error: '' };
  }

  // Pending sources must not claim far coverage before their meshes exist.
  hasZone(x: number, z: number) { return this.zones.get(`${x},${z}`)?.readyMask === 0xffff; }
  getZoneReadyMask(x: number, z: number): number { return this.zones.get(`${x},${z}`)?.readyMask ?? 0; }
  get hasPendingWork() { return this.active && !this.halted && this.zones.size > 0
    && (this.dirty || this.busy || !!this.packet || this.uploads.size > 0 || !!this.arena?.hasPendingWork || this.textureReconfigure || this.synchronousPending.size > 0); }
  get hasPendingTransitions() { return this.active && this.transitions.size > 0; }
  get preparationError(): string | null {
    return this.halted ? this.group.userData.voxelLodWorkStats.error || 'Distant voxel preparation failed.' : null;
  }

  /** Reference switch for development A/B measurements; residency is unchanged. */
  setDrawOptimizationsEnabled(enabled: boolean, culling = enabled) {
    if (this.drawOptimizations.value === enabled && this.drawCullingEnabled === culling) return;
    this.drawOptimizations.value = enabled; this.drawCullingEnabled = culling; this.cullDirty = true;
    this.refreshMaterials();
    // A reference switch must also restore sources hidden by ownership culling.
    this.arenaDirty = true;
  }
  getDrawOptimizationsEnabled() { return this.drawOptimizations.value; }

  /** Development reference switch; keeps geometry, resolution and LOD unchanged. */
  setOpaqueFastPathEnabled(enabled: boolean) { this.opaqueFastPath = enabled; this.refreshMaterials(); }
  getOpaqueFastPathEnabled() { return this.opaqueFastPath; }
  /** Only enable with a renderer that supports opaque terrain bundle ordering. */
  setCommandCachingEnabled(enabled: boolean) {
    if (this.group.isBundleGroup === enabled) return;
    (this.group as unknown as { isBundleGroup: boolean }).isBundleGroup = enabled;
    this.group.needsUpdate = true;
  }
  getCommandCachingEnabled() { return this.group.isBundleGroup; }
  private bindSourceMaterials(mesh: FaceMesh) {
    const baked = mesh.geometry.userData.voxelBakeLayer ? this.texturePool?.texture : undefined;
    if (mesh.userData.voxelBakeTexture === baked && mesh.userData.opaqueMaterial) return;
    mesh.userData.voxelBakeTexture = baked;
    const coverage = mesh.userData.terrainCoverage, origin = mesh.userData.voxelOrigin;
    mesh.material = material(this.mask, coverage, origin, this.drawOptimizations, false, undefined, baked);
    hookSceneMaterials(mesh); mesh.userData.maskedMaterial = mesh.material;
    mesh.material = material(this.mask, coverage, origin, this.drawOptimizations, true, undefined, baked);
    hookSceneMaterials(mesh); mesh.userData.opaqueMaterial = mesh.material;
  }
  private selectMaterial = (mesh: FaceMesh) => {
    this.bindSourceMaterials(mesh);
    const range = mesh.userData.terrainCoverage;
    mesh.material = this.opaqueFastPath && this.drawOptimizations.value
      && !mesh.userData.voxelTransitioning
      && mesh.userData.voxelHandoffMode.value === 0 && range.x === 0 && range.y === 1
      ? mesh.userData.opaqueMaterial : mesh.userData.maskedMaterial;
    const previous = this.submittedState.get(mesh), count = mesh.geometry.instanceCount;
    if (!previous || previous.visible !== mesh.visible || previous.material !== mesh.material || previous.version !== mesh.material.version || previous.count !== count) {
      this.submittedState.set(mesh, { visible: mesh.visible, material: mesh.material, version: mesh.material.version, count });
      this.group.needsUpdate = true;
    }
  };
  private refreshMaterials() {
    this.arena?.restoreSources();
    for (const mesh of this.group.children) if (!mesh.userData.voxelArena) this.selectMaterial(mesh as FaceMesh);
    this.arena?.sync(); this.arenaDirty = this.membershipDirty = false;
  }

  /** Shared storage with incremental publication and per-draw fade intervals.
   * Also supports development A/B. */
  setMergedBuffersEnabled(enabled: boolean) {
    if (enabled === !!this.arena) return;
    if (!enabled) {
      this.arena?.dispose(); this.arena = null;
      this.group.userData.voxelArenaStats = null;
    } else {
      // Page inputs resolve per object so all pages can share one compiled
      // program. The textures they sample identify the program.
      this.arena = new VoxelFaceArena(this.group, inputs => {
        const baked = inputs.baked ? this.texturePool?.texture : undefined;
        const mesh = new THREE.Mesh(geometry(), material(this.mask, new THREE.Vector2(0, 1),
          new THREE.Vector3(), this.drawOptimizations, true, inputs, baked));
        mesh.frustumCulled = false; mesh.matrixAutoUpdate = false; hookSceneMaterials(mesh);
        this.group.registerFixedLeaf(mesh);
        mesh.userData.opaqueMaterial = mesh.material;
        mesh.material = material(this.mask, new THREE.Vector2(0, 1), new THREE.Vector3(), this.drawOptimizations, false, inputs, baked);
        hookSceneMaterials(mesh); mesh.userData.maskedMaterial = mesh.material;
        mesh.material = mesh.userData.opaqueMaterial;
        mesh.userData.voxelArenaProgram = `${this.mask.id}:${baked?.id ?? 0}`;
        return mesh;
      }, this.arenaPageFaces, this.unifiedBakedArena);
      this.arena.setZoneMapsEnabled(true);
      this.arena.setTorusBackfaceCullingEnabled(this.torusBackfaceCulling);
      this.arena.setFlatBlockCullingEnabled(this.flatBlockCulling);
      // Balanced motion guard + idle tightening: smooth progressive slicing on
      // fast turns/flight without inflating visible faces on stationary views.
      this.arena.setViewReuse(56, 0.22, 0.68);
      this.arena.setTightIdleCullingEnabled(true);
      this.group.userData.voxelArenaStats = this.arena.stats; this.arena.sync();
    }
    this.cullDirty = this.arenaDirty = true;
    this.group.needsUpdate = true;
  }
  getMergedBuffersEnabled() { return !!this.arena; }
  private configureArenaLayout(faces: number, unified: boolean) {
    if (faces === this.arenaPageFaces && unified === this.unifiedBakedArena) return;
    const merged = !!this.arena;
    if (merged) this.setMergedBuffersEnabled(false);
    this.arenaPageFaces = faces; this.unifiedBakedArena = unified;
    if (merged) this.setMergedBuffersEnabled(true);
  }
  /** Shared settings policy: memory saver, large pages, or one texture shader. */
  setTextureBatching(mode: number) {
    if (![0, 1, 2].includes(mode)) throw new Error('Invalid voxel texture batching mode');
    this.configureArenaLayout((mode === 0 ? 256 : 1024) * 1024, mode === 2);
  }
  /** Reference controls for development comparisons. */
  setArenaPageCapacity(faces: number) {
    if (![256 * 1024, 512 * 1024, 1024 * 1024].includes(faces)) throw new Error('Invalid voxel arena page capacity');
    this.configureArenaLayout(faces, this.unifiedBakedArena);
  }
  getArenaPageCapacity() { return this.arenaPageFaces; }
  setUnifiedBakedArena(enabled: boolean) { this.configureArenaLayout(this.arenaPageFaces, enabled); }
  getUnifiedBakedArena() { return this.unifiedBakedArena; }

  setTextureBakeSettings(settings: VoxelTextureBakeSettings) {
    if (Object.keys(DEFAULT_VOXEL_TEXTURE_BAKE).every(key => settings[key as keyof VoxelTextureBakeSettings] === this.textureSettings[key as keyof VoxelTextureBakeSettings])) return;
    const poolChange = settings.textureProxyEnabled !== this.textureSettings.textureProxyEnabled
      || settings.textureProxyBudgetMiB !== this.textureSettings.textureProxyBudgetMiB
      || settings.textureProxyLinear !== this.textureSettings.textureProxyLinear
      || settings.textureProxyEdge !== this.textureSettings.textureProxyEdge
      || settings.textureProxyDensity !== this.textureSettings.textureProxyDensity
      || settings.textureProxyLodBias !== this.textureSettings.textureProxyLodBias
      || settings.textureProxyDistance !== this.textureSettings.textureProxyDistance;
    this.textureSettings = { ...settings };
    this.view.bakeRevision = (this.view.bakeRevision ?? 0) + 1;
    this.textureReconfigure ||= poolChange;
    this.view.bake = { ...settings, textureProxyEnabled: settings.textureProxyEnabled && !this.textureReconfigure };
    this.dirty = true;
    this.updateTexturePool();
  }
  private updateTexturePool() {
    if (!this.textureReconfigure || (this.texturePool?.stats.used ?? 0) > 0) return;
    const merged = !!this.arena;
    if (merged) this.setMergedBuffersEnabled(false);
    this.texturePool?.dispose();
    this.texturePool = this.textureSettings.textureProxyEnabled
      ? new VoxelTexturePool(this.textureSettings.textureProxyBudgetMiB, this.textureSettings.textureProxyLinear) : null;
    this.group.userData.voxelTextureStats = this.texturePool?.stats ?? null;
    for (const zone of this.zones.values()) for (const batch of zone.batches.values()) batch.forEachMesh(mesh => this.selectMaterial(mesh));
    if (merged) this.setMergedBuffersEnabled(true);
    this.textureReconfigure = false;
    this.view.bake = { ...this.textureSettings }; this.view.bakeRevision = (this.view.bakeRevision ?? 0) + 1;
    this.dirty = this.cullDirty = true;
  }

  /** Development A/B control for scheduled settled-batch maintenance. */
  setIdleMaintenanceEnabled(enabled: boolean) {
    if (enabled === this.idleMaintenanceEnabled) return;
    this.idleMaintenanceEnabled = enabled; this.nextBatchUpdate = 0; this.arenaDirty = true;
  }
  getIdleMaintenanceEnabled() { return this.idleMaintenanceEnabled; }

  /** Benchmark only. Restore adaptive selection with undefined. */
  setFixedCellSizeForBenchmark(size: number | undefined) {
    if (size !== undefined && ![1, 2, 4, 8, 16, 32, 64].includes(size)) throw Error('Invalid fixed LOD size.');
    if (this.view.fixedCellSize === size) return;
    this.view.fixedCellSize = size; this.dirty = true;
  }
  getFixedCellSizeForBenchmark() { return this.view.fixedCellSize; }

  setOcclusion(pyramid: TerrainDepthPyramid | null) { this.arena?.setOcclusion(pyramid); }

  setScreenErrorEnabled(enabled: boolean) {
    if (!!this.view.screenError === enabled) return;
    this.view.screenError = enabled;
    this.dirty = true;
  }
  getScreenErrorEnabled() { return !!this.view.screenError; }

  setTorusBackfaceCullingEnabled(enabled: boolean) {
    if (this.torusBackfaceCulling === enabled) return;
    this.torusBackfaceCulling = enabled;
    this.arena?.setTorusBackfaceCullingEnabled(enabled);
    this.cullDirty = this.arenaDirty = true;
    this.group.needsUpdate = true;
  }
  getTorusBackfaceCullingEnabled() { return this.torusBackfaceCulling; }

  setCompactMapsEnabled(enabled: boolean) {
    if (enabled && this.texturePool) throw new Error('Compact experimental maps do not carry baked texture layers.');
    this.arena?.setCompactMapsEnabled(enabled); this.arenaDirty = true;
  }
  getCompactMapsEnabled() { return this.arena?.getCompactMapsEnabled() ?? false; }
  setBlockInstancingEnabled(enabled: boolean, faces = 32) {
    this.arena?.setBlockInstancingEnabled(enabled, faces); this.arenaDirty = true;
  }
  getBlockInstancingEnabled() { return this.arena?.getBlockInstancingEnabled() ?? false; }
  getInstanceFaces() { return this.arena?.getInstanceFaces() ?? 32; }

  /** Reference control; production flat projection does not need a bending exemption. */
  setFlatBlockCullingEnabled(enabled: boolean) {
    if (this.flatBlockCulling === enabled) return;
    this.flatBlockCulling = enabled;
    this.arena?.setFlatBlockCullingEnabled(enabled);
    this.cullDirty = this.arenaDirty = true;
    this.group.needsUpdate = true;
  }

  setTurnOptimizationsEnabled(cached: boolean) {
    this.arena?.setViewOptimizationsEnabled(cached);
    this.arenaDirty = true;
  }

  /** Development reference paths retain identical geometry and visibility. */
  setMaintenanceOptimizationsEnabled(matrix: boolean, arena = matrix) {
    this.group.matrixCachingEnabled = matrix;
    if (this.arena) this.arena.incrementalMaintenance = arena;
    this.arenaDirty = true;
  }

  private make = (coverage: THREE.Vector2, origin: THREE.Vector3, mode: { value: number }): FaceMesh => {
    const mesh = new THREE.Mesh(geometry(), material(this.mask, coverage, origin, this.drawOptimizations, false));
    // A pooled slot can replace GPU attribute buffers without changing its face count.
    mesh.geometry.addEventListener('dispose', () => { if (mesh.parent === this.group) this.group.needsUpdate = true; });
    Object.assign(mesh.userData, { voxelOrigin: origin, voxelHandoffMode: mode, voxelArenaCompatible: true });
    mesh.frustumCulled = false; mesh.matrixAutoUpdate = false; hookSceneMaterials(mesh);
    this.group.registerFixedLeaf(mesh);
    mesh.userData.maskedMaterial = mesh.material;
    mesh.material = material(this.mask, coverage, origin, this.drawOptimizations, true); hookSceneMaterials(mesh);
    mesh.userData.opaqueMaterial = mesh.material; mesh.material = mesh.userData.maskedMaterial;
    return mesh;
  };

  /** Warm shared-storage terrain and the fallback for oversized tiles.
   * Returns the function that removes the warm-up draws again. */
  beginProgramWarmup(): () => void {
    const meshes: FaceMesh[] = [];
    const endArenaWarmup = this.arena?.beginProgramWarmup(!!this.texturePool);
    for (const solid of [true, false]) for (const bakeLayer of this.texturePool ? [0, 1] : [0]) {
      const coverage = new THREE.Vector2(0, 1);
      const mesh = this.make(coverage, new THREE.Vector3(), { value: solid ? 0 : 1 });
      for (const [name, array, size, normalized] of [
        ['voxelOffset', new Uint16Array(3), 3, false], ['voxelSpan', new Uint16Array(2), 2, false],
        ['voxelDirection', new Uint8Array(1), 1, false], ['voxelEmission', new Uint8Array(1), 1, false],
        ['color', new Uint8Array(3), 3, true],
      ] as const) mesh.geometry.setAttribute(name, alignedInstanceAttribute(array, size, normalized));
      // A zero span collapses the face: it reaches the pipeline, never a pixel.
      mesh.geometry.instanceCount = 1;
      mesh.geometry.userData = { voxelBakeLayer: bakeLayer };
      Object.assign(mesh.userData, { terrainCoverage: coverage, voxelArenaCompatible: false });
      mesh.name = 'DistantVoxelWarmup';
      this.bindSourceMaterials(mesh);
      mesh.material = solid ? mesh.userData.opaqueMaterial : mesh.userData.maskedMaterial;
      this.group.add(mesh); meshes.push(mesh);
    }
    return () => {
      endArenaWarmup?.();
      for (const mesh of meshes) { this.group.remove(mesh); mesh.geometry.dispose(); }
      meshes.length = 0;
    };
  }

  install(snapshot: SurfaceZoneSnapshot, brickBounds = snapshot.voxelSummary?.bounds) {
    const key = `${snapshot.zoneX},${snapshot.zoneZ}`, previous = this.zones.get(key);
    if (previous && snapshot.sourceTerrainRevision < previous.snapshot.sourceTerrainRevision) return;
    const voxelMips = snapshot.voxelMips ?? snapshot.voxelBlobMips;
    if (!voxelMips || (this.planner && !snapshot.voxelMips)) throw Error('Invalid synchronous voxel source');
    const old = previous?.snapshot, oldBounds = previous?.brickBounds;
    if (old && old.sourceTerrainRevision === snapshot.sourceTerrainRevision && old.seed === snapshot.seed
      && old.terrainGeneratorVersion === snapshot.terrainGeneratorVersion
      && old.voxelMips.length === voxelMips.length
      && old.voxelMips.every((mip, i) => mip.cellSize === voxelMips[i].cellSize
        && mip.faces === voxelMips[i].faces)
      && (oldBounds === brickBounds || (oldBounds && brickBounds && oldBounds.length === brickBounds.length
        && oldBounds.every((value, i) => value === brickBounds[i])))) return;
    // Retain the immutable face levels and compact bounds. Release decoded
    // height/colour arrays and any authored chunk snapshots.
    const { zoneX, zoneZ, seed, terrainGeneratorVersion, sourceTerrainRevision } = snapshot;
    const zone: RenderZone = { snapshot: { zoneX, zoneZ, seed, terrainGeneratorVersion, sourceTerrainRevision, voxelMips },
      brickBounds, token: ++this.nextToken,
      readyMask: previous?.readyMask ?? 0, splitMask: previous?.splitMask ?? 0, batches: previous?.batches ?? new Map() };
    if (old && this.sharedSources.get(old.voxelMips!)?.key === key) this.sharedSources.delete(old.voxelMips!);
    this.zones.set(key, zone); this.dirty = this.cullDirty = true;
    if (this.planner) {
      for (const _ of this.planner.install({ key, x: snapshot.zoneX, z: snapshot.zoneZ,
        token: zone.token, mips: snapshot.voxelMips!, brickBounds })) { /* Explicit headless reference path. */ }
      this.buildSynchronously();
    } else {
      this.uploads.set(key, { zone, level: 0, offset: 0, started: false });
      this.ensurePort();
    }
  }

  private buildSynchronously() {
    const build = this.planner!.build(this.view);
    while (true) {
      const result = build.next();
      if (result.done === true) { this.group.userData.voxelLodStats = result.value; break; }
      if (result.value) {
        const tile = result.value, key = `${tile.key}/${tile.tile}`;
        if (this.publish(tile, true)) this.synchronousPending.delete(key);
        else this.synchronousPending.set(key, tile);
      }
    }
    this.dirty = false;
  }

  private ensurePort() {
    if (this.port || !this.active || this.halted || this.synchronous) return;
    try {
      this.port = this.fallback ? createCooperativeVoxelLodPort()
        : this.options.workerFactory ? this.options.workerFactory()
        : createWorkerVoxelLodPort(new Worker(new URL('./VoxelLodWorker.ts', import.meta.url), { type: 'module', name: 'voxel-lod' }));
    } catch (error) { this.fallback = true; this.port = createCooperativeVoxelLodPort(); }
    const port = this.port;
    this.group.userData.voxelLodWorkStats.backend = this.fallback ? 'cooperative' : 'worker';
    port.onmessage = event => { if (this.port === port) this.receive(event.data); };
    port.onerror = event => { if (this.port === port) this.fail(event.message); };
  }

  private fail(message: string) {
    this.group.userData.voxelLodWorkStats.error = message;
    this.stopPort();
    if (this.fallback) {
      this.halted = true;
      console.error('Distant voxel preparation failed; keeping the last published terrain.', message);
      return;
    }
    console.warn('Distant voxel worker unavailable; using cooperative preparation.', message);
    this.fallback = true; this.requeueSources(); this.ensurePort();
  }

  private receive(response: VoxelLodResponse) {
    if (response.type === 'error') { this.fail(response.message); return; }
    if (response.id !== this.requestId) return;
    if (response.type === 'tiles') this.packet = { id: response.id, tiles: response.tiles };
    else {
      this.busy = false;
      this.group.userData.voxelLodStats = response.stats;
    }
  }

  private publish(tile: VoxelLodUpdate, synchronous = false) {
    // An outstanding worker packet can finish after a switch. Keep the existing
    // geometry until a packet for the current projection replaces its metadata.
    if ((tile.projection ?? 'torus') !== getWorldProjection()) return true;
    if ((tile.bakeRevision ?? 0) !== (this.view.bakeRevision ?? 0)) return true;
    const zone = this.zones.get(tile.key);
    if (!zone || zone.token !== tile.token) return true; // Obsolete source, removal or remove/reinstall.
    const bit = 1 << tile.tile;
    const split = 'parts' in tile && tile.split;
    const changeLayout = split !== !!(zone.splitMask & bit);
    const now = performance.now();
    const parts = 'parts' in tile ? tile.parts : [tile];
    // Publication is atomic per 128 m tile. A stalled column may not advance
    // its siblings or release the worker's packet before it can be replaced.
    if (!synchronous) {
      for (const part of parts) {
        const column = 'column' in part ? part.column : 0;
        if (zone.batches.get(tile.tile + 16 * column)?.transitioning) return false;
      }
      if (changeLayout) {
        for (let c = 1; c < 4; c++) if (zone.batches.get(tile.tile + c * 16)?.transitioning) return false;
      }
    }
    const fadeLayout = changeLayout && !!(zone.readyMask & bit);
    for (const part of parts) {
      const slot = tile.tile + 16 * ('column' in part ? part.column : 0);
      if (!this.publishPart(zone, tile, part, slot, synchronous, now, fadeLayout)) return false;
    }
    if (changeLayout && !split) {
      // Column zero now draws the complete tile. Retire the other three
      // generations with the same dither clock as the new whole tile.
      for (let c = 1; c < 4; c++) {
        const batch = zone.batches.get(tile.tile + c * 16);
        if (!batch?.top.geometry.instanceCount) continue;
        batch.submitPrepared({}, 0, this.view.hasView && this.fastMotionFrames < 3, now);
        this.cullBatch(batch, true);
      }
    }
    zone.splitMask = split ? zone.splitMask | bit : zone.splitMask & ~bit;
    zone.readyMask |= bit;
    this.group.userData.voxelLodWorkStats.publications++;
    return true;
  }

  private publishPart(zone: RenderZone, update: VoxelLodUpdate, tile: PackedVoxelPart | VoxelLodTile,
    slot: number, synchronous: boolean, now: number, fadeLayout: boolean) {
    let batch = zone.batches.get(slot);
    const proxy = 'baked' in tile ? tile.baked : undefined;
    if (batch?.transitioning && (!synchronous || proxy || batch.top.geometry.userData.voxelBakeLayer)) return false;
    const lease = proxy && !this.textureReconfigure ? this.texturePool?.acquire(proxy.pixels, proxy.atlasSize) : null;
    if (lease && 'offset' in tile) {
      const baked = proxy!;
      // A retry must retain local descriptors; never mutate the worker packet.
      const color = lease.x || lease.y ? baked.color.slice() : baked.color;
      if (color !== baked.color) for (let i = 0; i < baked.count; i++) if (baked.direction[i] & 128) {
        color[i * 3] += lease.x; color[i * 3 + 1] += lease.y;
      }
      tile = { ...tile, ...baked, color, arenaRecords: undefined };
    }
    if (tile.count || batch) {
      const bounds = new THREE.Sphere(new THREE.Vector3(...tile.bounds.slice(0, 3)), tile.bounds[3]);
      if (!batch) {
        const origin = new THREE.Vector3(zone.snapshot.zoneX * 512, 0, zone.snapshot.zoneZ * 512), mode = { value: 1 };
        const x = origin.x + (update.tile >> 2) * 128, z = origin.z + (update.tile & 3) * 128;
        const tileIndex = (((zone.snapshot.zoneX * 4 + (update.tile >> 2)) % 128 + 128) % 128) * 16
          + ((zone.snapshot.zoneZ * 4 + (update.tile & 3)) % 16 + 16) % 16;
        // The full tile covers BOTH generations during a geometry transition.
        const loose = computeBentBoundsSphere({ minX: x, maxX: x + 128, minY: 0, maxY: 256, minZ: z, maxZ: z + 128 });
        batch = new SurfaceBatch(this.group, `voxel:${update.key}:${slot}`, loose,
          (_side, coverage) => {
            const mesh = this.make(coverage, origin, mode);
            mesh.userData.voxelTile = tileIndex;
            return mesh;
          }, 200, 'voxel');
        this.drawStates.set(batch, { tight: bounds, flatBounds: tile.flatBounds,
          looseFlatBounds: [x, x + 128, z, z + 128], tileIndex, maskVersion: -1,
          transitioning: false, inView: true, handoffMode: mode, projection: update.projection ?? 'torus' });
        (this.tileBatches[tileIndex] ??= []).push(batch);
        zone.batches.set(slot, batch);
      }
      const fade = this.view.hasView && this.fastMotionFrames < 3
        && (fadeLayout || batch.top.geometry.instanceCount > 0);
      const directArena = !synchronous && !!this.arena && !!tile.arenaRecords
        && tile.count > 0 && tile.count <= 256 * 1024;
      let attributes: Record<string, THREE.InstancedBufferAttribute> = {};
      if (!directArena && 'column' in tile) {
        attributes = unpackVoxelAttributes(tile.arenaRecords, tile.count);
      } else if (!directArena && 'offset' in tile) {
        for (const [name, array, size, normalized] of [
          ['voxelOffset', tile.offset, 3, false], ['voxelSpan', tile.span, 2, false],
          ['voxelDirection', tile.direction, 1, false], ['voxelEmission', tile.emission, 1, false],
          ['color', tile.color, 3, true],
        ] as const) attributes[name] = alignedInstanceAttribute(array, size, normalized);
      }
      const metadata: Record<string, unknown> = { voxelVisibility: tile.visibility, voxelProjection: update.projection ?? 'torus',
        voxelBakeLayer: lease?.layer ?? 0, releaseResources: lease?.release,
        ...('tree' in tile ? { voxelTree: tile.tree } : {}),
        ...(tile.arenaRecords ? { voxelArenaRecords: tile.arenaRecords } : {}) };
      if (synchronous && !lease && !batch.top.geometry.userData.voxelBakeLayer) {
        const source = new THREE.Mesh(geometry(), new THREE.MeshStandardNodeMaterial());
        for (const [name, attribute] of Object.entries(attributes)) source.geometry.setAttribute(name, attribute);
        source.geometry.instanceCount = tile.count;
        source.geometry.userData = metadata;
        batch.submit(source, 0, tile.count, source, 0, 0, this.view.hasView);
        source.geometry.dispose(); source.material.dispose();
      } else if (!batch.submitPrepared(attributes, tile.count, fade, now, metadata, fadeLayout)) { lease?.release(); return false; }
      const state = this.drawStates.get(batch)!;
      state.tight.copy(bounds); state.flatBounds = tile.flatBounds; state.maskVersion = -1;
      state.projection = update.projection ?? 'torus';
      // Publication happens after the normal culling pass; cull new meshes now.
      this.cullBatch(batch, true);
    }
    return true;
  }

  private cullBatch(batch: SurfaceBatch, changed: boolean, frustum = this.cullFrustum) {
    const state = this.drawStates.get(batch)!;
    const transitionChanged = state.transitioning !== batch.transitioning;
    if (transitionChanged) this.arena?.invalidateDraws();
    state.transitioning = batch.transitioning;
    if (batch.transitioning) this.transitions.add(batch);
    else {
      this.transitions.delete(batch);
      if (batch.nextUpdateTime < Infinity) {
        this.cleanup.add(batch);
        this.nextBatchUpdate = Math.min(this.nextBatchUpdate, batch.nextUpdateTime);
      }
    }
    const compatible = state.projection === getWorldProjection();
    // Packed generations have their own conservative bounds during a fade.
    // Only ordinary meshes and projection fallbacks need per-camera updates.
    const blockVisibility = compatible && !!this.arena && !!batch.top.geometry.userData.voxelVisibility;
    if (blockVisibility || !(batch.top.geometry.instanceCount || batch.transitioning)) this.cameraBatches.delete(batch);
    else this.cameraBatches.add(batch);
    if (!blockVisibility && (changed || transitionChanged)) {
      const bounds = compatible && this.drawCullingEnabled && !batch.transitioning ? state.tight : batch.bounds;
      // Tightening must still cover the camera-local flattening deformation.
      projectBentSphereForView(bounds, this.projectedBounds);
      state.inView = frustum.intersectsSphere(this.projectedBounds)
        && flatViewDistance(this.cullCamera, bounds.center) - bounds.radius <= this.view.distance;
    }
    // Ownership is resident state, independent of camera direction. Classify
    // hidden tiles too so the entry gate can finish their arena migration;
    // turning must not retire attributes or create new storage pages/shaders.
    const globalMaskVersion = this.mask.userData.voxelVisibilityVersion ?? this.mask.version;
    const tileVersions = voxelHandoffVersions(this.mask, globalMaskVersion);
    const maskVersion = tileVersions ? tileVersions[state.tileIndex] : globalMaskVersion;
    if (state.maskVersion !== maskVersion || transitionChanged) {
      // The owned DataTexture always retains the CPU mask allocated at construction.
      state.handoffMode.value = voxelHandoffMode(this.mask.image.data!,
        batch.transitioning ? state.looseFlatBounds : state.flatBounds);
      state.maskVersion = maskVersion;
    }
    // Immutable shared-storage blocks already carry guarded visibility bounds.
    // Keeping their source list stable avoids rebuilding the arena and native
    // command bundles whenever an unrelated 128 m tile touches the frustum.
    batch.setVisible((blockVisibility || state.inView) && (!this.drawCullingEnabled || state.handoffMode.value !== 2));
    batch.forEachActiveMesh(mesh => {
      mesh.userData.voxelTransitioning = batch.transitioning;
      this.selectMaterial(mesh);
    });
  }

  /** Soft CPU and byte budgets. One oversized tile is indivisible so it gets a
   * frame alone rather than starving. Counters expose that exception explicitly. */
  private processPending(deferPacket: boolean) {
    if (this.synchronous || !this.active || this.halted || !this.zones.size) return;
    if (this.idleMaintenanceEnabled && !this.packet && !this.uploads.size
      && (this.busy || !this.dirty || !this.hasWorkerSources)) {
      Object.assign(this.group.userData.voxelLodWorkStats, { workMs: 0, publicationBytes: 0, sourceBytes: 0, queuedSources: 0, pendingTiles: 0 });
      return;
    }
    this.ensurePort();
    const port = this.port!;
    const start = performance.now(), deadline = start + VOXEL_PUBLICATION_BUDGET_MS;
    let publicationBytes = 0, sourceBytes = 0;
    const fastBurst = this.fastMotionFrames >= 3 && this.smoothedSpeed > 45;
    const throttlePacket = fastBurst && !!this.packet && this.uploads.size === 0 && (++this.publicationThrottleTick % 3) !== 0;
    const byteBudget = fastBurst ? VOXEL_PUBLICATION_BUDGET_BYTES * 3 : VOXEL_PUBLICATION_BUDGET_BYTES;
    if (this.packet && !throttlePacket && !deferPacket) {
      for (let i = 0; i < this.packet.tiles.length && performance.now() < deadline; i++) {
        const tile = this.packet.tiles[i];
        if (!tile) continue;
        const current = this.zones.get(tile.key);
        if (!current || current.token !== tile.token) { this.packet.tiles[i] = null; continue; }
        const bytes = tile.count * VOXEL_GPU_BYTES_PER_FACE + ('baked' in tile ? tile.baked?.pixels.byteLength ?? 0 : 0);
        if (publicationBytes && publicationBytes + bytes > byteBudget) break;
        if (!this.publish(tile)) continue;
        this.packet.tiles[i] = null; publicationBytes += bytes;
        if (bytes > VOXEL_PUBLICATION_BUDGET_BYTES) this.group.userData.voxelLodWorkStats.oversizedTiles++;
        if (publicationBytes >= byteBudget) break;
      }
      if (this.packet.tiles.every(tile => !tile)) {
        const id = this.packet.id; this.packet = null; port.postMessage({ type: 'ack', id });
      }
    }
    // Keep both backing storage and the synchronous copy bounded. Posting a
    // subarray would also clone the rest of its (possibly multi-MiB) buffer.
    while (this.uploads.size && performance.now() < deadline
      && sourceBytes < SOURCE_BUDGET_BYTES && sourceBytes + publicationBytes < VOXEL_PUBLICATION_BUDGET_BYTES) {
      const [key, upload] = this.uploads.entries().next().value!;
      const { snapshot, token } = upload.zone, mips = snapshot.voxelMips!;
      if (!upload.started) {
        // Aliases share immutable face grids, but height extrema belong to
        // each individual snapshot even when the coarse faces are identical.
        const { brickBounds } = upload.zone;
        const bytes = brickBounds?.byteLength ?? 0;
        if (sourceBytes + publicationBytes + bytes > VOXEL_PUBLICATION_BUDGET_BYTES
          || (sourceBytes > 0 && sourceBytes + bytes > SOURCE_BUDGET_BYTES)) break;
        sourceBytes += bytes;
        const shared = this.sharedSources.get(mips);
        if (shared) {
          port.postMessage({ type: 'link', key, x: snapshot.zoneX, z: snapshot.zoneZ, token, brickBounds,
            sourceKey: shared.key, sourceToken: shared.token });
          this.sharedSources.set(mips, { key, token }); this.uploads.delete(key);
          this.hasWorkerSources = true; this.dirty = true; continue;
        }
        port.postMessage({ type: 'begin', key, x: snapshot.zoneX, z: snapshot.zoneZ, token, brickBounds,
          levels: mips.map(mip => ({ cellSize: mip.cellSize, length: faceBytes(mip) })) });
        upload.started = true;
        if (sourceBytes >= SOURCE_BUDGET_BYTES || sourceBytes + publicationBytes === VOXEL_PUBLICATION_BUDGET_BYTES) break;
      }
      if (upload.level >= mips.length) {
        port.postMessage({ type: 'end', key, token }); this.uploads.delete(key);
        this.sharedSources.set(mips, { key, token });
        this.hasWorkerSources = true; this.dirty = true; continue;
      }
      const mip = mips[upload.level], length = faceBytes(mip);
      const count = Math.min(SOURCE_PART_BYTES, length - upload.offset, SOURCE_BUDGET_BYTES - sourceBytes,
        VOXEL_PUBLICATION_BUDGET_BYTES - sourceBytes - publicationBytes);
      const offset = upload.offset;
      if (!(mip.faces instanceof Uint8Array)) {
        // Deliver the same bounded byte ranges without materializing an
        // ArrayBuffer on the render thread. Keep the original for retries.
        const bytes = count === length ? mip.faces : mip.faces.slice(offset, offset + count);
        if (count) port.postMessage({ type: 'blobPart', key, token, level: upload.level, offset, bytes });
      } else if (port.copiesSourceParts && count === SOURCE_PART_BYTES) {
        const bytes = this.sourceScratch ??= new Uint8Array(SOURCE_PART_BYTES);
        bytes.set(mip.faces.subarray(offset, offset + count));
        port.postMessage({ type: 'part', key, token, level: upload.level, offset, bytes });
      } else if (port.copiesSourceParts && count === mip.faces.buffer.byteLength && mip.faces.buffer instanceof ArrayBuffer) {
        port.postMessage({ type: 'part', key, token, level: upload.level, offset, bytes: mip.faces });
      } else {
        const bytes = mip.faces.slice(offset, offset + count);
        port.postMessage({ type: 'part', key, token, level: upload.level, offset, bytes }, [bytes.buffer]);
      }
      // A real worker detaches bytes during postMessage; retain the pre-transfer count.
      sourceBytes += count; upload.offset += count;
      if (upload.offset === length) { upload.level++; upload.offset = 0; }
    }
    if (!this.busy && this.hasWorkerSources && this.dirty) {
      this.busy = true; this.dirty = false;
      port.postMessage({ type: 'build', id: ++this.requestId, arena: !!this.arena, view: { ...this.view, camera: [...this.view.camera] } });
    }
    Object.assign(this.group.userData.voxelLodWorkStats, { workMs: performance.now() - start,
      publicationBytes, sourceBytes, queuedSources: this.uploads.size,
      pendingTiles: this.packet?.tiles.filter(Boolean).length ?? 0 });
  }

  updateView(frustum: THREE.Frustum, camera: THREE.Vector3, focal: number, area: number, distance: number,
    faceBudget = MAX_VOXEL_LOD_FACES, farDetail = false, switchingNearDraws = false) {
    this.updateTexturePool();
    const projection = getWorldProjection();
    const window = getFlatViewWindow();
    if (this.view.flatWindow !== window) {
      this.view.flatWindow = window;
      this.dirty = this.cullDirty = this.arenaDirty = true;
    }
    if (this.view.projection !== projection) {
      this.view.projection = projection;
      this.dirty = this.cullDirty = this.arenaDirty = true;
      // Reuse geometry immediately, with conservative bounds while fresh
      // projection-specific face cones are prepared asynchronously.
      for (const zone of this.zones.values()) for (const batch of zone.batches.values()) {
        const [minX, maxX, minZ, maxZ] = this.drawStates.get(batch)!.looseFlatBounds;
        computeBentBoundsSphere({ minX, maxX, minY: 0, maxY: 256, minZ, maxZ }, batch.bounds);
      }
    }
    const cullChanged = this.cullDirty || !this.cullCamera.equals(camera) || distance !== this.view.distance
      || frustum.planes.some((plane, i) => !plane.equals(this.cullFrustum.planes[i]));
    if (cullChanged) { this.cullCamera.copy(camera); this.cullFrustum.copy(frustum); this.cullDirty = false; }
    const now = performance.now();
    if (Number.isFinite(this.lastSpeedCamera.x)) {
      const dt = (now - this.lastSpeedTime) * 0.001;
      if (dt >= 0.002 && dt <= 0.25) {
        const speed = this.lastSpeedCamera.distanceTo(camera) / dt;
        // Ignore single-frame teleports so instant relocations still refine immediately.
        if (speed <= 500) {
          this.smoothedSpeed = this.smoothedSpeed * 0.8 + speed * 0.2;
          this.fastMotionFrames = this.smoothedSpeed > 18 ? Math.min(10, this.fastMotionFrames + 1) : 0;
        } else {
          this.smoothedSpeed = 0;
          this.fastMotionFrames = 0;
        }
      } else if (dt > 0.25) {
        this.smoothedSpeed = 0;
        this.fastMotionFrames = 0;
      }
    }
    this.lastSpeedCamera.copy(camera);
    this.lastSpeedTime = now;
    const lodStep = this.fastMotionFrames >= 3 ? Math.min(64, Math.max(16, this.smoothedSpeed * 0.85)) : 8;
    const changed = !this.view.hasView || Math.hypot(camera.x - this.view.camera[0], camera.y - this.view.camera[1],
      camera.z - this.view.camera[2]) >= lodStep || Math.abs(focal / this.view.focal - 1) > .05
      || area !== this.view.area || distance !== this.view.distance || faceBudget !== this.view.faceBudget
      || farDetail !== !!this.view.farDetail;
    if (changed) {
      Object.assign(this.view, { camera: camera.toArray(), focal, area, distance, faceBudget, farDetail, hasView: true });
      this.dirty = true;
    }
    if (this.planner && this.dirty) this.buildSynchronously();
    const batchNow = this.planner ? performance.now() : now;
    const visibilityChanged = this.arena?.setView(camera, frustum, this.mask, this.drawCullingEnabled);
    const maskVersion = this.mask.userData.voxelVisibilityVersion ?? this.mask.version;
    const versions = voxelHandoffVersions(this.mask, maskVersion);
    const maskReset = this.maskTiles !== versions || maskVersion < this.maskVersion;
    const maskChanged = maskReset || this.maskVersion !== maskVersion;
    if (maskReset) for (const zone of this.zones.values()) for (const batch of zone.batches.values())
      this.drawStates.get(batch)!.maskVersion = -1;
    const fullScan = !this.idleMaintenanceEnabled || this.arenaDirty;
    // Avoid publishing a new far generation on top of a near strip switch.
    // Allow at most one deferral per packet. Keep cold loads, uploads and
    // the existing high-speed schedule moving independently.
    const deferPacket = switchingNearDraws && !!this.packet && !this.packet.deferred
      && !this.uploads.size && this.smoothedSpeed <= 45 && this.group.userData.voxelLodWorkStats.publications > 0;
    if (deferPacket) this.packet!.deferred = true;
    let visitBatches = fullScan || maskChanged || (cullChanged && this.cameraBatches.size > 0)
      || this.membershipDirty || !!this.arena?.hasPendingWork || (!!this.packet && !deferPacket) || this.synchronousPending.size > 0;
    if (visitBatches) this.arena?.restoreSources();

    // A fade updates a live draw uniform. Only changing generations, retiring
    // the old one or changing ownership requires revisiting the draw list.
    if (fullScan) {
      this.nextBatchUpdate = Infinity;
      this.cleanup.clear();
      for (const zone of this.zones.values()) for (const batch of zone.batches.values()) {
        batch.advance(batchNow);
        this.cullBatch(batch, true, frustum);
      }
    } else {
      for (const batch of this.transitions) {
        const top = batch.top;
        batch.advance(batchNow);
        if (batch.transitioning && top === batch.top) continue;
        if (!visitBatches) this.arena?.restoreSources();
        visitBatches = true;
        this.cullBatch(batch, true, frustum);
      }
      if (batchNow >= this.nextBatchUpdate) {
        this.nextBatchUpdate = Infinity;
        for (const batch of this.cleanup) {
          if (!batch.transitioning) batch.advance(batchNow);
          if (batch.transitioning || batch.nextUpdateTime === Infinity) this.cleanup.delete(batch);
          else this.nextBatchUpdate = Math.min(this.nextBatchUpdate, batch.nextUpdateTime);
        }
      }
      if (cullChanged) for (const batch of this.cameraBatches) this.cullBatch(batch, true, frustum);
      if (maskChanged) {
        // TerrainHandoff stamps the changed tile and any border neighbors.
        // Retain a full pass for custom masks and reset/wrapped epochs.
        if (versions && !maskReset && this.maskVersion >= 0) {
          for (let i = 0; i < versions.length; i++) if (versions[i] > this.maskVersion) {
            const batches = this.tileBatches[i];
            if (batches) for (const batch of batches) this.cullBatch(batch, false, frustum);
          }
        } else {
          for (const zone of this.zones.values()) for (const batch of zone.batches.values()) this.cullBatch(batch, false, frustum);
        }
      }
    }
    this.maskVersion = maskVersion; this.maskTiles = versions;
    // Slot disposal is independent of the fade clock. Coalesce nearby
    // cleanup deadlines without advancing any generation before its time.
    this.nextBatchUpdate = Math.ceil(this.nextBatchUpdate / 125) * 125;
    try { this.processPending(deferPacket); }
    catch (error) { this.fail(String(error)); }
    for (const [key, tile] of this.synchronousPending) if (this.publish(tile, true)) this.synchronousPending.delete(key);
    if (visibilityChanged || visitBatches || this.arenaDirty || this.membershipDirty) {
      // Fade progress, mask edits and publication packets alone change no
      // arena membership: the arena revalidates its resident entries itself,
      // and child add/remove (new generations, finished fades) is flagged above.
      const visibilityOnly = !this.arenaDirty && !this.membershipDirty;
      const residentsClean = !this.arenaDirty && this.cameraBatches.size === 0 && this.idleMaintenanceEnabled;
      const fastFlight = this.fastMotionFrames >= 3;
      this.arena?.sync(
        fastFlight ? 2.5 : undefined,
        fastFlight ? 131072 : undefined,
        visibilityOnly,
        residentsClean,
        // Even in a sprint, let the remaining camera guard set the limit.
        undefined,
        residentsClean && visibilityOnly && !visitBatches,
      );
      this.arenaDirty = this.membershipDirty = false;
    }
    else this.arena?.idle();
  }

  removeZone(x: number, z: number) {
    const key = `${x},${z}`, zone = this.zones.get(key);
    if (!zone) return;
    for (const batch of zone.batches.values()) {
      this.cameraBatches.delete(batch); this.transitions.delete(batch); this.cleanup.delete(batch);
      const index = this.drawStates.get(batch)!.tileIndex, list = this.tileBatches[index]!;
      list.splice(list.indexOf(batch), 1);
      if (!list.length) this.tileBatches[index] = undefined;
      batch.dispose();
    }
    if (this.sharedSources.get(zone.snapshot.voxelMips!)?.key === key) this.sharedSources.delete(zone.snapshot.voxelMips!);
    this.zones.delete(key); this.uploads.delete(key); this.planner?.remove(key);
    for (const [pending, tile] of this.synchronousPending) if (tile.key === key) this.synchronousPending.delete(pending);
    this.port?.postMessage({ type: 'remove', key }); this.dirty = true;
    if (!this.zones.size && !this.synchronous) { this.stopPort(); this.dirty = false; }
  }

  private stopPort() {
    const port = this.port; this.port = null; port?.terminate(); this.packet = null; this.busy = false;
    this.hasWorkerSources = false;
    this.sharedSources.clear();
  }
  private requeueSources() {
    this.uploads.clear();
    for (const [key, zone] of this.zones) this.uploads.set(key, { zone, level: 0, offset: 0, started: false });
    this.dirty = this.zones.size > 0;
  }
  setActive(active: boolean) {
    if (active === this.active) return;
    this.active = active;
    if (!this.synchronous) {
      this.stopPort(); this.uploads.clear();
      if (active) { this.halted = false; this.requeueSources(); }
    }
  }
  dispose() {
    // The source meshes are being destroyed too; do not reconstruct their data.
    this.arena?.dispose(false); this.arena = null; this.group.userData.voxelArenaStats = null;
    this.stopPort(); this.active = false; this.uploads.clear(); this.synchronousPending.clear();
    for (const zone of this.zones.values()) for (const batch of zone.batches.values()) batch.dispose();
    this.zones.clear();
    this.cameraBatches.clear(); this.transitions.clear(); this.cleanup.clear(); this.tileBatches.fill(undefined);
    this.texturePool?.dispose(); this.texturePool = null;
  }
}
