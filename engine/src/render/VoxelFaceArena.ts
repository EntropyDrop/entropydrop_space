import * as THREE from 'three/webgpu';
import { storage, vertexIndex, instanceIndex, uint, float, vec2, vec3, varying, min, wgslFn } from 'three/tsl';
import { VOXEL_FACE_BLOCK, VOXEL_VISIBILITY_STRIDE } from './VoxelFaceVisibility.ts';
import type { TerrainDepthPyramid } from './TerrainDepthPyramid.ts';
import { voxelPlaneLengths, VoxelVisibilityTree } from './VoxelVisibilityTree.ts';
import { voxelHandoffMode, voxelHandoffVersions } from './VoxelDrawCulling.ts';
import { orderVoxelPages } from './VoxelDrawOrder.ts';
import { flatViewOffset, getFlatViewWindow, getWorldProjection, getWorldProjectionRevision, torusBlockOffsetBound, torusViewOffsetBound,
  TORUS_SIZE_X, TORUS_SIZE_Z } from '../torus/TorusWorld.ts';
import { BACKFACE_PROXY_STRIDE, surfaceFacingProxy, surfaceBlockBackFacing } from './TorusBackfaceMath.ts';
import { buildVoxelVisibilityClusters, updateVoxelVisibilityClusters, type VoxelVisibilityClusters } from './VoxelVisibilityClusters.ts';

export type VoxelFaceMesh = THREE.Mesh<THREE.InstancedBufferGeometry, THREE.MeshStandardNodeMaterial>;
/** Color and emission are fragment-stage nodes sharing one packed varying. */
export type ArenaInputs = { origin: any; offset: any; span: any; direction: any; emission: any; color: any; valid: any; quad: any; bakeLayer?: any; bakeDescriptor?: any; baked?: boolean };

// Preserve the original coplanar tie break across both page and direct draws.
function sourceOrder(mesh: VoxelFaceMesh): number {
  return mesh.userData.voxelSourceOrder ?? mesh.id;
}

const BLOCK = VOXEL_FACE_BLOCK;
const PAGE_FACES = 256 * 1024;
const MOTION_OFFSET_GUARD = 8;
// A page has at most 2^20 faces. Starts are 16-aligned, leaving the low
// four bits for the last valid lane. Natural terrain has one of 32 x 4
// exact, 512 m zone origins. Use a single u32 without Float32 rounding.
const ZONE_X_SHIFT = 20, ZONE_Z_SHIFT = 25;
const START_MASK = (1 << ZONE_X_SHIFT) - BLOCK;
function isZoneOrigin(origin: THREE.Vector3) {
  return origin.y === 0 && origin.x >= 0 && origin.x < TORUS_SIZE_X && origin.x % 512 === 0
    && origin.z >= 0 && origin.z < TORUS_SIZE_Z && origin.z % 512 === 0;
}

/** Same block address and origin for the arena and offline shader comparisons. */
export function voxelMapNodes(map: THREE.StorageBufferAttribute, index: THREE.Node<'uint'>, compact = false) {
  const bind = ({ object }: { object?: THREE.Object3D }) => object?.userData.voxelArenaPage?.map ?? map;
  if (map.itemSize === 1) {
    const words = storage(map, 'uint', map.count).toReadOnly();
    (words as any).onObjectUpdate(bind);
    const word = words.element(index).toVar();
    const origin = vec3(float(word.shiftRight(ZONE_X_SHIFT).bitAnd(31)).mul(512), 0,
      float(word.shiftRight(ZONE_Z_SHIFT)).mul(512));
    return { origin, start: word.bitAnd(START_MASK), count: word.bitAnd(BLOCK - 1).add(uint(1)), layer: float(0) };
  }
  const remap = storage(map, 'vec4', map.count).toReadOnly();
  (remap as any).onObjectUpdate(bind);
  const at = compact ? index : index.mul(uint(2));
  const block = remap.element(at).toVar();
  if (compact) return { origin: block.yzw, start: uint(block.x).shiftRight(5), count: uint(block.x).bitAnd(31), layer: float(0) };
  const tail = remap.element(at.add(uint(1))).toVar();
  return { origin: vec3(block.z, block.w, tail.x), start: uint(block.x), count: uint(block.y), layer: tail.y };
}
let arenaSerial = 0;
// Every sync visits each source several times. Its entry lives on the mesh
// (set by allocate, cleared by remove), so those visits are property reads
// instead of Map lookups; the Map stays for iteration.
const ENTRY = Symbol('VoxelFaceArena.entry');
const entryOf = (mesh: VoxelFaceMesh): Entry | undefined => (mesh as VoxelFaceMesh & { [ENTRY]?: Entry })[ENTRY];
const setEntry = (mesh: VoxelFaceMesh, entry: Entry | undefined) => { (mesh as VoxelFaceMesh & { [ENTRY]?: Entry })[ENTRY] = entry; };
/** World coordinates fit Float64 squared distance. Share one distance between
 * the normal cone and frustum guards; retain view-local flattened geometry. */
function blockFacing(data: Float32Array, at: number, dx: number, dy: number, dz: number, distance: number, padding: number, viewFlattening: boolean) {
  if (viewFlattening && distance - data[at + 3] <= 256 + padding) return 2;
  return data[at + 4] * dx + data[at + 5] * dy + data[at + 6] * dz
    + distance * data[at + 7] + data[at + 3] + padding < 0 ? 1 : 0;
}
// r183 promotes non-normalized uint16 attributes (including indices) to uint32.
// Use the backend's actual representation so allocation accounting stays exact.
const blockIndexTemplates = new Map<number, Uint32Array>();
function blockIndex(faces: number) {
  let indices = blockIndexTemplates.get(faces);
  if (!indices) {
    indices = new Uint32Array(faces * 6);
    for (let i = 0; i < faces; i++) {
      const v = i * 4; indices.set([v, v + 1, v + 2, v, v + 2, v + 3], i * 6);
    }
    blockIndexTemplates.set(faces, indices);
  }
  return new THREE.BufferAttribute(indices, 1);
}
let quadIndices: Uint32Array | undefined;
function pageIndex(capacity: number) {
  if (!quadIndices || quadIndices.length < capacity * 6) {
    quadIndices = new Uint32Array(capacity * 6);
    for (let i = 0; i < capacity; i++) {
      const at = i * 6, vertex = i * 4;
      quadIndices[at] = vertex; quadIndices[at + 1] = vertex + 1; quadIndices[at + 2] = vertex + 2;
      quadIndices[at + 3] = vertex; quadIndices[at + 4] = vertex + 2; quadIndices[at + 5] = vertex + 3;
    }
  }
  // Each page owns one GPU index buffer; runs share its lifetime. The immutable
  // CPU template is shared without copying six megabytes for every page/run.
  return new THREE.BufferAttribute(quadIndices, 1);
}
export const ARENA_COPY_FACES = 16 * 1024;
// Start re-querying once this share of a reuse guard is used, and spread the
// entries over at most this many syncs (fewer when the view changes quickly).
const REFRESH_AHEAD = .75, REFRESH_SLICES = 8, REFRESH_MIN_ENTRIES = 32;
// A tree can reject whole ranges at once. Blocks selected on the last
// query usually require more individual tests and map writes on the next.
const REFRESH_TILE_COST = 24, REFRESH_VISIBLE_COST = 6, REFRESH_STRIPES = 32;
export const ARENA_COPY_MS = .75;
const names = ['voxelOffset', 'voxelSpan', 'voxelDirection', 'voxelEmission', 'color'] as const;
const unpackColor = wgslFn('fn voxelArenaColor(value: u32) -> vec3<f32> { return unpack4x8unorm(value).xyz; }');
// The r183 min() declaration only lists the float overloads.
const minUint = min as unknown as (a: THREE.Node<'uint'>, b: THREE.Node<'uint'>) => THREE.Node<'uint'>;
type Range = { start: number; count: number };
type GuardMode = 'motion' | 'turn' | 'idle';
type OcclusionTest = Pick<TerrainDepthPyramid, 'occluded'>;
// Entries arrive in increasing page offset. A short gap costs less to
// overwrite than an extra queue write. Bound fragmentation on busy turns.
const MAP_GAP_WORDS = 256, MAP_MAX_WRITES = 12;
function dirtyMapRange(ranges: Range[], start: number, count: number) {
  const last = ranges[ranges.length - 1];
  if (last && start - last.start - last.count <= MAP_GAP_WORDS) {
    last.count = start + count - last.start;
    return;
  }
  ranges.push({ start, count });
  if (ranges.length <= MAP_MAX_WRITES) return;
  let smallest = Infinity, index = 0;
  for (let i = 1; i < ranges.length; i++) {
    const gap = ranges[i].start - ranges[i-1].start - ranges[i-1].count;
    if (gap < smallest) { smallest = gap; index = i; }
  }
  const before = ranges[index-1], after = ranges[index];
  before.count = after.start + after.count - before.start;
  ranges.splice(index, 1);
}
type BlockTests = { data: Float32Array; position: number; coverage: number; preparedView?: boolean;
  distance: Float64Array; facing: Uint8Array; covered: Uint8Array;
  sphere: THREE.Sphere; view: number; planeMask: number; tree?: VoxelVisibilityTree; treeView?: number; treeCoverage?: number; treeMasked?: boolean; coveredPrefix?: Uint32Array; clusters?: VoxelVisibilityClusters };
type Entry = Range & { mesh: VoxelFaceMesh; geometry: THREE.InstancedBufferGeometry; page: Page; allocated: number; copied: number;
  attributes?: THREE.BufferAttribute[]; prepacked?: Uint32Array; versions: number[]; origin: THREE.Vector3;
  visibility?: { map: Float32Array | Uint32Array; blocks: number; faces: number; view: number; mask: number; masked: boolean;
    back: number; outside: number; covered: number; occluded: number; revision: number };
  uploaded?: { blocks: number; map: THREE.StorageBufferAttribute; start: number; revision: number; pass: number };
  translated?: { input: Float32Array; bounds: Float32Array; dx: number; dz: number };
  blockTests?: BlockTests; invalid: boolean; releasing: boolean; onDispose: () => void };
type Page = { writtenBlocks: number; activeRuns: number; baked: boolean; mesh: VoxelFaceMesh; runs: VoxelFaceMesh[]; entries: Set<Entry>; free: Range[];
  varyingMaterials?: Map<boolean, [THREE.MeshStandardNodeMaterial, THREE.MeshStandardNodeMaterial | undefined]>;
  map: THREE.StorageBufferAttribute; data: THREE.StorageBufferAttribute; release: Set<() => void>;
  releaseMap: Set<(attribute: THREE.StorageBufferAttribute) => void> };

/** Only oversized or non-arena draws need expanded vertex attributes. */
export function unpackVoxelAttributes(data: Uint32Array, count: number, start = 0) {
  const offset = new Float32Array(count * 3), span = new Float32Array(count * 2);
  const direction = new Float32Array(count), emission = new Float32Array(count), color = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const at = (start + i) * 4, a = data[at], b = data[at + 1], c = data[at + 2], rgb = data[at + 3];
    offset[i * 3] = a & 65535; offset[i * 3 + 1] = a >>> 16; offset[i * 3 + 2] = b & 65535;
    span[i * 2] = b >>> 16; span[i * 2 + 1] = c & 65535;
    direction[i] = (c >>> 16) & 255; emission[i] = c >>> 24;
    color[i * 4] = rgb & 255; color[i * 4 + 1] = (rgb >>> 8) & 255; color[i * 4 + 2] = (rgb >>> 16) & 255; color[i * 4 + 3] = 255;
  }
  const arrays = [offset, span, direction, emission, color], sizes = [3, 2, 1, 1, 4];
  return Object.fromEntries(names.map((name, i) =>
    [name, new THREE.InstancedBufferAttribute(arrays[i], sizes[i], i === 4)]));
}

/** Primary store for immutable far faces. Records use 16 bytes instead
 * of 32-byte vertex attributes. Publication is bounded; incomplete draws
 * retain their original attributes. Fully migrated sources release both their
 * CPU attributes and GPU buffers, and can reconstruct the reference path.
 * Page grouping preserves neighboring tile order and unmerged draw barriers,
 * so coplanar boundary faces retain their reference depth-test ordering. */
