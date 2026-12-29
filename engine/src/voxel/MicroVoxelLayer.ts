import { createVoxelTranslucentMaterial } from '../render/VoxelTranslucency.ts';
import { MicroPartitionDraw, partitionMesh, type MicroBatchPart } from '../render/MicroPartitionDraw.ts';
import { CollisionBoxIndex, mergeCollisionCells, type CollisionBounds } from '../physics/CollisionGeometry.ts';
import * as THREE from 'three/webgpu';
import { getTerrainKernels } from '../wasm/TerrainKernels.ts';
import { linearSrgbLookup } from '../wasm/ColorLookup.ts';
import { MicroRenderBatches } from '../render/MicroRenderBatches.ts';
import { DEFAULT_BLOCK_COLOR, normalizeColor } from './BlockTypes.ts';
import {
  VoxelMaterialIds,
  isEmissiveVoxelMaterial,
  isMetalVoxelMaterial,
  isTranslucentVoxelMaterial,
  normalizeVoxelMaterialId,
  voxelMaterialRenderBucket,
  voxelMaterialAlphaByte,
} from './VoxelMaterials.ts';
import { createVoxelEmissiveMaterial } from '../render/VoxelEmission.ts';
import { createVoxelSolidMaterial } from '../render/VoxelMetal.ts';
import type { MicroMeshRequest, MicroMeshResult } from './MicroMeshSnapshot.ts';
import { MicroMeshCache, type MicroMeshCandidate } from './MicroMeshCache.ts';
import {
  TORUS_SIZE_X,
  TORUS_SIZE_Z,
  unwrapPeriodicNear,
  wrapMicroX,
  wrapMicroZ
} from '../torus/TorusWorld.ts';

import { MICRO_DIVISIONS, MICRO_MESH_CHUNK_SIZE, MICRO_SIZE } from './MicroGrid.ts';
import { GeneratedMicroPartition, microPartitionOrigin } from './GeneratedMicroPartition.ts';
import { EpochMap, EpochSet, type MutationEpoch } from './MutationEpoch.ts';
import { NearTerrainBatches } from '../render/NearTerrainBatches.ts';
export { MICRO_DIVISIONS, MICRO_SIZE } from './MicroGrid.ts';
const STANDARD_CHUNK_MICRO_SIZE = 16 * MICRO_DIVISIONS;
const MICRO_MESH_CHUNKS_PER_STANDARD_AXIS = STANDARD_CHUNK_MICRO_SIZE / MICRO_MESH_CHUNK_SIZE;
const MICRO_WORLD_SIZE_X = TORUS_SIZE_X * MICRO_DIVISIONS;
const MICRO_WORLD_SIZE_Z = TORUS_SIZE_Z * MICRO_DIVISIONS;
const MESH_COLUMNS_X = MICRO_WORLD_SIZE_X / MICRO_MESH_CHUNK_SIZE;
const MESH_COLUMNS_Z = MICRO_WORLD_SIZE_Z / MICRO_MESH_CHUNK_SIZE;

const POSITIVE_QUAD = [[0, 0], [1, 0], [1, 1], [0, 1]] as const;
const NEGATIVE_QUAD = [[0, 0], [0, 1], [1, 1], [1, 0]] as const;
const PARTITION_OFFSETS = [[0, 0, 0], [-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]] as const;
const MESH_TIME_CHECK_INTERVAL = 256;
// Outstanding snapshots per mesh worker; the queue bound scales with the pool.
const MAX_PENDING_MICRO_BUILDS = 16;
// Empty-to-empty partitions allowed per counted build in one updateMesh call.
const EMPTY_PARTITIONS_PER_COUNTED_BUILD = 16;
// Bound a single post-fade disposal. Dense buildings use the normal queue.
const MAX_IMMEDIATE_RETIRE_PARTITIONS = 128;
/** Browser mesh workers: enough to overlap snapshot packing without starving
 * terrain generation, rendering or the page on small devices. */
export function defaultMicroMeshWorkerCount(hardwareConcurrency = globalThis.navigator?.hardwareConcurrency ?? 1) {
  return Math.max(1, Math.min(MAX_MICRO_MESH_WORKERS, Math.floor((Number(hardwareConcurrency) || 1) / 4)));
}
// A third worker measured no faster than two: with two, the outstanding
// queue never reached its bound and snapshot packing on the main thread
// became the limit (client/docs/performance-streaming-2026-11-11.md).
const MAX_MICRO_MESH_WORKERS = 2;
// A loading AOI keeps tens of thousands of dirty partitions while new ones
// arrive almost every slice, roughly nearest-first from the terrain worker.
// Re-sorting the whole queue on each arrival cost more main-thread time than
// packing and publishing combined, so arrivals alone re-sort at most this
// often. Focus changes still re-sort at once; direct edits are moved to the
// front by prioritizeMeshAt and never wait for a sort.
export const MESH_QUEUE_RESORT_INTERVAL_MS = 100;

type MeshBuildPhase = 'scan' | 'mask' | 'greedy' | 'write' | 'wasm-pack' | 'wasm-mesh' | 'worker-pack';

type MicroMeshBuildJob = {
  chunkKey: string;
  /** Pool worker that owns this snapshot while it is outstanding. */
  worker?: Worker;
  standardChunkKey: string;
  revision: number;
  collisionRevision: number;
  chunkCx: number;
  chunkCz: number;
  originMx: number;
  originMz: number;
  phase: MeshBuildPhase;
  cellIterator: Iterator<number> | null;
  minMicroY: number;
  maxMicroY: number;
  dimensions: [number, number, number] | null;
  axis: number;
  slice: number;
  u: number;
  v: number;
  maskWidth: number;
  maskHeight: number;
  mask: Uint32Array | null;
  maskDir: Uint8Array | null;
  maskIndex: number;
  greedyIndex: number;
  quads: number[];
  positions: Uint16Array | null;
  normals: Int8Array | null;
  colors: Uint8Array | null;
  indices: Uint16Array | Uint32Array | null;
  writeQuadIndex: number;
  materialIndexCounts: [number, number, number];
  halo: Uint32Array | null;
  haloIndex: number;
  interactive: boolean;
  snapshotStep: number;
  snapshotBuffer: Uint32Array | null;
  snapshotLength: number;
  cacheCandidate?: MicroMeshCandidate;
  colorManagementEnabled: boolean;
};

type DeferredMeshPublication = {
  job: MicroMeshBuildJob;
  mesh: THREE.Mesh | null;
  barrierKey: string;
};

export type MicroChunkClearCursor = {
  targetMeshChunks: string[];
  /** Sources before detachment, indexed like targetMeshChunks for edge checks. */
  removedGenerated?: GeneratedMicroPartition[];
  cellIterators: Iterator<number>[];
  /** The mesh chunk whose cells each iterator walks. */
  iteratorKeys?: string[];
  iteratorIndex: number;
  removed: number;
  complete: boolean;
};

// All valid micro coordinates fit exactly in JavaScript's 53-bit integer
// range. Numeric occupancy keys avoid allocating six strings per cell while
// rebuilding a large mesh.
function packedMicroKey(mx: number, my: number, mz: number): number {
  const wrappedX = mx >= 0 && mx < MICRO_WORLD_SIZE_X ? mx : wrapMicroX(mx);
  const wrappedZ = mz >= 0 && mz < MICRO_WORLD_SIZE_Z ? mz : wrapMicroZ(mz);
  return (my * MICRO_WORLD_SIZE_Z + wrappedZ) * MICRO_WORLD_SIZE_X + wrappedX;
}

function unpackMicroKey(value: number): [number, number, number] {
  // Floor-modulo, so a (layer-level) negative my also round-trips.
  const mx = (value % MICRO_WORLD_SIZE_X + MICRO_WORLD_SIZE_X) % MICRO_WORLD_SIZE_X;
  const plane = (value - mx) / MICRO_WORLD_SIZE_X;
  const mz = (plane % MICRO_WORLD_SIZE_Z + MICRO_WORLD_SIZE_Z) % MICRO_WORLD_SIZE_Z;
  const my = (plane - mz) / MICRO_WORLD_SIZE_Z;
  return [mx, my, mz];
}

type GeneratedCells = { partitions: Map<number, GeneratedMicroPartition>; cells: number; materials: number };

/** Keep canonical string-keyed reads over mutable cells and indexed terrain. */
class PackedCellMap implements ReadonlyMap<string, number> {
  private readonly packed: ReadonlyMap<number, number>;
  private readonly generated: GeneratedCells;
  private readonly material: boolean;

  constructor(packed: ReadonlyMap<number, number>, generated: GeneratedCells, material = false) {
    this.packed = packed;
    this.generated = generated;
    this.material = material;
  }

  getPacked(packed: number): number | undefined {
    const edited = this.packed.get(packed);
    if (edited !== undefined || !this.generated.partitions.size) return edited;
    const value = this.generated.partitions.get(microPartitionOrigin(packed))?.valueAt(packed);
    if (value === undefined) return undefined;
    return this.material ? (value >>> 24) || undefined : value & 0xffffff;
  }
  private static packedKeyOf(cellKey: string): number | undefined {
    if (typeof cellKey !== 'string') return undefined;
    const first = cellKey.indexOf(','), second = cellKey.indexOf(',', first + 1);
    if (first < 0 || second < 0 || cellKey.indexOf(',', second + 1) >= 0) return undefined;
    const mx = Number(cellKey.slice(0, first)), my = Number(cellKey.slice(first + 1, second)), mz = Number(cellKey.slice(second + 1));
    if (!(mx >= 0 && mx < MICRO_WORLD_SIZE_X && mz >= 0 && mz < MICRO_WORLD_SIZE_Z)
      || !Number.isInteger(mx) || !Number.isInteger(my) || !Number.isInteger(mz)
      || `${mx},${my},${mz}` !== cellKey) return undefined;
    return packedMicroKey(mx, my, mz);
  }
  get size() { return this.packed.size + (this.material ? this.generated.materials : this.generated.cells); }
  get(cellKey: string) {
    const packed = PackedCellMap.packedKeyOf(cellKey);
    return packed === undefined ? undefined : this.getPacked(packed);
  }
  has(cellKey: string) {
    const packed = PackedCellMap.packedKeyOf(cellKey);
    return packed !== undefined && this.getPacked(packed) !== undefined;
  }
  private *packedEntries(): IterableIterator<[number, number]> {
    yield* this.packed;
    for (const partition of this.generated.partitions.values()) for (const i of partition.offsets()) {
      const token = partition.records[i + 3];
      const value = this.material ? token >>> 24 : token & 0xffffff;
      if (!this.material || value) yield [partition.packedKey(i), value];
    }
  }
  *entries(): MapIterator<[string, number]> {
    for (const [packed, value] of this.packedEntries()) {
      const [mx, my, mz] = unpackMicroKey(packed);
      yield [`${mx},${my},${mz}`, value];
    }
  }
  *keys(): MapIterator<string> { for (const [cellKey] of this.entries()) yield cellKey; }
  *values(): MapIterator<number> { for (const [, value] of this.packedEntries()) yield value; }
  forEach(visit: (value: number, key: string, map: ReadonlyMap<string, number>) => void, thisArg?: unknown) {
    for (const [cellKey, value] of this.entries()) visit.call(thisArg, value, cellKey, this);
  }
  [Symbol.iterator]() { return this.entries(); }
}

function unpackMicroY(value: number): number {
  return Math.floor(value / MICRO_WORLD_SIZE_X / MICRO_WORLD_SIZE_Z);
}

function key(mx: number, my: number, mz: number) {
  return `${wrapMicroX(mx)},${my},${wrapMicroZ(mz)}`;
}

function meshChunkKey(mx: number, my: number, mz: number) {
  return `${Math.floor(wrapMicroX(mx) / MICRO_MESH_CHUNK_SIZE)},${Math.floor(wrapMicroZ(mz) / MICRO_MESH_CHUNK_SIZE)},${Math.floor(my / MICRO_MESH_CHUNK_SIZE)}`;
}

// Progress and publication checks map every dirty mesh key on each call, and
// a loading AOI holds thousands of them. Parsing the key each time cost more
// than a third of the entry screen's main-thread time.
const STANDARD_KEY_CACHE_LIMIT = 1 << 16;
const standardKeyByMeshKey = new Map<string, string>();

const meshCenterByKey = new Map<string, number>();

function wrappedMeshColumn(cx: number, cz: number) {
  return ((cx % MESH_COLUMNS_X + MESH_COLUMNS_X) % MESH_COLUMNS_X) * MESH_COLUMNS_Z
    + ((cz % MESH_COLUMNS_Z + MESH_COLUMNS_Z) % MESH_COLUMNS_Z);
}

function meshChunkHeight(meshKey: string) {
  return Number(meshKey.slice(meshKey.lastIndexOf(',') + 1));
}

/** Packed horizontal partition coordinates, cached per canonical key. */
function meshChunkColumn(meshKey: string): number {
  let packed = meshCenterByKey.get(meshKey);
  if (packed !== undefined) return packed;
  const first = meshKey.indexOf(',');
  const second = meshKey.indexOf(',', first + 1);
  const cx = Number(meshKey.slice(0, first));
  const cz = Number(meshKey.slice(first + 1, second < 0 ? undefined : second));
  packed = cx * MESH_COLUMNS_Z + cz;
  if (meshCenterByKey.size >= STANDARD_KEY_CACHE_LIMIT) meshCenterByKey.clear();
  meshCenterByKey.set(meshKey, packed);
  return packed;
}

function createMicroMeshWorker() {
  return new Worker(new URL('./MicroMeshWorker.ts', import.meta.url), { type: 'module', name: 'space-micro-mesh' });
}

function standardChunkKeyForMeshChunk(meshKey: string): string {
  let standardKey = standardKeyByMeshKey.get(meshKey);
  if (standardKey !== undefined) return standardKey;
  const first = meshKey.indexOf(',');
  const second = meshKey.indexOf(',', first + 1);
  const meshCx = Number(meshKey.slice(0, first));
  const meshCz = Number(meshKey.slice(first + 1, second < 0 ? undefined : second));
  standardKey = `${Math.floor(meshCx / MICRO_MESH_CHUNKS_PER_STANDARD_AXIS)},${Math.floor(meshCz / MICRO_MESH_CHUNKS_PER_STANDARD_AXIS)}`;
  if (standardKeyByMeshKey.size >= STANDARD_KEY_CACHE_LIMIT) standardKeyByMeshKey.clear();
  standardKeyByMeshKey.set(meshKey, standardKey);
  return standardKey;
}