export class VoxelFaceArena {
  private projectionRevision = getWorldProjectionRevision();
  private flatWindow = getFlatViewWindow();
  groupPageDraws = true;
  incrementalMaintenance = true;
  /** Reference switch for same-scene development comparisons. */
  incrementalMapUploads = true;
  localMapUpdates = true;
  private mapPass = 0;
  private sources: VoxelFaceMesh[] = [];
  private sourcesDirty = true;
  private ordersDirty = true;
  private maintenanceDirty = true;
  /** Faces whose only copy is the arena (settled entries); kept incrementally. */
  private residentFaces = 0;
  private readonly sourceMembershipChanged = (event: { child: THREE.Object3D }) => {
    if (event.child.userData.voxelArena) return;
    this.changedSources.add(event.child as VoxelFaceMesh);
    this.sourcesDirty = this.maintenanceDirty = true;
  };
  private readonly changedSources = new Set<VoxelFaceMesh>();
  private groupedSources: VoxelFaceMesh[] = [];
  private groupedKeys: object[] = [];
  private groupedOrder: VoxelFaceMesh[] = [];
  private previousGrouping = true;
  readonly pages: Page[] = [];
  private readonly warmupPages: Page[] = [];
  private readonly tilePages: (Page | undefined)[] = new Array(128 * 16);
  private readonly entries = new Map<VoxelFaceMesh, Entry>();
  private readonly orders = new Map<VoxelFaceMesh, number>();
  private hidden: VoxelFaceMesh[] = [];
  private hiddenInDrawOrder = false;
  private drawing: (Entry | VoxelFaceMesh)[] = [];
  private drawingMaterials: THREE.Material[] = [];
  private readonly camera = new THREE.Vector3();
  private readonly frustum = new THREE.Frustum();
  private readonly planeLengths = voxelPlaneLengths(this.frustum, new Float64Array(6));
  private coverage: THREE.DataTexture | null = null;
  private coverageVersion = -1;
  private coverageEpoch = 0;
  private coverageTiles?: Uint32Array;
  private visibilityDirty = true;
  private visibilityEnabled = false;
  private viewEpoch = 0;
  private positionEpoch = 0;
  private resetView = true;
  private localOffset = Infinity;
  // Progressive refresh: the query before the current one. Entries still on it
  // keep drawing their (conservative) lists while a bounded slice migrates each
  // sync, instead of every entry recomputing in the frame a guard is crossed.
  private progressiveRefresh = true;
  private readonly staleCamera = new THREE.Vector3();
  private readonly staleFrustum = new THREE.Frustum();
  private staleOffset = Infinity;
  private staleEpoch = -1;
  private staleUse = 0;
  private staleNormal = 0;
  private guardUsed = 0;
  private refreshSlices = 0;
  private refreshBudget = Infinity;
  private refreshPending = 0;
  private pendingCost = 0;
  private refreshCursor = 0;
  private drawnCoverageEpoch = -1;
  private readonly changedScratch = new Map<Page, { start: number; end: number; ranges: Range[] }>();
  private hasMaskedDrawing = false;
  // The draws last handed to the command bundle, in order, with their counts.
  private stream: (VoxelFaceMesh | THREE.Material)[] = [];
  private streamCounts: number[] = [];
  // Slack covers the accepted translation, clip-plane offset and rounding.
  // The angular term bounds delta-normal dot (block-center - query-camera).
  private readonly motionViewReuse = { translation: 32, normal: .12, padding: 34, angular: .121 };
  private readonly viewReuse = { translation: 32, normal: .12, padding: 34, angular: .121 };
  private refreshAhead = REFRESH_AHEAD;
  private tightIdleCulling = false;
  private idleFrames = 0;
  private warmIndex = 0;
  // The newest query still limited to the turn guard after starting to move.
  private shortEpoch = -1;
  private guardMode: GuardMode = 'motion';
  private readonly lastViewCamera = new THREE.Vector3(Infinity, Infinity, Infinity);
  private readonly lastViewFrustum = new THREE.Frustum();
  private cachedBlockTests = true;
  private hierarchicalVisibility = true;
  private flatBlockCulling = true;
  // DEV candidate until ordinary-frame comparisons establish a benefit.
  private visibilityClusterSize = 0;
  private torusBackfaceCulling = false;
  private surfaceProxies = new WeakMap<Float32Array, Float64Array>();
  private blockInstancing = true;
  private instanceFaces = 32;
  private zoneMaps = false;
  // Older Float32 experiment, retained for same-workload comparisons.
  private compactMaps = false;
  private packedVaryings = true;
  private programSharing = true;
  private emptyFrustum = false;
  private occlusion: OcclusionTest | null = null;
  setOcclusion(next: OcclusionTest | null) {
    if (next === this.occlusion) return;
    this.occlusion = next;
    // Never migrate an old depth rejection into a different camera or scene.
    this.resetView = true;
  }
  readonly stats = { residentFaces: 0, bytes: 0, visibleFaces: 0, paddedFaces: 0, draws: 0,
    occludedFaces: 0, sourceDraws: 0, mapWrites: 0, mapSpanBytes: 0, mapUploadBytes: 0, copyFaces: 0, copyMs: 0, maxCopyMs: 0, pendingSources: 0,
    releasedSourceBytes: 0, pages: 0, backFaces: 0, outsideFaces: 0, coveredFaces: 0,
    maintenancePasses: 0, sourceListBuilds: 0, blockCacheBytes: 0,
    positionBlockTests: 0, coverageBlockTests: 0, drawnFaces: 0, instancePaddingFaces: 0, tightIdle: false };
  private readonly id = ++arenaSerial;
  private readonly root: THREE.BundleGroup;
  private readonly make: (inputs: ArenaInputs) => VoxelFaceMesh;
  private readonly pageFaces: number;
  private readonly unifiedBaked: boolean;
  constructor(root: THREE.BundleGroup, make: (inputs: ArenaInputs) => VoxelFaceMesh, pageFaces = PAGE_FACES, unifiedBaked = false) {
    if (![PAGE_FACES, PAGE_FACES * 2, PAGE_FACES * 4].includes(pageFaces)) throw new Error('Invalid voxel arena page capacity');
    this.root = root; this.make = make; this.pageFaces = pageFaces; this.unifiedBaked = unifiedBaked;
    root.addEventListener('childadded', this.sourceMembershipChanged);
    root.addEventListener('childremoved', this.sourceMembershipChanged);
  }
  get hasPendingWork() { return this.stats.pendingSources > 0; }

  /** A generation may start fading to empty without adding a new mesh. */
  invalidateDraws() { this.visibilityDirty = true; }

  /** Reference controls for identical-world development comparisons. */
  setViewOptimizationsEnabled(cached: boolean) {
    if (cached === this.cachedBlockTests) return;
    this.cachedBlockTests = cached; this.resetView = true;
  }
  getViewOptimizations() { return { cached: this.cachedBlockTests }; }

  /** Configure motion-friendly reuse guard slack and progressive refresh lead. */
  setViewReuse(translation: number, normal: number, refreshAhead = REFRESH_AHEAD) {
    if (!Number.isFinite(translation) || translation < 1 || !Number.isFinite(normal) || normal <= 0) return;
    this.motionViewReuse.translation = translation;
    this.motionViewReuse.padding = translation + 2;
    this.motionViewReuse.normal = normal;
    this.motionViewReuse.angular = normal + 0.002;
    this.refreshAhead = Math.min(0.9, Math.max(0.25, refreshAhead));
    this.setViewGuard(this.guardMode, true);
  }

  /** Native hierarchy port; the linear cache remains an exact A/B reference. */
  setHierarchicalVisibilityEnabled(enabled: boolean) {
    if (this.hierarchicalVisibility === enabled) return;
    this.hierarchicalVisibility = enabled;
    this.positionEpoch++; this.viewEpoch++; this.resetView = this.visibilityDirty = true;
    this.root.needsUpdate = true;
  }
  getHierarchicalVisibilityEnabled() { return this.hierarchicalVisibility; }

  /** A stationary eye can use smaller translation margins even while looking around. */
  setTightIdleCullingEnabled(enabled: boolean) {
    if (enabled === this.tightIdleCulling) return;
    this.tightIdleCulling = enabled; this.idleFrames = 0;
    this.setViewGuard('motion', true);
  }
  getTightIdleCullingEnabled() { return this.tightIdleCulling; }
  private get turnTranslation() { return Math.min(6, this.motionViewReuse.translation); }
  // A prepared turn uses the next guard's facing/distance key. Negative
  // keys prevent an intervening move or idle reset from sharing its padding.
  private turnStamp(epoch: number) { return -epoch - 2; }
  private setViewGuard(mode: GuardMode, force = false) {
    if (this.guardMode === mode && !force) return;
    // A turn already allows a short step. It can still be migrating from
    // a previous turn when the eye starts moving. Both lists must retain
    // their 6 m limit until the first full motion query replaces them.
    const resume = !force && this.guardMode === 'turn' && mode === 'motion'
      && this.progressiveRefresh && this.residentFaces >= ARENA_COPY_FACES
      && !this.occlusion && this.visibilityEnabled && !this.resetView;
    this.guardMode = mode;
    this.stats.tightIdle = mode === 'idle';
    Object.assign(this.viewReuse, mode === 'idle' ? { translation: .001, normal: .000001, padding: .01, angular: .000002 }
      : this.motionViewReuse);
    // Keep the full angular guard so a turn doesn't refresh maps more often.
    if (mode === 'turn') {
      this.viewReuse.translation = this.turnTranslation;
      this.viewReuse.padding = this.viewReuse.translation + 2;
    }
    // Facing and local-flattening exemptions both depend on padding.
    this.positionEpoch++;
    if (resume) this.shortEpoch = this.viewEpoch;
    else this.resetView = true;
  }

  /** Flat geometry needs no camera-local bending exemption. Reference switch for benchmarks. */
  setFlatBlockCullingEnabled(enabled: boolean) {
    if (enabled === this.flatBlockCulling) return;
    this.flatBlockCulling = enabled;
    this.positionEpoch++; this.viewEpoch++; this.resetView = this.visibilityDirty = true;
    this.root.needsUpdate = true;
  }

  /** Optional lossy far-terrain filter. Never allocates proxies while off. */
  setTorusBackfaceCullingEnabled(enabled: boolean) {
    if (enabled === this.torusBackfaceCulling) return;
    this.torusBackfaceCulling = enabled;
    if (!enabled) this.surfaceProxies = new WeakMap();
    // Restore original facing flags and maps even when the camera is stationary.
    this.positionEpoch++; this.viewEpoch++; this.resetView = this.visibilityDirty = true;
    this.root.needsUpdate = true;
  }

  private surfaceProxy(data: Float32Array) {
    let proxy = this.surfaceProxies.get(data);
    if (!proxy) {
      const blocks = Math.floor(data.length / VOXEL_VISIBILITY_STRIDE);
      proxy = new Float64Array(blocks * BACKFACE_PROXY_STRIDE);
      for (let block = 0; block < blocks; block++) {
        const at = block * VOXEL_VISIBILITY_STRIDE;
        surfaceFacingProxy(data[at + 8], data[at + 9], data[at + 10], data[at + 11],
          data[at], data[at + 1], data[at + 2], proxy, block * BACKFACE_PROXY_STRIDE);
      }
      this.surfaceProxies.set(data, proxy);
    }
    return proxy;
  }

  /** Reuse one indexed group across visibility blocks; the reference retains a
   * page-wide index list. Real triangles keep their order; tail padding collapses. */
  setBlockInstancingEnabled(enabled: boolean, faces = 32) {
    if (!Number.isInteger(faces) || faces < BLOCK || faces > 1024 || faces % BLOCK !== 0) throw new Error('Invalid Arena instance face count.');
    if (this.blockInstancing === enabled && this.instanceFaces === faces) return;
    this.blockInstancing = enabled; this.instanceFaces = faces;
    for (const page of this.pages) {
      const index = enabled ? blockIndex(faces) : pageIndex(page.data.count);
      for (const mesh of page.runs) {
        mesh.geometry.dispose(); mesh.geometry.setIndex(index); this.updateDrawRange(mesh);
      }
    }
    this.rebuildDrawingMaterials();
    this.maintenanceDirty = this.visibilityDirty = true; this.root.needsUpdate = true;
  }
  getBlockInstancingEnabled() { return this.blockInstancing; }
  /** Same-load GPU reference: replace only the mapping layout, never face data.
   * Only the selected layout is allocated. Old GPU maps are retired
   * immediately; a reference toggle must not accumulate hidden allocations. */
  setCompactMapsEnabled(enabled: boolean) {
    if (enabled && this.pageFaces > PAGE_FACES) throw new Error('Compact maps require 256K-face pages for exact Float32 addresses');
    if (this.compactMaps === enabled) return;
    this.compactMaps = enabled;
    this.replaceMaps();
  }
  getCompactMapsEnabled() { return this.compactMaps; }
  setZoneMapsEnabled(enabled: boolean) {
    if (this.zoneMaps === enabled) return;
    this.zoneMaps = enabled;
    this.replaceMaps();
  }
  getZoneMapsEnabled() { return this.zoneMaps; }
  private replaceMaps() {
    for (const page of this.pages) {
      const previous = page.map;
      page.map = this.createMap(page.data.count, !page.baked && [...page.entries].every(entry => isZoneOrigin(entry.origin)));
      for (const release of page.releaseMap) release(previous);
      for (const entry of page.entries) entry.visibility = undefined;
    }
    this.rebuildDrawingMaterials();
    this.resetView = this.maintenanceDirty = this.visibilityDirty = true; this.root.needsUpdate = true;
  }
  /** Lossless face color/emission stay packed until the fragment stage, reducing
   * vertex output bandwidth without changing records, geometry or shading. */
  setPackedVaryingsEnabled(enabled: boolean) {
    if (this.packedVaryings === enabled) return;
    this.clearWarmupPages();
    const previous = this.packedVaryings;
    this.packedVaryings = enabled;
    for (const page of this.pages) {
      const oldOpaque = page.mesh.userData.opaqueMaterial ?? page.mesh.material, oldMasked = page.mesh.userData.maskedMaterial;
      const variants = page.varyingMaterials ??= new Map([[previous, [oldOpaque, oldMasked]]]);
      if (!variants.has(enabled)) {
        const replacement = this.createDrawingMesh(page.data, page.map, page.baked);
        variants.set(enabled, [replacement.userData.opaqueMaterial ?? replacement.material, replacement.userData.maskedMaterial]);
        replacement.geometry.dispose();
      }
      const [opaque, masked] = variants.get(enabled)!;
      for (const mesh of page.runs) mesh.material = oldMasked && mesh.material === oldMasked ? masked! : opaque;
      page.mesh.userData.opaqueMaterial = opaque; page.mesh.userData.maskedMaterial = masked;
    }
    this.root.needsUpdate = true;
  }
  getPackedVaryingsEnabled() { return this.packedVaryings; }
  /** Reference switch: off compiles one program per page, as before sharing. */
  setProgramSharingEnabled(enabled: boolean) {
    if (enabled === this.programSharing) return;
    this.programSharing = enabled;
    this.rebuildDrawingMaterials();
    this.root.needsUpdate = true;
  }
  getProgramSharingEnabled() { return this.programSharing; }
  private get mapStride() { return this.compactMaps ? 4 : 8; }
  private createMap(capacity: number, natural: boolean) {
    if (this.zoneMaps && !this.compactMaps && natural)
      return new THREE.StorageBufferAttribute(new Uint32Array(capacity / BLOCK), 1);
    return new THREE.StorageBufferAttribute(new Float32Array(capacity / BLOCK * this.mapStride), 4);
  }
  getInstanceFaces() { return this.instanceFaces; }
  /** The development topology switch preserves face records and visibility
   * maps while replacing shader inputs and retiring the old pipelines. */
  private rebuildDrawingMaterials() {
    this.clearWarmupPages();
    for (const page of this.pages) {
      const oldOpaque = page.mesh.userData.opaqueMaterial ?? page.mesh.material;
      const oldMasked = page.mesh.userData.maskedMaterial;
      const replacement = this.createDrawingMesh(page.data, page.map, page.baked);
      const opaque = replacement.userData.opaqueMaterial ?? replacement.material;
      const masked = replacement.userData.maskedMaterial;
      for (const mesh of page.runs) mesh.material = oldMasked && mesh.material === oldMasked ? masked : opaque;
      page.mesh.userData.opaqueMaterial = opaque; page.mesh.userData.maskedMaterial = masked;
      replacement.geometry.dispose();
      for (const material of new Set<THREE.Material>([oldOpaque, oldMasked, ...[...page.varyingMaterials?.values() ?? []].flat()].filter(Boolean))) material.dispose();
      page.varyingMaterials = undefined;
    }
  }
  private updateDrawRange(mesh: VoxelFaceMesh) {
    const faces = mesh.userData.voxelArenaFaces ?? 0;
    (mesh.geometry as any).isInstancedBufferGeometry = this.blockInstancing;
    mesh.geometry.instanceCount = this.blockInstancing ? Math.ceil(faces / this.instanceFaces) : faces;
    mesh.geometry.setDrawRange(0, this.blockInstancing ? this.instanceFaces * 6 : faces * 6);
  }

  setView(camera: THREE.Vector3, frustum: THREE.Frustum, coverage: THREE.DataTexture, enabled: boolean) {
    const oldEpoch = this.viewEpoch, oldOffset = this.localOffset;
    const projectionChanged = this.projectionRevision !== getWorldProjectionRevision() || this.flatWindow !== getFlatViewWindow();
    const prepared = this.guardMode === 'idle' && this.warmIndex > 0 && !this.resetView
      && !projectionChanged;
    let tightening = false;
    if (this.tightIdleCulling) {
      const samePosition = camera.equals(this.lastViewCamera);
      const stationary = samePosition && frustum.planes.every((plane, i) => plane.equals(this.lastViewFrustum.planes[i]));
      this.idleFrames = stationary ? this.idleFrames + 1 : 0;
      // Enter the turn guard only after settling. A pause of a frame or two
      // in a moving view should not repeatedly invalidate the cache.
      const turning = samePosition && this.guardMode !== 'motion';
      // The wider moving selection already covers this exact pose. On large
      // worlds, spread tightening across quiet frames. A change to the pose
      // exits idle and forces the new moving query before the next draw.
      tightening = this.idleFrames === 6 && this.guardMode !== 'idle' && this.progressiveRefresh
        && this.residentFaces >= 4 * ARENA_COPY_FACES && this.entries.size >= 3 * REFRESH_MIN_ENTRIES
        && enabled && this.visibilityEnabled && !this.visibilityDirty && !this.resetView && !projectionChanged && !this.occlusion;
      this.setViewGuard(this.idleFrames >= 6 ? 'idle' : turning ? 'turn' : 'motion');
    }
    if (projectionChanged) {
      this.flatWindow = getFlatViewWindow();
      this.projectionRevision = getWorldProjectionRevision();
      this.resetView = true;
      this.positionEpoch++;
    }
    // Each live selection must cover the current camera-local displacement.
    // Non-unit and custom cameras retain the nearby exemption.
    const offset = getWorldProjection() === 'torus'
      && frustum.planes.every(p => Math.abs(p.normal.lengthSq() - 1) < 1e-6)
      ? torusViewOffsetBound(camera) : Infinity;
    if (offset > this.localOffset || (this.localOffset === Infinity && offset < Infinity)) {
      this.resetView = true;
      tightening = false;
    }
    // Retain a conservative guard around the last visibility query. Ordinary
    // motion then reuses GPU maps and command bundles instead of rebuilding
    // every face-block list each frame. The padding below bounds all accepted
    // camera translations, rotations and clip-plane offset changes.
    const empty = frustum.planes.some(p => p.normal.x === 0 && p.normal.y === 0 && p.normal.z === 0 && p.constant < 0);
    if (this.resetView || !this.coverage || empty !== this.emptyFrustum
      || this.outsideGuard(camera, frustum, this.camera, this.frustum)
      || enabled !== this.visibilityEnabled) {
      // Retain the camera and planes of the prepared turn for a short
      // first step too. Its smaller translation limit must survive until
      // the last tile moves to a full motion query.
      const preparedOffset = this.localOffset + MOTION_OFFSET_GUARD;
      const usePrepared = prepared && this.guardMode !== 'idle'
        && enabled && this.visibilityEnabled && !empty && offset <= preparedOffset
        && !this.outsideGuard(camera, frustum, this.camera, this.frustum, this.turnTranslation);
      // Leave a narrow straight-travel query immediately on a missed guard.
      if (this.guardMode === 'motion') Object.assign(this.viewReuse, this.motionViewReuse);
      this.resetView = false;
      if (usePrepared) {
        this.localOffset = preparedOffset;
      } else {
        if (!this.camera.equals(camera)) this.positionEpoch++;
        this.localOffset = offset + (this.guardMode === 'idle' ? 0 : MOTION_OFFSET_GUARD);
        this.camera.copy(camera);
        this.frustum.copy(frustum);
      }
      this.viewEpoch++;
      this.shortEpoch = usePrepared ? this.viewEpoch : -1;
      this.emptyFrustum = empty;
      this.visibilityEnabled = enabled; this.visibilityDirty = true;
      // A crossed guard, teleport or reset: nothing older may be drawn.
      this.staleEpoch = -1; this.guardUsed = 0;
      if (tightening) {
        this.staleEpoch = oldEpoch;
        this.staleOffset = oldOffset;
        this.staleCamera.copy(camera); this.staleFrustum.copy(frustum);
        this.staleNormal = this.viewReuse.normal;
        this.staleUse = 0; this.refreshSlices = 3;
      }
    } else if (this.staleEpoch >= 0) {
      // Entries still on the previous query are conservative only inside its guard.
      const translation = this.translationLimit(this.staleEpoch);
      if (offset > this.staleOffset
        || this.outsideGuard(camera, frustum, this.staleCamera, this.staleFrustum, translation, this.staleNormal)) this.staleEpoch = -1;
      else {
        // Include the current slice. A remaining distance of 1.2 frames permits
        // this frame and the next. Crossing the guard still forces all work.
        const use = this.guardUse(camera, frustum, this.staleCamera, this.staleFrustum, translation, this.staleNormal);
        const rate = use - this.staleUse;
        this.staleUse = use;
        if (rate > 0) this.refreshSlices = Math.max(1, Math.min(this.refreshSlices, Math.ceil((1 - use) / rate)));
        this.guardUsed = this.guardUse(camera, frustum, this.camera, this.frustum);
      }
    } else if (this.progressiveRefresh && enabled && this.idleFrames === 0 && this.refreshPending === 0) {
      const use = this.guardUse(camera, frustum, this.camera, this.frustum), rate = use - this.guardUsed;
      this.guardUsed = use;
      // Translation can dominate guard use and hide a fast turn until the
      // last frame. Measure rotation from the last actual camera pose, even
      // when the current query was centered ahead of that pose.
      const canPredict = !this.occlusion && offset < Infinity && this.residentFaces >= ARENA_COPY_FACES;
      const widening = this.shortEpoch === this.viewEpoch && this.guardMode === 'motion';
      let angularStep = 0;
      if (canPredict && this.tightIdleCulling && (rate > 0 || widening)) {
        for (let i = 0; i < 6; i++) {
          const d = frustum.planes[i].normal.distanceToSquared(this.lastViewFrustum.planes[i].normal);
          angularStep = Math.max(angularStep, d);
        }
        angularStep = Math.sqrt(angularStep) / this.viewReuse.normal;
      }
      const speed = Math.max(rate, angularStep);
      const remaining = speed > 0 ? (1 - use) / speed : Infinity;
      const approaching = this.residentFaces >= ARENA_COPY_FACES && this.entries.size >= REFRESH_MIN_ENTRIES * 2
        && use >= .45 && remaining < 3;
      const rapid = canPredict && approaching && rate > .25;
      // The first step has only the turn's short translation allowance.
      // Start widening early so there are enough frames to share the work.
      const ahead = widening ? .25 : this.refreshAhead;
      if ((use >= ahead && remaining >= 3) || (approaching && rate <= .25 && remaining > 1) || rapid) {
        // Extrapolate a steady turn by at most 16 frames or 90% of the
        // angular guard. For sudden or tiny steps keep the shorter lead
        // based on the displacement from the previous query.
        const useLastStep = angularStep > .018 && angularStep < .25;
        const advance = canPredict && (approaching || (rate > .018 && rate < .25));
        let lead = 0;
        if (useLastStep) lead = Math.min(16, .9 / angularStep);
        else if (rapid) lead = use < .5 ? 2 : 1;
        else if (advance) lead = Math.min(1.2, .78 / use);
        // Renew the deformation margin with each motion query. Otherwise a
        // smooth flight eventually exhausts the original margin and forces
        // every tile to refresh at once. Old blocks keep their own bound.
        this.staleOffset = oldOffset;
        if (this.guardMode === 'motion') this.localOffset = offset + MOTION_OFFSET_GUARD;
        this.beginViewRefresh(camera, frustum, use, remaining, lead, useLastStep);
      }
    }
    if (this.tightIdleCulling) {
      this.lastViewCamera.copy(camera); this.lastViewFrustum.copy(frustum);
    }
    if (oldEpoch !== this.viewEpoch) {
      this.warmIndex = 0;
      voxelPlaneLengths(this.frustum, this.planeLengths);
    }
    if (this.staleEpoch >= 0 || this.refreshPending > 0) this.visibilityDirty = true;
    const version = coverage.userData.voxelVisibilityVersion ?? coverage.version;
    const tiles = voxelHandoffVersions(coverage, version);
    if (coverage !== this.coverage || version !== this.coverageVersion || tiles !== this.coverageTiles) {
      const textureChanged = coverage !== this.coverage;
      // Tile stamps are only comparable within one uninterrupted mask.
      if (textureChanged || tiles !== this.coverageTiles || version < this.coverageVersion) {
        for (const entry of this.entries.values()) {
          if (entry.visibility) entry.visibility.mask = -1;
          if (entry.blockTests) entry.blockTests.coverage = entry.blockTests.treeCoverage = -1;
        }
      }
      this.coverage = coverage; this.coverageVersion = version; this.coverageTiles = tiles;
      this.coverageEpoch++;
      if (textureChanged || this.hasMaskedDrawing) this.visibilityDirty = true;
    }
    return oldEpoch !== this.viewEpoch || this.refreshPending > 0;
  }