export class MicroVoxelLayer {
  /** Advanced by every write that can change a published-collision read. */
  private readonly collisionReadEpoch: MutationEpoch = { value: 0 };
  private readonly cellValues: PackedCellMap;
  private readonly materialValues: PackedCellMap;
  get cells(): ReadonlyMap<string, number> { return this.cellValues; }
  get materials(): ReadonlyMap<string, number> { return this.materialValues; }
  parts: Map<string, string>;
  dirty: boolean;
  group: THREE.Group;
  /** Compatibility alias for callers that only need to know whether a mesh exists. */
  get mesh() {
    const first = this.publishedParts.values().next().value;
    return first ? partitionMesh(first) : null;
  }
  private readonly publishedParts = new Map<string, MicroBatchPart>();
  private inspectedMeshes?: WeakRef<Map<string, THREE.Mesh>>;
  get meshChunkCount() { return this.publishedParts.size; }
  getMeshChunk(key: string) {
    const part = this.publishedParts.get(key);
    return part && partitionMesh(part);
  }

  /** Keep the native live Map for existing inspectors. Only explicit access
   * materializes every partition. Once the caller releases the Map, future
   * publications can again stay as packed data until a draw needs them. */
  get meshChunks(): Map<string, THREE.Mesh> {
    const current = this.inspectedMeshes?.deref();
    if (current) return current;
    const meshes = new Map<string, THREE.Mesh>();
    for (const [key, part] of this.publishedParts) meshes.set(key, partitionMesh(part));
    this.inspectedMeshes = new WeakRef(meshes);
    return meshes;
  }
  private chunkCells: Map<string, Set<number> | GeneratedMicroPartition>;
  private readonly generated: GeneratedCells = { partitions: new Map(), cells: 0, materials: 0 };
  private packedColors: Map<number, number>;
  private packedMaterials: Map<number, number>;
  private dirtyMeshChunks: Set<string>;
  private meshChunkRevisions: Map<string, number>;
  /** Old published values for cells changed while a partition is rebuilt. */
  private publishedCollisionSnapshots: Map<string, Map<number, number | null>>;
  private activeMeshBuild: MicroMeshBuildJob | null;
  private snapshotScratch?: Uint32Array;
  private readonly meshCache = new MicroMeshCache();
  private deferredPublicationChunkKeys: Set<string> | null;
  private publicationCompanionColumns: Set<number> | null = null;
  private deferredMeshPublications: Map<string, DeferredMeshPublication>;
  private recentlyRebuiltMeshes: THREE.Mesh[];
  private meshTempColor: THREE.Color;
  private collisionIndexes = new Map<string, CollisionBoxIndex<CollisionBounds>>();
  private publishedCollisionIndexes = new Map<string, CollisionBoxIndex<CollisionBounds>>();
  private collisionPublicationVersions = new Map<string, number>();
  private collisionRevisions = new Map<string, number>();
  /**
   * Source of partition mesh and collision revisions. A single increasing
   * counter means a forgotten partition that is filled again can never reuse
   * a revision an earlier build or publication observed.
   */
  private partitionRevisionCounter = 0;
  /** Partitions published empty since the last prune; see pruneSettledPartitions. */
  private readonly pruneCandidates = new Set<string>();
  private publishedCollisionRevisions = new Map<string, number>();
  // Fully enclosed solid partitions can have no visible mesh and still collide.
  private publishedCollisionPartitions: Set<string> = new EpochSet<string>(this.collisionReadEpoch);
  private detachedCollisionCells = new Map<string, Set<number> | GeneratedMicroPartition>();
  private standardChunkPartitions = new Map<string, Set<string>>();
  private chunkRevisions = new Map<string, number>();
  // Reuse the collision columns for halo lookups. Rows remain registered
  // until their final mesh, worker result and collision state retire.
  private horizontalColumnPartitions = new Map<number, Map<number, string>>();
  renderMaterials: [THREE.MeshStandardNodeMaterial, THREE.MeshBasicNodeMaterial, THREE.MeshStandardNodeMaterial];
  private renderBatches: MicroRenderBatches;
  /** Opaque published micro meshes replay from spatially cached command bundles. */
  private readonly renderCommands: NearTerrainBatches;
  /** Primary mesh worker; non-null whenever background meshing is available. */
  private meshWorker: Worker | null = null;
  /** Additional pool workers, used only while the primary is attached. */
  private extraMeshWorkers: Worker[] = [];
  /** Pool workers that may receive new snapshots (primary first). */
  meshWorkerLimit = defaultMicroMeshWorkerCount();
  private readonly workerOutstanding = new Map<Worker, number>();
  private readonly workerColorTables = new WeakMap<Worker, Float64Array>();
  private readonly workerChunkKeys = new Set<string>();
  private meshWorkerAttempted = false;
  private nextMeshRequestId = 1;
  private workerBuilds = new Map<number, MicroMeshBuildJob>();
  private workerResults = new Map<number, MicroMeshResult>();
  private interactiveMeshChunks = new Set<string>();
  private meshFocus: { x: number; z: number } | null = null;
  private meshQueueSortedAt = Number.NEGATIVE_INFINITY;
  private meshQueueFocusChanged = false;
  private meshQueueNeedsSort = false;

  /** Published draw objects, distinct from the small edit/collision meshes. */
  get renderMeshes() { return this.renderBatches.meshes; }

  /** Call after micro culling so visibility/material changes re-record. */
  syncRenderCommands() { this.renderCommands.sync(); }

  setRenderCommandCachingEnabled(enabled: boolean) { this.renderCommands.setEnabled(enabled); }

  getRenderCommandStats() { return this.renderCommands.getStats(); }

  setRenderBatchingEnabled(enabled: boolean) {
    this.renderBatches.setEnabled(enabled);
    this.recentlyRebuiltMeshes.push(...this.renderBatches.flush());
  }

  private readonly shadeFaces?: (mx: number, mz: number, pos: Uint16Array, normals: Int8Array, colors: Uint8Array) => void;

  constructor(shadeFaces?: MicroVoxelLayer['shadeFaces']) {
    this.shadeFaces = shadeFaces;
    this.parts = new Map();
    this.dirty = false;
    this.group = new THREE.Group();
    this.group.name = 'MicroVoxelLayer';
    this.chunkCells = new Map();
    this.packedColors = new EpochMap(this.collisionReadEpoch);
    this.cellValues = new PackedCellMap(this.packedColors, this.generated);
    this.packedMaterials = new Map();
    this.materialValues = new PackedCellMap(this.packedMaterials, this.generated, true);
    this.dirtyMeshChunks = new Set();
    this.meshChunkRevisions = new Map();
    this.publishedCollisionSnapshots = new EpochMap(this.collisionReadEpoch);
    this.activeMeshBuild = null;
    this.deferredPublicationChunkKeys = null;
    this.deferredMeshPublications = new Map();
    this.recentlyRebuiltMeshes = [];
    this.meshTempColor = new THREE.Color();
    this.renderMaterials = [
      createVoxelSolidMaterial({ flatShading: !shadeFaces }),
      createVoxelEmissiveMaterial(),
      createVoxelTranslucentMaterial(),
    ];
    this.renderCommands = new NearTerrainBatches(this.group, 'MicroVoxelCommands');
    this.renderBatches = new MicroRenderBatches(this.group, this.renderMaterials, this.renderCommands);
  }

  get(mx: number, my: number, mz: number) {
    return this.cellValues.getPacked(packedMicroKey(mx, my, mz)) ?? null;
  }

  getMaterial(mx: number, my: number, mz: number) {
    return this.materialValues.getPacked(packedMicroKey(mx, my, mz)) ?? VoxelMaterialIds.DEFAULT;
  }

  has(mx: number, my: number, mz: number) {
    return this.cellValues.getPacked(packedMicroKey(mx, my, mz)) !== undefined;
  }

  /** Parts are rare: skip building the string key while there are none. */
  private partOf(mx: number, my: number, mz: number) {
    return this.parts.size ? this.parts.get(key(mx, my, mz)) ?? null : null;
  }

  private trackPartition(chunkKey: string) {
    const standardKey = standardChunkKeyForMeshChunk(chunkKey);
    let standard = this.standardChunkPartitions.get(standardKey);
    if (!standard) this.standardChunkPartitions.set(standardKey, standard = new Set());
    standard.add(chunkKey);
    const columnKey = meshChunkColumn(chunkKey);
    let column = this.horizontalColumnPartitions.get(columnKey);
    if (!column) this.horizontalColumnPartitions.set(columnKey, column = new Map());
    column.set(meshChunkHeight(chunkKey), chunkKey);
  }

  private invalidateCollisionPartition(chunkKey: string) {
    this.collisionIndexes.delete(chunkKey);
    this.collisionRevisions.set(chunkKey, ++this.partitionRevisionCounter);
  }

  /**
   * True when rebuilding the partition must yield exactly its current state:
   * it holds no cells, has no published or staged mesh or collision data, and
   * no build that a newer revision would need to supersede. Neighbor halos and
   * evictions invalidate tens of thousands of such partitions per teleport.
   */
  private isSettledEmptyPartition(chunkKey: string) {
    return !this.chunkCells.has(chunkKey)
      && !this.publishedParts.has(chunkKey)
      && !this.deferredMeshPublications.has(chunkKey)
      && !this.dirtyMeshChunks.has(chunkKey)
      && !this.workerChunkKeys.has(chunkKey)
      && this.activeMeshBuild?.chunkKey !== chunkKey
      && !this.publishedCollisionPartitions.has(chunkKey)
      && !this.detachedCollisionCells.has(chunkKey)
      && !this.publishedCollisionSnapshots.has(chunkKey);
  }

  /**
   * Forget the bookkeeping of partitions that were published empty and have
   * nothing left: no cells, mesh, collision data, queued or outstanding build.
   * Their revision, index and membership entries otherwise accumulated for
   * every partition ever loaded (tens of thousands after a few teleports), and
   * every one of them is a string-keyed object the garbage collector traces.
   * Rebuilding such a partition yields exactly the forgotten state, and later
   * revisions come from a counter that never repeats.
   */
  private pruneSettledPartitions() {
    if (this.pruneCandidates.size === 0) return;
    for (const chunkKey of this.pruneCandidates) {
      if (!this.isSettledEmptyPartition(chunkKey)) continue;
      this.meshChunkRevisions.delete(chunkKey);
      this.collisionRevisions.delete(chunkKey);
      this.publishedCollisionRevisions.delete(chunkKey);
      this.collisionIndexes.delete(chunkKey);
      this.publishedCollisionIndexes.delete(chunkKey);
      this.interactiveMeshChunks.delete(chunkKey);
      const standardKey = standardChunkKeyForMeshChunk(chunkKey);
      const standard = this.standardChunkPartitions.get(standardKey);
      if (standard?.delete(chunkKey) && standard.size === 0) this.standardChunkPartitions.delete(standardKey);
      const columnKey = meshChunkColumn(chunkKey);
      const column = this.horizontalColumnPartitions.get(columnKey);
      if (column?.delete(meshChunkHeight(chunkKey)) && column.size === 0) this.horizontalColumnPartitions.delete(columnKey);
    }
    this.pruneCandidates.clear();
  }

  private invalidateMeshChunk(chunkKey: string) {
    if (this.isSettledEmptyPartition(chunkKey)) return;
    if (!this.meshChunkRevisions.has(chunkKey)) this.trackPartition(chunkKey);
    // A staged mesh is immutable for the revision that produced it. Retire it
    // as soon as a newer edit invalidates that revision; otherwise an inactive
    // boundary companion cannot rebuild and its stale deferred entry can hold
    // the owning standard chunk's publication barrier forever.
    const deferred = this.deferredMeshPublications.get(chunkKey);
    if (deferred) {
      deferred.mesh?.geometry.dispose();
      this.deferredMeshPublications.delete(chunkKey);
    }
    if (!this.dirtyMeshChunks.has(chunkKey)) this.meshQueueNeedsSort = true;
    this.dirtyMeshChunks.add(chunkKey);
    this.meshChunkRevisions.set(chunkKey, ++this.partitionRevisionCounter);
    this.dirty = true;
  }

  private markMeshChunkDirty(mx: number, my: number, mz: number) {
    const standardKey = standardChunkKeyForMeshChunk(meshChunkKey(mx, my, mz));
    this.chunkRevisions.set(standardKey, (this.chunkRevisions.get(standardKey) ?? 0) + 1);
    for (const chunkKey of this.affectedMeshChunkKeys(mx, my, mz)) {
      this.invalidateMeshChunk(chunkKey);
    }
  }

  private affectedMeshChunkKeys(mx: number, my: number, mz: number) {
    const wrappedX = wrapMicroX(mx);
    const wrappedZ = wrapMicroZ(mz);
    const affected = [meshChunkKey(wrappedX, my, wrappedZ)];
    const coordinates = [wrappedX, my, wrappedZ];
    for (let axis = 0; axis < 3; axis++) {
      const local = ((coordinates[axis] % MICRO_MESH_CHUNK_SIZE) + MICRO_MESH_CHUNK_SIZE) % MICRO_MESH_CHUNK_SIZE;
      if (local !== 0 && local !== MICRO_MESH_CHUNK_SIZE - 1) continue;
      const neighbor = [...coordinates];
      neighbor[axis] += local === 0 ? -1 : 1;
      affected.push(meshChunkKey(neighbor[0], neighbor[1], neighbor[2]));
    }
    return affected;
  }

  /** Promote one edit and its boundary companions; omitted height targets a column. */
  prioritizeMeshAt(mx: number, mz: number, my?: number) {
    let candidates: string[];
    if (my === undefined) {
      const columns = new Set(this.affectedMeshChunkKeys(mx, 0, mz).map(meshChunkColumn));
      candidates = [...columns].flatMap(column => [...(this.horizontalColumnPartitions.get(column)?.values() ?? [])]);
    } else {
      candidates = this.affectedMeshChunkKeys(mx, my, mz);
    }
    const prioritized = candidates.filter(chunkKey => this.dirtyMeshChunks.has(chunkKey));
    if (prioritized.length === 0) return;
    for (const chunkKey of prioritized) this.interactiveMeshChunks.add(chunkKey);

    // A resumable background build is no longer the highest-priority work once
    // direct input dirties another partition. Put it back in the queue before
    // reordering so the clicked partition can use the very next frame slice.
    if (
      this.activeMeshBuild
      && !prioritized.includes(this.activeMeshBuild.chunkKey)
    ) {
      this.dirtyMeshChunks.add(this.activeMeshBuild.chunkKey);
      this.activeMeshBuild = null;
    }

    // Reorder the one authoritative dirty queue instead of maintaining a
    // second eligibility set that can drift out of sync after invalidation.
    const reordered = new Set(prioritized);
    for (const chunkKey of this.dirtyMeshChunks) reordered.add(chunkKey);
    this.dirtyMeshChunks = reordered;
  }