  private beginViewRefresh(camera: THREE.Vector3, frustum: THREE.Frustum, use: number,
    remaining: number, lead: number, useLastStep: boolean) {
    this.staleCamera.copy(this.camera); this.staleFrustum.copy(this.frustum); this.staleEpoch = this.viewEpoch;
    this.staleUse = use; this.refreshSlices = Math.max(2, Math.min(REFRESH_SLICES, Math.ceil(remaining)));
    this.frustum.copy(frustum); this.viewEpoch++; this.guardUsed = 0;
    this.staleNormal = this.viewReuse.normal;
    // During a sustained turn start leading the eye a little earlier.
    // This leaves room for the next angular update without exhausting
    // the translation guard, while keeping position tests shareable.
    const turning = useLastStep && this.guardMode === 'motion';
    const radius = (turning ? .4 : .5) * this.viewReuse.translation;
    const moved = this.camera.distanceToSquared(camera) > radius * radius;
    // A long translation with little change in orientation can use a
    // narrower angular margin. Keep the old margin on unmigrated tiles.
    // Only change the margin during a query we already have to perform.
    let straight = false;
    if (this.guardMode === 'motion' && this.tightIdleCulling && !this.occlusion && this.residentFaces >= ARENA_COPY_FACES) {
      const normal = this.motionViewReuse.normal;
      straight = moved;
      for (let i = 0; straight && i < 6; i++) {
        straight = frustum.planes[i].normal.distanceToSquared(this.staleFrustum.planes[i].normal) < (.375 * normal) ** 2;
      }
      this.viewReuse.normal = straight ? normal * .5 : normal;
      this.viewReuse.angular = this.viewReuse.normal + .002;
    }
    // Lead a walk by half its last displacement. On a turn with a small
    // translation, share the previous eye's distances and facing tests.
    if (straight || (moved && turning)) this.camera.lerp(camera, 1.5);
    else if (!lead || moved) this.camera.copy(camera);
    if (lead || straight) {
      // Predict only the center of the next query, never its safety margin.
      // Both queries must contain this frame. Check them again on every
      // subsequent frame, including abrupt reversals and teleports.
      const origin = useLastStep ? this.lastViewFrustum : this.staleFrustum;
      for (let i = 0; i < 6; i++) {
        const plane = this.frustum.planes[i];
        if (lead) plane.normal.lerp(origin.planes[i].normal, -lead).normalize();
        plane.constant += frustum.planes[i].normal.dot(camera) - plane.normal.dot(this.camera);
      }
      if (this.outsideGuard(camera, frustum, this.camera, this.frustum)) {
        this.camera.copy(camera); this.frustum.copy(frustum);
      }
    }
    if (!this.camera.equals(this.staleCamera)) this.positionEpoch++;
    this.visibilityDirty = true;
  }

  // The current and retiring lists may both have been built while turning.
  // Only a newer query can safely use the larger translation allowance.
  private translationLimit(epoch: number) {
    return epoch <= this.shortEpoch ? this.turnTranslation : this.viewReuse.translation;
  }

  /** Whether a view left the reuse guard of a query: its block lists no longer
   * cover every translation, rotation and clip-plane offset since then. */
  private outsideGuard(camera: THREE.Vector3, frustum: THREE.Frustum, queryCamera: THREE.Vector3, queryFrustum: THREE.Frustum,
    translation = this.translationLimit(this.viewEpoch), normal = this.viewReuse.normal) {
    if (camera.distanceToSquared(queryCamera) >= translation ** 2) return true;
    const offset = this.guardMode === 'idle' ? .0001 : 1;
    for (let i = 0; i < 6; i++) {
      const p = frustum.planes[i], old = queryFrustum.planes[i];
      if (p.normal.distanceToSquared(old.normal) >= normal ** 2
        || Math.abs(p.constant + p.normal.dot(camera) - old.constant - old.normal.dot(queryCamera)) >= offset) return true;
    }
    return false;
  }

  /** The largest share of a query's reuse guard that a view has used (>= 1 is outside). */
  private guardUse(camera: THREE.Vector3, frustum: THREE.Frustum, queryCamera: THREE.Vector3, queryFrustum: THREE.Frustum,
    translation = this.translationLimit(this.viewEpoch), normal = this.viewReuse.normal) {
    let use = camera.distanceTo(queryCamera) / translation;
    const offset = this.guardMode === 'idle' ? .0001 : 1;
    for (let i = 0; i < 6; i++) {
      const p = frustum.planes[i], old = queryFrustum.planes[i];
      use = Math.max(use, p.normal.distanceTo(old.normal) / normal,
        Math.abs(p.constant + p.normal.dot(camera) - old.constant - old.normal.dot(queryCamera)) / offset);
    }
    return use;
  }

  /** Reference switch: off recomputes every entry in the frame a guard is crossed. */
  setProgressiveRefreshEnabled(enabled: boolean) {
    if (enabled === this.progressiveRefresh) return;
    this.progressiveRefresh = enabled; this.resetView = true;
  }
  getProgressiveRefreshEnabled() { return this.progressiveRefresh; }

  private visibilityData(entry: Entry): Float32Array | undefined {
    const mode = entry.geometry.userData.voxelProjection ?? 'torus';
    const data: Float32Array | undefined = mode === getWorldProjection()
      ? entry.geometry.userData.voxelVisibility : undefined;
    if (!this.flatWindow || !data) {
      if (entry.translated) entry.translated = undefined;
      return data;
    }
    // Shift only the centres of visibility spheres. The coverage mask and
    // immutable source coordinates still address the original storage cells.
    const dx = flatViewOffset(this.flatWindow.x, entry.origin.x + 256, TORUS_SIZE_X);
    const dz = flatViewOffset(this.flatWindow.z, entry.origin.z + 256, TORUS_SIZE_Z);
    if (!dx && !dz) {
      entry.translated = undefined;
      return data;
    }
    const prior = entry.translated;
    if (prior?.input === data && prior.dx === dx && prior.dz === dz) return prior.bounds;
    const bounds = data.slice();
    for (let i = 0; i < bounds.length; i += VOXEL_VISIBILITY_STRIDE) {
      bounds[i] += dx;
      bounds[i + 2] += dz;
    }
    entry.translated = { input: data, bounds, dx, dz };
    return bounds;
  }

  private culled(entry: Entry, block: number, masked: boolean) {
    const data = this.visibilityData(entry);
    if (!this.visibilityEnabled || !data) return 0;
    if (this.emptyFrustum) return 2;
    const at = block * VOXEL_VISIBILITY_STRIDE;
    if (at + VOXEL_VISIBILITY_STRIDE > data.length) return 0;
    if (masked && this.coverage && voxelHandoffMode(this.coverage.image.data!, data, at + 8) === 2) return 3;
    const x = this.camera.x, y = this.camera.y, z = this.camera.z;
    const dx = x - data[at], dy = y - data[at + 1], dz = z - data[at + 2];
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz), { padding, angular } = this.viewReuse;
    const facing = blockFacing(data, at, dx, dy, dz, distance, padding, !this.flatBlockCulling || getWorldProjection() !== 'flat');
    if (facing === 1) return 1;
    // Nearby vertices can move outside their original bent-space sphere.
    if (this.torusBackfaceCulling && getWorldProjection() === 'torus'
      && surfaceBlockBackFacing(this.surfaceProxy(data), block * BACKFACE_PROXY_STRIDE,
        x, y, z, distance, data[at + 3], padding)) return 1;
    if (facing !== 2 || this.localOffset !== Infinity) {
      const extent = data[at + 3] + padding;
      const margin = -extent - distance * angular - (facing === 2 ? torusBlockOffsetBound(this.localOffset, distance, extent) : 0);
      for (const p of this.frustum.planes) if (p.normal.x * data[at] + p.normal.y * data[at + 1]
        + p.normal.z * data[at + 2] + p.constant < margin) return 2;
    }
    return 0;
  }

  /** Rotation cannot change distance, normal-cone facing, or flat ownership.
   * Keep those exact tests until their position/coverage inputs change. */
  private prepareBlockTests(entry: Entry, masked: boolean, mask: number): BlockTests | undefined {
    const data = this.visibilityData(entry);
    if (!this.cachedBlockTests || !this.visibilityEnabled || !data) return;
    let cache = entry.blockTests;
    if (!cache || cache.data !== data) {
      if (cache) this.stats.blockCacheBytes -= cache.distance.byteLength + cache.facing.byteLength + cache.covered.byteLength + (cache.clusters?.bytes ?? 0) + (cache.tree?.bytes ?? 0) + (cache.coveredPrefix?.byteLength ?? 0);
      const blocks = Math.ceil(entry.count / BLOCK);
      cache = entry.blockTests = { data, position: -1, coverage: -1,
        distance: new Float64Array(blocks), facing: new Uint8Array(blocks), covered: new Uint8Array(blocks),
        sphere: new THREE.Sphere(), view: -1, planeMask: 63 };
      this.stats.blockCacheBytes += cache.distance.byteLength + cache.facing.byteLength + cache.covered.byteLength;
    }
    if ((cache.clusters?.size ?? 0) !== this.visibilityClusterSize) {
      this.stats.blockCacheBytes -= cache.clusters?.bytes ?? 0;
      cache.clusters = this.visibilityClusterSize ? buildVoxelVisibilityClusters(data, this.visibilityClusterSize) : undefined;
      this.stats.blockCacheBytes += cache.clusters?.bytes ?? 0;
      cache.view = -1;
    }
    // The optional surface proxy changes facing semantics; retain its original path.
    const hierarchical = this.hierarchicalVisibility && !this.torusBackfaceCulling && !this.visibilityClusterSize
      && data.length === cache.distance.length * VOXEL_VISIBILITY_STRIDE;
    if (hierarchical && !cache.tree) {
      cache.tree = new VoxelVisibilityTree(data,
        entry.translated?.bounds === data ? undefined : entry.geometry.userData.voxelTree);
      delete entry.geometry.userData.voxelTree;
      this.stats.blockCacheBytes += cache.tree.bytes;
      cache.treeView = -1;
      cache.coveredPrefix = new Uint32Array(cache.covered.length + 1);
      for (let i = 0; i < cache.covered.length; i++) cache.coveredPrefix[i + 1] = cache.coveredPrefix[i] + cache.covered[i];
      this.stats.blockCacheBytes += cache.coveredPrefix.byteLength;
    } else if (!hierarchical && cache.tree) {
      this.stats.blockCacheBytes -= cache.tree.bytes + (cache.coveredPrefix?.byteLength ?? 0); cache.tree = undefined; cache.coveredPrefix = undefined;
      cache.position = -1; cache.view = -1;
    }
    const count = Math.min(cache.distance.length, Math.floor(data.length / VOXEL_VISIBILITY_STRIDE));
    if (!hierarchical && cache.position !== this.positionEpoch) {
      const { x, y, z } = this.camera, { padding } = this.viewReuse;
      const viewFlattening = !this.flatBlockCulling || getWorldProjection() !== 'flat';
      const surface = this.torusBackfaceCulling && getWorldProjection() === 'torus'
        ? this.surfaceProxy(data) : undefined;
      for (let block = 0; block < count; block++) {
        const at = block * VOXEL_VISIBILITY_STRIDE;
        const dx = x - data[at], dy = y - data[at + 1], dz = z - data[at + 2];
        const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
        cache.distance[block] = distance;
        cache.facing[block] = blockFacing(data, at, dx, dy, dz, distance, padding, viewFlattening);
        if (surface && cache.facing[block] !== 1 && surfaceBlockBackFacing(surface,
          block * BACKFACE_PROXY_STRIDE, x, y, z, distance, data[at + 3], padding)) cache.facing[block] = 1;
      }
      cache.position = this.positionEpoch; this.stats.positionBlockTests += count;
    }
    if (masked && cache.coverage !== mask) {
      for (let block = 0; block < count; block++) cache.covered[block] = this.coverage
        && voxelHandoffMode(this.coverage.image.data!, data, block * VOXEL_VISIBILITY_STRIDE + 8) === 2 ? 1 : 0;
      if (cache.coveredPrefix) for (let i = 0; i < count; i++) cache.coveredPrefix[i + 1] = cache.coveredPrefix[i] + cache.covered[i];
      cache.coverage = mask; this.stats.coverageBlockTests += count;
    }
    if (cache.tree) {
      if (cache.preparedView) {
        cache.treeView = this.shortEpoch === this.viewEpoch && cache.treeView === this.viewEpoch - 1 ? this.viewEpoch : -1;
        cache.preparedView = false;
      }
      if (cache.treeView !== this.viewEpoch || cache.treeMasked !== masked || (masked && cache.treeCoverage !== mask)) {
        const position = this.guardMode === 'turn' ? this.turnStamp(this.positionEpoch) : this.positionEpoch;
        cache.tree.select(this.camera, this.frustum, this.viewReuse.padding, this.viewReuse.angular,
          !this.flatBlockCulling || getWorldProjection() !== 'flat', position, cache.distance, cache.facing,
          masked ? cache.coveredPrefix : undefined, this.planeLengths, this.localOffset);
        this.stats.positionBlockTests += cache.tree.positionTests;
        cache.treeView = this.viewEpoch; cache.treeCoverage = mask; cache.treeMasked = masked;
      }
      return cache;
    }
    // Hierarchical views already carry a root bound from the worker.
    if (cache.sphere.isEmpty()) {
      // Enclose every block sphere. Whole-entry plane acceptance/rejection can
      // then avoid repeated plane tests without changing any block decision.
      const bounds = new THREE.Box3(), point = new THREE.Vector3();
      for (let at = 0; at + VOXEL_VISIBILITY_STRIDE <= data.length; at += VOXEL_VISIBILITY_STRIDE) {
        const radius = data[at + 3];
        bounds.expandByPoint(point.set(data[at] - radius, data[at + 1] - radius, data[at + 2] - radius));
        bounds.expandByPoint(point.set(data[at] + radius, data[at + 1] + radius, data[at + 2] + radius));
      }
      bounds.getBoundingSphere(cache.sphere); cache.sphere.radius += .001;
    }
    if (cache.view !== this.viewEpoch) {
      const { center, radius } = cache.sphere, distance = center.distanceTo(this.camera);
      const margin = this.viewReuse.padding + (distance + radius) * this.viewReuse.angular;
      cache.planeMask = 0;
      for (let plane = 0; plane < 6; plane++) {
        const p = this.frustum.planes[plane], value = p.distanceToPoint(center);
        // Match the reference even for non-unit planes supplied by tests or
        // custom cameras. Standard camera frustum planes are normalized.
        const extent = radius * this.planeLengths[plane];
        if (value + extent + margin < 0) { cache.planeMask = -1; break; }
        if (!(value - extent >= 0)) cache.planeMask |= 1 << plane;
      }
      cache.view = this.viewEpoch;
      if (cache.clusters && cache.planeMask > 0) updateVoxelVisibilityClusters(cache.clusters,
        this.camera, this.frustum, cache.planeMask, this.viewReuse.padding, this.viewReuse.angular);
    }
    return cache;
  }

  private culledCached(cache: BlockTests, block: number, masked: boolean) {
    if (this.emptyFrustum) return 2;
    const at = block * VOXEL_VISIBILITY_STRIDE, data = cache.data;
    if (at + VOXEL_VISIBILITY_STRIDE > data.length) return 0;
    if (masked && cache.covered[block]) return 3;
    if (cache.tree) return cache.tree.result[block];
    if (cache.facing[block] === 1) return 1;
    // The cached sphere and cluster plane masks enclose undeformed geometry.
    // Recheck all planes when a local block could move across those bounds.
    if (cache.facing[block] === 2) {
      if (this.localOffset === Infinity) return 0;
      const extent = data[at + 3] + this.viewReuse.padding, distance = cache.distance[block];
      const margin = -extent - distance * this.viewReuse.angular - torusBlockOffsetBound(this.localOffset, distance, extent);
      for (const p of this.frustum.planes) if (p.normal.x * data[at] + p.normal.y * data[at + 1]
        + p.normal.z * data[at + 2] + p.constant < margin) return 2;
      return 0;
    }
    const planeMask = cache.planeMask > 0 && cache.clusters
      ? cache.clusters.planes[Math.floor(block / cache.clusters.size)] : cache.planeMask;
    if (planeMask === -1) return 2;
    if (planeMask === 0) return 0;
    const margin = -data[at + 3] - this.viewReuse.padding - cache.distance[block] * this.viewReuse.angular;
    for (let i = 0; i < 6; i++) if (planeMask & (1 << i)) {
      const p = this.frustum.planes[i];
      if (p.normal.x * data[at] + p.normal.y * data[at + 1] + p.normal.z * data[at + 2] + p.constant < margin) return 2;
    }
    return 0;
  }

  private visibleBlocks(entry: Entry, masked: boolean) {
    const cached = entry.visibility;
    const mask = masked ? this.coverageTiles?.[entry.mesh.userData.voxelTile] ?? this.coverageEpoch : -1;
    const reusable = cached && cached.masked === masked && cached.mask === mask;
    if (reusable && cached.view === this.viewEpoch) return cached;
    // The negative stamp belongs to exactly one idle pose. Consume it only
    // if setView accepted the wider guard and the ownership mask still matches.
    if (reusable && this.shortEpoch === this.viewEpoch && cached.view === this.turnStamp(this.viewEpoch - 1)) {
      const tests = entry.blockTests;
      if (tests?.preparedView && tests.treeView === this.viewEpoch - 1) {
        tests.preparedView = false;
        tests.treeView = cached.view = this.viewEpoch;
        return cached;
      }
    }
    const cost = REFRESH_TILE_COST + entry.allocated / BLOCK + REFRESH_VISIBLE_COST * (cached?.blocks ?? 0);
    // Still conservative inside the previous query's guard: wait for a later slice.
    if (reusable && cached.view === this.staleEpoch && this.refreshBudget <= 0) {
      this.refreshPending++; this.pendingCost += cost;
      return cached;
    }
    this.refreshBudget -= cost;
    // Most resident tiles are offscreen. An unchanged empty map needs no
    // per-block scratch updates when the previous plane still separates it.
    const previousTests = entry.blockTests;
    if (reusable && !masked && cached.outside === entry.count && previousTests?.tree
      && this.visibilityEnabled && this.cachedBlockTests && this.hierarchicalVisibility
      && !this.visibilityClusterSize && !this.torusBackfaceCulling && previousTests.data === this.visibilityData(entry)
      && previousTests.tree.stillOutside(this.camera, this.frustum, this.viewReuse.padding, this.viewReuse.angular,
        this.planeLengths, this.localOffset)) {
      previousTests.treeView = this.viewEpoch;
      previousTests.preparedView = previousTests.treeMasked = false;
      cached.view = this.viewEpoch;
      return cached;
    }
    return this.packSelection(entry, masked, mask, this.prepareBlockTests(entry, masked, mask), this.viewEpoch);
  }

  private packSelection(entry: Entry, masked: boolean, mask: number, tests: BlockTests | undefined, view: number) {
    const cached = entry.visibility;
    const zoned = entry.page.map.itemSize === 1;
    const zone = zoned ? (entry.origin.x / 512 << ZONE_X_SHIFT) | (entry.origin.z / 512 << ZONE_Z_SHIFT) : 0;
    const result = cached ?? { map: zoned ? new Uint32Array(entry.allocated / BLOCK)
      : new Float32Array(entry.allocated / BLOCK * this.mapStride),
      blocks: 0, faces: 0, view: 0, mask: -1, masked, back: 0, outside: 0, covered: 0, occluded: 0, revision: 0 };
    const previousBlocks = result.blocks;
    let changed = !cached;
    result.blocks = result.faces = result.back = result.outside = result.covered = result.occluded = 0;
    result.view = view; result.mask = mask; result.masked = masked;
    if (tests && this.emptyFrustum) {
      result.outside = entry.count;
      if (!cached || previousBlocks !== 0) result.revision++;
      entry.visibility = result; return result;
    }
    const tree = tests?.tree;
    if (tree) {
      const blocks = tree.result.length, last = blocks - 1, padding = blocks * BLOCK - entry.count;
      // Full selections always contain the same ordered records, including
      // the short final block. An entry never moves within its allocation.
      if (cached && !this.occlusion && previousBlocks === blocks && tree.count === blocks) {
        result.blocks = blocks;
        result.faces = entry.count;
        return result;
      }
      const lastCovered = masked && tests.covered[last] !== 0;
      result.back = tree.back * BLOCK - (padding && !lastCovered && tree.result[last] === 1 ? padding : 0);
      result.outside = tree.outside * BLOCK - (padding && !lastCovered && tree.result[last] === 2 ? padding : 0);
      result.covered = masked ? tests.coveredPrefix![blocks] * BLOCK - (lastCovered ? padding : 0) : 0;
      if (zoned && !this.occlusion) {
        // The tree has already filtered and sorted these indices. All but
        // the last selected block are full, so pack straight into the u32
        // map without running the general layout/occlusion path per block.
        const count = tree.count, selected = tree.selected, map = result.map;
        const tail = count && selected[count - 1] === last ? padding : 0;
        const base = zone | entry.start | (BLOCK - 1);
        for (let i = 0; i < count; i++) {
          const word = base + selected[i] * BLOCK - (i === count - 1 ? tail : 0);
          if (map[i] !== word) { map[i] = word; changed = true; }
        }
        result.faces = count * BLOCK - tail;
        result.blocks = count;
        if (changed || previousBlocks !== count) result.revision++;
        entry.visibility = result;
        return result;
      }
    }
    const limit = tree ? tree.count : Math.ceil(entry.count / BLOCK);
    for (let cursor = 0; cursor < limit; cursor++) {
      const offset = (tree ? tree.selected[cursor] : cursor) * BLOCK;
      const count = Math.min(BLOCK, entry.count - offset), culled = tree ? 0 : tests
        ? this.culledCached(tests, offset / BLOCK, masked) : this.culled(entry, offset / BLOCK, masked);
      if (culled) {
        if (culled === 1) result.back += count;
        else if (culled === 2) result.outside += count;
        else result.covered += count;
        continue;
      }
      if (this.occlusion && tests && this.occlusion.occluded(tests.data, offset / BLOCK * VOXEL_VISIBILITY_STRIDE)) {
        result.occluded += count;
        continue;
      }
      const slot = result.blocks++, map = result.map;
      if (zoned) {
        const word = zone | (entry.start + offset) | (count - 1);
        if (map[slot] !== word) { map[slot] = word; changed = true; }
        result.faces += count;
        continue;
      }
      const dst = slot * this.mapStride;
      // A new view/mask epoch often produces the same visible block list.
      // Compare record identities while visiting them, without a second scan.
      if (cached && (this.compactMaps ? map[dst] === (entry.start + offset) * 32 + count
        : map[dst] === entry.start + offset && map[dst + 1] === count)) {
        result.faces += count;
        continue;
      }
      changed = true;
      if (this.compactMaps) {
        // A page has 2^18 faces. Five low bits hold the 1..16 face count;
        // the combined integer stays below 2^23 and is exact in Float32.
        map[dst] = (entry.start + offset) * 32 + count;
        map[dst + 1] = entry.origin.x; map[dst + 2] = entry.origin.y; map[dst + 3] = entry.origin.z;
      } else {
        map[dst] = entry.start + offset; map[dst + 1] = count; map[dst + 2] = entry.origin.x;
        map[dst + 3] = entry.origin.y; map[dst + 4] = entry.origin.z;
        map[dst + 5] = entry.geometry.userData.voxelBakeLayer ?? 0;
      }
      result.faces += count;
    }
    if (changed || previousBlocks !== result.blocks) result.revision++;
    entry.visibility = result; return result;
  }

  private eligible(mesh: VoxelFaceMesh) {
    const range = mesh.userData.terrainCoverage;
    return !mesh.userData.voxelArena && mesh.geometry.instanceCount > 0
      && mesh.userData.voxelArenaCompatible === true
      && (!range || (range.x === 0 && range.y === 1)
        || (mesh.userData.voxelTransitioning && mesh.material === mesh.userData.maskedMaterial))
      && (mesh.material === mesh.userData.opaqueMaterial || mesh.material === mesh.userData.maskedMaterial);
  }
  private createDrawingMesh(data: THREE.StorageBufferAttribute, map: THREE.StorageBufferAttribute, baked = false) {
    const capacity = data.count;
    // Pages whose make() names a program share one compiled node program (see
    // below), so its storage bindings resolve the page of the object being
    // drawn. Three rebinds a render object's buffers when the node value differs.
    const records = storage(data, 'uvec4' as 'vec4', capacity).toReadOnly();
    (records as any).onObjectUpdate(({ object }: { object?: THREE.Object3D }) => object?.userData.voxelArenaPage?.data ?? data);
    const base = new THREE.UniformNode<'uint', number>(0, 'uint').onObjectUpdate(({ object }) => object?.userData.voxelArenaBase ?? 0);
    const runFaces = new THREE.UniformNode<'uint', number>(0, 'uint').onObjectUpdate(({ object }) => object?.userData.voxelArenaFaces ?? 0);
    const faceIndex = this.blockInstancing ? vertexIndex.div(uint(4)).add(instanceIndex.mul(uint(this.instanceFaces))) : vertexIndex.div(uint(4));
    const boundedFace = this.blockInstancing ? minUint(faceIndex, runFaces.sub(uint(1))) : faceIndex;
    const corner = vertexIndex.mod(uint(4));
    const { origin, start: blockStart, count: blockFaces, layer } = voxelMapNodes(map,
      boundedFace.div(uint(BLOCK)).add(base), this.compactMaps);
    const local = boundedFace.mod(uint(BLOCK));
    const inBlock = local.lessThan(blockFaces);
    const valid = this.blockInstancing ? inBlock.and(faceIndex.lessThan(runFaces)) : inBlock;
    const face = blockStart.add(minUint(local, blockFaces.sub(uint(1))));
    // Share the two storage loads across position, normal, coverage, colour
    // and emission. Three otherwise inlines them in each conditional branch.
    const record = records.element(face).toVar();
    const surface = varying(uint(record.w).bitAnd(uint(0xffffff)).bitOr(uint(record.z).bitAnd(uint(0xff000000))));
    const mesh = this.make({ origin, baked,
      offset: vec3(float(uint(record.x).bitAnd(65535)), float(uint(record.x).shiftRight(16)), float(uint(record.y).bitAnd(65535))),
      span: vec3(float(uint(record.y).shiftRight(16)), float(uint(record.z).bitAnd(65535)), 0).xy,
      direction: float(uint(record.z).shiftRight(16).bitAnd(255)),
      emission: this.packedVaryings ? float(surface.shiftRight(24)) : varying(float(uint(record.z).shiftRight(24))),
      color: this.packedVaryings ? unpackColor(surface) : varying(unpackColor(uint(record.w))), valid,
      bakeLayer: layer,
      bakeDescriptor: vec3(float(uint(record.w).bitAnd(255)), float(uint(record.w).shiftRight(8).bitAnd(255)), float(uint(record.w).shiftRight(16).bitAnd(255))),
      quad: vec2(float(corner.equal(1).or(corner.equal(2))), float(corner.greaterThanEqual(2))) });
    // Every page used to compile its own, textually identical program: an
    // 8-12 ms node build whenever streaming opened a page. A make() that
    // captures no per-page state opts in by naming its program; pages of the
    // same layout then reuse one build and its pipelines.
    const program = mesh.userData.voxelArenaProgram;
    if (this.programSharing && typeof program === 'string') {
      // Both WebGPU storage arrays are runtime-sized. Full and half pages
      // use the same bindings and shader, including the 20-bit face address.
      const key = `VoxelArena:${this.id}:${program}:${baked}:${this.blockInstancing}:${this.instanceFaces}:${map.itemSize}:${this.compactMaps}:${this.packedVaryings}:`;
      const opaque = mesh.userData.opaqueMaterial ?? mesh.material, masked = mesh.userData.maskedMaterial;
      opaque.customProgramCacheKey = () => `${key}opaque`;
      if (masked && masked !== opaque) masked.customProgramCacheKey = () => `${key}masked`;
    }
    return mesh;
  }
  /** Names the storage a drawing mesh reads. Hidden from userData cloning. */
  private bindPage(mesh: VoxelFaceMesh, page: Page) {
    Object.defineProperty(mesh.userData, 'voxelArenaPage', { value: page, configurable: true, enumerable: false });
  }
  private createPage(capacity: number, baked: boolean, natural: boolean) {
    const data = new THREE.StorageBufferAttribute(new Uint32Array(capacity * 4), 4);
    const map = this.createMap(capacity, natural);
    const mesh = this.createDrawingMesh(data, map, baked);
    mesh.geometry.setIndex(this.blockInstancing ? blockIndex(this.instanceFaces) : pageIndex(capacity));
    mesh.geometry.deleteAttribute('position'); mesh.geometry.deleteAttribute('normal');
    this.updateDrawRange(mesh);
    mesh.userData.voxelArena = true; mesh.name = 'DistantVoxelArena'; mesh.visible = false;
    const page: Page = { writtenBlocks: 0, activeRuns: 0, baked, mesh, runs: [mesh], entries: new Set(), free: [{ start: 0, count: capacity }],
      map, data, release: new Set(), releaseMap: new Set() };
    this.bindPage(mesh, page);
    const renderers = new WeakSet<object>();
    mesh.onBeforeRender = renderer => {
      if (renderers.has(renderer)) return;
      renderers.add(renderer);
      // r183 omits node-only storage attributes from geometry disposal.
      const attributes = (renderer as any)._attributes;
      if (attributes) {
        page.releaseMap.add(attribute => attributes.delete(attribute));
        page.release.add(() => { attributes.delete(data); attributes.delete(page.map); });
      }
    };
    return page;
  }

  private createRun(page: Page, material: THREE.MeshStandardNodeMaterial) {
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setIndex(page.mesh.geometry.index);
    const mesh = new THREE.Mesh(geometry, material);
    this.updateDrawRange(mesh);
    mesh.userData.voxelArena = true; mesh.frustumCulled = false; mesh.matrixAutoUpdate = false; mesh.name = page.mesh.name;
    this.bindPage(mesh, page);
    mesh.onBeforeRender = page.mesh.onBeforeRender;
    page.runs.push(mesh);
    return mesh;
  }

  /** A cold offline world may have no pages behind the entry gate. Compile
   * the shared layouts using zero-span records. The shader bindings are
   * runtime-sized and subsequent draws resolve their own page. */
  beginProgramWarmup(hasBakedTiles: boolean) {
    if (!this.programSharing || !this.blockInstancing) return;
    if (!this.warmupPages.length) {
      const layouts = this.unifiedBaked ? [true] : hasBakedTiles ? [false, true] : [false];
      for (const baked of layouts) {
        // Four blocks keep even the single-word zone map 16-byte aligned.
        const page = this.createPage(4 * BLOCK, baked, !baked);
        if (page.map.itemSize !== 1) page.map.array[this.compactMaps ? 0 : 1] = 1;
        if (page.mesh.userData.maskedMaterial) this.createRun(page, page.mesh.userData.maskedMaterial);
        for (const mesh of page.runs) {
          mesh.name = 'DistantVoxelArenaWarmup';
          mesh.visible = true;
          mesh.userData.voxelArenaFaces = 1;
          this.updateDrawRange(mesh);
        }
        this.warmupPages.push(page);
      }
    }
    for (const page of this.warmupPages) this.root.add(...page.runs);
    // Keep the materials alive to retain compiled programs until this
    // arena's layout changes or it is disposed. Never count them as tiles.
    return () => {
      for (const page of this.warmupPages) for (const mesh of page.runs) mesh.removeFromParent();
    };
  }

  private clearWarmupPages() {
    for (const page of this.warmupPages) this.releasePage(page);
    this.warmupPages.length = 0;
  }

  private allocate(mesh: VoxelFaceMesh): Entry | null {
    const count = mesh.geometry.instanceCount, allocated = Math.ceil(count / BLOCK) * BLOCK;
    // Worker tiles use unsigned 16-bit offsets/spans and byte directions/colors.
    // Foreign geometry keeps ordinary submission instead of truncating values.
    if (!Number.isFinite(count) || count > 256 * 1024) return null;
    const rawPrepacked = mesh.geometry.userData.voxelArenaRecords;
    const prepacked = rawPrepacked instanceof Uint32Array && rawPrepacked.length >= count * 4 ? rawPrepacked : undefined;
    const attributes = names.map(name => mesh.geometry.getAttribute(name) as THREE.BufferAttribute | undefined);
    const hasAttributes = attributes.every((a): a is THREE.BufferAttribute => !!a && a.count >= count);
    if (!hasAttributes && !prepacked) return null;
    const baked = this.unifiedBaked || (mesh.geometry.userData.voxelBakeLayer ?? 0) > 0;
    const natural = !baked && isZoneOrigin(mesh.userData.voxelOrigin);
    const fits = (candidate: Page) =>
      candidate.baked === baked && (natural || candidate.map.itemSize !== 1)
      && candidate.free.some(range => range.count >= allocated);
    let page: Page | undefined;
    const tile = mesh.userData.voxelTile;
    if (typeof tile === 'number' && tile >= 0 && tile < this.tilePages.length) {
      // Keep replaced tiles and spatial neighbors on the same arena page so
      // orderVoxelPages preserves long contiguous runs during fast flight.
      const tx = tile >> 4, tz = tile & 15;
      const candidates = [
        this.tilePages[tile],
        this.tilePages[(((tx + 127) & 127) << 4) | tz],
        this.tilePages[(((tx + 1) & 127) << 4) | tz],
        this.tilePages[(tx << 4) | ((tz + 15) & 15)],
        this.tilePages[(tx << 4) | ((tz + 1) & 15)],
      ];
      for (const candidate of candidates) {
        if (candidate && this.pages.includes(candidate) && fits(candidate)) { page = candidate; break; }
      }
    }
    page ??= this.pages.find(fits);
    if (!page) {
      let capacity = this.pageFaces;
      if (natural && this.zoneMaps && capacity === 4 * PAGE_FACES) {
        // Many Ultra rings just overflow the first 1M faces. Allocate the
        // second million in two steps, saving 8.125 MiB of CPU and GPU
        // storage on a short spill. Larger views resume full-page growth.
        const reserved = this.pages.reduce((sum, p) => sum + (p.map.itemSize === 1 ? p.data.count : 0), 0);
        if (reserved >= capacity && reserved < 2 * capacity) capacity /= 2;
      }
      page = this.createPage(Math.max(capacity, allocated), baked, natural);
      this.pages.push(page); this.root.add(page.mesh);
    }
    if (typeof tile === 'number' && tile >= 0 && tile < this.tilePages.length) this.tilePages[tile] = page;
    const index = page.free.findIndex(range => range.count >= allocated), range = page.free[index];
    const entry: Entry = { mesh, geometry: mesh.geometry, page, start: range.start, count, allocated, copied: 0,
      attributes: hasAttributes ? attributes : undefined, prepacked,
      versions: hasAttributes ? attributes.map(a => a.version) : [], origin: mesh.userData.voxelOrigin.clone(), invalid: false,
      releasing: false, onDispose: () => {
        if (!entry.releasing) {
          entry.invalid = true; this.changedSources.add(mesh); this.maintenanceDirty = true;
        }
      } };
    range.start += allocated; range.count -= allocated;
    if (!range.count) page.free.splice(index, 1);
    page.entries.add(entry); this.entries.set(mesh, entry); setEntry(mesh, entry);
    mesh.geometry.addEventListener('dispose', entry.onDispose);
    return entry;
  }
  private restoreAttributes(entry: Entry) {
    if (entry.attributes || entry.mesh.geometry.getAttribute(names[0])) return;
    if (entry.prepacked && entry.copied < entry.count) {
      (entry.page.data.array as Uint32Array).set(
        entry.prepacked.subarray(entry.copied * 4, entry.count * 4),
        (entry.start + entry.copied) * 4,
      );
      entry.copied = entry.count;
    }
    const attributes = unpackVoxelAttributes(entry.page.data.array as Uint32Array, entry.count, entry.start);
    for (const [name, attribute] of Object.entries(attributes)) entry.mesh.geometry.setAttribute(name, attribute);
    this.root.needsUpdate = true;
  }
  private remove(entry: Entry, restore: boolean) {
    if (restore) this.restoreAttributes(entry);
    entry.geometry.removeEventListener('dispose', entry.onDispose);
    this.entries.delete(entry.mesh); entry.page.entries.delete(entry);
    if (entryOf(entry.mesh) === entry) setEntry(entry.mesh, undefined);
    if (!entry.attributes && !entry.prepacked) this.residentFaces -= entry.count;
    if (entry.blockTests) {
      const cache = entry.blockTests;
      this.stats.blockCacheBytes -= cache.distance.byteLength + cache.facing.byteLength + cache.covered.byteLength + (cache.clusters?.bytes ?? 0) + (cache.tree?.bytes ?? 0) + (cache.coveredPrefix?.byteLength ?? 0);
      entry.blockTests = undefined;
    }
    const ranges = entry.page.free;
    ranges.push({ start: entry.start, count: entry.allocated }); ranges.sort((a, b) => a.start - b.start);
    for (let i = ranges.length - 2; i >= 0; i--) if (ranges[i].start + ranges[i].count === ranges[i + 1].start) {
      ranges[i].count += ranges[i + 1].count; ranges.splice(i + 1, 1);
    }
  }
  private disposePage(page: Page) {
    // A short-lived spill page during a fade must not pin its storage via
    // the allocation hints of a tile that has since left the world.
    for (let i = 0; i < this.tilePages.length; i++) if (this.tilePages[i] === page) this.tilePages[i] = undefined;
    this.releasePage(page);
    this.pages.splice(this.pages.indexOf(page), 1);
  }
  private releasePage(page: Page) {
    for (const mesh of page.runs) { mesh.removeFromParent(); mesh.geometry.dispose(); }
    for (const material of new Set<THREE.Material>([page.mesh.material,
      page.mesh.userData.opaqueMaterial, page.mesh.userData.maskedMaterial, ...[...page.varyingMaterials?.values() ?? []].flat()].filter(Boolean))) material.dispose();
    for (const release of page.release) release(); page.release.clear(); page.releaseMap.clear();
  }
  /** Cheap check for the visibility-only path: a resident source whose fade
   * coverage, material, count or origin changed without a membership event
   * must leave the arena before the next draw. */
  private residentEntryStale() {
    for (const entry of this.entries.values()) {
      const mesh = entry.mesh;
      if (entry.invalid || !this.eligible(mesh) || entry.count !== mesh.geometry.instanceCount
        || !entry.origin.equals(mesh.userData.voxelOrigin)) return true;
    }
    return false;
  }

  private updateDrawing(sources: VoxelFaceMesh[]) {
    // Compare before overwriting each slot. Shrinking drops retired meshes
    // even if there are no further updates after the last fade.
    const drawing = this.drawing, materials = this.drawingMaterials;
    const previousCount = drawing.length;
    let unchanged = !this.visibilityDirty && this.previousGrouping === this.groupPageDraws;
    let count = 0;
    for (const mesh of sources) if (mesh.visible) {
      const entry = entryOf(mesh);
      const draw = entry && !entry.attributes && !entry.prepacked ? entry : mesh;
      if (draw !== drawing[count] || mesh.material !== materials[count]) unchanged = false;
      drawing[count] = draw;
      materials[count++] = mesh.material;
    }
    if (count !== previousCount) unchanged = false;
    drawing.length = materials.length = count;
    // Streaming can replace or reorder tiles behind the idle cursor. Already
    // prepared trees are skipped when walking the new list.
    if (!unchanged) this.warmIndex = 0;
    this.previousGrouping = this.groupPageDraws;
    return unchanged;
  }

  private updateSources() {
    const sources = this.sources;
    // Retiring an invisible source can leave the visible drawing unchanged.
    // Drop its grouping references even if sync skips the next assembly.
    if (this.changedSources.size) {
      this.groupedSources.length = this.groupedKeys.length = this.groupedOrder.length = 0;
    }
    // Child events also cover pooled meshes re-entering with an older ID.
    // Keep the same order as a full sort without scanning and allocating a
    // new list for every single-tile publication.
    if (this.incrementalMaintenance && sources.length && this.changedSources.size
      && this.changedSources.size <= 64) {
      for (const mesh of this.changedSources) {
        let lo = 0, hi = sources.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (sourceOrder(sources[mid]) < sourceOrder(mesh)) lo = mid + 1;
          else hi = mid;
        }
        const member = mesh.parent === this.root && !mesh.userData.voxelArena;
        if (sources[lo] === mesh) {
          if (!member) sources.splice(lo, 1);
        } else if (member) sources.splice(lo, 0, mesh);
      }
    } else {
      let count = 0;
      for (const mesh of this.root.children as VoxelFaceMesh[]) if (!mesh.userData.voxelArena) sources[count++] = mesh;
      sources.length = count;
      sources.sort((a, b) => sourceOrder(a) - sourceOrder(b));
    }
    this.sourcesDirty = false; this.ordersDirty = true;
    this.stats.sourceListBuilds++;
  }

  restoreSources() {
    for (const mesh of this.hidden) mesh.visible = true;
    this.hidden.length = 0;
    this.hiddenInDrawOrder = false;
  }
  idle() {
    this.stats.copyFaces = this.stats.copyMs = this.stats.mapWrites = this.stats.mapSpanBytes = this.stats.mapUploadBytes = 0;
    if (this.guardMode !== 'idle' || this.visibilityDirty || !this.progressiveRefresh || !this.visibilityEnabled
      || this.occlusion || this.residentFaces < ARENA_COPY_FACES || this.warmIndex >= this.drawing.length) return;
    // The GPU already has the tight idle map. Use the tree's existing scratch
    // space to prepare one wider movement query over several quiet frames.
    // Stop after one sweep. Never allocate a second map or change a draw.
    const deadline = performance.now() + .25;
    const flatten = !this.flatBlockCulling || getWorldProjection() !== 'flat';
    while (this.warmIndex < this.drawing.length) {
      const item = this.drawing[this.warmIndex++];
      const cache = 'page' in item ? item.blockTests : undefined;
      if (cache?.tree && !cache.preparedView && cache.treeView === this.viewEpoch) {
        cache.tree.select(this.camera, this.frustum, this.turnTranslation + 2, this.motionViewReuse.angular,
          flatten, this.turnStamp(this.positionEpoch + 1), cache.distance, cache.facing,
          cache.treeMasked ? cache.coveredPrefix : undefined, this.planeLengths, this.localOffset + MOTION_OFFSET_GUARD);
        this.stats.positionBlockTests += cache.tree.positionTests;
        cache.preparedView = true;
        if ('page' in item && item.page.map.itemSize === 1 && item.visibility?.view === this.viewEpoch
          && !this.emptyFrustum && !this.torusBackfaceCulling) {
          const { masked, mask } = item.visibility;
          // Only the CPU scratch list changes. The published tight map lives
          // in page.map until the next sync checks the guard and mask.
          this.packSelection(item, masked, mask, cache, this.turnStamp(this.viewEpoch));
        }
      }
      if (this.warmIndex % 16 === 0 && performance.now() >= deadline) break;
    }
  }
  /** visibilityOnly skips source adoption and bookkeeping. It still validates
   * resident entries (eligibility, count, origin), while membership changes and
   * geometry disposal mark maintenance dirty. Public/default calls validate everything. */
  sync(
    budgetMs = ARENA_COPY_MS,
    budgetFaces = ARENA_COPY_FACES,
    visibilityOnly = false,
    residentsClean = false,
    maxRefreshSlices = REFRESH_SLICES,
    cameraOnly = false,
  ) {
    this.stats.mapWrites = this.stats.mapSpanBytes = this.stats.mapUploadBytes = 0;
    if (this.sourcesDirty || !this.incrementalMaintenance) this.updateSources();
    const sources = this.sources;
    if (!this.incrementalMaintenance || !visibilityOnly || this.maintenanceDirty || this.hasPendingWork
      || (!residentsClean && this.residentEntryStale())) {
      cameraOnly = false;
      this.maintenanceDirty = false; this.stats.maintenancePasses++;
      // The voxel layer owns immutable residents. An ordinary packet can only
      // affect added, removed or disposed slots. Keep full validation for
      // external callers, layout changes, and partially copied attributes.
      const changes = residentsClean && this.incrementalMaintenance && !this.hasPendingWork
        && this.orders.size && this.changedSources.size ? this.changedSources : null;
      const candidates = changes ? sources.filter(mesh => changes.has(mesh)) : sources;
      if (this.ordersDirty || !this.incrementalMaintenance) {
        this.ordersDirty = false;
        for (const mesh of changes ?? this.orders.keys()) if (mesh.parent !== this.root || mesh.userData.voxelArena) {
          const order = this.orders.get(mesh);
          if (order !== undefined) { mesh.renderOrder = order; this.orders.delete(mesh); }
        }
        for (const mesh of candidates) {
          if (!this.orders.has(mesh)) { this.orders.set(mesh, mesh.renderOrder); mesh.renderOrder = sourceOrder(mesh); }
        }
      }
      for (const source of changes ?? this.entries.keys()) {
        const entry = this.entries.get(source);
        if (!entry) continue;
        const mesh = entry.mesh, attributes = mesh.geometry.attributes, pending = entry.attributes;
        const settled = !pending && !entry.prepacked;
        // Pending entries must still own the attributes being copied; resident
        // ones must not have received new ones. The fresh source list holds
        // exactly the root's non-arena children.
        let replaced = false;
        for (let i = 0; i < names.length && !replaced; i++) {
          const attribute = attributes[names[i]];
          replaced = pending ? attribute !== pending[i] || pending[i].version !== entry.versions[i] : settled && !!attribute;
        }
        const member = mesh.parent === this.root;
        if (!member || entry.invalid || replaced || !this.eligible(mesh)
          || entry.count !== mesh.geometry.instanceCount || !entry.origin.equals(mesh.userData.voxelOrigin)) {
          this.remove(entry, member && !replaced && entry.count === mesh.geometry.instanceCount);
        }
      }
      this.changedSources.clear();
      const started = performance.now(); let copied = 0, pending = 0;
      for (const mesh of candidates) {
        if (!this.eligible(mesh)) continue;
        let entry = entryOf(mesh);
        if (entry && !entry.attributes && !entry.prepacked) continue;
        const directPrepacked = !mesh.geometry.getAttribute(names[0])
          && mesh.geometry.userData.voxelArenaRecords instanceof Uint32Array;
        // Firefox's coarse clock can exhaust the soft time budget while merely
        // scanning settled/hidden sources. Always permit one bounded copy so a
        // source at the end of that list cannot starve the entry gate forever.
        // Geometry-less prepacked worker tiles adopt in one fast memcpy so they
        // never linger without fallback attributes.
        if (!directPrepacked && (copied >= budgetFaces || (copied > 0 && performance.now() - started >= budgetMs))) {
          pending++;
          continue;
        }
        entry ??= this.allocate(mesh) ?? undefined;
        if (!entry) continue;
        const out = entry.page.data.array as Uint32Array, from = entry.copied;
        const until = entry.prepacked && !entry.attributes
          ? entry.count
          : Math.min(entry.count, from + Math.min(entry.prepacked ? 65536 : 4096, Math.max(1, budgetFaces - copied)));
        if (entry.prepacked) {
          out.set(entry.prepacked.subarray(from * 4, until * 4), (entry.start + from) * 4);
        } else {
          const [offset, span, direction, emission, colors] = entry.attributes!;
          const packed = colors.array, colorSize = colors.itemSize;
          if ([offset, span, direction, emission].every(a => !a.normalized && !(a as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute)) {
            // Plain attributes: the accessors below reduce to these array reads.
            const o = offset.array, s = span.array, d = direction.array, e = emission.array;
            const offsetSize = offset.itemSize, spanSize = span.itemSize, directionSize = direction.itemSize, emissionSize = emission.itemSize;
            for (let i = from; i < until; i++) {
              const at = (entry.start + i) * 4, c = i * colorSize, oi = i * offsetSize, si = i * spanSize;
              out[at] = o[oi] | (o[oi + 1] << 16);
              out[at + 1] = o[oi + 2] | (s[si] << 16);
              out[at + 2] = s[si + 1] | (d[i * directionSize] << 16) | (e[i * emissionSize] << 24);
              out[at + 3] = packed[c] | (packed[c + 1] << 8) | (packed[c + 2] << 16) | 0xff000000;
            }
          } else for (let i = from; i < until; i++) {
            const at = (entry.start + i) * 4, c = i * colorSize;
            out[at] = offset.getX(i) | (offset.getY(i) << 16);
            out[at + 1] = offset.getZ(i) | (span.getX(i) << 16);
            out[at + 2] = span.getY(i) | (direction.getX(i) << 16) | (emission.getX(i) << 24);
            out[at + 3] = packed[c] | (packed[c + 1] << 8) | (packed[c + 2] << 16) | 0xff000000;
          }
        }
        entry.copied = until; copied += until - from;
        entry.page.data.addUpdateRange((entry.start + from) * 4, (until - from) * 4); entry.page.data.needsUpdate = true;
        if (until === entry.count) {
          if (entry.attributes) {
            // Notify Three before deleting attributes so every renderer releases its
            // buffers and invalidates cached bindings. No second terrain copy stays.
            entry.releasing = true; mesh.geometry.dispose(); entry.releasing = false;
            names.forEach(name => mesh.geometry.deleteAttribute(name)); entry.attributes = undefined;
            // The renderer adapter drops cached CPU arrays after geometry disposal.
            (mesh.geometry as any).dispatchEvent({ type: 'voxelarenaretire' });
          }
          entry.prepacked = undefined;
          delete mesh.geometry.userData.voxelArenaRecords;
          this.residentFaces += entry.count;
          this.root.needsUpdate = true;
        } else pending++;
      }
      Object.assign(this.stats, { copyFaces: copied, copyMs: performance.now() - started, pendingSources: pending,
        residentFaces: this.residentFaces, bytes: 0, mapUploadBytes: 0, releasedSourceBytes: this.residentFaces * 32 });
      this.stats.maxCopyMs = Math.max(this.stats.maxCopyMs, this.stats.copyMs);
      for(const page of [...this.pages]) {
        if(!page.entries.size) {this.disposePage(page);continue;}
        this.stats.bytes += page.data.array.byteLength + page.map.array.byteLength + (page.mesh.geometry.index?.array.byteLength ?? 0);
      }
      this.stats.pages = this.pages.length;
    } else this.idle();
    // A camera-only update changes block selection but keeps source visibility,
    // materials and page assignments. Reuse the previous ordered source list.
    const reuse = cameraOnly && this.visibilityDirty && this.previousGrouping === this.groupPageDraws
      && (!this.groupPageDraws || this.groupedOrder.length === sources.length);
    // The ordered hidden array contains exactly the submitted sources when
    // all active meshes were merged. Any unmerged draw is an ordering barrier.
    const replay = reuse && this.hiddenInDrawOrder && this.hidden.length === this.drawing.length;
    if (!replay && this.hidden.length) this.restoreSources();
    if (!reuse && this.updateDrawing(sources)) {
      for(const item of this.drawing) if('page' in item) {item.mesh.visible=false;this.hidden.push(item.mesh);}
      return;
    }
    // A migration refreshes the stale entries in at most refreshSlices syncs.
    if (this.staleEpoch >= 0 && this.refreshSlices > maxRefreshSlices) {
      this.refreshSlices = Math.max(1, maxRefreshSlices);
    }
    const work = this.pendingCost || this.entries.size * REFRESH_TILE_COST
      + (this.residentFaces + REFRESH_VISIBLE_COST * this.stats.paddedFaces) / BLOCK;
    const stage = replay && this.drawnCoverageEpoch === this.coverageEpoch;
    // The final slice must also assemble runs, compact the map and upload it.
    // Shift a quarter slice of selection work into the earlier CPU-only frames.
    const slices = this.refreshSlices - (stage ? .25 : 0);
    this.refreshBudget = this.staleEpoch >= 0 && this.refreshSlices > 1
      ? Math.max(REFRESH_MIN_ENTRIES * (REFRESH_TILE_COST + 1), work / slices) : Infinity;
    // A near handoff or publication also rebuilds the live map. If there
    // is time for another slice before the final upload, halve the first
    // slice only. Changed entries cannot reuse the retiring selection.
    if (!stage && !this.pendingCost && this.staleEpoch >= 0 && this.refreshSlices >= 3) this.refreshBudget *= .5;
    if (this.staleEpoch >= 0) this.refreshSlices = Math.max(1, this.refreshSlices - 1);
    // During camera-only migration, prepare CPU selections without moving
    // the live GPU map. The old commands cover *this* view until setView
    // expires their guard. Publish once at the end, or immediately on a
    // change of coverage, source membership, projection or a sudden turn.
    if (stage && this.refreshBudget < Infinity) {
      const budget = this.refreshBudget;
      // Neighbors sit together in draw order. Visit a column at a time
      // across equal strips to spread dense districts across CPU slices.
      // Leave a short remainder at the end. GPU order stays unchanged.
      const width = Math.floor(this.hidden.length / REFRESH_STRIPES);
      while (this.refreshCursor < this.hidden.length && this.refreshBudget > 0) {
        const i = this.refreshCursor++;
        const index = i < width * REFRESH_STRIPES ? (i % REFRESH_STRIPES) * width + Math.floor(i / REFRESH_STRIPES) : i;
        const mesh = this.hidden[index];
        this.visibleBlocks(entryOf(mesh)!, mesh.material === mesh.userData.maskedMaterial);
      }
      if (this.refreshCursor < this.hidden.length) {
        this.refreshPending = this.hidden.length - this.refreshCursor;
        this.pendingCost = Math.max(1, work - (budget - this.refreshBudget));
        return;
      }
    }
    this.refreshCursor = 0;
    this.refreshPending = this.pendingCost = 0;
    this.drawnCoverageEpoch = this.coverageEpoch;
    this.visibilityDirty = false;
    Object.assign(this.stats,{visibleFaces:0,paddedFaces:0,drawnFaces:0,instancePaddingFaces:0,draws:0,sourceDraws:0,backFaces:0,outsideFaces:0,coveredFaces:0,occludedFaces:0});
    const stream: (VoxelFaceMesh | THREE.Material)[] = [], streamCounts: number[] = [];
    const previousPass = this.mapPass++;
    const changed = this.changedScratch;
    changed.clear();
    for (const page of this.pages) page.writtenBlocks = page.activeRuns = 0;
    let hasMasked = false;
    let lastPage: Page | null = null, run: VoxelFaceMesh | null = null;
    let lastMaterial: THREE.Material | null = null;
    let lastCoverage: THREE.Vector2 | undefined;
    // Both storage page and mask pipeline must match to share a draw.
    // Use two stable keys per page, retaining the same spatial dependencies.
    const groupKey = (mesh: VoxelFaceMesh) => {
      const entry = entryOf(mesh);
      if (!entry || entry.attributes || entry.prepacked) return mesh;
      return mesh.material === mesh.userData.maskedMaterial ? entry.page.mesh : entry.page;
    };
    if (!reuse && this.groupPageDraws && (sources.length !== this.groupedSources.length
      || sources.some((mesh, i) => mesh !== this.groupedSources[i] || groupKey(mesh) !== this.groupedKeys[i]))) {
      this.groupedSources.length = this.groupedKeys.length = sources.length;
      for (let i = 0; i < sources.length; i++) {
        this.groupedSources[i] = sources[i];
        this.groupedKeys[i] = groupKey(sources[i]);
      }
      orderVoxelPages(sources, groupKey, mesh => mesh.userData.voxelTile, this.groupedOrder);
    }
    const drawSources = replay ? this.hidden : this.groupPageDraws ? this.groupedOrder : sources;
    const ordered = !replay && this.groupPageDraws && drawSources.some(mesh => mesh.userData.voxelTile !== undefined);
    for (let drawIndex = 0; drawIndex < drawSources.length; drawIndex++) {
      const mesh = drawSources[drawIndex];
      if (!replay) {
        mesh.renderOrder = ordered ? sourceOrder(sources[0]) + drawIndex : sourceOrder(mesh);
        if (!mesh.visible) continue;
      }
      const entry = entryOf(mesh);
      if (!entry || entry.attributes || entry.prepacked) { lastPage = null; stream.push(mesh); continue; }
      const page = entry.page, at = page.writtenBlocks;
      const masked = mesh.material === mesh.userData.maskedMaterial;
      if (masked) hasMasked = true;
      const visible = this.visibleBlocks(entry, masked);
      this.stats.visibleFaces += visible.faces; this.stats.backFaces += visible.back;
      this.stats.outsideFaces += visible.outside; this.stats.coveredFaces += visible.covered;
      this.stats.occludedFaces += visible.occluded;
      this.stats.sourceDraws++;
      if (!replay) { mesh.visible = false; this.hidden.push(mesh); }
      // An empty block list is no draw and must not split two otherwise
      // contiguous runs from the same page/material.
      if (!visible.blocks) continue;
      const drawMaterial = (masked ? page.mesh.userData.maskedMaterial : page.mesh.userData.opaqueMaterial) ?? page.mesh.material;
      // A fading generation keeps its packed storage. Its masked shader reads
      // the live dither interval as a per-draw uniform, including bundle replays.
      // Keep unrelated intervals separate even if both are currently [0, 1].
      const coverage = mesh.userData.voxelTransitioning ? mesh.userData.terrainCoverage : undefined;
      if (lastPage !== page || lastMaterial !== drawMaterial || lastCoverage !== coverage) {
        const index = page.activeRuns++;
        if (!page.runs[index]) this.root.add(this.createRun(page, drawMaterial));
        run = page.runs[index];
        stream.push(run, drawMaterial);
        run.material = drawMaterial;
        run.userData.terrainCoverage = coverage;
        run.userData.voxelArenaBase = at; run.renderOrder = mesh.renderOrder; run.visible = true;
        // Remember the old count before assembling this run.
        run.userData.voxelArenaOldCount = run.userData.voxelArenaFaces ?? 0; run.userData.voxelArenaFaces = 0;
        lastPage = page;
        lastMaterial = drawMaterial;
        lastCoverage = coverage;
      }
      const n = at + visible.blocks;
      const uploaded = entry.uploaded;
      // Only consecutive assemblies may reuse a span: while an entry was
      // hidden, another entry could have overwritten its old page location.
      if (!this.incrementalMapUploads || !uploaded || uploaded.map !== page.map
        || uploaded.start !== at || uploaded.revision !== visible.revision || uploaded.pass !== previousPass) {
        const stride = page.map.itemSize === 1 ? 1 : this.mapStride, start = at * stride;
        let from = 0, end = visible.blocks * stride;
        // Keep the equivalent single-span cost for this exact publication
        // schedule. Independent worker runs can group packets differently.
        let patch = changed.get(page);
        if (!patch) {
          patch = { start, end: start + end, ranges: [] };
          changed.set(page, patch);
        } else patch.end = start + end;
        // Prefix/suffix are safe to compare only against this same resident
        // span. Compaction, visibility gaps and storage changes force a copy.
        if (this.localMapUpdates && this.incrementalMapUploads && uploaded?.map === page.map
          && uploaded.start === at && uploaded.pass === previousPass && visible.blocks >= 16) {
          const previous = page.map.array, next = visible.map;
          const limit = Math.min(uploaded.blocks, visible.blocks) * stride;
          while (from < limit && previous[start + from] === next[from]) from += stride;
          if (end === limit) while (end > from && previous[start + end - stride] === next[end - stride]) end -= stride;
        }
        if (end > from) {
          page.map.array.set(!from && end === visible.map.length ? visible.map : visible.map.subarray(from, end), start + from);
          const ranges = patch.ranges;
          if (!this.localMapUpdates && ranges.length) ranges[0].count = start + end - ranges[0].start;
          else dirtyMapRange(ranges, start + from, end - from);
        }
      }
      if (uploaded) {
        uploaded.blocks = visible.blocks; uploaded.map = page.map; uploaded.start = at; uploaded.revision = visible.revision; uploaded.pass = this.mapPass;
      } else {
        entry.uploaded = { blocks: visible.blocks, map: page.map, start: at, revision: visible.revision, pass: this.mapPass };
      }
      run!.userData.voxelArenaFaces += (n - at) * BLOCK; page.writtenBlocks = n;
    }
    this.hiddenInDrawOrder = true;
    this.hasMaskedDrawing = hasMasked;
    for (const page of [...this.pages]) {
      if (!page.entries.size) { this.disposePage(page); continue; }
      for (let i = 0; i < page.runs.length; i++) {
        const mesh = page.runs[i];
        if (i >= page.activeRuns) mesh.visible = false;
        this.updateDrawRange(mesh);
        if (i < page.activeRuns) {
          streamCounts.push(mesh.geometry.instanceCount, mesh.geometry.drawRange.count);
          this.stats.drawnFaces += this.blockInstancing
            ? mesh.geometry.instanceCount * this.instanceFaces : mesh.userData.voxelArenaFaces;
        }
      }
      const patch = changed.get(page);
      if (patch) this.stats.mapSpanBytes += (patch.end - patch.start) * 4;
      if (patch?.ranges.length) {
        const { ranges } = patch;
        // Preserve ranges queued by another sync before the renderer uploads.
        for (const range of ranges) {
          page.map.addUpdateRange(range.start, range.count);
          this.stats.mapUploadBytes += range.count * 4;
        }
        this.stats.mapWrites += ranges.length;
        page.map.needsUpdate = true;
      }
      this.stats.paddedFaces += page.writtenBlocks * BLOCK;
      this.stats.draws += page.activeRuns;
    }
    this.stats.instancePaddingFaces = this.stats.drawnFaces - this.stats.paddedFaces;
    this.stats.pages = this.pages.length;
    // Recorded commands hold the ordered draws, their pipelines and counts.
    // A run's map base, face count and absolute render order reach the GPU
    // through per-object uniforms and sorting, which replays refresh anyway.
    if (stream.length !== this.stream.length || streamCounts.length !== this.streamCounts.length
      || stream.some((item, i) => item !== this.stream[i]) || streamCounts.some((count, i) => count !== this.streamCounts[i])) {
      this.root.needsUpdate = true;
    }
    this.stream = stream; this.streamCounts = streamCounts;
    if (this.refreshPending === 0) this.staleEpoch = -1;
    else this.visibilityDirty = true;
  }
  dispose(restore = true) {
    this.clearWarmupPages();
    this.root.removeEventListener('childadded', this.sourceMembershipChanged);
    this.root.removeEventListener('childremoved', this.sourceMembershipChanged);
    this.restoreSources();
    for (const entry of this.entries.values()) this.remove(entry, restore && entry.mesh.parent === this.root);
    for (const page of [...this.pages]) this.disposePage(page);
    for (const [mesh, order] of this.orders) mesh.renderOrder = order;
    this.orders.clear(); this.root.needsUpdate = true;
    this.sources = []; this.changedSources.clear(); this.sourcesDirty = this.maintenanceDirty = true;
    this.drawing = []; this.drawingMaterials = [];
    this.groupedSources = []; this.groupedKeys = []; this.groupedOrder = [];
    this.changedScratch.clear();
    this.stream = []; this.streamCounts = []; this.staleEpoch = -1; this.refreshPending = 0;
    this.ordersDirty = true;
    this.surfaceProxies = new WeakMap();
  }
}