  /** Reorder pending background detail when the player crosses a chunk. */
  setMeshFocus(x: number, z: number) {
    if (this.meshFocus?.x === x && this.meshFocus?.z === z) return;
    this.meshFocus = { x, z };
    this.meshQueueNeedsSort = true;
    this.meshQueueFocusChanged = true;
  }

  private sortMeshQueue(now = performance.now()) {
    if (!this.meshQueueNeedsSort || !this.meshFocus) return;
    if (!this.meshQueueFocusChanged && now - this.meshQueueSortedAt < MESH_QUEUE_RESORT_INTERVAL_MS) return;
    const { x, z } = this.meshFocus;
    if (this.generated.partitions.size && this.dirtyMeshChunks.size > MAX_PENDING_MICRO_BUILDS) {
      // The GPU mesh is merged per standard chunk. Finishing nearby chunks
      // together avoids copying and uploading several partial batches per frame.
      const groups = new Map<string, { keys: string[]; distance: number }>();
      const sorted = new Set<string>();
      for (const key of this.dirtyMeshChunks) {
        if (this.interactiveMeshChunks.has(key)) { sorted.add(key); continue; }
        const standard = standardChunkKeyForMeshChunk(key);
        let group = groups.get(standard);
        if (!group) {
          const [cx, cz] = standard.split(',').map(Number);
          const dx = unwrapPeriodicNear((cx + 0.5) * 16, x, TORUS_SIZE_X) - x;
          const dz = unwrapPeriodicNear((cz + 0.5) * 16, z, TORUS_SIZE_Z) - z;
          groups.set(standard, group = { keys: [], distance: dx * dx + dz * dz });
        }
        group.keys.push(key);
      }
      for (const group of [...groups.values()].sort((a, b) => a.distance - b.distance)) {
        for (const key of group.keys) sorted.add(key);
      }
      this.dirtyMeshChunks = sorted;
    } else {
      const keys = [...this.dirtyMeshChunks];
      const distances = new Float64Array(keys.length);
      const order = new Uint32Array(keys.length);
      const span = MICRO_MESH_CHUNK_SIZE * MICRO_SIZE;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        order[i] = i;
        if (this.interactiveMeshChunks.has(key)) { distances[i] = -1; continue; }
        const column = meshChunkColumn(key);
        const cx = Math.floor(column / MESH_COLUMNS_Z);
        const cz = column % MESH_COLUMNS_Z;
        const dx = unwrapPeriodicNear((cx + 0.5) * span, x, TORUS_SIZE_X) - x;
        const dz = unwrapPeriodicNear((cz + 0.5) * span, z, TORUS_SIZE_Z) - z;
        distances[i] = dx * dx + dz * dz;
      }
      // Stable on ties, like the previous Array.prototype.sort of records.
      order.sort((a, b) => distances[a] - distances[b] || a - b);
      const sorted = new Set<string>();
      for (let i = 0; i < order.length; i++) sorted.add(keys[order[i]]);
      this.dirtyMeshChunks = sorted;
    }
    this.meshQueueNeedsSort = false;
    this.meshQueueFocusChanged = false;
    this.meshQueueSortedAt = now;
  }

  /** A standard cell can touch two micro partitions on either horizontal axis. */
  prioritizeStandardCell(wx: number, wz: number, wy?: number) {
    const baseMx = wx * MICRO_DIVISIONS;
    const baseMz = wz * MICRO_DIVISIONS;
    for (const mx of [baseMx, baseMx + MICRO_DIVISIONS - 1]) {
      for (const mz of [baseMz, baseMz + MICRO_DIVISIONS - 1]) {
        if (wy === undefined) this.prioritizeMeshAt(mx, mz);
        else for (const my of [wy * MICRO_DIVISIONS, (wy + 1) * MICRO_DIVISIONS - 1]) {
          this.prioritizeMeshAt(mx, mz, my);
        }
      }
    }
  }

  private detachGenerated(partition: GeneratedMicroPartition) {
    this.generated.partitions.delete(partition.origin);
    this.generated.cells -= partition.size;
    this.generated.materials -= partition.materialCount;
    this.collisionReadEpoch.value++;
  }

  /** Copy only the clicked 2 m partition before its first authored change. */
  private makePartitionMutable(chunkKey: string) {
    const partition = this.chunkCells.get(chunkKey);
    if (!(partition instanceof GeneratedMicroPartition)) return partition;
    const cells = new Set<number>();
    for (const i of partition.offsets()) {
      const packed = partition.packedKey(i), value = partition.records[i + 3];
      cells.add(packed);
      this.packedColors.set(packed, value & 0xffffff);
      if (value >>> 24) this.packedMaterials.set(packed, value >>> 24);
    }
    this.detachGenerated(partition);
    this.chunkCells.set(chunkKey, cells);
    return cells;
  }

  private addChunkCell(packedKey: number, mx: number, my: number, mz: number) {
    this.addChunkCellAt(meshChunkKey(mx, my, mz), packedKey);
  }

  private addChunkCellAt(chunkKey: string, packedKey: number) {
    let cells = this.makePartitionMutable(chunkKey);
    if (!cells) {
      cells = new Set();
      this.chunkCells.set(chunkKey, cells);
      this.trackPartition(chunkKey);
    }
    cells.add(packedKey);
  }

  private removeChunkCell(packedKey: number, mx: number, my: number, mz: number) {
    const chunkKey = meshChunkKey(mx, my, mz);
    const cells = this.makePartitionMutable(chunkKey);
    cells?.delete(packedKey);
    if (cells?.size === 0) this.chunkCells.delete(chunkKey);
  }

  /** Journal one cell before mutation so picking stays on the rendered mesh. */
  private preservePublishedCollisionCell(mx: number, my: number, mz: number) {
    this.preservePublishedCollisionCellAt(meshChunkKey(mx, my, mz), packedMicroKey(mx, my, mz));
  }

  private preservePublishedCollisionCellAt(chunkKey: string, packedKey: number) {
    // Cells first become pickable when their partition publishes. The presence
    // set also includes completely enclosed solids that emit no visible mesh.
    if (!this.publishedCollisionPartitions.has(chunkKey) || this.detachedCollisionCells.get(chunkKey) instanceof GeneratedMicroPartition) return;
    let snapshot = this.publishedCollisionSnapshots.get(chunkKey);
    if (!snapshot) {
      snapshot = new EpochMap(this.collisionReadEpoch);
      this.publishedCollisionSnapshots.set(chunkKey, snapshot);
    }

    if (!snapshot.has(packedKey)) {
      snapshot.set(packedKey, this.cellValues.getPacked(packedKey) ?? null);
    }
  }

  set(mx: number, my: number, mz: number, color: number | string = DEFAULT_BLOCK_COLOR, part: string | null = null, materialId = 0) {
    mx = wrapMicroX(mx);
    mz = wrapMicroZ(mz);
    const normalized = normalizeColor(color);
    const packedKey = packedMicroKey(mx, my, mz);
    const normalizedMaterial = normalizeVoxelMaterialId(materialId);
    const previous = this.cellValues.getPacked(packedKey);
    const isNew = previous === undefined;
    const currentPart = this.partOf(mx, my, mz);
    if (previous === normalized && currentPart === part
      && (this.materialValues.getPacked(packedKey) ?? VoxelMaterialIds.DEFAULT) === normalizedMaterial) return false;
    this.makePartitionMutable(meshChunkKey(mx, my, mz));
    this.preservePublishedCollisionCell(mx, my, mz);
    this.packedColors.set(packedKey, normalized);
    if (normalizedMaterial === VoxelMaterialIds.DEFAULT) this.packedMaterials.delete(packedKey);
    else this.packedMaterials.set(packedKey, normalizedMaterial);
    if (isNew) {
      this.addChunkCell(packedKey, mx, my, mz);
      this.invalidateCollisionPartition(meshChunkKey(mx, my, mz));
    }
    if (part) this.parts.set(key(mx, my, mz), part);
    else if (currentPart !== null) this.parts.delete(key(mx, my, mz));
    this.markMeshChunkDirty(mx, my, mz);
    return true;
  }

  /** With a brick directory, include selects whole 1 m parents. Without a
   * directory, include is evaluated for each packed cell as before. */
  setPackedTerrainCells(
    originMx: number,
    originMz: number,
    packed: Uint32Array,
    include: (localMx: number, my: number, localMz: number) => boolean,
    bricks?: Uint32Array,
  ): number {
    if (bricks) return this.installGeneratedBricks(originMx, originMz, packed, bricks, include);
    // Bulk path (chunk streaming): identical effects to per-cell set(), but
    // mesh-chunk keys are built once per partition instead of several times
    // per cell. Partitions are tracked by a numeric id in first-seen order.
    const size = MICRO_MESH_CHUNK_SIZE;
    const keys = new Map<number, string>();
    const partitionId = (cx: number, cy: number, cz: number) => {
      // cx < 8192 and cz < 1024 after wrapping, so this mixed radix is injective.
      const id = ((cy + 1) * 1024 + cz) * 8192 + cx;
      if (!keys.has(id)) keys.set(id, `${cx},${cz},${cy}`);
      return id;
    };
    const dirtyPartitions = new Set<number>();
    const collisionPartitions = new Set<number>();
    const standardChunks = new Set<string>();
    let lastStandardId = NaN;
    let changed = 0;
    for (let offset = 0; offset + 3 < packed.length; offset += 4) {
      const localMx = packed[offset];
      const my = packed[offset + 1];
      const localMz = packed[offset + 2];
      if (!include(localMx, my, localMz)) continue;
      const mx = wrapMicroX(originMx + localMx);
      const mz = wrapMicroZ(originMz + localMz);
      const normalized = normalizeColor(packed[offset + 3] & 0xffffff);
      const material = normalizeVoxelMaterialId(packed[offset + 3] >>> 24);
      const packedKey = packedMicroKey(mx, my, mz);
      const previous = this.cellValues.getPacked(packedKey);
      const isNew = previous === undefined;
      // Parts and materials only ever hold keys of stored cells: every removal
      // path deletes from all of them. A new cell has neither to compare or clear.
      const cellKey = !isNew && this.parts.size ? `${mx},${my},${mz}` : null;
      if (!isNew && previous === normalized
        && !(cellKey !== null && this.parts.has(cellKey))
        && (this.materialValues.getPacked(packedKey) ?? VoxelMaterialIds.DEFAULT) === material) continue;
      const cx = Math.floor(mx / size), cy = Math.floor(my / size), cz = Math.floor(mz / size);
      const id = partitionId(cx, cy, cz), chunkKey = keys.get(id)!;
      this.makePartitionMutable(chunkKey);
      this.preservePublishedCollisionCellAt(chunkKey, packedKey);
      this.packedColors.set(packedKey, normalized);
      if (material !== VoxelMaterialIds.DEFAULT) this.packedMaterials.set(packedKey, material);
      else if (!isNew) this.packedMaterials.delete(packedKey);
      if (cellKey !== null) this.parts.delete(cellKey);
      if (isNew) {
        this.addChunkCellAt(chunkKey, packedKey);
        collisionPartitions.add(id);
      }
      const standardId = Math.floor(cx / MICRO_MESH_CHUNKS_PER_STANDARD_AXIS) * 1024
        + Math.floor(cz / MICRO_MESH_CHUNKS_PER_STANDARD_AXIS);
      if (standardId !== lastStandardId) {
        lastStandardId = standardId;
        standardChunks.add(standardChunkKeyForMeshChunk(chunkKey));
      }
      // affectedMeshChunkKeys(): the partition and any face-adjacent partition.
      dirtyPartitions.add(id);
      const lx = mx - cx * size, ly = my - cy * size, lz = mz - cz * size;
      if (lx === 0 || lx === size - 1) {
        dirtyPartitions.add(partitionId(Math.floor(wrapMicroX(mx + (lx === 0 ? -1 : 1)) / size), cy, cz));
      }
      if (ly === 0 || ly === size - 1) {
        dirtyPartitions.add(partitionId(cx, Math.floor((my + (ly === 0 ? -1 : 1)) / size), cz));
      }
      if (lz === 0 || lz === size - 1) {
        dirtyPartitions.add(partitionId(cx, cy, Math.floor(wrapMicroZ(mz + (lz === 0 ? -1 : 1)) / size)));
      }
      changed++;
    }
    for (const id of collisionPartitions) this.invalidateCollisionPartition(keys.get(id)!);
    for (const standardKey of standardChunks) {
      this.chunkRevisions.set(standardKey, (this.chunkRevisions.get(standardKey) ?? 0) + 1);
    }
    for (const id of dirtyPartitions) this.invalidateMeshChunk(keys.get(id)!);
    return changed;
  }

  /** Attach worker-owned immutable runs by partition, including when revisiting
   * a cached chunk. Memory and publication work scale with bricks, not cells. */
  private installGeneratedBricks(originMx: number, originMz: number, records: Uint32Array, bricks: Uint32Array,
    include: (x: number, y: number, z: number) => boolean) {
    const partitions = new Map<number, GeneratedMicroPartition>();
    // A single chunk can contain hundreds of tiny partitions. Pack their
    // eight [start,end) pairs into 4 KiB pages local to this publication.
    // A detached collision partition can keep its page, never a whole pool.
    const partitionsPerPage = 64;
    let ranges: Uint32Array | undefined;
    let start = 0;
    for (let i = 0; i < bricks.length; i += 3) {
      const parent = bricks[i], x = parent & 15, z = (parent >> 4) & 15, y = parent >> 8;
      const end = bricks[i + 1];
      if (include(x * 8, y * 8, z * 8)) {
        const local = (x >> 1) + (z >> 1) * 8 + (y >> 1) * 64;
        let partition = partitions.get(local);
        if (!partition) {
          const slot = partitions.size % partitionsPerPage;
          if (!slot) ranges = new Uint32Array(16 * Math.min(partitionsPerPage, (bricks.length - i) / 3));
          partition = new GeneratedMicroPartition(originMx + (x >> 1) * 16, (y >> 1) * 16,
            originMz + (z >> 1) * 16, originMx, originMz, records, ranges, slot * 16);
          partitions.set(local, partition);
        }
        partition.addBrick(x, y, z, start, end, bricks[i + 2]);
      }
      start = end;
    }
    if (!partitions.size) return 0;
    let count = 0;
    const attached: string[] = [];
    for (const partition of partitions.values()) {
      // Compose the affected partition through the regular edit and collision
      // journal when an overlay is already present. Its neighbors can still attach.
      if (this.chunkCells.has(partition.key) || (this.publishedCollisionPartitions.has(partition.key)
        && !(this.detachedCollisionCells.get(partition.key) instanceof GeneratedMicroPartition))) {
        for (const run of partition.brickRuns()) count += this.setPackedTerrainCells(originMx, originMz, run, () => true);
        continue;
      }
      attached.push(partition.key);
      this.generated.partitions.set(partition.origin, partition);
      this.chunkCells.set(partition.key, partition);
      this.trackPartition(partition.key);
      this.invalidateCollisionPartition(partition.key);
      this.generated.materials += partition.materialCount;
      this.generated.cells += partition.size;
      count += partition.size;
    }
    if (!attached.length) return count;
    this.collisionReadEpoch.value++;
    const standard = standardChunkKeyForMeshChunk(attached[0]);
    this.chunkRevisions.set(standard, (this.chunkRevisions.get(standard) ?? 0) + 1);
    this.invalidatePartitionHalos(attached);
    return count;
  }

  delete(mx: number, my: number, mz: number) {
    mx = wrapMicroX(mx);
    mz = wrapMicroZ(mz);
    const packedKey = packedMicroKey(mx, my, mz);
    const removed = this.cellValues.getPacked(packedKey) !== undefined;
    if (removed) {
      this.makePartitionMutable(meshChunkKey(mx, my, mz));
      this.preservePublishedCollisionCell(mx, my, mz);
    }
    if (this.parts.size) this.parts.delete(key(mx, my, mz));
    if (removed) {
      this.packedColors.delete(packedKey);
      this.packedMaterials.delete(packedKey);
      this.removeChunkCell(packedKey, mx, my, mz);
      this.invalidateCollisionPartition(meshChunkKey(mx, my, mz));
      this.markMeshChunkDirty(mx, my, mz);
    }
    return removed;
  }

  subdivide(wx: number, wy: number, wz: number, color = DEFAULT_BLOCK_COLOR, materialId = 0) {
    const baseX = wx * MICRO_DIVISIONS;
    const baseY = wy * MICRO_DIVISIONS;
    const baseZ = wz * MICRO_DIVISIONS;
    const normalized = normalizeColor(color);
    for (let dx = 0; dx < MICRO_DIVISIONS; dx++) {
      for (let dy = 0; dy < MICRO_DIVISIONS; dy++) {
        for (let dz = 0; dz < MICRO_DIVISIONS; dz++) {
          const mx = baseX + dx;
          const my = baseY + dy;
          const mz = baseZ + dz;
          this.set(mx, my, mz, normalized, null, materialId);
        }
      }
    }
    return MICRO_DIVISIONS ** 3;
  }

  clearStandardCell(wx: number, wy: number, wz: number) {
    const baseX = wx * MICRO_DIVISIONS;
    const baseY = wy * MICRO_DIVISIONS;
    const baseZ = wz * MICRO_DIVISIONS;
    let removed = 0;
    for (let dx = 0; dx < MICRO_DIVISIONS; dx++) {
      for (let dy = 0; dy < MICRO_DIVISIONS; dy++) {
        for (let dz = 0; dz < MICRO_DIVISIONS; dz++) {
          if (this.delete(baseX + dx, baseY + dy, baseZ + dz)) removed++;
        }
      }
    }
    return removed;
  }

  hasAnyInStandardCell(wx: number, wy: number, wz: number) {
    const baseX = wx * MICRO_DIVISIONS;
    const baseY = wy * MICRO_DIVISIONS;
    const baseZ = wz * MICRO_DIVISIONS;
    for (let dx = 0; dx < MICRO_DIVISIONS; dx++) {
      for (let dy = 0; dy < MICRO_DIVISIONS; dy++) {
        for (let dz = 0; dz < MICRO_DIVISIONS; dz++) {
          if (this.has(baseX + dx, baseY + dy, baseZ + dz)) return true;
        }
      }
    }
    return false;
  }

  /** Clear one horizontal 16x16 standard chunk without scanning all microcells. */
  clearChunk(chunkX: number, chunkZ: number) {
    const cursor = this.beginClearChunk(chunkX, chunkZ);
    this.continueClearChunk(cursor);
    return cursor.removed;
  }

  /** After the last visible fade sample, an unedited chunk can drop all its
   * draw and collision data together. Never pack partially emptied batches
   * or make exposed neighbors wait behind the outgoing partitions. */
  retireGeneratedChunk(cx: number, cz: number) {
    const owner = `${cx},${cz}`;
    const keys = this.standardChunkPartitions.get(owner);
    if (!keys?.size || keys.size > MAX_IMMEDIATE_RETIRE_PARTITIONS || this.deferredPublicationChunkKeys?.size) return false;
    for (const key of keys) {
      if (!(this.chunkCells.get(key) instanceof GeneratedMicroPartition)
        || this.workerChunkKeys.has(key) || this.activeMeshBuild?.chunkKey === key
        || this.deferredMeshPublications.has(key) || this.interactiveMeshChunks.has(key)
        || this.publishedCollisionSnapshots.has(key) || this.detachedCollisionCells.has(key)) return false;
    }
    const cursor = this.beginClearChunk(cx, cz);
    this.invalidatePartitionHalos(cursor.targetMeshChunks, cursor.removedGenerated, true);
    for (const key of cursor.targetMeshChunks) {
      this.dirtyMeshChunks.delete(key);
      this.publishEmptyPartition(key, owner);
    }
    this.renderBatches.flush();
    this.pruneSettledPartitions();
    this.dirty = this.dirtyMeshChunks.size > 0 || this.activeMeshBuild !== null || this.workerBuilds.size > 0;
    return true;
  }

  /** Detach indexed occupied partitions before incremental cell removal. */
  beginClearChunk(chunkX: number, chunkZ: number): MicroChunkClearCursor {
    const standardKey = `${Math.floor(wrapMicroX(chunkX * STANDARD_CHUNK_MICRO_SIZE) / STANDARD_CHUNK_MICRO_SIZE)},${Math.floor(wrapMicroZ(chunkZ * STANDARD_CHUNK_MICRO_SIZE) / STANDARD_CHUNK_MICRO_SIZE)}`;
    const targetMeshChunks = [...(this.standardChunkPartitions.get(standardKey) ?? [])]
      .filter(chunkKey => this.chunkCells.has(chunkKey)
        || this.publishedCollisionPartitions.has(chunkKey)
        || this.detachedCollisionCells.has(chunkKey));
    this.chunkRevisions.set(standardKey, (this.chunkRevisions.get(standardKey) ?? 0) + 1);
    const cellIterators: Iterator<number>[] = [], iteratorKeys: string[] = [];
    let removed = 0;
    let removedGenerated: GeneratedMicroPartition[] | undefined;
    for (let i = 0; i < targetMeshChunks.length; i++) {
      const targetKey = targetMeshChunks[i];
      const cellKeys = this.chunkCells.get(targetKey);
      if (!cellKeys?.size) continue;
      // Keep the detached membership for cold published queries while removal
      // journals individual cells. Do not synchronously build every collider.
      if (this.publishedCollisionPartitions.has(targetKey)) {
        if (!(this.detachedCollisionCells.get(targetKey) instanceof GeneratedMicroPartition)) this.detachedCollisionCells.set(targetKey, cellKeys);
      }
      this.invalidateCollisionPartition(targetKey);
      if (cellKeys instanceof GeneratedMicroPartition) {
        (removedGenerated ??= [])[i] = cellKeys;
        this.detachGenerated(cellKeys);
        removed += cellKeys.size;
      } else {
        cellIterators.push(cellKeys.values()); iteratorKeys.push(targetKey);
      }
      this.chunkCells.delete(targetKey);
    }
    return {
      targetMeshChunks,
      removedGenerated,
      cellIterators,
      iteratorKeys,
      iteratorIndex: 0,
      removed,
      complete: false,
    };
  }

  continueClearChunk(
    cursor: MicroChunkClearCursor,
    maxCells = Number.POSITIVE_INFINITY,
  ): boolean {
    if (cursor.complete) return true;
    let remaining = Number.isFinite(maxCells)
      ? Math.max(1, Math.floor(maxCells))
      : Number.POSITIVE_INFINITY;

    while (cursor.iteratorIndex < cursor.cellIterators.length && remaining > 0) {
      const iterator = cursor.cellIterators[cursor.iteratorIndex];
      const next = iterator.next();
      if (next.done) {
        cursor.iteratorIndex++;
        continue;
      }
      const packedKey = next.value;
      // Every cell an iterator yields belongs to that iterator's mesh chunk.
      const chunkKey = cursor.iteratorKeys?.[cursor.iteratorIndex];
      if (chunkKey !== undefined) this.preservePublishedCollisionCellAt(chunkKey, packedKey);
      else { const [mx, my, mz] = unpackMicroKey(packedKey); this.preservePublishedCollisionCell(mx, my, mz); }
      if (this.packedColors.delete(packedKey)) cursor.removed++;
      this.packedMaterials.delete(packedKey);
      if (this.parts.size) { const [mx, my, mz] = unpackMicroKey(packedKey); this.parts.delete(`${mx},${my},${mz}`); }
      remaining--;
    }
    if (cursor.iteratorIndex < cursor.cellIterators.length) return false;
    if (cursor.removed === 0) {
      cursor.complete = true;
      return true;
    }

    // Rebuild the cleared subchunks plus their immediate neighbours so faces
    // exposed along the 16 m snapshot boundary appear immediately.
    this.invalidatePartitionHalos(cursor.targetMeshChunks, cursor.removedGenerated ?? null);
    cursor.removedGenerated = undefined;
    cursor.complete = true;
    return true;
  }

  private invalidatePartitionHalos(keys: string[], removed?: GeneratedMicroPartition[] | null, retiring = false) {
    const dirty = new Set<string>(retiring ? undefined : keys);
    for (let j = 0; j < keys.length; j++) {
      const targetKey = keys[j];
      const source = removed === undefined ? this.chunkCells.get(targetKey) : removed?.[j];
      const column = meshChunkColumn(targetKey);
      const x = Math.floor(column / MESH_COLUMNS_Z), z = column % MESH_COLUMNS_Z, y = meshChunkHeight(targetKey);
      for (let i = 1; i < PARTITION_OFFSETS.length; i++) {
        const [dx, dy, dz] = PARTITION_OFFSETS[i];
        if (retiring) {
          // Every height of this standard chunk leaves together. Only its
          // four outside edges can expose faces on surviving partitions.
          const span = MICRO_MESH_CHUNKS_PER_STANDARD_AXIS;
          if (dy || (dx && x % span !== (dx > 0 ? span - 1 : 0))
            || (dz && z % span !== (dz > 0 ? span - 1 : 0))) continue;
        }
        const key = this.horizontalColumnPartitions.get(wrappedMeshColumn(x + dx, z + dz))?.get(y + dy);
        if (!key || dirty.has(key)) continue;
        // Mutable edits and publications in flight keep the conservative path.
        // Use the actual removed cells, which can differ from published collision.
        const neighbor = this.chunkCells.get(key);
        if (source instanceof GeneratedMicroPartition && neighbor instanceof GeneratedMicroPartition
          && !source.occludesNeighbor(neighbor, dx, dy, dz)) continue;
        dirty.add(key);
      }
    }
    for (const key of dirty) this.invalidateMeshChunk(key);
  }

  extractRegion(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number) {
    const extracted = [];
    const minMx = minX * MICRO_DIVISIONS;
    const minMy = minY * MICRO_DIVISIONS;
    const minMz = minZ * MICRO_DIVISIONS;
    const maxMx = (maxX + 1) * MICRO_DIVISIONS - 1;
    const maxMy = (maxY + 1) * MICRO_DIVISIONS - 1;
    const maxMz = (maxZ + 1) * MICRO_DIVISIONS - 1;

    for (const [cellKey, color] of [...this.cells]) {
      const [mx, my, mz] = cellKey.split(',').map(Number);
      const extractedMx = unwrapPeriodicNear(mx, minMx, TORUS_SIZE_X * MICRO_DIVISIONS);
      const extractedMz = unwrapPeriodicNear(mz, minMz, TORUS_SIZE_Z * MICRO_DIVISIONS);
      if (extractedMx < minMx || extractedMx > maxMx || my < minMy || my > maxMy
        || extractedMz < minMz || extractedMz > maxMz) continue;
      extracted.push({ mx: extractedMx, my, mz: extractedMz, color,
        part: this.parts.get(cellKey) ?? null, materialId: this.getMaterial(mx, my, mz) });
      this.delete(mx, my, mz);
    }

    return extracted;
  }

  /**
   * Remove and return every microcell whose integer micro indices fall inside
   * the inclusive [min..max] range. Micro indices are absolute (0.125 m grid),
   * so callers can target a single cell by passing equal min/max values.
   */
  extractCellsInBox(minMx: number, minMy: number, minMz: number, maxMx: number, maxMy: number, maxMz: number) {
    const extracted: Array<{ mx: number; my: number; mz: number; color: number; part: string | null; materialId: number }> = [];
    if (!Number.isFinite(minMx) || !Number.isFinite(minMy) || !Number.isFinite(minMz)
      || !Number.isFinite(maxMx) || !Number.isFinite(maxMy) || !Number.isFinite(maxMz)) {
      return extracted;
    }
    // Sparse selections extract one cell at a time. Resolve those cells directly
    // so assembling a detailed model does not rescan the whole world's microvoxels.
    let candidates: Iterable<[string, number]> = this.cells;
    if (minMx === maxMx && minMy === maxMy && minMz === maxMz) {
      if (![minMx, minMy, minMz].every(Number.isSafeInteger)) return extracted;
      const color = this.cellValues.getPacked(packedMicroKey(minMx, minMy, minMz));
      candidates = color === undefined ? [] : [[key(minMx, minMy, minMz), color]];
    }
    for (const [cellKey, color] of candidates === this.cells ? [...this.cells] : candidates) {
      const [mx, my, mz] = cellKey.split(',').map(Number);
      const extractedMx = unwrapPeriodicNear(mx, minMx, TORUS_SIZE_X * MICRO_DIVISIONS);
      const extractedMz = unwrapPeriodicNear(mz, minMz, TORUS_SIZE_Z * MICRO_DIVISIONS);
      if (extractedMx < minMx || extractedMx > maxMx || my < minMy || my > maxMy
        || extractedMz < minMz || extractedMz > maxMz) continue;
      extracted.push({ mx: extractedMx, my, mz: extractedMz, color,
        part: this.parts.get(cellKey) ?? null, materialId: this.getMaterial(mx, my, mz) });
      this.delete(mx, my, mz);
    }
    return extracted;
  }

  getCellsInAABB(aabb: CollisionBounds) {
    const cells = [];
    const minX = Math.floor(aabb.minX * MICRO_DIVISIONS);
    const maxX = Math.floor(aabb.maxX * MICRO_DIVISIONS);
    const minY = Math.floor(aabb.minY * MICRO_DIVISIONS);
    const maxY = Math.floor(aabb.maxY * MICRO_DIVISIONS);
    const minZ = Math.floor(aabb.minZ * MICRO_DIVISIONS);
    const maxZ = Math.floor(aabb.maxZ * MICRO_DIVISIONS);

    for (let mx = minX; mx <= maxX; mx++) {
      for (let my = minY; my <= maxY; my++) {
        for (let mz = minZ; mz <= maxZ; mz++) {
          const color = this.get(mx, my, mz);
          if (color === null) continue;
          cells.push({
            x: mx * MICRO_SIZE,
            y: my * MICRO_SIZE,
            z: mz * MICRO_SIZE,
            size: MICRO_SIZE,
            color,
            materialId: this.getMaterial(mx, my, mz),
            part: this.partOf(mx, my, mz),
            micro: true
          });
        }
      }
    }
    return cells;
  }

  /** Collision cells matching the mesh currently published to the scene. */
  getPublishedCollisionCellsInAABB(aabb: CollisionBounds) {
    const cells = [];
    const minX = Math.floor(aabb.minX * MICRO_DIVISIONS);
    const maxX = Math.floor(aabb.maxX * MICRO_DIVISIONS);
    const minY = Math.floor(aabb.minY * MICRO_DIVISIONS);
    const maxY = Math.floor(aabb.maxY * MICRO_DIVISIONS);
    const minZ = Math.floor(aabb.minZ * MICRO_DIVISIONS);
    const maxZ = Math.floor(aabb.maxZ * MICRO_DIVISIONS);

    for (let mx = minX; mx <= maxX; mx++) {
      for (let my = minY; my <= maxY; my++) {
        for (let mz = minZ; mz <= maxZ; mz++) {
          const color = this.getPublishedCollisionColor(mx, my, mz);
          if (color === null) continue;
          cells.push({
            x: mx * MICRO_SIZE,
            y: my * MICRO_SIZE,
            z: mz * MICRO_SIZE,
            size: MICRO_SIZE,
            color,
            part: this.partOf(mx, my, mz),
            micro: true,
          });
        }
      }
    }
    return cells;
  }

  /** Exact geometry-only colliders. Color and editor part labels do not split solids. */
  private collisionIndexForPartition(chunkKey: string, published: boolean) {
    const cache = published ? this.publishedCollisionIndexes : this.collisionIndexes;
    const cached = cache.get(chunkKey);
    if (cached) return cached;
    const snapshot = published ? this.publishedCollisionSnapshots.get(chunkKey) : null;
    const keys = new Set(this.chunkCells.get(chunkKey));
    const detached = published ? this.detachedCollisionCells.get(chunkKey) : undefined;
    if (detached) for (const packed of detached) keys.add(packed);
    for (const packed of snapshot?.keys() ?? []) keys.add(packed);
    const cells = [];
    for (const packed of keys) {
      const value = snapshot?.has(packed) ? snapshot.get(packed)
        : detached instanceof GeneratedMicroPartition ? detached.valueAt(packed) : this.cellValues.getPacked(packed);
      if (value === null || value === undefined) continue;
      const [x, y, z] = unpackMicroKey(packed);
      cells.push({ x, y, z, span: 1, entityId: 'terrain' });
    }
    const boxes = mergeCollisionCells(cells, MICRO_MESH_CHUNK_SIZE).map(box => ({
      minX: box.x * MICRO_SIZE, maxX: (box.x + box.spanX) * MICRO_SIZE,
      minY: box.y * MICRO_SIZE, maxY: (box.y + box.spanY) * MICRO_SIZE,
      minZ: box.z * MICRO_SIZE, maxZ: (box.z + box.spanZ) * MICRO_SIZE,
    }));
    const index = new CollisionBoxIndex(boxes);
    cache.set(chunkKey, index);
    return index;
  }

  /** Query occupied partitions, never the empty microcells in an AABB's volume. */
  getCollisionBoxesInAABB(
    bounds: CollisionBounds,
    published = false,
    partitionAllowed?: (mx: number, mz: number) => boolean,
  ): CollisionBounds[] {
    const result: CollisionBounds[] = [];
    if (published ? this.publishedCollisionPartitions.size === 0 : this.chunkCells.size === 0) return result;
    const partitionSize = MICRO_MESH_CHUNK_SIZE * MICRO_SIZE;
    const minCx = Math.ceil(bounds.minX / partitionSize) - 1;
    const maxCx = Math.floor(bounds.maxX / partitionSize);
    const minCz = Math.ceil(bounds.minZ / partitionSize) - 1;
    const maxCz = Math.floor(bounds.maxZ / partitionSize);
    const minCy = Math.ceil(bounds.minY / partitionSize) - 1;
    const maxCy = Math.floor(bounds.maxY / partitionSize);
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cz = minCz; cz <= maxCz; cz++) {
        const mx = cx * MICRO_MESH_CHUNK_SIZE;
        const mz = cz * MICRO_MESH_CHUNK_SIZE;
        const partitions = this.horizontalColumnPartitions.get(wrappedMeshColumn(cx, cz));
        if (!partitions) continue;
        const offsetX = (mx - wrapMicroX(mx)) * MICRO_SIZE;
        const offsetZ = (mz - wrapMicroZ(mz)) * MICRO_SIZE;
        const query = { ...bounds,
          minX: bounds.minX - offsetX, maxX: bounds.maxX - offsetX,
          minZ: bounds.minZ - offsetZ, maxZ: bounds.maxZ - offsetZ };
        let allowed: boolean | undefined;
        for (const [cy, chunkKey] of partitions) {
          if (published ? !this.publishedCollisionPartitions.has(chunkKey) : !this.chunkCells.has(chunkKey)) continue;
          if (cy < minCy || cy > maxCy) continue;
          allowed ??= !partitionAllowed || partitionAllowed(mx, mz);
          if (!allowed) break;
          for (const box of this.collisionIndexForPartition(chunkKey, published).query(query)) {
            result.push(offsetX === 0 && offsetZ === 0 ? box : { ...box,
              minX: box.minX + offsetX, maxX: box.maxX + offsetX,
              minZ: box.minZ + offsetZ, maxZ: box.maxZ + offsetZ });
          }
        }
      }
    }
    return result;
  }

  /** One local counter changes only when occupied geometry is published. */
  getCollisionStamp(chunkX: number, chunkZ: number): number[] {
    const standardKey = `${Math.floor(wrapMicroX(chunkX * STANDARD_CHUNK_MICRO_SIZE) / STANDARD_CHUNK_MICRO_SIZE)},${Math.floor(wrapMicroZ(chunkZ * STANDARD_CHUNK_MICRO_SIZE) / STANDARD_CHUNK_MICRO_SIZE)}`;
    return [this.collisionPublicationVersions.get(standardKey) ?? 0];
  }

  /** Live color/occupancy changes for terrain previews such as the minimap. */
  getChunkRevision(chunkX: number, chunkZ: number): number {
    const standardKey = `${Math.floor(wrapMicroX(chunkX * STANDARD_CHUNK_MICRO_SIZE) / STANDARD_CHUNK_MICRO_SIZE)},${Math.floor(wrapMicroZ(chunkZ * STANDARD_CHUNK_MICRO_SIZE) / STANDARD_CHUNK_MICRO_SIZE)}`;
    return this.chunkRevisions.get(standardKey) ?? 0;
  }

  /** Enumerate stored values in a standard chunk without scanning empty height. */
  forEachCellInChunk(
    chunkX: number,
    chunkZ: number,
    visit: (mx: number, my: number, mz: number, color: number, materialId?: number) => void,
  ) {
    const cx = Math.floor(wrapMicroX(chunkX * STANDARD_CHUNK_MICRO_SIZE) / STANDARD_CHUNK_MICRO_SIZE);
    const cz = Math.floor(wrapMicroZ(chunkZ * STANDARD_CHUNK_MICRO_SIZE) / STANDARD_CHUNK_MICRO_SIZE);
    const standardKey = `${cx},${cz}`;
    const baseX = cx * STANDARD_CHUNK_MICRO_SIZE, baseZ = cz * STANDARD_CHUNK_MICRO_SIZE;
    for (const chunkKey of this.standardChunkPartitions.get(standardKey) ?? []) {
      const cells = this.chunkCells.get(chunkKey);
      if (!cells) continue;
      if (cells instanceof GeneratedMicroPartition) {
        for (const run of cells.brickRuns()) for (let i = 0; i < run.length; i += 4) {
          visit(baseX + run[i], run[i + 1], baseZ + run[i + 2], run[i + 3] & 0xffffff, run[i + 3] >>> 24);
        }
        continue;
      }
      for (const packed of cells) {
        const color = this.packedColors.get(packed);
        if (color === undefined) continue;
        const [mx, my, mz] = unpackMicroKey(packed);
        visit(mx, my, mz, color, this.packedMaterials.get(packed) ?? VoxelMaterialIds.DEFAULT);
      }
    }
  }

  // Consecutive cells of a ray share a mesh chunk. Remember that chunk's
  // published state until the next write (the read epoch) or chunk change.
  private readChunkX = NaN;
  private readChunkY = NaN;
  private readChunkZ = NaN;
  private readChunkEpoch = -1;
  private readChunkSnapshot: Map<number, number | null> | undefined;
  private readChunkPublished = false;
  private readDetachedPartition?: GeneratedMicroPartition;

  /**
   * Unchanged while no cell, published snapshot or published partition has
   * been written, so callers can reuse lookups made through
   * getPublishedCollisionColor and get.
   */
  get collisionReadRevision() { return this.collisionReadEpoch.value; }

  getPublishedCollisionColor(mx: number, my: number, mz: number) {
    const cx = Math.floor(wrapMicroX(mx) / MICRO_MESH_CHUNK_SIZE);
    const cy = Math.floor(my / MICRO_MESH_CHUNK_SIZE);
    const cz = Math.floor(wrapMicroZ(mz) / MICRO_MESH_CHUNK_SIZE);
    if (cx !== this.readChunkX || cy !== this.readChunkY || cz !== this.readChunkZ
      || this.readChunkEpoch !== this.collisionReadEpoch.value) {
      const chunkKey = `${cx},${cz},${cy}`; // meshChunkKey(mx, my, mz)
      this.readChunkX = cx; this.readChunkY = cy; this.readChunkZ = cz;
      this.readChunkEpoch = this.collisionReadEpoch.value;
      this.readChunkSnapshot = this.publishedCollisionSnapshots.get(chunkKey);
      this.readChunkPublished = this.publishedCollisionPartitions.has(chunkKey);
      const detached = this.detachedCollisionCells.get(chunkKey);
      this.readDetachedPartition = detached instanceof GeneratedMicroPartition ? detached : undefined;
    }
    const snapshot = this.readChunkSnapshot;
    if (!this.readChunkPublished && !snapshot) return null;
    const packedKey = packedMicroKey(mx, my, mz);
    if (snapshot?.has(packedKey)) return snapshot.get(packedKey) ?? null;
    if (this.readDetachedPartition) {
      const value = this.readDetachedPartition.valueAt(packedKey);
      return value === undefined ? null : value & 0xffffff;
    }
    return this.cellValues.getPacked(packedKey) ?? null;
  }

  /** Drop empty no-op snapshots; dirty ones retire when their mesh publishes. */
  finalizeCollisionSnapshots(targetMeshChunks: string[]) {
    for (const chunkKey of targetMeshChunks) {
      if (this.dirtyMeshChunks.has(chunkKey)) continue;
      if (this.activeMeshBuild?.chunkKey === chunkKey) continue;
      this.publishedCollisionSnapshots.delete(chunkKey);
      if (this.detachedCollisionCells.delete(chunkKey)) this.collisionReadEpoch.value++;
    }
  }

  raycast(
    origin: THREE.Vector3,
    direction: THREE.Vector3,
    maxDistance = 10,
    isCellReady: ((mx: number, mz: number) => boolean) | null = null,
    usePublishedCollision = false,
  ) {
    const startX = origin.x * MICRO_DIVISIONS;
    const startY = origin.y * MICRO_DIVISIONS;
    const startZ = origin.z * MICRO_DIVISIONS;
    const dirX = direction.x;
    const dirY = direction.y;
    const dirZ = direction.z;

    let mx = Math.floor(startX);
    let my = Math.floor(startY);
    let mz = Math.floor(startZ);
    const stepX = Math.sign(dirX);
    const stepY = Math.sign(dirY);
    const stepZ = Math.sign(dirZ);
    const deltaX = stepX ? Math.abs(1 / dirX) : Infinity;
    const deltaY = stepY ? Math.abs(1 / dirY) : Infinity;
    const deltaZ = stepZ ? Math.abs(1 / dirZ) : Infinity;
    let maxX = stepX === 0 ? Infinity : stepX > 0
      ? (Math.floor(startX) + 1 - startX) * deltaX
      : (startX - Math.floor(startX)) * deltaX;
    let maxY = stepY === 0 ? Infinity : stepY > 0
      ? (Math.floor(startY) + 1 - startY) * deltaY
      : (startY - Math.floor(startY)) * deltaY;
    let maxZ = stepZ === 0 ? Infinity : stepZ > 0
      ? (Math.floor(startZ) + 1 - startZ) * deltaZ
      : (startZ - Math.floor(startZ)) * deltaZ;
    let normal = { x: 0, y: 0, z: 0 };
    let scaledDistance = 0;
    const maxScaledDistance = maxDistance * MICRO_DIVISIONS;

    while (scaledDistance <= maxScaledDistance) {
      const color = usePublishedCollision
        ? this.getPublishedCollisionColor(mx, my, mz)
        : this.get(mx, my, mz);
      if (color !== null && (!isCellReady || isCellReady(mx, mz))) {
        return {
          hit: true as const,
          kind: 'micro',
          microPos: { x: mx, y: my, z: mz },
          hitPos: { x: mx * MICRO_SIZE, y: my * MICRO_SIZE, z: mz * MICRO_SIZE },
          placeMicroPos: { x: mx + normal.x, y: my + normal.y, z: mz + normal.z },
          normal,
          color,
          materialId: this.getMaterial(mx, my, mz),
          size: MICRO_SIZE,
          distance: scaledDistance * MICRO_SIZE
        };
      }

      if (maxX < maxY) {
        if (maxX < maxZ) {
          scaledDistance = maxX;
          maxX += deltaX;
          mx += stepX;
          normal = { x: -stepX, y: 0, z: 0 };
        } else {
          scaledDistance = maxZ;
          maxZ += deltaZ;
          mz += stepZ;
          normal = { x: 0, y: 0, z: -stepZ };
        }
      } else if (maxY < maxZ) {
        scaledDistance = maxY;
        maxY += deltaY;
        my += stepY;
        normal = { x: 0, y: -stepY, z: 0 };
      } else {
        scaledDistance = maxZ;
        maxZ += deltaZ;
        mz += stepZ;
        normal = { x: 0, y: 0, z: -stepZ };
      }
    }
    return { hit: false as const };
  }

  private initializeMeshWorker() {
    if (this.meshWorkerAttempted || typeof window === 'undefined' || typeof Worker === 'undefined') return;
    this.meshWorkerAttempted = true;
    if (!getTerrainKernels()) return;
    try {
      this.attachMeshWorker(createMicroMeshWorker());
      this.ensureMeshWorkers(this.meshWorkerLimit);
    } catch (error) {
      this.disableMeshWorker(String(error));
    }
  }

  /** Grow the pool to `count` workers (bounded) while background meshing is active. */
  ensureMeshWorkers(count: number) {
    if (!this.meshWorker || typeof Worker === 'undefined') return;
    const target = Math.max(1, Math.min(MAX_MICRO_MESH_WORKERS, Math.floor(count)));
    while (1 + this.extraMeshWorkers.length < target) this.attachMeshWorker(createMicroMeshWorker(), true);
  }

  private isPoolWorker(worker: Worker) {
    return worker === this.meshWorker || this.extraMeshWorkers.includes(worker);
  }

  /** Least-loaded worker among the first `meshWorkerLimit`, or null when all are full. */
  private nextMeshWorker(): Worker | null {
    const primary = this.meshWorker;
    if (!primary) return null;
    const count = Math.min(Math.max(1, this.meshWorkerLimit), 1 + this.extraMeshWorkers.length);
    let best: Worker | null = null;
    let bestLoad = MAX_PENDING_MICRO_BUILDS;
    for (let index = 0; index < count; index++) {
      const worker = index === 0 ? primary : this.extraMeshWorkers[index - 1];
      const load = this.workerOutstanding.get(worker) ?? 0;
      if (load < bestLoad) { best = worker; bestLoad = load; }
    }
    return best;
  }

  private releaseWorkerBuild(requestId: number) {
    const job = this.workerBuilds.get(requestId);
    if (!job) return;
    this.workerBuilds.delete(requestId);
    this.workerChunkKeys.delete(job.chunkKey);
    if (!this.chunkCells.has(job.chunkKey)) this.pruneCandidates.add(job.chunkKey);
    if (job.worker) this.workerOutstanding.set(job.worker, Math.max(0, (this.workerOutstanding.get(job.worker) ?? 1) - 1));
  }

  private attachMeshWorker(worker: Worker, extra = false) {
    this.meshWorkerAttempted = true;
    if (extra) this.extraMeshWorkers.push(worker);
    else this.meshWorker = worker;
    this.workerOutstanding.set(worker, 0);
    worker.onmessage = (event: MessageEvent<MicroMeshResult>) => {
      if (!this.isPoolWorker(worker) || !this.workerBuilds.has(event.data.requestId)) return;
      if (!event.data.mesh || event.data.error) {
        this.disableMeshWorker(event.data.error ?? 'Missing micro mesh result');
        return;
      }
      // Only the render/update slice may change geometry and collision state.
      this.workerResults.set(event.data.requestId, event.data);
    };
    worker.onerror = event => this.disableMeshWorker(event.message || 'Micro mesh worker stopped');
  }

  private disableMeshWorker(message: string) {
    // One failed worker disables the whole pool: every worker runs the same
    // kernel, and local meshing is the established fallback.
    this.meshWorker?.terminate();
    this.meshWorker = null;
    for (const worker of this.extraMeshWorkers) worker.terminate();
    this.extraMeshWorkers = [];
    this.workerOutstanding.clear();
    this.workerChunkKeys.clear();
    for (const job of this.workerBuilds.values()) {
      if ((this.meshChunkRevisions.get(job.chunkKey) ?? 0) === job.revision) {
        this.dirtyMeshChunks.add(job.chunkKey);
      }
    }
    this.workerBuilds.clear();
    this.workerResults.clear();
    this.meshQueueNeedsSort = true;
    this.meshQueueFocusChanged = true;
    this.dirty = true;
    console.warn(`Micro mesh worker disabled; using budgeted local meshing: ${message}`);
  }

  private packMeshSnapshotStep(job: MicroMeshBuildJob, step: number) {
    const [dx, dy, dz] = PARTITION_OFFSETS[step];
    const cy = Math.floor(job.minMicroY / MICRO_MESH_CHUNK_SIZE);
    const maxY = job.dimensions![1];
    const mx = wrapMicroX(job.originMx + dx * MICRO_MESH_CHUNK_SIZE);
    const mz = wrapMicroZ(job.originMz + dz * MICRO_MESH_CHUNK_SIZE);
    const column = wrappedMeshColumn(job.chunkCx + dx, job.chunkCz + dz);
    const key = this.horizontalColumnPartitions.get(column)?.get(cy + dy);
    const cells = key && this.chunkCells.get(key);
    if (!cells) return;
    const out = job.snapshotBuffer!;
    let write = job.snapshotLength;
    const minMicroY = job.minMicroY;
    if (cells instanceof GeneratedMicroPartition) {
      const offsetX = dx * MICRO_MESH_CHUNK_SIZE - mx % STANDARD_CHUNK_MICRO_SIZE;
      const offsetZ = dz * MICRO_MESH_CHUNK_SIZE - mz % STANDARD_CHUNK_MICRO_SIZE;
      const records = cells.records, ranges = cells.ranges;
      for (let r = cells.rangeStart; r < cells.rangeStart + 16; r += 2) {
        const start = ranges[r], end = ranges[r + 1];
        if (end <= start) continue;
        // Reject entire 1 m bricks outside the one-cell halo. Within a brick
        // the original records are contiguous and ordered by height.
        const left = (records[start] & ~7) + offsetX, front = (records[start + 2] & ~7) + offsetZ;
        if (left > 16 || left + 7 < -1 || front > 16 || front + 7 < -1
          || records[start + 1] - minMicroY > maxY || records[end - 3] - minMicroY < -1) continue;
        for (let i = start; i < end; i += 4) {
          const x = records[i] + offsetX, y = records[i + 1] - minMicroY, z = records[i + 2] + offsetZ;
          if (x >= -1 && x <= 16 && y >= -1 && y <= maxY && z >= -1 && z <= 16) {
            out[write++] = (y + 1) * 324 + (z + 1) * 18 + x + 1;
            out[write++] = records[i + 3] + 1;
          }
        }
      }
      job.snapshotLength = write;
      return;
    }
    for (const packed of cells) {
      const [wx, my, wz] = unpackMicroKey(packed), y = my - minMicroY;
      const x = unwrapPeriodicNear(wx, job.originMx, MICRO_WORLD_SIZE_X) - job.originMx;
      const z = unwrapPeriodicNear(wz, job.originMz, MICRO_WORLD_SIZE_Z) - job.originMz;
      const color = this.packedColors.get(packed);
      if (x >= -1 && x <= 16 && z >= -1 && z <= 16 && y >= -1 && y <= maxY && color !== undefined) {
        out[write++] = (y + 1) * 324 + (z + 1) * 18 + x + 1;
        out[write++] = color + (this.packedMaterials.get(packed) ?? 0) * 0x1000000 + 1;
      }
    }
    job.snapshotLength = write;
  }

  updateMesh(
    maxChunks = Number.POSITIVE_INFINITY,
    activeChunkKeys: Set<string> | null = null,
    blockedChunkKeys: Set<string> | null = null,
    timeBudgetMs = Number.POSITIVE_INFINITY,
    deferredPublicationChunkKeys: Set<string> | null = null,
  ) {
    this.deferredPublicationChunkKeys = deferredPublicationChunkKeys;
    this.publicationCompanionColumns = this.buildPublicationCompanionColumns(deferredPublicationChunkKeys);
    if (!this.dirty && !this.activeMeshBuild && this.workerBuilds.size === 0) return false;
    this.recentlyRebuiltMeshes.length = 0;
    const limit = Number.isFinite(maxChunks) ? Math.max(1, Math.floor(maxChunks)) : Infinity;
    const startedAt = performance.now();
    const deadline = Number.isFinite(timeBudgetMs)
      ? startedAt + Math.max(0, timeBudgetMs)
      : Infinity;
    this.initializeMeshWorker();
    this.sortMeshQueue();
    let completed = 0;
    let submitted = 0;

    for (const [requestId, result] of this.workerResults) {
      const job = this.workerBuilds.get(requestId)!;
      this.workerResults.delete(requestId);
      this.releaseWorkerBuild(requestId);
      if ((this.meshChunkRevisions.get(job.chunkKey) ?? 0) === job.revision) {
        if ((activeChunkKeys && !activeChunkKeys.has(job.standardChunkKey))
          || blockedChunkKeys?.has(job.standardChunkKey)
          || this.isOutsidePublicationCompanion(job.chunkKey)
          || job.colorManagementEnabled !== THREE.ColorManagement.enabled
          || THREE.ColorManagement.workingColorSpace !== THREE.LinearSRGBColorSpace) {
          this.dirtyMeshChunks.add(job.chunkKey);
          this.meshQueueNeedsSort = true;
        } else {
          if (job.cacheCandidate && !job.cacheCandidate.mesh) this.meshCache.remember(job.cacheCandidate, result.mesh!);
          Object.assign(job, result.mesh);
          if (job.indices!.length) this.finishMeshBuild(job);
          else this.replaceMeshChunk(job, null);
          completed++;
        }
      }
      if (completed >= limit || performance.now() >= deadline) break;
    }

    // Partitions that were empty and stay empty publish no geometry, so they
    // do not consume the per-call publication count. Loading dirties
    // thousands of them; counting them let empty bookkeeping use most of the
    // limit. The time budget and a separate bound still apply.
    let emptied = 0;
    const emptyLimit = Number.isFinite(limit) ? limit * EMPTY_PARTITIONS_PER_COUNTED_BUILD : Infinity;
    while (completed + submitted < limit && emptied < emptyLimit
      && (completed + emptied === 0 || performance.now() < deadline)) {
      const activeJob = this.activeMeshBuild;
      if (activeJob && (
        (activeChunkKeys && !activeChunkKeys.has(activeJob.standardChunkKey))
        || blockedChunkKeys?.has(activeJob.standardChunkKey)
        || this.isOutsidePublicationCompanion(activeJob.chunkKey)
      )) {
        this.dirtyMeshChunks.add(activeJob.chunkKey);
        this.activeMeshBuild = null;
      }

      if (!this.activeMeshBuild) {
        const nextChunkKey = this.nextBuildableMeshChunk(activeChunkKeys, blockedChunkKeys);
        if (!nextChunkKey) break;
        this.dirtyMeshChunks.delete(nextChunkKey);
        // A detached partition needs publication and collision retirement,
        // but no mesher state. Keep per-call limits and barriers intact.
        if (!this.chunkCells.has(nextChunkKey) && !this.findPublicationBarrier(nextChunkKey)) {
          if (this.publishedParts.has(nextChunkKey)) completed++;
          else emptied++;
          this.interactiveMeshChunks.delete(nextChunkKey);
          this.publishEmptyPartition(nextChunkKey, standardChunkKeyForMeshChunk(nextChunkKey));
          continue;
        }
        this.activeMeshBuild = this.beginMeshBuild(nextChunkKey);
      }

      const job = this.activeMeshBuild;
      const result = this.advanceMeshBuild(job, deadline);
      if (result === 'pending') break;
      this.activeMeshBuild = null;
      if (result === 'complete') completed++;
      if (result === 'empty') emptied++;
      if (result === 'submitted') submitted++;
      if (performance.now() >= deadline) break;
    }

    this.dirty = this.dirtyMeshChunks.size > 0 || this.activeMeshBuild !== null || this.workerBuilds.size > 0;
    for (const mesh of this.renderBatches.flush()) this.recentlyRebuiltMeshes.push(mesh);
    this.pruneSettledPartitions();
    return completed > 0 || emptied > 0;
  }

  private nextBuildableMeshChunk(
    activeChunkKeys: Set<string> | null,
    blockedChunkKeys: Set<string> | null,
  ): string | null {
    // Worker capacity cannot change during one scan; test it once, not per entry.
    const workerAvailable = this.meshWorker !== null && this.nextMeshWorker() !== null;
    for (const chunkKey of this.dirtyMeshChunks) {
      const standardChunkKey = standardChunkKeyForMeshChunk(chunkKey);
      // Eviction clears cells only after the outgoing terrain fade. Retire
      // those empty meshes even outside the new AOI, or the dirty queue and
      // hidden render batches would grow after every move and be rescanned
      // on every frame forever. Nonempty authored partitions remain deferred.
      const empty = !this.chunkCells.has(chunkKey);
      if (activeChunkKeys && !activeChunkKeys.has(standardChunkKey) && !empty) continue;
      if (blockedChunkKeys?.has(standardChunkKey)) continue;
      if (this.isOutsidePublicationCompanion(chunkKey)) continue;
      if (this.meshWorker && !empty && !this.interactiveMeshChunks.has(chunkKey)) {
        if (!workerAvailable) continue;
        if (this.workerChunkKeys.has(chunkKey)) continue;
      }
      return chunkKey;
    }
    return null;
  }

  private beginMeshBuild(chunkKey: string): MicroMeshBuildJob {
    const column = meshChunkColumn(chunkKey);
    const chunkCx = Math.floor(column / MESH_COLUMNS_Z), chunkCz = column % MESH_COLUMNS_Z;
    const cellKeys = this.chunkCells.get(chunkKey);
    return {
      chunkKey,
      standardChunkKey: standardChunkKeyForMeshChunk(chunkKey),
      revision: this.meshChunkRevisions.get(chunkKey) ?? 0,
      collisionRevision: this.collisionRevisions.get(chunkKey) ?? 0,
      chunkCx,
      chunkCz,
      originMx: chunkCx * MICRO_MESH_CHUNK_SIZE,
      originMz: chunkCz * MICRO_MESH_CHUNK_SIZE,
      phase: 'scan',
      cellIterator: cellKeys instanceof Set ? cellKeys.values() : null,
      minMicroY: cellKeys instanceof GeneratedMicroPartition ? cellKeys.minY : Infinity,
      maxMicroY: cellKeys instanceof GeneratedMicroPartition ? cellKeys.maxY : -Infinity,
      dimensions: null,
      axis: 0,
      slice: -1,
      u: 1,
      v: 2,
      maskWidth: 0,
      maskHeight: 0,
      mask: null,
      maskDir: null,
      maskIndex: 0,
      greedyIndex: 0,
      quads: [],
      positions: null,
      normals: null,
      colors: null,
      indices: null,
      writeQuadIndex: 0,
      materialIndexCounts: [0, 0, 0],
      halo: null,
      haloIndex: 0,
      interactive: this.interactiveMeshChunks.delete(chunkKey),
      snapshotStep: 0,
      snapshotBuffer: null,
      snapshotLength: 0,
      colorManagementEnabled: THREE.ColorManagement.enabled,
    };
  }

  private advanceMeshBuild(
    job: MicroMeshBuildJob,
    deadline: number,
  ): 'pending' | 'complete' | 'empty' | 'stale' | 'submitted' {
    if ((this.meshChunkRevisions.get(job.chunkKey) ?? 0) !== job.revision) return 'stale';

    if (job.phase === 'scan') {
      let scanned = 0;
      while (job.cellIterator) {
        const next = job.cellIterator.next();
        if (next.done) break;
        if (this.packedColors.has(next.value)) {
          const my = unpackMicroY(next.value);
          job.minMicroY = Math.min(job.minMicroY, my);
          job.maxMicroY = Math.max(job.maxMicroY, my);
        }
        scanned++;
        if (scanned % MESH_TIME_CHECK_INTERVAL === 0 && performance.now() >= deadline) {
          return 'pending';
        }
      }

      if (!Number.isFinite(job.minMicroY) || !Number.isFinite(job.maxMicroY)) {
        // Removing a previously published mesh is real publication work.
        const unchangedEmpty = !this.publishedParts.has(job.chunkKey)
          && !this.deferredMeshPublications.get(job.chunkKey)?.mesh;
        this.replaceMeshChunk(job, null);
        return unchangedEmpty ? 'empty' : 'complete';
      }
      job.dimensions = [
        MICRO_MESH_CHUNK_SIZE,
        job.maxMicroY - job.minMicroY + 1,
        MICRO_MESH_CHUNK_SIZE,
      ];
      if (getTerrainKernels() && THREE.ColorManagement.workingColorSpace === THREE.LinearSRGBColorSpace) {
        if (this.meshWorker && !job.interactive) {
          // Only the active job packs a snapshot. Its compact, independent
          // slice is sent before another job can use this scratch.
          job.snapshotBuffer = this.snapshotScratch ??= new Uint32Array(18 * 18 * 18 * 2);
          job.snapshotStep = 0;
          job.snapshotLength = 0;
          job.phase = 'worker-pack';
        } else {
          job.halo = new Uint32Array(18 * 18 * (job.dimensions[1] + 2));
          job.phase = 'wasm-pack';
        }
      } else this.prepareMeshMask(job);
    }

    if (job.phase === 'worker-pack') {
      if (!this.meshWorker) {
        job.snapshotBuffer = null;
        job.snapshotLength = 0;
        job.halo = new Uint32Array(18 * 18 * (job.dimensions![1] + 2));
        job.phase = 'wasm-pack';
      } else {
        while (job.snapshotStep < PARTITION_OFFSETS.length) {
          this.packMeshSnapshotStep(job, job.snapshotStep++);
          if (job.snapshotStep < PARTITION_OFFSETS.length && performance.now() >= deadline) return 'pending';
        }
        const height = job.dimensions![1], linear = linearSrgbLookup();
        if (!linear || job.colorManagementEnabled !== THREE.ColorManagement.enabled) {
          this.dirtyMeshChunks.add(job.chunkKey);
          return 'stale';
        }
        // Custom shading depends on world coordinates and writes into the
        // arrays. Restrict reuse to immutable, location-independent terrain.
        if (!this.shadeFaces && this.chunkCells.get(job.chunkKey) instanceof GeneratedMicroPartition) {
          job.cacheCandidate = this.meshCache.probe(job.snapshotBuffer!, job.snapshotLength, job.minMicroY, height, linear);
        }
        const cached = job.cacheCandidate?.mesh;
        if (cached) {
          job.snapshotBuffer = null;
          // Publish a strip's cached details alongside the worker replies
          // instead of uploading a second partial batch in the same frame.
          // They occupy no worker capacity and still obey the publication bound.
          if (this.workerBuilds.size && this.workerResults.size < MAX_PENDING_MICRO_BUILDS * MAX_MICRO_MESH_WORKERS) {
            const requestId = this.nextMeshRequestId++;
            this.workerBuilds.set(requestId, job);
            this.workerChunkKeys.add(job.chunkKey);
            this.workerResults.set(requestId, { requestId, mesh: cached });
            return 'submitted';
          }
          Object.assign(job, cached);
          if (cached.indices.length) this.finishMeshBuild(job);
          else this.replaceMeshChunk(job, null);
          return 'complete';
        }
        const cells = job.cacheCandidate?.cells ?? job.snapshotBuffer!.slice(0, job.snapshotLength);
        job.snapshotBuffer = null;
        job.snapshotLength = 0;
        const requestId = this.nextMeshRequestId++;
        const worker = this.nextMeshWorker() ?? this.meshWorker;
        const request: MicroMeshRequest = { requestId, height, minY: job.minMicroY, cells };
        if (this.workerColorTables.get(worker) !== linear) request.linear = linear;
        job.worker = worker;
        this.workerBuilds.set(requestId, job);
        this.workerChunkKeys.add(job.chunkKey);
        this.workerOutstanding.set(worker, (this.workerOutstanding.get(worker) ?? 0) + 1);
        try {
          // Keep the bounded lookup key intact. Larger snapshots still transfer.
          worker.postMessage(request, job.cacheCandidate ? [] : [request.cells.buffer]);
          if (request.linear) this.workerColorTables.set(worker, linear);
        } catch (error) {
          this.disableMeshWorker(String(error));
        }
        return 'submitted';
      }
    }

    if (job.phase === 'wasm-pack') {
      while (job.haloIndex < job.halo!.length) {
        const i = job.haloIndex++;
        const x = i % 18 - 1, z = Math.floor(i / 18) % 18 - 1, y = Math.floor(i / 324) - 1;
        job.halo![i] = (this.sampleMeshCell(job, x, y, z) ?? -1) + 1;
        if (job.haloIndex % MESH_TIME_CHECK_INTERVAL === 0 && performance.now() >= deadline) return 'pending';
      }
      job.phase = 'wasm-mesh';
      if (performance.now() >= deadline) return 'pending';
    }
    if (job.phase === 'wasm-mesh') {
      const kernels = getTerrainKernels();
      if (!kernels || THREE.ColorManagement.workingColorSpace !== THREE.LinearSRGBColorSpace) {
        job.halo = null; this.prepareMeshMask(job);
      }
      else {
        // One bounded 16^3 kernel. Never keep arena views across a render slice.
        const mesh = kernels.meshMicroPartition(job.halo!, job.dimensions![1], job.minMicroY, linearSrgbLookup()!);
        job.halo = null;
        if ((this.meshChunkRevisions.get(job.chunkKey) ?? 0) !== job.revision) return 'stale';
        Object.assign(job, mesh);
        if (mesh.indices.length === 0) this.replaceMeshChunk(job, null);
        else this.finishMeshBuild(job);
        return 'complete';
      }
    }

    while (job.phase === 'mask' || job.phase === 'greedy') {
      if ((this.meshChunkRevisions.get(job.chunkKey) ?? 0) !== job.revision) return 'stale';
      if (job.axis >= 3) {
        this.prepareMeshOutput(job);
        break;
      }

      if (job.phase === 'mask') {
        const mask = job.mask!;
        const maskDir = job.maskDir!;
        const dimensions = job.dimensions!;
        let processed = 0;
        while (job.maskIndex < mask.length) {
          const index = job.maskIndex++;
          const i = index % job.maskWidth;
          const j = Math.floor(index / job.maskWidth);
          const lx = job.axis === 0 ? job.slice : job.u === 0 ? i : j;
          const ly = job.axis === 1 ? job.slice : job.u === 1 ? i : j;
          const lz = job.axis === 2 ? job.slice : job.u === 2 ? i : j;
          const a = this.sampleMeshCell(job, lx, ly, lz);
          const b = this.sampleMeshCell(job,
            lx + (job.axis === 0 ? 1 : 0),
            ly + (job.axis === 1 ? 1 : 0),
            lz + (job.axis === 2 ? 1 : 0));
          const aInside = job.slice >= 0;
          const bInside = job.slice + 1 < dimensions[job.axis];
          const aTranslucent = a !== undefined && isTranslucentVoxelMaterial(a >>> 24);
          const bTranslucent = b !== undefined && isTranslucentVoxelMaterial(b >>> 24);
          if (a !== undefined && (b === undefined || (bTranslucent && !aTranslucent)) && aInside) {
            mask[index] = a + 1;
            maskDir[index] = 1;
          } else if (b !== undefined && (a === undefined || (aTranslucent && !bTranslucent)) && bInside) {
            mask[index] = b + 1;
            maskDir[index] = 0;
          } else {
            mask[index] = 0;
            maskDir[index] = 0;
          }
          processed++;
          if (processed % MESH_TIME_CHECK_INTERVAL === 0 && performance.now() >= deadline) {
            return 'pending';
          }
        }
        job.phase = 'greedy';
        job.greedyIndex = 0;
      }

      if (job.phase === 'greedy') {
        const mask = job.mask!;
        const maskDir = job.maskDir!;
        let processed = 0;
        while (job.greedyIndex < mask.length) {
          const maskIndex = job.greedyIndex;
          const value = mask[maskIndex];
          const i = maskIndex % job.maskWidth;
          const j = Math.floor(maskIndex / job.maskWidth);
          if (value === 0) {
            job.greedyIndex++;
          } else {
            const dir = maskDir[maskIndex];
            let width = 1;
            while (i + width < job.maskWidth && mask[maskIndex + width] === value && maskDir[maskIndex + width] === dir) width++;
            let height = 1;
            heightLoop: while (j + height < job.maskHeight) {
              const row = maskIndex + height * job.maskWidth;
              for (let k = 0; k < width; k++) {
                if (mask[row + k] !== value || maskDir[row + k] !== dir) break heightLoop;
              }
              height++;
            }

            const base = [0, 0, 0];
            const du = [0, 0, 0];
            const dv = [0, 0, 0];
            base[job.axis] = job.slice + 1;
            base[job.u] = i;
            base[job.v] = j;
            du[job.u] = width;
            dv[job.v] = height;
            job.quads.push(
              base[0], base[1], base[2],
              du[0], du[1], du[2],
              dv[0], dv[1], dv[2],
              dir,
              job.axis,
              value - 1,
            );
            for (let row = 0; row < height; row++) {
              mask.fill(0, maskIndex + row * job.maskWidth, maskIndex + row * job.maskWidth + width);
            }
            job.greedyIndex += width;
          }
          processed++;
          if (processed % MESH_TIME_CHECK_INTERVAL === 0 && performance.now() >= deadline) {
            return 'pending';
          }
        }
        job.slice++;
        if (job.slice >= job.dimensions![job.axis]) {
          job.axis++;
          job.slice = -1;
        }
        this.prepareMeshMask(job);
        if (performance.now() >= deadline) return 'pending';
      }
    }

    if (job.phase === 'write') {
      let written = 0;
      const faceCount = job.quads.length / 12;
      while (job.writeQuadIndex < faceCount) {
        this.writeMeshQuad(job, job.writeQuadIndex++);
        written++;
        if (written % MESH_TIME_CHECK_INTERVAL === 0 && performance.now() >= deadline) {
          return 'pending';
        }
      }
      if ((this.meshChunkRevisions.get(job.chunkKey) ?? 0) !== job.revision) return 'stale';
      this.finishMeshBuild(job);
      return 'complete';
    }

    return 'pending';
  }

  private prepareMeshMask(job: MicroMeshBuildJob) {
    if (job.axis >= 3) {
      this.prepareMeshOutput(job);
      return;
    }
    job.u = (job.axis + 1) % 3;
    job.v = (job.axis + 2) % 3;
    job.maskWidth = job.dimensions![job.u];
    job.maskHeight = job.dimensions![job.v];
    const maskLength = job.maskWidth * job.maskHeight;
    if (!job.mask || job.mask.length !== maskLength) {
      job.mask = new Uint32Array(maskLength);
      job.maskDir = new Uint8Array(maskLength);
    }
    job.maskIndex = 0;
    job.greedyIndex = 0;
    job.phase = 'mask';
  }

  private sampleMeshCell(job: MicroMeshBuildJob, lx: number, ly: number, lz: number) {
    const packed = packedMicroKey(
      job.originMx + lx,
      job.minMicroY + ly,
      job.originMz + lz,
    );
    const color = this.cellValues.getPacked(packed);
    if (color === undefined) return undefined;
    return color + (this.materialValues.getPacked(packed) ?? VoxelMaterialIds.DEFAULT) * 0x1000000;
  }

  private prepareMeshOutput(job: MicroMeshBuildJob) {
    const grouped: number[] = [];
    const counts: [number, number, number] = [0, 0, 0];
    for (const materialId of [0, 1, 2]) {
      for (let offset = 0; offset < job.quads.length; offset += 12) {
        if (voxelMaterialRenderBucket(job.quads[offset + 11] >>> 24) !== materialId) continue;
        grouped.push(...job.quads.slice(offset, offset + 12));
        counts[materialId]++;
      }
    }
    job.quads = grouped;
    job.materialIndexCounts = [counts[0] * 6, counts[1] * 6, counts[2] * 6];
    const faceCount = job.quads.length / 12;
    if (faceCount === 0) {
      this.replaceMeshChunk(job, null);
      job.phase = 'write';
      job.writeQuadIndex = 0;
      return;
    }
    const vertexCount = faceCount * 4;
    job.positions = new Uint16Array(vertexCount * 3);
    job.normals = new Int8Array(vertexCount * 3);
    job.colors = new Uint8Array(vertexCount * 4);
    job.indices = vertexCount <= 0xffff
      ? new Uint16Array(faceCount * 6)
      : new Uint32Array(faceCount * 6);
    job.phase = 'write';
    job.writeQuadIndex = 0;
  }

  private writeMeshQuad(job: MicroMeshBuildJob, quadIndex: number) {
    const offset = quadIndex * 12;
    const baseX = job.quads[offset];
    const baseY = job.quads[offset + 1];
    const baseZ = job.quads[offset + 2];
    const duX = job.quads[offset + 3];
    const duY = job.quads[offset + 4];
    const duZ = job.quads[offset + 5];
    const dvX = job.quads[offset + 6];
    const dvY = job.quads[offset + 7];
    const dvZ = job.quads[offset + 8];
    const positive = job.quads[offset + 9] === 1;
    const axis = job.quads[offset + 10];
    const token = job.quads[offset + 11];
    const materialId = token >>> 24;
    const color = token & 0xffffff;
    // Keep emissive sRGB bytes intact; its shader converts before normalization.
    const emissive = isEmissiveVoxelMaterial(materialId);
    const metal = isMetalVoxelMaterial(materialId);
    this.meshTempColor.setHex(color, emissive
      ? THREE.LinearSRGBColorSpace : THREE.SRGBColorSpace);
    const shade = emissive || metal
      ? 1
      : axis === 1 ? (positive ? 1 : 0.6) : 0.85;
    const r = Math.round(this.meshTempColor.r * shade * 255);
    const g = Math.round(this.meshTempColor.g * shade * 255);
    const b = Math.round(this.meshTempColor.b * shade * 255);
    const alphaByte = voxelMaterialAlphaByte(materialId);
    const quad = positive ? POSITIVE_QUAD : NEGATIVE_QUAD;
    const positions = job.positions!;
    const normals = job.normals!;
    const colors = job.colors!;
    let attributeOffset = quadIndex * 12;
    let colorOffset = quadIndex * 16;
    const vertexOffset = quadIndex * 4;
    for (let vertexIndex = 0; vertexIndex < 4; vertexIndex++) {
      const [alongU, alongV] = quad[vertexIndex];
      positions[attributeOffset] = baseX + duX * alongU + dvX * alongV;
      normals[attributeOffset] = (axis === 0 ? (positive ? 1 : -1) : 0) * 127;
      attributeOffset++;
      colors[colorOffset++] = r;
      positions[attributeOffset] = job.minMicroY + baseY + duY * alongU + dvY * alongV;
      normals[attributeOffset] = (axis === 1 ? (positive ? 1 : -1) : 0) * 127;
      attributeOffset++;
      colors[colorOffset++] = g;
      positions[attributeOffset] = baseZ + duZ * alongU + dvZ * alongV;
      normals[attributeOffset] = (axis === 2 ? (positive ? 1 : -1) : 0) * 127;
      attributeOffset++;
      colors[colorOffset++] = b;
      colors[colorOffset++] = alphaByte;
    }
    const indices = job.indices!;
    const indexOffset = quadIndex * 6;
    indices[indexOffset] = vertexOffset;
    indices[indexOffset + 1] = vertexOffset + 1;
    indices[indexOffset + 2] = vertexOffset + 2;
    indices[indexOffset + 3] = vertexOffset;
    indices[indexOffset + 4] = vertexOffset + 2;
    indices[indexOffset + 5] = vertexOffset + 3;
  }

  private finishMeshBuild(job: MicroMeshBuildJob) {
    if (!job.positions || !job.normals || !job.colors || !job.indices) {
      this.replaceMeshChunk(job, null);
      return;
    }
    this.shadeFaces?.(job.originMx, job.originMz, job.positions, job.normals, job.colors);
    const part = new MicroPartitionDraw(job, {
      positions: job.positions, normals: job.normals, colors: job.colors,
      indices: job.indices, materialIndexCounts: job.materialIndexCounts,
    }, this.renderMaterials, !!job.cacheCandidate?.mesh);
    if (job.materialIndexCounts[0] === job.indices.length
      && this.chunkCells.get(job.chunkKey) instanceof GeneratedMicroPartition
      && !this.deferredPublicationChunkKeys?.has(job.standardChunkKey)) {
      // Merge directly from immutable worker arrays. A barrier still stages
      // an actual mesh so the standard and micro draws can publish together.
      this.publishMeshChunk(job, part);
    } else this.replaceMeshChunk(job, part.draw());
  }

  private replaceMeshChunk(job: MicroMeshBuildJob, mesh: THREE.Mesh | null) {
    const barrierKey = this.findPublicationBarrier(job.chunkKey);
    if (barrierKey) {
      const previousDeferred = this.deferredMeshPublications.get(job.chunkKey);
      if (previousDeferred?.mesh) previousDeferred.mesh.geometry.dispose();
      this.deferredMeshPublications.set(job.chunkKey, { job, mesh, barrierKey });
      return;
    }
    this.publishMeshChunk(job, mesh);
  }

  private findPublicationBarrier(meshKey: string) {
    const ownerKey = standardChunkKeyForMeshChunk(meshKey);
    return this.deferredPublicationChunkKeys?.has(ownerKey) ? ownerKey : null;
  }

  private isOutsidePublicationCompanion(meshKey: string) {
    const columns = this.publicationCompanionColumns;
    if (!columns) return false;
    // An adjacent conversion owns this partition through its own barrier. That
    // unique ownership avoids assigning one staged mesh to whichever barrier
    // happens to appear first in a Set.
    if (this.deferredPublicationChunkKeys?.has(standardChunkKeyForMeshChunk(meshKey))) return false;
    return columns.has(meshChunkColumn(meshKey));
  }

  /**
   * Mesh columns that share a face with a deferred standard chunk but belong
   * to a chunk that is not deferred itself: the face-adjacent column strip
   * along each of the barrier's four sides, wrapped around the torus. Columns
   * inside a barrier are owned by that barrier, so a partition there never
   * reaches the companion test. Rebuilt once per updateMesh call instead of
   * re-parsing every barrier key for every queued partition and result.
   */
  private buildPublicationCompanionColumns(barriers: Set<string> | null) {
    if (!barriers?.size) return null;
    const columns = new Set<number>();
    const span = MICRO_MESH_CHUNKS_PER_STANDARD_AXIS;
    const add = (cx: number, cz: number) => columns.add(wrappedMeshColumn(cx, cz));
    for (const barrierKey of barriers) {
      const comma = barrierKey.indexOf(',');
      const baseX = Number(barrierKey.slice(0, comma)) * span;
      const baseZ = Number(barrierKey.slice(comma + 1)) * span;
      for (let i = 0; i < span; i++) {
        add(baseX - 1, baseZ + i);
        add(baseX + span, baseZ + i);
        add(baseX + i, baseZ - 1);
        add(baseX + i, baseZ + span);
      }
    }
    return columns;
  }

  private publishEmptyPartition(chunkKey: string, standardChunkKey: string) {
    this.publishMeshChunk({
      chunkKey, standardChunkKey, collisionRevision: this.collisionRevisions.get(chunkKey) ?? 0, minMicroY: Infinity,
    }, null);
  }

  private publishMeshChunk(
    job: Pick<MicroMeshBuildJob, 'chunkKey' | 'standardChunkKey' | 'collisionRevision' | 'minMicroY'>,
    mesh: MicroBatchPart | null,
  ) {
    const prior = this.publishedParts.get(job.chunkKey);
    const previous = prior instanceof MicroPartitionDraw ? prior.mesh : prior;
    const inspected = this.inspectedMeshes?.deref();
    if (mesh) {
      this.publishedParts.set(job.chunkKey, mesh);
      inspected?.set(job.chunkKey, partitionMesh(mesh));
    } else {
      this.pruneCandidates.add(job.chunkKey);
      this.publishedParts.delete(job.chunkKey);
      inspected?.delete(job.chunkKey);
    }
    this.renderBatches.replace(job.chunkKey, job.standardChunkKey, mesh);
    // Mesh publication and collision publication share the same synchronous
    // commit point, including empty -> filled and empty -> empty partitions.
    this.publishedCollisionSnapshots.delete(job.chunkKey);
    if (this.detachedCollisionCells.delete(job.chunkKey)) this.collisionReadEpoch.value++;
    if (Number.isFinite(job.minMicroY)) this.publishedCollisionPartitions.add(job.chunkKey);
    else this.publishedCollisionPartitions.delete(job.chunkKey);
    if ((this.publishedCollisionRevisions.get(job.chunkKey) ?? 0) !== job.collisionRevision) {
      this.publishedCollisionIndexes.delete(job.chunkKey);
      this.publishedCollisionRevisions.set(job.chunkKey, job.collisionRevision);
      this.collisionPublicationVersions.set(job.standardChunkKey,
        (this.collisionPublicationVersions.get(job.standardChunkKey) ?? 0) + 1);
    }
    if (!previous) return;
    this.renderCommands.remove(previous);
    previous.geometry.dispose();
  }

  isDeferredPublicationReady(
    standardChunkKey: string,
    activeChunkKeys: Set<string> | null = null,
  ) {
    if (
      this.activeMeshBuild
      && this.activeMeshBuild.standardChunkKey === standardChunkKey
    ) return false;
    for (const job of this.workerBuilds.values()) {
      if (job.standardChunkKey === standardChunkKey
        && (this.meshChunkRevisions.get(job.chunkKey) ?? 0) === job.revision) return false;
    }
    for (const chunkKey of this.dirtyMeshChunks) {
      if (standardChunkKeyForMeshChunk(chunkKey) !== standardChunkKey) continue;
      if (activeChunkKeys && !activeChunkKeys.has(standardChunkKey)) continue;
      return false;
    }
    for (const publication of this.deferredMeshPublications.values()) {
      if (publication.barrierKey !== standardChunkKey) continue;
      if ((this.meshChunkRevisions.get(publication.job.chunkKey) ?? 0) !== publication.job.revision) {
        return false;
      }
    }
    return true;
  }

  /** Whether any micro mesh belonging to the supplied standard-chunk AOI has
   * not reached its final published state yet. Dirty meshes outside the AOI do
   * not hold initial entry open. */
  hasPendingMeshWork(activeChunkKeys: Set<string>) {
    for (const job of this.workerBuilds.values()) {
      if (activeChunkKeys.has(job.standardChunkKey)) return true;
    }
    if (
      this.activeMeshBuild
      && activeChunkKeys.has(this.activeMeshBuild.standardChunkKey)
    ) return true;
    for (const chunkKey of this.dirtyMeshChunks) {
      if (activeChunkKeys.has(standardChunkKeyForMeshChunk(chunkKey))) return true;
    }
    for (const publication of this.deferredMeshPublications.values()) {
      if (activeChunkKeys.has(publication.barrierKey)) return true;
    }
    return false;
  }

  /** Deduplicate micro partitions into the standard chunks shown by the HUD. */
  getPendingStandardChunkKeys(activeChunkKeys: Set<string>): Set<string> {
    const pending = new Set<string>();
    const add = (key: string) => { if (activeChunkKeys.has(key)) pending.add(key); };
    if (this.activeMeshBuild) add(this.activeMeshBuild.standardChunkKey);
    for (const job of this.workerBuilds.values()) add(job.standardChunkKey);
    for (const key of this.dirtyMeshChunks) add(standardChunkKeyForMeshChunk(key));
    for (const publication of this.deferredMeshPublications.values()) add(publication.barrierKey);
    return pending;
  }

  publishDeferredForStandardChunk(
    standardChunkKey: string,
    prepareMesh: (mesh: THREE.Mesh) => void,
  ) {
    let published = 0;
    for (const [chunkKey, publication] of this.deferredMeshPublications) {
      if (publication.barrierKey !== standardChunkKey) continue;
      if ((this.meshChunkRevisions.get(chunkKey) ?? 0) !== publication.job.revision) continue;
      if (publication.mesh) prepareMesh(publication.mesh);
      this.publishMeshChunk(publication.job, publication.mesh);
      this.deferredMeshPublications.delete(chunkKey);
      published++;
    }
    this.pruneSettledPartitions();
    for (const mesh of this.renderBatches.flush()) {
      if (mesh.userData.microRenderBatch) {
        prepareMesh(mesh);
        this.recentlyRebuiltMeshes.push(mesh);
      }
    }
    return published;
  }

  abortDeferredForStandardChunk(standardChunkKey: string) {
    for (const [chunkKey, publication] of this.deferredMeshPublications) {
      if (publication.barrierKey !== standardChunkKey) continue;
      publication.mesh?.geometry.dispose();
      this.deferredMeshPublications.delete(chunkKey);
      this.dirtyMeshChunks.add(chunkKey);
    }
    this.dirty = this.dirtyMeshChunks.size > 0 || this.activeMeshBuild !== null || this.workerBuilds.size > 0;
  }

  takeRecentlyRebuiltMeshes() {
    return this.recentlyRebuiltMeshes.splice(0);
  }
}
