import { astraPavingNormals } from '../render/AstraPaving.ts';
import { nextLoadingTurn } from './LoadingYield.ts';
import { NearTerrainBatches } from '../render/NearTerrainBatches.ts';
import type { PackedStandardEdit, GenerateRequest, TerrainWorkerRequest, TerrainWorkerResult, TerrainWorkerSuccess } from './TerrainStreamProtocol.ts';
import { captureDistantChunk } from '../render/DistantChunkLayer.ts';
import type { CollisionBounds } from '../physics/CollisionGeometry.ts';
import { getGeometryKernels } from '../wasm/GeometryKernels.ts';
import { BentRayCache, type RaySamples } from './BentRayCache.ts';
import * as THREE from 'three';
import { Chunk, CHUNK_SIZE_X, CHUNK_SIZE_Y, CHUNK_SIZE_Z, DENSE_CHUNK_BYTES } from './Chunk.ts';
import { BlockTypes, DEFAULT_BLOCK_COLOR, normalizeColor } from './BlockTypes.ts';
import { normalizeVoxelMaterialId, VoxelMaterialIds } from './VoxelMaterials.ts';
import { TERRAIN_GENERATOR_ASTRA, TerrainGenerator } from '../worldgen/TerrainGenerator.ts';
import { LowPolyMesher, type ChunkMeshData } from '../mesher/LowPolyMesher.ts';
import {
  MicroVoxelLayer,
  MICRO_DIVISIONS,
  type MicroChunkClearCursor,
} from './MicroVoxelLayer.ts';
import {
  WorldEditPersistence,
  type TerrainEditChunk,
  type TerrainMutation,
  type PersistedMicroEdit,
  type PersistedStandardEdit,
  type RemoteChunkReplacementCursor,
  type WorldEditPersistenceOptions,
} from './WorldEditPersistence.ts';
import {
  normalizeWorldTerrainDecoration, parseStoredTerrainDecoration, terrainDecorationChunkKey, TerrainDecorationLayer, type TerrainDecoration,
} from './TerrainDecorationLayer.ts';
import { TerrainDecorationMeshes } from './TerrainDecorationMeshes.ts';
import { TerrainDecorationCollision } from './TerrainDecorationCollision.ts';
import { MAX_TERRAIN_DECORATIONS_PER_CHUNK } from '../constants/SpaceConstants.ts';
import {
  DistantSurfaceLayer,
  type DistantSurfaceSettings,
} from '../render/DistantSurfaceLayer.ts';
import type { SurfaceZoneSnapshot } from '../voxel/SurfaceZoneSnapshot.ts';
import {
  wrapX, wrapZ, wrapChunkX, wrapChunkZ, wrapMicroX, wrapMicroZ,
  bendPoint, unbendPoint, bendPointForView, unbendPointForView,
  computeChunkBentSphere, hookSceneMaterials,
  getWorldProjectionRevision, getTorusViewCorrectionRevision, TORUS_SIZE_X, TORUS_SIZE_Z
} from '../torus/TorusWorld.ts';

// Leave most of a 120 Hz frame's 8.33 ms budget for simulation, culling and
// rendering. Missing detailed chunks may take a few more frames to stream in,
// while the already-present distant surface prevents visible holes.
const STREAM_WORK_BUDGET_MS = 3;
// Behind the entry gate only the progress text repaints, so each loading turn
// may publish several finished chunks instead of one per animation frame. The
// loading screen stays near 60 Hz while most of each frame publishes terrain.
const LOADING_TURN_BUDGET_MS = 12;
const BACKGROUND_MAIN_THREAD_BUDGET_MS = 1;
// Keep a margin before the browser's next-frame deadline when an idle slice
// reports spare time; the rest (capped by STREAM_WORK_BUDGET_MS) may publish
// several finished worker results instead of one.
const IDLE_DEADLINE_MARGIN_MS = 1;

/** Main-thread budget for one idle streaming slice. */
export function idleStreamingBudgetMs(deadline: Pick<IdleDeadline, 'didTimeout' | 'timeRemaining'> | undefined) {
  if (!deadline || deadline.didTimeout) return BACKGROUND_MAIN_THREAD_BUDGET_MS;
  const remaining = Number(deadline.timeRemaining()) - IDLE_DEADLINE_MARGIN_MS;
  if (!Number.isFinite(remaining)) return BACKGROUND_MAIN_THREAD_BUDGET_MS;
  return Math.max(BACKGROUND_MAIN_THREAD_BUDGET_MS, Math.min(STREAM_WORK_BUDGET_MS, remaining));
}
// Detailed terrain must progress even when a fully drawn torus leaves no idle
// time. Generation stays in the worker; timeout slices only service its queue.
const STREAM_MAX_WAIT_MS = 50;
const CACHED_DETAIL_RETRY_MS = 24;
// Keep generation busy while the page publishes earlier results. Bound the
// lookahead so paused rendering cannot accumulate a whole AOI of mesh buffers.
const MAX_COMPLETED_TERRAIN_JOBS = 4;
const MAX_STREAM_CHUNKS_PER_FRAME = 1;
const MAX_CHUNK_MESHES_PER_FRAME = 1;
const MAX_REMOTE_CHUNKS_PER_FRAME = 2;
const MAX_REMOTE_EDITS_PER_FRAME = 1_024;
const MAX_BACKGROUND_REMOTE_EDITS_PER_FRAME = 128;
const REMOTE_EDIT_TIME_CHECK_INTERVAL = 32;
// Generated micro terrain can touch hundreds of small vertical partitions in
// one standard chunk. The time budget remains the hard frame bound; this count
// only prevents pathological zero-cost loops from running without a ceiling.
const MAX_MICRO_MESH_CHUNKS_PER_FRAME = 64;
const INTERACTIVE_MICRO_WORK_BUDGET_MS = 1.25;
const MAX_CHUNK_EVICTIONS_PER_FRAME = 8;
const MAX_RECYCLED_PROCEDURAL_CHUNKS = 64;
const MAX_RETIRED_MESH_BUFFERS = 32;
const MAX_RETIRED_MESH_BYTES = 8 * 1024 * 1024;
const MAX_REUSABLE_MESH_BYTES = 1024 * 1024;
const MAX_CACHED_NEAR_CHUNKS = 96;
const PREFETCH_PRIORITY = 1e6;
export const DEFAULT_RENDER_DISTANCE = 8;
export const MAX_RENDER_DISTANCE = 16;
export const MAX_RENDER_DISTANCE_Z = 6;

/** The tube bends out of view much sooner than the major ring. Keep far LOD
 * coverage, but generate fewer expensive detailed chunks across the tube. */
export function terrainRenderDistanceZ(radiusX: number) {
  return Math.min(radiusX, MAX_RENDER_DISTANCE_Z, Math.max(3, Math.ceil(radiusX / 2)));
}

// Matches LowPolyMesher and MicroVoxelLayer exactly: each rendered quad is
// triangulated as 0-1-2 and 0-2-3 before the GPU applies the torus bend.
const BENT_VOXEL_RAYCAST_FACES = [
  { normal: [0, 1, 0], quad: [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]] },
  { normal: [0, -1, 0], quad: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]] },
  { normal: [0, 0, -1], quad: [[1, 1, 0], [1, 0, 0], [0, 0, 0], [0, 1, 0]] },
  { normal: [0, 0, 1], quad: [[0, 1, 1], [0, 0, 1], [1, 0, 1], [1, 1, 1]] },
  { normal: [-1, 0, 0], quad: [[0, 1, 0], [0, 0, 0], [0, 0, 1], [0, 1, 1]] },
  { normal: [1, 0, 0], quad: [[1, 1, 1], [1, 0, 1], [1, 0, 0], [1, 1, 0]] }
];

type PendingRemoteChunkApplyJob = {
  update: TerrainEditChunk;
  key: string;
  cx: number;
  cz: number;
  revision: number;
  phase: 'micro-clear' | 'persistence' | 'micro' | 'standard';
  microClearCursor: MicroChunkClearCursor | null;
  previousChunk: Chunk | null;
  persistenceCursor: RemoteChunkReplacementCursor | null;
  microIterator: Iterator<PersistedMicroEdit> | null;
  standardIterator: Iterator<PersistedStandardEdit> | null;
  rawMicroIndex: number;
  rawStandardIndex: number;
  chunk: Chunk | null;
  chunkPrepared: boolean;
  standardComplete: boolean;
  workerStandardEdits: PackedStandardEdit[];
  localStandardOverrides: PackedStandardEdit[];
  localMicroOverrides: PendingMicroOverride[];
};

type PendingMicroOverride =
  | { type: 'set'; mx: number; my: number; mz: number; color: number; part: string | null; material: number }
  | { type: 'delete'; mx: number; my: number; mz: number }
  | { type: 'clear-standard'; wx: number; wy: number; wz: number }
  | { type: 'subdivide'; wx: number; wy: number; wz: number; color: number; material: number };

type PendingTerrainSnapshot = {
  key: string;
  cx: number;
  cz: number;
  revision: number;
  standardEdits: PackedStandardEdit[];
};

type TerrainWorkerJob = {
  requestId: number;
  type: 'generate' | 'remesh';
  key: string;
  cx: number;
  cz: number;
  dataVersion?: number;
  remeshChunk?: Chunk;
  recycledChunk?: Chunk | null;
  replacingChunk?: Chunk | null;
  snapshot?: PendingTerrainSnapshot;
  proceduralMicroPrepared?: boolean;
};

type CompletedTerrainWorkerJob = {
  job: TerrainWorkerJob;
  result: TerrainWorkerSuccess;
};

type PublishedStandardCell = {
  block: number;
  color: number;
  material: number;
};

export type TerrainAoiLoadProgress = {
  readyChunks: number;
  totalChunks: number;
  ready: boolean;
};

interface WorldScene { add(object: THREE.Object3D): unknown }
type BentRayCell<T> = { x: number; y: number; z: number; value: T };
type BentRayHit<T> = {
  cell: BentRayCell<T>;
  value: T;
  normal: THREE.Vector3Like;
  distance: number;
  entry: THREE.Vector3Like;
};

function intersectTriangleInclusive(ray: THREE.Ray, a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, point: THREE.Vector3, barycentric: THREE.Vector3) {
  const plane = new THREE.Plane().setFromCoplanarPoints(a, b, c);
  if (!ray.intersectPlane(plane, point)) return false;
  THREE.Triangle.getBarycoord(point, a, b, c, barycentric);
  const epsilon = 1e-5;
  return barycentric.x >= -epsilon
    && barycentric.y >= -epsilon
    && barycentric.z >= -epsilon;
}

function packStandardEdit(
  x: number,
  y: number,
  z: number,
  block: number,
  color: number,
  material: number,
): PackedStandardEdit {
  const base: [number, number, number, number, number] = [x, y, z, block, color];
  return material === VoxelMaterialIds.DEFAULT ? base : [...base, material];
}

export class World {
  scene: WorldScene;
  chunks: Map<string, Chunk>;
  terrainGen: TerrainGenerator;
  readonly terrainStepHeight: number;
  private terrainSeed: number;
  private terrainGeneratorVersion: number;
  private terrainDetailsEnabled: boolean;
  /** Chunks whose deterministic detail cells are currently installed in microVoxels. */
  private proceduralMicroChunks: Set<string>;
  private readonly pendingProceduralMicroChunks = new Map<string, Chunk>();
  private readonly pendingProceduralMicroRings: string[][] = [];
  private nextProceduralMicroRing = -1;
  private lastTerrainSliceTimedOut = false;
  /** Generated parent cells currently contributing at least one live detail cell. */
  private proceduralMicroParentsByChunk: Map<string, Set<string>>;
  /** Session-local suppression; persistence stores the same intent as an AIR edit. */
  private proceduralMicroTombstones: Set<string>;
  mesher: LowPolyMesher;
  renderDistance: number;
  private renderDistanceZOverride: number | null = null;
  private fixedTerrainCenter: { cx: number; cz: number } | null = null;

  get renderDistanceZ() {
    return this.renderDistanceZOverride ?? terrainRenderDistanceZ(this.renderDistance);
  }
  worldGroup: THREE.Group;
  readonly nearTerrainBatches: NearTerrainBatches;
  distantSurface: DistantSurfaceLayer;
  microVoxels: MicroVoxelLayer;
  /** Browser-local sparse overlay that survives a page refresh for this world. */
  editPersistence: WorldEditPersistence | null;
  /** Visual cubes bound to standard voxels; removed with their anchor voxel. */
  readonly terrainDecorations: TerrainDecorationLayer;
  /** Collision footprints of terrain decorations; they add solid space, never mass. */
  readonly terrainDecorationCollision: TerrainDecorationCollision;
  readonly terrainDecorationMeshes: TerrainDecorationMeshes;
  dirtyChunks: Set<Chunk>;
  /** Locally edited chunks that must bypass idle-only terrain streaming. */
  private interactiveDirtyChunks: Set<Chunk>;
  activeChunkKeys: Set<string>;
  lastStreamCenterKey: string | null;
  private deferStreamWorkOnce: boolean;
  private pendingStreamChunks: { cx: number; cz: number; distanceSq: number }[];
  private pendingChunkEvictions: Map<string, Chunk>;
  private recycledProceduralChunks: Chunk[];
  private streamWorkScheduled: boolean;
  private requireOffThreadTerrainStreaming: boolean;
  private terrainWorker: Worker | null;
  private terrainWorkerJob: TerrainWorkerJob | null;
  private readonly extraTerrainWorkers: { worker: Worker; job: TerrainWorkerJob | null }[] = [];
  private terrainWorkerLimit = typeof window === 'undefined' ? 1 : 2;
  /** Moving average of one worker-result publication on the main thread. */
  private terrainPublicationCostMs = BACKGROUND_MAIN_THREAD_BUDGET_MS;
  private terrainWorkerWarmed = false;
  private parallelTerrainPrefetch = false;
  private nearCacheEnabled = true;
  private readonly retiredMeshBuffers: ArrayBuffer[] = [];
  private retiredMeshBytes = 0;
  private readonly nearCachedChunks = new Map<string, number>();
  private nearCacheBytes = 0;
  private estimatedNearChunkBytes = DENSE_CHUNK_BYTES;
  private lastStreamCenterTime = 0;
  private nearCacheLimitBytes = 64 * 1024 * 1024;
  private readonly streamCandidateKeys = new Set<string>();
  private readonly nearStreamStats = { generated: 0, prefetched: 0, cacheHits: 0, evicted: 0, dispatched: 0 };
  private completedTerrainWorkerJobs: CompletedTerrainWorkerJob[];
  private terrainResultWaiters: (() => void)[] = [];
  private nextTerrainWorkerRequestId: number;
  private pendingTerrainSnapshots: Map<string, PendingTerrainSnapshot>;
  private pendingRemoteChunkUpdates: Map<string, TerrainEditChunk>;
  private pendingRemoteChunkApply: PendingRemoteChunkApplyJob | null;
  private microMeshBuildBlockedChunks: Set<string>;
  private crossLayerPublicationChunks: Set<string>;
  private suspendedCrossLayerPublicationChunks: Set<string>;
  /** Standard values still represented by a visible standard/micro conversion mesh. */
  private crossLayerPublishedStandardCells: Map<string, Map<number, PublishedStandardCell>>;
  private remoteChunkRevisions: Map<string, number>;
  private rayBentPoint: THREE.Vector3;
  /** Reference switch for development comparisons; entity queries stay fresh. */
  aimRaycastCachingEnabled = true;
  /** Exact discovery optimization; false retains the reference for DEV A/B. */
  aimRaycastDiscoveryOptimized = true;
  private readonly standardAimCache = new BentRayCache<number, BentRayHit<number> | null>();
  private readonly microAimCache = new BentRayCache<number | null, BentRayHit<number | null> | null>();
  getAimRaycastCacheStats() { return { standard: { ...this.standardAimCache.stats }, micro: { ...this.microAimCache.stats } }; }
  private rayFlatPoint: THREE.Vector3;
  /** Bumped on any block/micro-voxel mutation — lets caches (e.g. minimap) know terrain changed. */
  terrainVersion: number;
  private liveMicroCollision = false;
  private terrainDataWindow: { centerChunkX: number; centerChunkZ: number; radiusChunks: number; radiusChunksZ: number } | null = null;

  /** Online detail must not replace far LOD outside the authoritative snapshot
   * window. This allows a 16-chunk AOI without a second 6-chunk padding ring. */
  setTerrainDataWindow(area: { centerChunkX: number; centerChunkZ: number; radiusChunks: number; radiusChunksZ?: number } | null) {
    this.terrainDataWindow = area ? { ...area, radiusChunksZ: area.radiusChunksZ ?? area.radiusChunks } : null;
    this.lastStreamCenterKey = '';
  }

  constructor(
    scene: WorldScene,
    seed = 1337,
    persistenceOptions: WorldEditPersistenceOptions | null = null,
    terrainGeneratorVersion = 1,
    terrainDetailsEnabled = true,
  ) {
    this.scene = scene;
    this.chunks = new Map(); // key: "cx,cz" -> Chunk on the wrapped 1024x128 chunk grid.
    this.terrainSeed = Number.isFinite(Number(seed)) ? Number(seed) : 1337;
    this.terrainGeneratorVersion = Number.isSafeInteger(Number(terrainGeneratorVersion))
      ? Number(terrainGeneratorVersion)
      : 1;
    this.terrainDetailsEnabled = terrainDetailsEnabled;
    // The graded roads in Astra are built from eighth-metre risers. No
    // other terrain opts into automatic steps.
    this.terrainStepHeight = terrainDetailsEnabled && this.terrainGeneratorVersion === TERRAIN_GENERATOR_ASTRA
      ? 2 / MICRO_DIVISIONS : 0;
    this.terrainGen = new TerrainGenerator(this.terrainSeed, this.terrainGeneratorVersion);
    this.mesher = new LowPolyMesher();

    // Keep 1 m voxel detail nearby. The backend's compact zone snapshots fill
    // one instanced far-surface layer without generating the world in-browser.
    this.renderDistance = DEFAULT_RENDER_DISTANCE;
    this.terrainVersion = 0;
    this.worldGroup = new THREE.Group();
    this.worldGroup.name = 'VoxelWorld';
    this.scene.add(this.worldGroup);
    this.microVoxels = new MicroVoxelLayer(this.terrainGeneratorVersion === TERRAIN_GENERATOR_ASTRA
      ? astraPavingNormals(this.terrainSeed) : undefined);
    // Opaque draw order (and so depth-tie resolution): micro detail, near
    // terrain, then far terrain. Each is a cached command bundle, executed in
    // scene order, so keep the micro layer first and near terrain right after.
    this.worldGroup.add(this.microVoxels.group);
    this.nearTerrainBatches = new NearTerrainBatches(this.worldGroup, 'NearTerrain', this.microVoxels.group);
    this.distantSurface = new DistantSurfaceLayer();
    this.worldGroup.add(this.distantSurface.mesh);
    const remote = persistenceOptions?.remote;
    this.terrainDecorations = new TerrainDecorationLayer();
    this.terrainDecorationCollision = new TerrainDecorationCollision(this.terrainDecorations);
    // Decorations collide, so a change is a terrain collision change.
    this.terrainDecorations.onChange(() => { this.terrainVersion++; });
    this.editPersistence = persistenceOptions?.worldId
      ? new WorldEditPersistence(remote ? {
        ...persistenceOptions,
        decorations: this.terrainDecorations,
        remote: {
          ...remote,
          sendBatch: async (batchId, mutations, metadata) => {
            const result = await remote.sendBatch(batchId, mutations, metadata);
            this.acknowledgeLocalTerrainBatch(mutations, result);
            return result;
          },
        },
      } : { ...persistenceOptions, decorations: this.terrainDecorations })
      : null;
    this.terrainDecorationMeshes = new TerrainDecorationMeshes(this.terrainDecorations);
    this.worldGroup.add(this.terrainDecorationMeshes.group);

    // Restore the sparse authored overlay immediately. When a generated chunk
    // arrives, rebuildMicroChunk composes its deterministic micro layer below
    // this overlay and honours standard AIR edits as deletion tombstones.
    if (this.editPersistence) {
      let restoredMicro = 0;
      for (const edit of this.editPersistence.getMicroEdits()) {
        if (!this.microVoxels.set(edit.mx, edit.my, edit.mz, edit.color, edit.part, edit.material)) continue;
        restoredMicro++;
      }
      this.terrainVersion += restoredMicro;
    }

    // Dirty chunks queue for mesh regeneration
    this.dirtyChunks = new Set();
    this.interactiveDirtyChunks = new Set();
    this.activeChunkKeys = new Set();
    this.lastStreamCenterKey = '';
    this.deferStreamWorkOnce = false;
    this.pendingStreamChunks = [];
    this.pendingChunkEvictions = new Map();
    this.recycledProceduralChunks = [];
    this.proceduralMicroChunks = new Set();
    this.proceduralMicroParentsByChunk = new Map();
    this.proceduralMicroTombstones = new Set();
    this.streamWorkScheduled = false;
    this.requireOffThreadTerrainStreaming = typeof window !== 'undefined';
    this.terrainWorker = null;
    this.terrainWorkerJob = null;
    this.completedTerrainWorkerJobs = [];
    this.nextTerrainWorkerRequestId = 1;
    this.pendingTerrainSnapshots = new Map();
    this.initializeTerrainWorker();
    this.pendingRemoteChunkUpdates = new Map();
    this.pendingRemoteChunkApply = null;
    this.microMeshBuildBlockedChunks = new Set();
    this.crossLayerPublicationChunks = new Set();
    this.suspendedCrossLayerPublicationChunks = new Set();
    this.crossLayerPublishedStandardCells = new Map();
    this.remoteChunkRevisions = new Map();
    for (const chunk of persistenceOptions?.remote?.chunks ?? []) {
      const key = World.getChunkKey(wrapChunkX(chunk.chunk_x), wrapChunkZ(chunk.chunk_z));
      const revision = Number.isFinite(Number(chunk.revision)) ? Number(chunk.revision) : 0;
      this.remoteChunkRevisions.set(key, Math.max(this.remoteChunkRevisions.get(key) ?? -1, revision));
    }
    this.rayBentPoint = new THREE.Vector3();
    this.rayFlatPoint = new THREE.Vector3();
  }

  private initializeTerrainWorker() {
    // Unit tests and non-browser renderers retain the deterministic synchronous
    // path. Production browsers never generate or scan a streamed chunk on the
    // animation thread.
    if (typeof window === 'undefined' || typeof Worker === 'undefined') return;
    // Warm the module graph once before creating another worker. A Firefox DEV
    // capture stalled with an empty-worker warning during concurrent startup.
    if (this.terrainWorker && !this.terrainWorkerWarmed) return;
    try {
      for (let index = this.terrainWorker ? 1 + this.extraTerrainWorkers.length : 0; index < this.terrainWorkerLimit; index++) {
        const worker = new Worker(new URL('./TerrainStreamWorker.ts', import.meta.url), {
          type: 'module',
          name: 'space-terrain-stream',
        });
        worker.onmessage = (event: MessageEvent<TerrainWorkerResult>) => {
          const job = this.getTerrainWorkerJob(worker);
          const result = event.data;
          if (!job || result.requestId !== job.requestId) return;
          this.setTerrainWorkerJob(worker, null);
          if (!result.ok) {
            this.disableTerrainWorker(result.error || 'Terrain worker job failed.', job, worker);
            return;
          }
          this.terrainWorkerWarmed = true;
          this.completedTerrainWorkerJobs.push({ job, result });
          this.initializeTerrainWorker();
          this.dispatchTerrainWorkerJob();
          for (const wake of this.terrainResultWaiters.splice(0)) wake();
        };
        worker.onerror = event => {
          this.disableTerrainWorker(event.message || 'Terrain worker stopped unexpectedly.', this.getTerrainWorkerJob(worker), worker);
        };
        if (!this.terrainWorker) { this.terrainWorker = worker; break; }
        this.extraTerrainWorkers.push({ worker, job: null });
      }
    } catch (error) {
      console.warn('Space terrain worker is unavailable; detailed chunks will remain unloaded.', error);
    }
  }

  private disableTerrainWorker(message: string, failedJob = this.terrainWorkerJob, worker = this.terrainWorker) {
    if (failedJob?.snapshot) {
      this.requeueTerrainSnapshot(failedJob.snapshot);
    } else if (failedJob?.type === 'generate' && this.activeChunkKeys.has(failedJob.key)) {
      this.pendingStreamChunks.unshift({
        cx: failedJob.cx,
        cz: failedJob.cz,
        distanceSq: 0,
      });
    }
    worker?.terminate();
    if (worker === this.terrainWorker) {
      const replacement = this.extraTerrainWorkers.shift();
      this.terrainWorker = replacement?.worker ?? null;
      this.terrainWorkerJob = replacement?.job ?? null;
    } else {
      const index = this.extraTerrainWorkers.findIndex(slot => slot.worker === worker);
      if (index >= 0) this.extraTerrainWorkers.splice(index, 1);
    }
    if (!this.terrainWorker) {
      this.retiredMeshBuffers.length = 0;
      this.retiredMeshBytes = 0;
    }
    console.warn(`Space terrain worker disabled: ${message}`);
  }

  private getTerrainWorkerJob(worker: Worker) {
    return worker === this.terrainWorker ? this.terrainWorkerJob
      : this.extraTerrainWorkers.find(slot => slot.worker === worker)?.job ?? null;
  }

  private setTerrainWorkerJob(worker: Worker, job: TerrainWorkerJob | null) {
    if (worker === this.terrainWorker) this.terrainWorkerJob = job;
    else {
      const slot = this.extraTerrainWorkers.find(slot => slot.worker === worker);
      if (slot) slot.job = job;
    }
    if (job) this.nearStreamStats.dispatched++;
  }

  private get inFlightTerrainJobs(): TerrainWorkerJob[] {
    return [this.terrainWorkerJob, ...this.extraTerrainWorkers.map(slot => slot.job)]
      .filter((job): job is TerrainWorkerJob => job !== null);
  }

  /** Bounded production streaming controls; also used by matched DEV captures. */
  setNearTerrainStreamingOptions(options: { cache?: boolean; workers?: number; cacheMiB?: number; parallelPrefetch?: boolean }) {
    if (options.cache !== undefined) this.nearCacheEnabled = options.cache;
    if (options.cacheMiB !== undefined && Number.isFinite(options.cacheMiB)) this.nearCacheLimitBytes = Math.max(0, Math.min(128, options.cacheMiB)) * 1024 * 1024;
    if (options.parallelPrefetch !== undefined) this.parallelTerrainPrefetch = options.parallelPrefetch;
    if (options.workers !== undefined) {
      this.terrainWorkerLimit = options.workers >= 2 ? 2 : 1;
      this.initializeTerrainWorker();
    }
    this.lastStreamCenterKey = '';
  }

  getNearTerrainStreamingStats() {
    return { ...this.nearStreamStats, cachedChunks: this.nearCachedChunks.size, cacheBytes: this.nearCacheBytes,
      cacheBudgetBytes: this.nearCacheLimitBytes, cacheEnabled: this.nearCacheEnabled,
      parallelPrefetch: this.parallelTerrainPrefetch,
      workers: Math.min(this.terrainWorkerLimit, (this.terrainWorker ? 1 : 0) + this.extraTerrainWorkers.length),
      inFlight: this.inFlightTerrainJobs.length, completed: this.completedTerrainWorkerJobs.length };
  }

  private releaseNearCacheKey(key: string) {
    const bytes = this.nearCachedChunks.get(key);
    if (bytes !== undefined) { this.nearCacheBytes -= bytes; this.nearCachedChunks.delete(key); }
  }

  private requeueTerrainSnapshot(snapshot: PendingTerrainSnapshot) {
    if ((this.remoteChunkRevisions.get(snapshot.key) ?? -1) !== snapshot.revision) return;
    const pending = this.pendingTerrainSnapshots.get(snapshot.key);
    if (!pending || pending.revision <= snapshot.revision) {
      this.pendingTerrainSnapshots.set(snapshot.key, snapshot);
    }
  }

  static getChunkKey(cx: number, cz: number) {
    return `${cx},${cz}`;
  }

  getChunk(cx: number, cz: number) {
    return this.chunks.get(World.getChunkKey(cx, cz)) || null;
  }

  getOrCreateChunk(cx: number, cz: number) {
    cx = wrapChunkX(cx);
    cz = wrapChunkZ(cz);
    const key = World.getChunkKey(cx, cz);
    let chunk = this.chunks.get(key);
    if (!chunk) {
      chunk = this.recycledProceduralChunks.pop() ?? new Chunk(cx, cz, this);
      chunk.reuseAt(cx, cz, this);
      this.chunks.set(key, chunk);
      this.terrainGen.generateChunk(chunk, this.terrainDetailsEnabled);
      let restoredStandard = 0;
      for (const edit of this.editPersistence?.getStandardEditsForChunk(cx, cz) ?? []) {
        const lx = edit.x - cx * CHUNK_SIZE_X;
        const lz = edit.z - cz * CHUNK_SIZE_Z;
        if (chunk.setLocalBlock(lx, edit.y, lz, edit.block, edit.color, edit.material)) {
          restoredStandard++;
        }
      }
      if (restoredStandard > 0) {
        chunk.hasUserEdits = true;
        this.terrainVersion += restoredStandard;
      }
      if (this.pendingRemoteChunkApply?.key !== key && !this.pendingRemoteChunkUpdates.has(key)) {
        this.rebuildMicroChunk(chunk);
      }
      this.dirtyChunks.add(chunk);
    } else {
      this.ensureProceduralMicroChunk(chunk);
    }
    return chunk;
  }

  /**
   * Compose generated 0.125 m terrain details and authored micro edits into the
   * one authoritative MicroVoxelLayer used by rendering, picking and physics.
   *
   * Any persisted standard edit suppresses generated micro cells in its 1 m
   * parent. In particular, an AIR edit is the durable tombstone used when a
   * player deletes one generated microcell; explicit micro edits then recreate
   * the siblings that remain in that parent.
   */
  rebuildMicroChunk(
    chunk: Chunk,
    standardEdits: Iterable<PersistedStandardEdit> | null = null,
    microEdits: Iterable<PersistedMicroEdit> | null = null,
  ) {
    const key = World.getChunkKey(chunk.cx, chunk.cz);
    this.microVoxels.clearChunk(chunk.cx, chunk.cz);

    const resolvedStandard = standardEdits
      ?? this.editPersistence?.getStandardEditsForChunk(chunk.cx, chunk.cz)
      ?? [];
    const suppressedParents = new Set<number>();
    for (const edit of resolvedStandard) {
      const lx = edit.x - chunk.cx * CHUNK_SIZE_X;
      const lz = edit.z - chunk.cz * CHUNK_SIZE_Z;
      if (lx < 0 || lx >= CHUNK_SIZE_X || lz < 0 || lz >= CHUNK_SIZE_Z
        || edit.y < 0 || edit.y >= CHUNK_SIZE_Y) continue;
      suppressedParents.add(Chunk.getIndex(lx, edit.y, lz));
    }

    const originMx = chunk.cx * CHUNK_SIZE_X * MICRO_DIVISIONS;
    const originMz = chunk.cz * CHUNK_SIZE_Z * MICRO_DIVISIONS;
    const activeParents = new Set<string>();
    if (this.terrainDetailsEnabled) {
      // The answer depends only on the 1 m parent, and generated details list
      // a parent's cells together: decide each parent once.
      let lastParent = -1, lastIncluded = false;
      this.microVoxels.setPackedTerrainCells(
        originMx,
        originMz,
        chunk.terrainDetails,
        (localMx, my: number, localMz) => {
          const parent = Chunk.getIndex(
            Math.floor(localMx / MICRO_DIVISIONS),
            Math.floor(my / MICRO_DIVISIONS),
            Math.floor(localMz / MICRO_DIVISIONS),
          );
          if (parent === lastParent) return lastIncluded;
          lastParent = parent;
          const wx = Math.floor((originMx + localMx) / MICRO_DIVISIONS);
          const wy = Math.floor(my / MICRO_DIVISIONS);
          const wz = Math.floor((originMz + localMz) / MICRO_DIVISIONS);
          const parentKey = `${wrapX(wx)},${wy},${wrapZ(wz)}`;
          lastIncluded = !(suppressedParents.has(parent) || this.proceduralMicroTombstones.has(parentKey)
            || chunk.blockAtIndex(parent) !== BlockTypes.AIR);
          if (lastIncluded) activeParents.add(parentKey);
          return lastIncluded;
        },
        chunk.terrainDetailBricks,
      );
    }

    const resolvedMicro = microEdits
      ?? this.editPersistence?.getMicroEditsForChunk(chunk.cx, chunk.cz)
      ?? [];
    for (const edit of resolvedMicro) {
      const wx = Math.floor(edit.mx / MICRO_DIVISIONS);
      const wy = Math.floor(edit.my / MICRO_DIVISIONS);
      const wz = Math.floor(edit.mz / MICRO_DIVISIONS);
      if (this.getBlock(wx, wy, wz) !== BlockTypes.AIR) continue;
      this.microVoxels.set(edit.mx, edit.my, edit.mz, edit.color, edit.part, edit.material);
    }
    this.proceduralMicroChunks.add(key);
    this.proceduralMicroParentsByChunk.set(key, activeParents);
  }

  /** Re-entered cached chunks, nearest first; at least one per frame. */
  private processPendingProceduralMicroChunks(frameWorkStartedAt: number, workBudgetMs: number) {
    const pending = this.pendingProceduralMicroChunks;
    if (!pending.size) return;
    // Only a window change enqueues cached details. Group their keys once
    // by wrapped chunk distance, then resume the same order on short slices.
    const rings = this.pendingProceduralMicroRings;
    if (this.nextProceduralMicroRing < 0) {
      const [cx, cz] = (this.lastStreamCenterKey || '0,0').split(',').map(Number);
      for (const ring of rings) if (ring) ring.length = 0;
      for (const key of pending.keys()) {
        const chunk = pending.get(key)!;
        const distance = Math.max(
          Math.abs(World._wrappedDelta(cx, chunk.cx, TORUS_SIZE_X / CHUNK_SIZE_X)),
          Math.abs(World._wrappedDelta(cz, chunk.cz, TORUS_SIZE_Z / CHUNK_SIZE_Z)));
        (rings[distance] ??= []).push(key);
      }
      for (const ring of rings) ring?.reverse(); // Pop ties in insertion order.
      this.nextProceduralMicroRing = 0;
    }
    let rebuilt = 0;
    while (this.nextProceduralMicroRing < rings.length) {
      const ring = rings[this.nextProceduralMicroRing];
      if (!ring?.length) { this.nextProceduralMicroRing++; continue; }
      if (rebuilt > 0 && performance.now() - frameWorkStartedAt >= workBudgetMs) break;
      const key = ring.pop()!;
      const chunk = pending.get(key)!;
      pending.delete(key);
      // Left again, evicted or replaced: its next activation queues it anew.
      if (!this.activeChunkKeys.has(key) || this.chunks.get(key) !== chunk || this.proceduralMicroChunks.has(key)) continue;
      this.ensureProceduralMicroChunk(chunk);
      rebuilt++;
    }
  }

  private ensureProceduralMicroChunk(chunk: Chunk) {
    const key = World.getChunkKey(chunk.cx, chunk.cz);
    if (!this.proceduralMicroChunks.has(key)) this.rebuildMicroChunk(chunk);
  }

  private unloadProceduralMicroChunk(chunk: Chunk) {
    const key = World.getChunkKey(chunk.cx, chunk.cz);
    if (!this.proceduralMicroChunks.delete(key)) return;
    this.proceduralMicroParentsByChunk.delete(key);
    const retired = !chunk.hasUserEdits && !this.activeChunkKeys.has(key)
      && !this.microMeshBuildBlockedChunks.has(key) && !this.crossLayerPublicationChunks.size
      && !this.suspendedCrossLayerPublicationChunks.has(key)
      && !this.pendingTerrainSnapshots.has(key) && !this.pendingRemoteChunkUpdates.has(key)
      && this.pendingRemoteChunkApply?.key !== key
      && this.microVoxels.retireGeneratedChunk(chunk.cx, chunk.cz);
    if (!retired) this.microVoxels.clearChunk(chunk.cx, chunk.cz);
    for (const edit of this.editPersistence?.getMicroEditsForChunk(chunk.cx, chunk.cz) ?? []) {
      this.microVoxels.set(edit.mx, edit.my, edit.mz, edit.color, edit.part, edit.material);
    }
  }

  private snapshotMicroEditsForChunk(cx: number, cz: number): PersistedMicroEdit[] {
    const edits: PersistedMicroEdit[] = [];
    this.microVoxels.forEachCellInChunk(cx, cz, (mx, my, mz, color, material = 0) => {
      edits.push({
        mx,
        my,
        mz,
        color,
        part: this.getMicroBlockPart(mx, my, mz),
        material,
      });
    });
    return edits;
  }

  private prepareProceduralMicroWorkerResult(
    job: TerrainWorkerJob,
    result: TerrainWorkerSuccess,
  ) {
    if (job.proceduralMicroPrepared) return;
    job.proceduralMicroPrepared = true;
    const details = result.terrainDetails ?? new Uint32Array(0);
    if (!this.terrainDetailsEnabled || details.length === 0 || !result.blocks) return;
    const overlay = this.snapshotMicroEditsForChunk(job.cx, job.cz);
    const suppressedParents = new Set<number>();
    for (const edit of this.unpackStandardEdits(job.snapshot?.standardEdits ?? [])) {
      const lx = edit.x - job.cx * CHUNK_SIZE_X;
      const lz = edit.z - job.cz * CHUNK_SIZE_Z;
      if (lx < 0 || lx >= CHUNK_SIZE_X || lz < 0 || lz >= CHUNK_SIZE_Z
        || edit.y < 0 || edit.y >= CHUNK_SIZE_Y) continue;
      suppressedParents.add(Chunk.getIndex(lx, edit.y, lz));
    }
    const originMx = job.cx * CHUNK_SIZE_X * MICRO_DIVISIONS;
    const originMz = job.cz * CHUNK_SIZE_Z * MICRO_DIVISIONS;
    const activeParents = new Set<string>();
    let lastParent = -1, lastIncluded = false;
    this.microVoxels.setPackedTerrainCells(originMx, originMz, details, (localMx, my: number, localMz) => {
      const parent = Chunk.getIndex(
        Math.floor(localMx / MICRO_DIVISIONS),
        Math.floor(my / MICRO_DIVISIONS),
        Math.floor(localMz / MICRO_DIVISIONS),
      );
      // Decided once per 1 m parent (see rebuildMicroChunk).
      if (parent === lastParent) return lastIncluded;
      lastParent = parent;
      const parentKey = this.proceduralParentKey(
        Math.floor((originMx + localMx) / MICRO_DIVISIONS),
        Math.floor(my / MICRO_DIVISIONS),
        Math.floor((originMz + localMz) / MICRO_DIVISIONS),
      );
      lastIncluded = !(suppressedParents.has(parent) || this.proceduralMicroTombstones.has(parentKey)
        || (result.blocks![parent] ?? BlockTypes.AIR) !== BlockTypes.AIR);
      if (lastIncluded) activeParents.add(parentKey);
      return lastIncluded;
    }, result.terrainDetailBricks);
    for (const edit of overlay) {
      this.microVoxels.set(edit.mx, edit.my, edit.mz, edit.color, edit.part, edit.material);
    }
    this.proceduralMicroChunks.add(job.key);
    this.proceduralMicroParentsByChunk.set(job.key, activeParents);
  }

  private unpackStandardEdits(edits: PackedStandardEdit[]): PersistedStandardEdit[] {
    return edits.map(([x, y, z, block, color, material = VoxelMaterialIds.DEFAULT]) => ({
      x,
      y,
      z,
      block,
      color,
      material: block === BlockTypes.AIR
        ? VoxelMaterialIds.DEFAULT
        : normalizeVoxelMaterialId(material),
    }));
  }

  private proceduralParentKey(wx: number, wy: number, wz: number) {
    return `${wrapX(wx)},${Math.floor(wy)},${wrapZ(wz)}`;
  }

  private hasActiveProceduralParent(wx: number, wy: number, wz: number) {
    const { cx, cz } = this.worldToChunkCoords(wx, wz);
    return this.proceduralMicroParentsByChunk.get(World.getChunkKey(cx, cz))
      ?.has(this.proceduralParentKey(wx, wy, wz)) === true;
  }

  private isProceduralMicroCell(mx: number, my: number, mz: number) {
    const wx = Math.floor(mx / MICRO_DIVISIONS);
    const wy = Math.floor(my / MICRO_DIVISIONS);
    const wz = Math.floor(mz / MICRO_DIVISIONS);
    if (!this.hasActiveProceduralParent(wx, wy, wz)) return false;
    return this.isGeneratedTerrainDetailCell(mx, my, mz);
  }

  private isGeneratedTerrainDetailCell(mx: number, my: number, mz: number) {
    const wx = Math.floor(mx / MICRO_DIVISIONS);
    const wz = Math.floor(mz / MICRO_DIVISIONS);
    const { cx, cz } = this.worldToChunkCoords(wx, wz);
    const chunk = this.getChunk(cx, cz);
    if (!chunk) return false;
    const localMx = wrapMicroX(mx) - cx * CHUNK_SIZE_X * MICRO_DIVISIONS;
    const localMz = wrapMicroZ(mz) - cz * CHUNK_SIZE_Z * MICRO_DIVISIONS;
    for (let offset = 0; offset + 3 < chunk.terrainDetails.length; offset += 4) {
      if (chunk.terrainDetails[offset] === localMx
        && chunk.terrainDetails[offset + 1] === my
        && chunk.terrainDetails[offset + 2] === localMz) return true;
    }
    return false;
  }

  private persistProceduralMicroParent(wx: number, wy: number, wz: number) {
    wx = wrapX(wx);
    wz = wrapZ(wz);
    const parentKey = this.proceduralParentKey(wx, wy, wz);
    this.proceduralMicroTombstones.add(parentKey);
    const { cx, cz } = this.worldToChunkCoords(wx, wz);
    const chunkKey = World.getChunkKey(cx, cz);
    const chunk = this.getChunk(cx, cz);
    this.proceduralMicroParentsByChunk.get(chunkKey)?.delete(parentKey);

    const survivors: PersistedMicroEdit[] = [];
    const baseMx = wx * MICRO_DIVISIONS;
    const baseMy = wy * MICRO_DIVISIONS;
    const baseMz = wz * MICRO_DIVISIONS;
    for (let dx = 0; dx < MICRO_DIVISIONS; dx++) {
      for (let dy = 0; dy < MICRO_DIVISIONS; dy++) {
        for (let dz = 0; dz < MICRO_DIVISIONS; dz++) {
          const mx = baseMx + dx;
          const my = baseMy + dy;
          const mz = baseMz + dz;
          const color = this.microVoxels.get(mx, my, mz);
          if (color === null) continue;
          survivors.push({
            mx,
            my,
            mz,
            color,
            part: this.getMicroBlockPart(mx, my, mz),
            material: this.microVoxels.getMaterial(mx, my, mz),
          });
        }
      }
    }

    // Clear any previous sparse overlay for this parent first, then materialize
    // the current live remainder above an AIR tombstone. The existing wire
    // format can therefore represent deletion of deterministic terrain.
    this.editPersistence?.removeMicroStandardCell(wx, wy, wz, true, true);
    this.editPersistence?.recordStandard(
      wx,
      wy,
      wz,
      BlockTypes.AIR,
      DEFAULT_BLOCK_COLOR,
      VoxelMaterialIds.DEFAULT,
    );
    this.trackPendingTerrainSnapshotEdit(
      chunkKey,
      wx,
      wy,
      wz,
      BlockTypes.AIR,
      DEFAULT_BLOCK_COLOR,
      VoxelMaterialIds.DEFAULT,
    );
    this.trackPendingRemoteMicroOverride({ type: 'clear-standard', wx, wy, wz });
    for (const survivor of survivors) {
      this.editPersistence?.recordMicro(
        survivor.mx,
        survivor.my,
        survivor.mz,
        survivor.color,
        survivor.part,
        survivor.material,
      );
      this.trackPendingRemoteMicroOverride({
        type: 'set',
        ...survivor,
      });
    }
    if (chunk) {
      chunk.hasUserEdits = true;
      // The generated standard voxel at this parent is already AIR, so no
      // standard remesh is necessary; the AIR edit only suppresses its detail.
    }
  }

  /**
   * Generate every chunk touched by the player's horizontal collision box
   * before restoring a saved pose. Normal streaming intentionally creates only
   * a couple of chunks per frame; near a chunk corner that can otherwise make
   * solid terrain appear around the player after physics has already started.
   */
  preparePlayerSpawnArea(playerX: number, playerZ: number, halfWidth = 0.3) {
    const prepared = new Set<string>();
    const radius = Math.max(0, Number(halfWidth) || 0);
    for (const x of [playerX - radius, playerX + radius]) {
      for (const z of [playerZ - radius, playerZ + radius]) {
        const { cx, cz } = this.worldToChunkCoords(x, z);
        const key = World.getChunkKey(cx, cz);
        if (prepared.has(key)) continue;
        this.getOrCreateChunk(cx, cz);
        prepared.add(key);
      }
    }
    return prepared.size;
  }

  worldToChunkCoords(wx: number, wz: number) {
    wx = wrapX(wx);
    wz = wrapZ(wz);
    const cx = Math.floor(wx / CHUNK_SIZE_X);
    const cz = Math.floor(wz / CHUNK_SIZE_Z);
    const lx = wx - cx * CHUNK_SIZE_X;
    const lz = wz - cz * CHUNK_SIZE_Z;
    return { cx, cz, lx, lz };
  }

  getBlock(wx: number, wy: number, wz: number) {
    if (wy < 0 || wy >= CHUNK_SIZE_Y) return BlockTypes.AIR;
    const { cx, cz, lx, lz } = this.worldToChunkCoords(wx, wz);
    const chunk = this.getChunk(cx, cz);
    if (!chunk) return BlockTypes.AIR;
    return chunk.getLocalBlock(lx, wy, lz);
  }

  /** Visit solid standard cells through chunk storage, skipping empty height.
   * Coordinates stay in the query's unwrapped frame, including torus seams. */
  private visitStandardCollisionCells(bounds: CollisionBounds,
    visit: (x: number, y: number, z: number) => boolean): boolean {
    const minX = Math.floor(bounds.minX), maxX = Math.floor(bounds.maxX - 1e-7);
    const minZ = Math.floor(bounds.minZ), maxZ = Math.floor(bounds.maxZ - 1e-7);
    const minY = Math.max(0, Math.floor(bounds.minY));
    const maxY = Math.min(CHUNK_SIZE_Y - 1, Math.floor(bounds.maxY - 1e-7));
    if (minY > maxY) return false;
    for (let cx = Math.floor(minX / CHUNK_SIZE_X); cx <= Math.floor(maxX / CHUNK_SIZE_X); cx++) {
      for (let cz = Math.floor(minZ / CHUNK_SIZE_Z); cz <= Math.floor(maxZ / CHUNK_SIZE_Z); cz++) {
        const chunk = this.getChunk(wrapChunkX(cx), wrapChunkZ(cz));
        const occupied = chunk?.getOccupiedYRange();
        if (!chunk || !occupied || occupied.min > maxY || occupied.max < minY) continue;
        const ox = cx * CHUNK_SIZE_X, oz = cz * CHUNK_SIZE_Z;
        const x0 = Math.max(0, minX - ox), x1 = Math.min(CHUNK_SIZE_X - 1, maxX - ox);
        const z0 = Math.max(0, minZ - oz), z1 = Math.min(CHUNK_SIZE_Z - 1, maxZ - oz);
        for (let y = Math.max(minY, occupied.min); y <= Math.min(maxY, occupied.max); y++) {
          for (let z = z0; z <= z1; z++) {
            let index = Chunk.getIndex(x0, y, z);
            for (let x = x0; x <= x1; x++, index++) {
              if (chunk.blockAtIndex(index) !== BlockTypes.AIR && visit(x + ox, y, z + oz)) return true;
            }
          }
        }
      }
    }
    return false;
  }

  /** Same unit colliders as getBlock(), without repeating coordinate wrapping
   * and chunk lookup for every voxel in every moving body box. */
  getStandardCollisionBoxesInAABB(bounds: CollisionBounds): CollisionBounds[] {
    const boxes: CollisionBounds[] = [];
    this.visitStandardCollisionCells(bounds, (x, y, z) => {
      boxes.push({ minX: x, maxX: x + 1, minY: y, maxY: y + 1, minZ: z, maxZ: z + 1 });
      return false;
    });
    // Keep the legacy x/y/z contact ordering independent of chunk boundaries.
    boxes.sort((a, b) => a.minX - b.minX || a.minY - b.minY || a.minZ - b.minZ);
    return boxes;
  }

  /** A conservative empty-space certificate for a whole swept rigid body.
   * Chunk height bounds make large airborne vehicles cheap without weakening CCD. */
  hasTerrainCollisionInAABB(bounds: CollisionBounds): boolean {
    const columns = (Math.ceil(bounds.maxX / CHUNK_SIZE_X) - Math.floor(bounds.minX / CHUNK_SIZE_X))
      * (Math.ceil(bounds.maxZ / CHUNK_SIZE_Z) - Math.floor(bounds.minZ / CHUNK_SIZE_Z));
    // Pathological teleports keep the ordinary solver; never scan an unbounded region.
    if (!Object.values(bounds).every(Number.isFinite) || columns > 4096) return true;
    if (this.visitStandardCollisionCells(bounds, () => true)) return true;
    return this.getMicroCollisionBoxesInAABB(bounds).length > 0
      || this.terrainDecorationCollision.boxesInAABB(bounds).length > 0;
  }

  /** Coarse standard regions plus exact published micro geometry, shared by
   * every collider of a body for one substep. Empty regions certify empty space. */
  prepareTerrainCollisionQuery(bounds: CollisionBounds) {
    const columns = (Math.ceil(bounds.maxX / CHUNK_SIZE_X) - Math.floor(bounds.minX / CHUNK_SIZE_X))
      * (Math.ceil(bounds.maxZ / CHUNK_SIZE_Z) - Math.floor(bounds.minZ / CHUNK_SIZE_Z));
    if (!Object.values(bounds).every(Number.isFinite) || columns > 4096) return null;
    const regions: CollisionBounds[] = [];
    for (let cx = Math.floor(bounds.minX / CHUNK_SIZE_X); cx <= Math.floor(bounds.maxX / CHUNK_SIZE_X); cx++) {
      for (let cz = Math.floor(bounds.minZ / CHUNK_SIZE_Z); cz <= Math.floor(bounds.maxZ / CHUNK_SIZE_Z); cz++) {
        const occupied = this.getChunk(wrapChunkX(cx), wrapChunkZ(cz))?.getOccupiedYRange();
        if (!occupied || occupied.min > bounds.maxY || occupied.max + 1 < bounds.minY) continue;
        regions.push({ minX: cx * CHUNK_SIZE_X, maxX: (cx + 1) * CHUNK_SIZE_X,
          minZ: cz * CHUNK_SIZE_Z, maxZ: (cz + 1) * CHUNK_SIZE_Z,
          minY: occupied.min, maxY: occupied.max + 1 });
      }
    }
    // Micro-grid colliders: published micro voxels and decoration footprints.
    const microBoxes = [...this.getMicroCollisionBoxesInAABB(bounds),
      ...this.terrainDecorationCollision.boxesInAABB(bounds)];
    regions.push(...microBoxes);
    return { regions, microBoxes };
  }

  getBlockColor(wx: number, wy: number, wz: number) {
    if (wy < 0 || wy >= CHUNK_SIZE_Y) return DEFAULT_BLOCK_COLOR;
    const { cx, cz, lx, lz } = this.worldToChunkCoords(wx, wz);
    const chunk = this.getChunk(cx, cz);
    return chunk ? chunk.getLocalColor(lx, wy, lz) : DEFAULT_BLOCK_COLOR;
  }

  getBlockMaterial(wx: number, wy: number, wz: number) {
    if (wy < 0 || wy >= CHUNK_SIZE_Y) return VoxelMaterialIds.DEFAULT;
    const { cx, cz, lx, lz } = this.worldToChunkCoords(wx, wz);
    const chunk = this.getChunk(cx, cz);
    return chunk ? chunk.getLocalMaterial(lx, wy, lz) : VoxelMaterialIds.DEFAULT;
  }

  private preserveCrossLayerStandardCell(wx: number, wy: number, wz: number) {
    const { cx, cz, lx, lz } = this.worldToChunkCoords(wx, wz);
    const chunk = this.getChunk(cx, cz);
    if (!chunk?.mesh) return;
    const chunkKey = World.getChunkKey(cx, cz);
    let snapshot = this.crossLayerPublishedStandardCells.get(chunkKey);
    if (!snapshot) {
      snapshot = new Map();
      this.crossLayerPublishedStandardCells.set(chunkKey, snapshot);
    }
    const index = Chunk.getIndex(lx, wy, lz);
    if (!snapshot.has(index)) {
      snapshot.set(index, {
        block: chunk.getLocalBlock(lx, wy, lz),
        color: chunk.getLocalColor(lx, wy, lz),
        material: chunk.getLocalMaterial(lx, wy, lz),
      });
    }
  }

  private getPublishedStandardCell(wx: number, wy: number, wz: number) {
    if (wy < 0 || wy >= CHUNK_SIZE_Y) return null;
    const { cx, cz, lx, lz } = this.worldToChunkCoords(wx, wz);
    const snapshot = this.crossLayerPublishedStandardCells.get(World.getChunkKey(cx, cz));
    return snapshot?.get(Chunk.getIndex(lx, wy, lz)) ?? null;
  }

  private reservedCells: Set<string> | null = null;
  private reservedChunks: Set<string> | null = null;

  /** Protect tentative terrain from overlapping edits until a conversion
   * commits or rolls back. Microcells share their standard cell's lifetime. */
  reserveConversion(cells: Iterable<{ x: number; y: number; z: number; micro?: boolean } | { mx: number; my: number; mz: number }>) {
    const reserved = this.reservedCells = new Set<string>();
    const chunks = this.reservedChunks = new Set<string>();
    for (const cell of cells) {
      const [x, y, z] = 'mx' in cell ? [cell.mx, cell.my, cell.mz] : [cell.x, cell.y, cell.z];
      const scale = 'mx' in cell || cell.micro ? MICRO_DIVISIONS : 1;
      const wx = Math.floor(x / scale), wz = Math.floor(z / scale);
      reserved.add(this.proceduralParentKey(wx, Math.floor(y / scale), wz));
      chunks.add(terrainDecorationChunkKey(wx, wz));
    }
    return () => {
      this.reservedCells = this.reservedChunks = null;
    };
  }

  private isReserved(x: number, y: number, z: number) {
    return this.reservedCells?.has(this.proceduralParentKey(x, y, z)) === true;
  }

  setBlock(wx: number, wy: number, wz: number, blockType: number, updateMesh = true, color: number | string = DEFAULT_BLOCK_COLOR, materialId = 0) {
    if (wy < 0 || wy >= CHUNK_SIZE_Y || this.isReserved(wx, wy, wz)) return false;
    const { cx, cz, lx, lz } = this.worldToChunkCoords(wx, wz);
    const chunk = this.getOrCreateChunk(cx, cz);
    let clearedMicro = 0;
    if (blockType !== BlockTypes.AIR && this.microVoxels.cells.size > 0) {
      if (this.microVoxels.hasAnyInStandardCell(wrapX(wx), wy, wrapZ(wz))) {
        this.preserveCrossLayerStandardCell(wx, wy, wz);
      }
      clearedMicro = this.microVoxels.clearStandardCell(wrapX(wx), wy, wrapZ(wz));
    }
    const normalizedColor = normalizeColor(color);
    const normalizedMaterial = blockType === BlockTypes.AIR
      ? VoxelMaterialIds.DEFAULT
      : normalizeVoxelMaterialId(materialId);
    const changed = chunk.setLocalBlock(lx, wy, lz, blockType, normalizedColor, normalizedMaterial);
    if (changed || clearedMicro > 0) chunk.hasUserEdits = true;
    if (changed && updateMesh) {
      this.dirtyChunks.add(chunk);
      this.queueInteractiveChunkRemesh(chunk, lx, lz);
    }
    if (changed || clearedMicro > 0) {
      this.terrainVersion++;
    }
    if (changed && blockType === BlockTypes.AIR) {
      // The server applies the same rule when it receives this AIR edit.
      this.terrainDecorations.removeAtAnchor(wrapX(wx), wy, wrapZ(wz));
    }
    if (changed) {
      const parentKey = this.proceduralParentKey(wx, wy, wz);
      this.proceduralMicroTombstones.add(parentKey);
      this.proceduralMicroParentsByChunk.get(World.getChunkKey(cx, cz))?.delete(parentKey);
      this.editPersistence?.recordStandard(wx, wy, wz, blockType, normalizedColor, normalizedMaterial);
      this.trackPendingTerrainSnapshotEdit(
        World.getChunkKey(cx, cz),
        wrapX(wx),
        wy,
        wrapZ(wz),
        blockType,
        normalizedColor,
        normalizedMaterial,
      );
    }
    if (clearedMicro > 0) {
      this.microVoxels.prioritizeStandardCell(wrapX(wx), wrapZ(wz));
      this.editPersistence?.removeMicroStandardCell(wx, wy, wz);
      if (changed) this.crossLayerPublicationChunks.add(World.getChunkKey(cx, cz));
      this.trackPendingRemoteMicroOverride({
        type: 'clear-standard',
        wx: wrapX(wx),
        wy,
        wz: wrapZ(wz),
      });
    }
    return changed;
  }

  private queueInteractiveChunkRemesh(chunk: Chunk, lx: number, lz: number) {
    // Keep the directly edited chunk first. Boundary edits also change which
    // faces are visible in an already-loaded neighbour, but those follow-up
    // meshes should never delay the block the player just placed.
    const affected: Array<Chunk | null> = [chunk];
    if (lx === 0) affected.push(this.getChunk(wrapChunkX(chunk.cx - 1), chunk.cz));
    if (lx === CHUNK_SIZE_X - 1) affected.push(this.getChunk(wrapChunkX(chunk.cx + 1), chunk.cz));
    if (lz === 0) affected.push(this.getChunk(chunk.cx, wrapChunkZ(chunk.cz - 1)));
    if (lz === CHUNK_SIZE_Z - 1) affected.push(this.getChunk(chunk.cx, wrapChunkZ(chunk.cz + 1)));
    for (const affectedChunk of affected) {
      if (!affectedChunk) continue;
      const key = World.getChunkKey(affectedChunk.cx, affectedChunk.cz);
      if (!this.activeChunkKeys.has(key)) continue;
      this.dirtyChunks.add(affectedChunk);
      this.interactiveDirtyChunks.add(affectedChunk);
    }
  }

  private trackPendingTerrainSnapshotEdit(
    key: string,
    x: number,
    y: number,
    z: number,
    block: number,
    color: number,
    material: number,
  ) {
    const edit = packStandardEdit(x, y, z, block, color, material);
    const applying = this.pendingRemoteChunkApply;
    if (applying?.key === key) applying.localStandardOverrides.push(edit);

    const pending = this.pendingTerrainSnapshots.get(key);
    if (pending) pending.standardEdits.push(edit);

    const inFlight = this.inFlightTerrainJobs.find(job => job.key === key)?.snapshot;
    if (inFlight?.key === key && inFlight !== pending) inFlight.standardEdits.push(edit);

    // onmessage moves a finished worker job into this queue before the next
    // frame publishes it. A local edit in that narrow window must also make a
    // stale retry carry the newest value.
    for (const completed of this.completedTerrainWorkerJobs) {
      const snapshot = completed.job.snapshot;
      if (snapshot?.key === key && snapshot !== pending && snapshot !== inFlight) {
        snapshot.standardEdits.push(edit);
      }
    }
  }

  setBlockColor(wx: number, wy: number, wz: number, color: number | string, updateMesh = true) {
    const block = this.getBlock(wx, wy, wz);
    if (block === BlockTypes.AIR) return false;
    return this.setBlock(wx, wy, wz, block, updateMesh, color, this.getBlockMaterial(wx, wy, wz));
  }

  setBlockMaterial(wx: number, wy: number, wz: number, materialId: number, updateMesh = true) {
    const block = this.getBlock(wx, wy, wz);
    if (block === BlockTypes.AIR) return false;
    return this.setBlock(wx, wy, wz, block, updateMesh, this.getBlockColor(wx, wy, wz), materialId);
  }

  setBlockAppearance(wx: number, wy: number, wz: number, color: number | string, materialId: number, updateMesh = true) {
    const block = this.getBlock(wx, wy, wz);
    if (block === BlockTypes.AIR) return false;
    return this.setBlock(wx, wy, wz, block, updateMesh, color, materialId);
  }

  subdivideBlock(wx: number, wy: number, wz: number) {
    if (this.isReserved(wx, wy, wz)) return 0;
    wx = wrapX(wx);
    wz = wrapZ(wz);
    const block = this.getBlock(wx, wy, wz);
    if (block === BlockTypes.AIR) return 0;
    const color = this.getBlockColor(wx, wy, wz);
    const material = this.getBlockMaterial(wx, wy, wz);
    this.preserveCrossLayerStandardCell(wx, wy, wz);
    this.setBlock(wx, wy, wz, BlockTypes.AIR, true);
    const n = this.microVoxels.subdivide(wx, wy, wz, color, material);
    if (n > 0) {
      this.microVoxels.prioritizeStandardCell(wx, wz, wy);
      const { cx, cz } = this.worldToChunkCoords(wx, wz);
      this.crossLayerPublicationChunks.add(World.getChunkKey(cx, cz));
      this.trackPendingRemoteMicroOverride({ type: 'subdivide', wx, wy, wz, color, material });
      const baseX = wrapX(wx) * MICRO_DIVISIONS;
      const baseY = wy * MICRO_DIVISIONS;
      const baseZ = wrapZ(wz) * MICRO_DIVISIONS;
      for (let dx = 0; dx < MICRO_DIVISIONS; dx++) {
        for (let dy = 0; dy < MICRO_DIVISIONS; dy++) {
          for (let dz = 0; dz < MICRO_DIVISIONS; dz++) {
            this.editPersistence?.recordMicro(baseX + dx, baseY + dy, baseZ + dz, color, null, material);
          }
        }
      }
      this.terrainVersion++;
    }
    return n;
  }

  setMicroBlock(mx: number, my: number, mz: number, color: number | string = DEFAULT_BLOCK_COLOR, part: string | null = null, materialId = 0) {
    if (my < 0 || my >= CHUNK_SIZE_Y * MICRO_DIVISIONS) return false;
    mx = wrapMicroX(mx);
    mz = wrapMicroZ(mz);
    const wx = Math.floor(mx / MICRO_DIVISIONS);
    const wy = Math.floor(my / MICRO_DIVISIONS);
    const wz = Math.floor(mz / MICRO_DIVISIONS);
    if (this.isReserved(wx, wy, wz) || this.getBlock(wx, wy, wz) !== BlockTypes.AIR) return false;
    const normalizedMaterial = normalizeVoxelMaterialId(materialId);
    const ok = this.microVoxels.set(mx, my, mz, color, part, normalizedMaterial);
    if (ok) {
      this.microVoxels.prioritizeMeshAt(mx, mz, my);
      // A successful set stores a color synchronously, before any observer runs.
      const persistedColor = this.microVoxels.get(mx, my, mz)!;
      this.editPersistence?.recordMicro(mx, my, mz, persistedColor, part, normalizedMaterial);
      this.trackPendingRemoteMicroOverride({
        type: 'set',
        mx,
        my,
        mz,
        color: persistedColor,
        part,
        material: normalizedMaterial,
      });
      this.terrainVersion++;
    }
    return ok;
  }

  /** Read a microblock by integer microcell index (eight microcells per standard cell). */
  getMicroBlock(mx: number, my: number, mz: number) {
    const color = this.microVoxels.get(wrapMicroX(mx), my, wrapMicroZ(mz));
    if (color === null || color === undefined) return null;
    const materialId = this.microVoxels.getMaterial(wrapMicroX(mx), my, wrapMicroZ(mz));
    return {
      block: BlockTypes.COLOR_BLOCK,
      color,
      ...(materialId !== VoxelMaterialIds.DEFAULT ? { materialId } : {}),
    };
  }

  getMicroBlockPart(mx: number, my: number, mz: number) {
    return this.microVoxels.parts.get(`${wrapMicroX(mx)},${my},${wrapMicroZ(mz)}`) ?? null;
  }

  /** Headless hosts apply authoritative terrain without publishing render meshes. */
  useLiveMicroCollision() { this.liveMicroCollision = true; }

  /** Read from the collision view selected by the host. */
  getMicroCollisionBlock(mx: number, my: number, mz: number) {
    if (this.liveMicroCollision) return this.getMicroBlock(mx, my, mz);
    mx = wrapMicroX(mx);
    mz = wrapMicroZ(mz);
    if (!this.isMicroCollisionReady(mx, mz)) return null;
    const color = this.microVoxels.getPublishedCollisionColor(mx, my, mz);
    if (color === null || color === undefined) return null;
    return { block: BlockTypes.COLOR_BLOCK, color };
  }

  removeMicroBlock(mx: number, my: number, mz: number) {
    if (this.isReserved(Math.floor(mx / MICRO_DIVISIONS), Math.floor(my / MICRO_DIVISIONS), Math.floor(mz / MICRO_DIVISIONS))) return false;
    mx = wrapMicroX(mx);
    mz = wrapMicroZ(mz);
    const publishedColor = this.microVoxels.getPublishedCollisionColor(mx, my, mz);
    const applying = this.pendingRemoteChunkApply;
    const { cx, cz } = this.worldToChunkCoords(
      mx / MICRO_DIVISIONS,
      mz / MICRO_DIVISIONS,
    );
    const pendingSameChunk = Boolean(applying?.key === World.getChunkKey(cx, cz));
    const alreadyPendingDelete = Boolean(
      applying
      && pendingSameChunk
      && this.pendingRemoteOverridesDeleteMicroCell(applying, mx, my, mz)
    );
    const removed = this.microVoxels.delete(mx, my, mz);
    // During incremental remote replacement the visible old cell may already
    // be absent from the live staging data. Still accept that visible delete
    // and replay it after the incoming snapshot, otherwise the block can pop
    // back after publication.
    const acceptedPublishedDelete = Boolean(
      !removed
      && applying
      && pendingSameChunk
      && publishedColor !== null
      && !alreadyPendingDelete
    );
    const acceptedLiveDelete = removed && !alreadyPendingDelete;
    if (acceptedLiveDelete || acceptedPublishedDelete) {
      if (removed) this.microVoxels.prioritizeMeshAt(mx, mz, my);
      if (this.isProceduralMicroCell(mx, my, mz)
        || (acceptedPublishedDelete && this.isGeneratedTerrainDetailCell(mx, my, mz))) {
        this.persistProceduralMicroParent(
          Math.floor(mx / MICRO_DIVISIONS),
          Math.floor(my / MICRO_DIVISIONS),
          Math.floor(mz / MICRO_DIVISIONS),
        );
      } else {
        this.editPersistence?.removeMicro(mx, my, mz, pendingSameChunk);
        this.trackPendingRemoteMicroOverride({ type: 'delete', mx, my, mz });
      }
      this.terrainVersion++;
    }
    return acceptedLiveDelete || acceptedPublishedDelete;
  }

  clearMicroStandardCell(wx: number, wy: number, wz: number) {
    if (this.isReserved(wx, wy, wz)) return 0;
    wx = wrapX(wx);
    wz = wrapZ(wz);
    const { cx, cz } = this.worldToChunkCoords(wx, wz);
    const pendingSameChunk = Boolean(
      this.pendingRemoteChunkApply?.key === World.getChunkKey(cx, cz),
    );
    let publishedCount = 0;
    if (pendingSameChunk) {
      const baseX = wx * MICRO_DIVISIONS;
      const baseY = wy * MICRO_DIVISIONS;
      const baseZ = wz * MICRO_DIVISIONS;
      for (let dx = 0; dx < MICRO_DIVISIONS; dx++) {
        for (let dy = 0; dy < MICRO_DIVISIONS; dy++) {
          for (let dz = 0; dz < MICRO_DIVISIONS; dz++) {
            if (this.microVoxels.getPublishedCollisionColor(
              baseX + dx,
              baseY + dy,
              baseZ + dz,
            ) !== null) publishedCount++;
          }
        }
      }
    }

    const removed = this.microVoxels.clearStandardCell(wx, wy, wz);
    const acceptedPublishedClear = removed === 0 && publishedCount > 0;
    if (removed || acceptedPublishedClear) {
      if (removed) this.microVoxels.prioritizeStandardCell(wx, wz, wy);
      if (this.hasActiveProceduralParent(wx, wy, wz)) {
        this.persistProceduralMicroParent(wx, wy, wz);
      } else {
        this.editPersistence?.removeMicroStandardCell(
          wx,
          wy,
          wz,
          true,
          pendingSameChunk,
        );
        this.trackPendingRemoteMicroOverride({
          type: 'clear-standard',
          wx,
          wy,
          wz,
        });
      }
      this.terrainVersion++;
    }
    return Math.max(removed, publishedCount);
  }

  private trackPendingRemoteMicroOverride(override: PendingMicroOverride) {
    const applying = this.pendingRemoteChunkApply;
    if (!applying) return;
    const wx = override.type === 'set' || override.type === 'delete'
      ? override.mx / MICRO_DIVISIONS
      : override.wx;
    const wz = override.type === 'set' || override.type === 'delete'
      ? override.mz / MICRO_DIVISIONS
      : override.wz;
    const { cx, cz } = this.worldToChunkCoords(wx, wz);
    if (World.getChunkKey(cx, cz) === applying.key) applying.localMicroOverrides.push(override);
  }

  /** Whether the latest queued local intent already leaves this microcell empty. */
  private pendingRemoteOverridesDeleteMicroCell(
    applying: PendingRemoteChunkApplyJob,
    mx: number,
    my: number,
    mz: number,
  ) {
    const wx = Math.floor(mx / MICRO_DIVISIONS);
    const wy = Math.floor(my / MICRO_DIVISIONS);
    const wz = Math.floor(mz / MICRO_DIVISIONS);
    for (let index = applying.localMicroOverrides.length - 1; index >= 0; index--) {
      const override = applying.localMicroOverrides[index];
      if (override.type === 'set' || override.type === 'delete') {
        if (override.mx !== mx || override.my !== my || override.mz !== mz) continue;
        return override.type === 'delete';
      }
      if (override.wx !== wx || override.wy !== wy || override.wz !== wz) continue;
      return override.type === 'clear-standard';
    }
    return false;
  }

  hasMicroInStandardCell(wx: number, wy: number, wz: number) {
    return this.microVoxels.hasAnyInStandardCell(wrapX(wx), wy, wrapZ(wz));
  }

  raycastMicro(origin: THREE.Vector3, direction: THREE.Vector3, maxDistance = 10, usePublishedCollision = true) {
    // Interactive targeting follows the published view by default. Script
    // queries can opt into the immediate logical state instead.
    return this.microVoxels.raycast(
      origin,
      direction,
      maxDistance,
      null,
      usePublishedCollision,
    );
  }

  raycastMicroCollision(origin: THREE.Vector3, direction: THREE.Vector3, maxDistance = 10) {
    if (this.liveMicroCollision) return this.raycastMicro(origin, direction, maxDistance, false);
    return this.microVoxels.raycast(
      origin,
      direction,
      maxDistance,
      (mx: number, mz: number) => this.isMicroCollisionReady(mx, mz),
      true,
    );
  }

  /** Terrain decoration footprints overlapping `bounds`, in its frame. */
  getTerrainDecorationCollisionBoxesInAABB(bounds: CollisionBounds): CollisionBounds[] {
    return this.terrainDecorationCollision.boxesInAABB(bounds);
  }

  /** Whether a terrain decoration footprint fills this micro cell. */
  hasTerrainDecorationCollisionAt(mx: number, my: number, mz: number): boolean {
    return this.terrainDecorationCollision.hasMicroCell(mx, my, mz);
  }

  raycastTerrainDecorations(origin: THREE.Vector3, direction: THREE.Vector3, maxDistance = 10) {
    return this.terrainDecorationCollision.raycast(origin, direction, maxDistance);
  }

  getMicroCollisionBoxesInAABB(aabb: CollisionBounds) {
    if (this.liveMicroCollision) return this.microVoxels.getCollisionBoxesInAABB(aabb);
    return this.microVoxels.getCollisionBoxesInAABB(aabb, true,
      (mx: number, mz: number) => this.isMicroCollisionReady(mx, mz));
  }

  /** Only terrain overlapping this body's support/contact neighbourhood can wake it. */
  getTerrainCollisionStamp(bounds: Pick<CollisionBounds, 'minX' | 'maxX' | 'minZ' | 'maxZ'>): unknown[] {
    const stamp: unknown[] = [];
    for (let cx = Math.floor(bounds.minX / CHUNK_SIZE_X); cx <= Math.floor(bounds.maxX / CHUNK_SIZE_X); cx++) {
      for (let cz = Math.floor(bounds.minZ / CHUNK_SIZE_Z); cz <= Math.floor(bounds.maxZ / CHUNK_SIZE_Z); cz++) {
        const x = wrapChunkX(cx), z = wrapChunkZ(cz);
        const key = World.getChunkKey(x, z);
        const chunk = this.getChunk(x, z);
        const microRevision = this.liveMicroCollision ? [this.microVoxels.getChunkRevision(x, z)]
          : this.microVoxels.getCollisionStamp(x, z);
        stamp.push(key, chunk, chunk?.dataVersion, chunk?.publishedDataVersion,
          !!chunk?.mesh, this.activeChunkKeys.has(key),
          ...microRevision, this.terrainDecorationCollision.stamp(x, z));
      }
    }
    return stamp;
  }

  getMicroBlocksInAABB(aabb: CollisionBounds, collisionReadyOnly?: false): ReturnType<MicroVoxelLayer['getCellsInAABB']>;
  getMicroBlocksInAABB(aabb: CollisionBounds, collisionReadyOnly: boolean): ReturnType<MicroVoxelLayer['getPublishedCollisionCellsInAABB']>;
  getMicroBlocksInAABB(aabb: CollisionBounds, collisionReadyOnly = false) {
    if (!collisionReadyOnly || this.liveMicroCollision) return this.microVoxels.getCellsInAABB(aabb);
    return this.microVoxels.getPublishedCollisionCellsInAABB(aabb).filter(cell => this.isMicroCollisionReady(
      Math.round(cell.x * MICRO_DIVISIONS),
      Math.round(cell.z * MICRO_DIVISIONS),
    ));
  }

  private isMicroCollisionReady(mx: number, mz: number) {
    const wx = mx / MICRO_DIVISIONS;
    const wz = mz / MICRO_DIVISIONS;
    const { cx, cz } = this.worldToChunkCoords(wx, wz);
    // A dirty micro partition still has valid live cell data. Keep using it for
    // collision while its replacement mesh is built; only a standard chunk
    // that has never been published is intentionally treated as empty.
    return Boolean(this.getChunk(cx, cz)?.mesh);
  }

  /**
   * Bent-space aiming ray for standard terrain. Sampling only discovers nearby
   * occupied candidates; the final result comes from an exact intersection with
   * the same bent face triangles that LowPolyMesher sends to the GPU.
   */
  raycastBent(originBent: THREE.Vector3, dirBent: THREE.Vector3, maxDistance = 16, usePublishedCollision = true) {
    const result = this.raycastBentVoxelFaces(
      originBent,
      dirBent,
      maxDistance,
      1,
      (x: number, y: number, z: number) => usePublishedCollision
        ? (this.getPublishedStandardCell(x, y, z)?.block ?? this.getBlock(x, y, z))
        : this.getBlock(x, y, z),
      value => value !== BlockTypes.AIR,
      this.standardAimCache, usePublishedCollision ? 1 : 0,
    );
    if (!result) return { hit: false as const };

    const { x, y, z } = result.cell;
    const normal = result.normal;
    return {
      hit: true as const,
      kind: 'standard',
      hitPos: { x, y, z },
      placePos: { x: x + normal.x, y: y + normal.y, z: z + normal.z },
      normal,
      block: result.value,
      color: usePublishedCollision
        ? (this.getPublishedStandardCell(x, y, z)?.color ?? this.getBlockColor(x, y, z))
        : this.getBlockColor(x, y, z),
      materialId: usePublishedCollision
        ? (this.getPublishedStandardCell(x, y, z)?.material ?? this.getBlockMaterial(x, y, z))
        : this.getBlockMaterial(x, y, z),
      size: 1,
      distance: result.distance,
      entry: result.entry
    };
  }

  /**
   * Exact bent-face raycast for 0.125 m micro voxels.
   */
  raycastMicroBent(originBent: THREE.Vector3, dirBent: THREE.Vector3, maxDistance = 16, usePublishedCollision = true) {
    const result = this.raycastBentVoxelFaces(
      originBent,
      dirBent,
      maxDistance,
      MICRO_DIVISIONS,
      // The old mesh remains visible while a local edit or remote snapshot is
      // rebuilt. Pick the matching published occupancy so rapid clicks cannot
      // tunnel through that visible surface into live cells behind it.
      (mx: number, my: number, mz: number) => usePublishedCollision
        ? this.microVoxels.getPublishedCollisionColor(mx, my, mz)
        : this.microVoxels.get(mx, my, mz),
      value => value !== null && value !== undefined,
      this.microAimCache, usePublishedCollision ? 1 : 0,
      // Every value the reader observes lives in the micro layer's own maps.
      this.microVoxels.collisionReadRevision,
    );
    if (!result) return { hit: false as const };

    const { x: mx, y: my, z: mz } = result.cell;
    const normal = result.normal;
    return {
      hit: true as const,
      kind: 'micro',
      microPos: { x: mx, y: my, z: mz },
      hitPos: {
        x: mx / MICRO_DIVISIONS,
        y: my / MICRO_DIVISIONS,
        z: mz / MICRO_DIVISIONS
      },
      placeMicroPos: {
        x: mx + normal.x,
        y: my + normal.y,
        z: mz + normal.z
      },
      normal,
      color: result.value,
      materialId: this.microVoxels.getMaterial(mx, my, mz),
      size: 1 / MICRO_DIVISIONS,
      distance: result.distance,
      entry: result.entry
    };
  }

  /**
   * Discover occupied cells along the inverse-bent screen ray, then intersect
   * their exposed faces exactly in bent space. The one-cell neighborhood makes
   * grazing hits independent of the discovery step size.
   */
  raycastBentVoxelFaces<T>(
    originBent: THREE.Vector3, dirBent: THREE.Vector3, maxDistance: number, divisions: number,
    getValue: (x: number, y: number, z: number) => T, isOccupied: (value: T) => boolean,
    cache?: BentRayCache<T, BentRayHit<T> | null>, policy = 0, readRevision?: number,
  ): BentRayHit<T> | null {
    if (!cache || !this.aimRaycastCachingEnabled) {
      return this.computeBentVoxelFaces(originBent, dirBent, maxDistance, divisions, getValue, isOccupied);
    }
    return cache.run([originBent.x, originBent.y, originBent.z, dirBent.x, dirBent.y, dirBent.z,
      maxDistance, divisions, getWorldProjectionRevision(), getTorusViewCorrectionRevision(),
      getGeometryKernels() ? 1 : 0, policy, this.aimRaycastDiscoveryOptimized === false ? 0 : 1], getValue,
    read => this.computeBentVoxelFaces(originBent, dirBent, maxDistance, divisions, read, isOccupied, cache.beginSamples()),
    hit => hit ? { ...hit, cell: { ...hit.cell }, normal: { ...hit.normal }, entry: { ...hit.entry } } : null,
    readRevision);
  }

  private computeBentVoxelFaces<T>(
    originBent: THREE.Vector3, dirBent: THREE.Vector3, maxDistance: number, divisions: number,
    getValue: (x: number, y: number, z: number) => T, isOccupied: (value: T) => boolean,
    samples?: RaySamples<T>,
  ): BentRayHit<T> | null {
    const direction = dirBent.clone().normalize();
    const cellSize = 1 / divisions;
    // Candidate discovery can be coarser than the cell because every sample
    // checks its full one-cell neighborhood; exact triangles decide the hit.
    const step = Math.min(0.25, cellSize);
    const cappedDistance = Math.min(maxDistance, 32);
    const periodX = TORUS_SIZE_X * divisions;
    const periodZ = TORUS_SIZE_Z * divisions;
    const maxY = CHUNK_SIZE_Y * divisions;
    const candidates = new Map<number, BentRayCell<T>>();
    // Include air in the cache. Adjacent samples otherwise repeat most sparse
    // world lookups. This cache lives for one ray, so publication/edits stay live.
    const values = samples ?? new Map<number, T>();
    const keyOf = (x: number, y: number, z: number) => (x * (maxY + 2) + y + 1) * periodZ + z;
    const readValue = (x: number, y: number, z: number): T => {
      const key = keyOf(x, y, z);
      if (values.has(key)) return values.get(key)!;
      const value = getValue(x, y, z);
      values.set(key, value);
      return value;
    };
    const p = this.rayBentPoint;
    const flat = this.rayFlatPoint;
    const skipOverlap = this.aimRaycastDiscoveryOptimized !== false;
    let previousX = Infinity, previousY = Infinity, previousZ = Infinity;

    for (let t = 0; t <= cappedDistance + step; t += step) {
      p.copy(originBent).addScaledVector(direction, Math.min(t, cappedDistance));
      unbendPointForView(p.x, p.y, p.z, flat);
      const sampleX = Math.floor(flat.x * divisions);
      const sampleY = Math.floor(flat.y * divisions);
      const sampleZ = Math.floor(flat.z * divisions);

      // Keep every original sample and the same first-visit cell order. Only
      // omit cells already covered by the previous sample's 3x3x3 stencil.
      // Unwrapped coordinates make seam jumps conservative (less reuse).
      if (skipOverlap && sampleX === previousX && sampleY === previousY && sampleZ === previousZ) continue;

      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const y = sampleY + dy;
          if (y < 0 || y >= maxY) continue;
          for (let dz = -1; dz <= 1; dz++) {
            if (skipOverlap && Math.abs(sampleX + dx - previousX) <= 1
              && Math.abs(y - previousY) <= 1 && Math.abs(sampleZ + dz - previousZ) <= 1) continue;
            const x = ((sampleX + dx) % periodX + periodX) % periodX;
            const z = ((sampleZ + dz) % periodZ + periodZ) % periodZ;
            const key = keyOf(x, y, z);
            // Empty cells are just as final as solid cells within this query.
            if (skipOverlap ? values.has(key) : candidates.has(key)) continue;
            const value = skipOverlap ? getValue(x, y, z) : readValue(x, y, z);
            if (skipOverlap) values.set(key, value);
            if (isOccupied(value)) candidates.set(key, { x, y, z, value });
          }
        }
      }
      previousX = sampleX; previousY = sampleY; previousZ = sampleZ;
    }

    if (!candidates.size) return null;
    const kernels = getGeometryKernels();
    if (kernels) {
      const faces: { cell: BentRayCell<T>; face: typeof BENT_VOXEL_RAYCAST_FACES[number] }[] = [];
      for (const cell of candidates.values()) for (const face of BENT_VOXEL_RAYCAST_FACES) {
        const [nx, ny, nz] = face.normal;
        if (!isOccupied(readValue((cell.x + nx + periodX) % periodX, cell.y + ny,
          (cell.z + nz + periodZ) % periodZ))) faces.push({ cell, face });
      }
      if (!faces.length) return null;
      const quads = new Float64Array(faces.length * 12);
      for (let i = 0; i < faces.length; i++) {
        const { cell, face } = faces[i];
        for (let j = 0; j < 4; j++) {
          const corner = face.quad[j];
          bendPointForView(cell.x * cellSize + corner[0] * cellSize,
            cell.y * cellSize + corner[1] * cellSize, cell.z * cellSize + corner[2] * cellSize, p);
          p.toArray(quads, i * 12 + j * 3);
        }
      }
      const hit = kernels.rayQuads(quads, originBent, direction, cappedDistance);
      if (!hit) return null;
      const { cell, face } = faces[hit[0]], corners = hit[1] === 0 ? [0, 1, 2] : [0, 2, 3];
      const flatCorners = corners.map(index => new THREE.Vector3(
        cell.x * cellSize + face.quad[index][0] * cellSize,
        cell.y * cellSize + face.quad[index][1] * cellSize,
        cell.z * cellSize + face.quad[index][2] * cellSize));
      const entry = flatCorners[0].multiplyScalar(hit[2]).addScaledVector(flatCorners[1], hit[3]).addScaledVector(flatCorners[2], hit[4]);
      return { cell, value: cell.value, normal: { x: face.normal[0], y: face.normal[1], z: face.normal[2] },
        distance: hit[5], entry: { x: entry.x, y: entry.y, z: entry.z } };
    }

    const ray = new THREE.Ray(originBent.clone(), direction);
    const barycentric = new THREE.Vector3();
    let closest: BentRayHit<T> | null = null;
    let closestDistance = cappedDistance;
    for (const cell of candidates.values()) {
      const originX = cell.x * cellSize;
      const originY = cell.y * cellSize;
      const originZ = cell.z * cellSize;

      for (const face of BENT_VOXEL_RAYCAST_FACES) {
        const [nx, ny, nz] = face.normal;
        const neighborX = ((cell.x + nx) % periodX + periodX) % periodX;
        const neighborZ = ((cell.z + nz) % periodZ + periodZ) % periodZ;
        if (isOccupied(readValue(neighborX, cell.y + ny, neighborZ))) continue;

        const flatCorners = face.quad.map(([x, y, z]) => new THREE.Vector3(
          originX + x * cellSize,
          originY + y * cellSize,
          originZ + z * cellSize
        ));
        const bentCorners = flatCorners.map(corner => bendPointForView(corner.x, corner.y, corner.z));

        for (const [ia, ib, ic] of [[0, 1, 2], [0, 2, 3]]) {
          const bentPoint = new THREE.Vector3();
          if (!intersectTriangleInclusive(
            ray, bentCorners[ia], bentCorners[ib], bentCorners[ic], bentPoint, barycentric
          )) continue;
          const distance = originBent.distanceTo(bentPoint);
          if (distance > closestDistance + 1e-9) continue;
          const entry = flatCorners[ia].clone().multiplyScalar(barycentric.x)
            .addScaledVector(flatCorners[ib], barycentric.y)
            .addScaledVector(flatCorners[ic], barycentric.z);
          closestDistance = distance;
          closest = {
            cell,
            value: cell.value,
            normal: { x: nx, y: ny, z: nz },
            distance,
            entry: { x: entry.x, y: entry.y, z: entry.z }
          };
        }
      }
    }
    return closest;
  }

  /** Sample the hit-face normal, pointing from the hit cell toward the previous air cell. */
  static _faceNormal(lastAir: THREE.Vector3Like | null, hx: number, hy: number, hz: number, dirFlat: THREE.Vector3Like | null, periodX = 0, periodZ = 0) {
    if (lastAir) {
      const dx = World._wrappedDelta(lastAir.x, hx, periodX);
      const dy = hy - lastAir.y;
      const dz = World._wrappedDelta(lastAir.z, hz, periodZ);
      const ax = Math.abs(dx);
      const ay = Math.abs(dy);
      const az = Math.abs(dz);
      if (ax >= ay && ax >= az && ax > 0) return { x: -Math.sign(dx), y: 0, z: 0 };
      if (ay >= ax && ay >= az && ay > 0) return { x: 0, y: -Math.sign(dy), z: 0 };
      if (az > 0) return { x: 0, y: 0, z: -Math.sign(dz) };
    }
    const d = {
      x: -(dirFlat ? dirFlat.x : 0),
      y: -(dirFlat ? dirFlat.y : 0),
      z: -(dirFlat ? dirFlat.z : 0)
    };
    const ax = Math.abs(d.x);
    const ay = Math.abs(d.y);
    const az = Math.abs(d.z);
    if (ax >= ay && ax >= az) return { x: Math.sign(d.x) || 0, y: 0, z: 0 };
    if (ay >= az) return { x: 0, y: Math.sign(d.y) || 0, z: 0 };
    return { x: 0, y: 0, z: Math.sign(d.z) || 0 };
  }

  static _wrappedDelta(from: number, to: number, period: number) {
    let delta = to - from;
    if (period > 0) {
      if (delta > period / 2) delta -= period;
      else if (delta < -period / 2) delta += period;
    }
    return delta;
  }

  /** Approximate the sampled ray's exact face entry while retaining tangential aim. */
  static _entryPoint(flat: THREE.Vector3Like, hx: number, hy: number, hz: number, normal: THREE.Vector3Like, cellSize: number) {
    const entry = { x: flat.x, y: flat.y, z: flat.z };
    if (normal.x) entry.x = (hx + (normal.x > 0 ? 1 : 0)) * cellSize;
    if (normal.y) entry.y = (hy + (normal.y > 0 ? 1 : 0)) * cellSize;
    if (normal.z) entry.z = (hz + (normal.z > 0 ? 1 : 0)) * cellSize;
    return entry;
  }

  markChunkDirty(cx: number, cz: number) {
    cx = wrapChunkX(cx);
    cz = wrapChunkZ(cz);
    const chunk = this.getChunk(cx, cz);
    if (chunk) {
      chunk.isDirty = true;
      this.dirtyChunks.add(chunk);
    }
  }

  /**
   * Update and regenerate dirty chunks
   */
  updateChunksAround(
    playerX: number,
    playerZ: number,
    processWork = true,
    workBudgetMs = STREAM_WORK_BUDGET_MS,
    offThreadStreaming = false,
  ) {
    const frameWorkStartedAt = processWork ? performance.now() : 0;
    const boundedWorkBudgetMs = Number.isFinite(workBudgetMs)
      ? Math.max(0, Math.min(STREAM_WORK_BUDGET_MS, workBudgetMs))
      : STREAM_WORK_BUDGET_MS;
    const centerCx = this.fixedTerrainCenter?.cx ?? Math.floor(wrapX(playerX) / CHUNK_SIZE_X);
    const centerCz = this.fixedTerrainCenter?.cz ?? Math.floor(wrapZ(playerZ) / CHUNK_SIZE_Z);
    const r = this.renderDistance;
    const rz = this.renderDistanceZ;
    this.distantSurface.setNearField(centerCx, centerCz, r);

    // Recompute the streaming window only after crossing a chunk boundary. The
    // old implementation repeated 169 modulo/map lookups on every frame and
    // kept every visited mesh resident forever.
    const streamCenterKey = `${centerCx},${centerCz}`;
    if (streamCenterKey !== this.lastStreamCenterKey) {
      this.nextProceduralMicroRing = -1;
      this.microVoxels.setMeshFocus(
        centerCx * CHUNK_SIZE_X + CHUNK_SIZE_X / 2,
        centerCz * CHUNK_SIZE_Z + CHUNK_SIZE_Z / 2,
      );
      const hadPreviousStreamCenter = Boolean(this.lastStreamCenterKey);
      const nextActive = new Set<string>();
      this.streamCandidateKeys.clear();
      const pending: { cx: number; cz: number; distanceSq: number }[] = [];
      for (let dx = -r; dx <= r; dx++) {
        for (let dz = -rz; dz <= rz; dz++) {
          const cx = wrapChunkX(centerCx + dx);
          const cz = wrapChunkZ(centerCz + dz);
          const area = this.terrainDataWindow;
          if (area) {
            const deltaX = Math.abs(cx - area.centerChunkX), deltaZ = Math.abs(cz - area.centerChunkZ);
            if (Math.min(deltaX, TORUS_SIZE_X / CHUNK_SIZE_X - deltaX) > area.radiusChunks
              || Math.min(deltaZ, TORUS_SIZE_Z / CHUNK_SIZE_Z - deltaZ) > area.radiusChunksZ) continue;
          }
          const key = World.getChunkKey(cx, cz);
          nextActive.add(key);
          this.streamCandidateKeys.add(key);
          if (this.nearCachedChunks.has(key)) { this.nearStreamStats.cacheHits++; this.releaseNearCacheKey(key); }
          this.pendingChunkEvictions.delete(key);
          if (this.suspendedCrossLayerPublicationChunks.delete(key)) {
            this.crossLayerPublicationChunks.add(key);
          }
          const chunk = this.getChunk(cx, cz);
          if (!chunk) {
            this.distantSurface.setDetailChunkReady(cx, cz, false);
            pending.push({ cx, cz, distanceSq: dx * dx + dz * dz });
          } else {
            // A cached chunk re-entering the window lost its generated micro
            // details (several ms each to rebuild). Rebuild the ring around the
            // player now; farther chunks are rebuilt nearest-first within the
            // stream budget. Their micro meshes and collision publish later
            // anyway, so this only delays an existing pop-in by a few frames.
            if (Math.max(Math.abs(dx), Math.abs(dz)) <= 1) this.ensureProceduralMicroChunk(chunk);
            else if (!this.proceduralMicroChunks.has(key)) this.pendingProceduralMicroChunks.set(key, chunk);
            if (chunk.mesh) {
              chunk.mesh.visible = true;
              this.distantSurface.setDetailChunkReady(cx, cz, true);
              // A chunk can leave and re-enter before its deferred eviction runs.
              // Its old mesh is still publishable, but a pending edit must resume
              // the remesh instead of becoming permanently stranded.
              if (chunk.isDirty) this.dirtyChunks.add(chunk);
            } else {
              this.distantSurface.setDetailChunkReady(cx, cz, false);
              chunk.isDirty = true;
              this.dirtyChunks.add(chunk);
            }
          }
        }
      }

      const now = performance.now();
      if (this.nearCacheEnabled && !this.fixedTerrainCenter && this.nearCacheLimitBytes > 0) {
        const [oldX, oldZ] = hadPreviousStreamCenter
          ? this.lastStreamCenterKey!.split(',').map(Number) : [centerCx, centerCz];
        const stepX = World._wrappedDelta(oldX, centerCx, TORUS_SIZE_X / CHUNK_SIZE_X);
        const stepZ = World._wrappedDelta(oldZ, centerCz, TORUS_SIZE_Z / CHUNK_SIZE_Z);
        const steps = Math.max(Math.abs(stepX), Math.abs(stepZ));
        // A teleport or a freshly synchronized window has no reliable heading.
        const moving = steps > 0 && steps <= 2;
        const lead = moving && now - this.lastStreamCenterTime < 800 * steps ? 2 : 1;
        const dirX = moving ? Math.sign(stepX) : 0, dirZ = moving ? Math.sign(stepZ) : 0;
        const padX = moving ? Math.abs(dirX) * lead : 1, padZ = moving ? Math.abs(dirZ) * lead : 1;
        for (let dx = -r - padX; dx <= r + padX; dx++) for (let dz = -rz - padZ; dz <= rz + padZ; dz++) {
          // Include the swept window on diagonal travel. Complete the first
          // entering strip before preparing the next one at flight speed.
          let strip = 1;
          if (moving) {
            while (strip <= lead && (Math.abs(dx - strip * dirX) > r || Math.abs(dz - strip * dirZ) > rz)) strip++;
            if (strip > lead) continue;
          }
          const cx = wrapChunkX(centerCx + dx), cz = wrapChunkZ(centerCz + dz);
          const key = World.getChunkKey(cx, cz);
          if (nextActive.has(key)) continue;
          const area = this.terrainDataWindow;
          if (area && (Math.abs(World._wrappedDelta(area.centerChunkX, cx, TORUS_SIZE_X / CHUNK_SIZE_X)) > area.radiusChunks
            || Math.abs(World._wrappedDelta(area.centerChunkZ, cz, TORUS_SIZE_Z / CHUNK_SIZE_Z)) > area.radiusChunksZ)) continue;
          this.streamCandidateKeys.add(key);
          if (!this.chunks.has(key)) pending.push({ cx, cz, distanceSq: PREFETCH_PRIORITY * strip + dx * dx + dz * dz });
        }
      }

      for (const [key, chunk] of this.chunks) {
        if (nextActive.has(key)) continue;
        this.suspendCrossLayerPublication(key);
        this.dirtyChunks.delete(chunk);
        this.interactiveDirtyChunks.delete(chunk);
        this.captureDistantChunk(chunk);
        this.distantSurface.setDetailChunkReady(chunk.cx, chunk.cz, false);
        if (chunk.mesh) chunk.mesh.visible = this.distantSurface.retainsDetailChunk(chunk.cx, chunk.cz);
        this.pendingChunkEvictions.set(key, chunk);
      }

      this.lastStreamCenterTime = now;
      this.activeChunkKeys = nextActive;
      this.pendingStreamChunks = pending.sort((a, b) => a.distanceSq - b.distanceSq);
      this.lastStreamCenterKey = streamCenterKey;
      // Crossing a chunk boundary already updates physics, camera and active
      // visibility. Start background allocation on the following render frame
      // so that boundary input itself never shares a frame with loading work.
      if (hadPreviousStreamCenter) this.deferStreamWorkOnce = true;
    }

    // The fixed simulation step only needs the current active window for
    // entity streaming. Chunk generation and meshing are render-frame work and
    // must consume a single shared budget, not another budget every 20 Hz tick.
    if (!processWork) return;
    if (this.deferStreamWorkOnce) {
      this.deferStreamWorkOnce = false;
      return;
    }

    if (offThreadStreaming) {
      // Publish as many finished results as this slice's budget allows; the
      // worker queue is otherwise capped at one publication per slice.
      this.publishCompletedTerrainWorkerJob(
        Math.max(BACKGROUND_MAIN_THREAD_BUDGET_MS, boundedWorkBudgetMs - (performance.now() - frameWorkStartedAt)),
        Infinity,
      );
      this.dispatchTerrainWorkerJob();
    }

    this.processPendingRemoteChunkUpdates(
      frameWorkStartedAt,
      boundedWorkBudgetMs,
      offThreadStreaming,
    );
    this.processPendingChunkEvictions(frameWorkStartedAt, boundedWorkBudgetMs);
    this.processPendingProceduralMicroChunks(frameWorkStartedAt, boundedWorkBudgetMs);

    // Player-authored and remote micro edits are visible work; service one
    // dirty micro mesh before spending the remaining frame budget on new
    // procedural chunks.
    if (
      performance.now() - frameWorkStartedAt < boundedWorkBudgetMs
      && this.microVoxels.updateMesh(
        MAX_MICRO_MESH_CHUNKS_PER_FRAME,
        this.activeChunkKeys,
        this.microMeshBuildBlockedChunks,
        Math.max(0, boundedWorkBudgetMs - (performance.now() - frameWorkStartedAt)),
        this.crossLayerPublicationChunks,
      )
    ) {
      this.preparePublishedMicroMeshes();
    }

    if (offThreadStreaming) {
      // Standard terrain generation and voxel face scanning never run on the
      // page thread. A missing chunk therefore remains empty/non-colliding
      // until its complete result is ready for an atomic scene publication.
      this.dispatchTerrainWorkerJob();
      return;
    }

    // Allocate/generate the nearest missing chunks progressively instead of
    // synchronously constructing the entire window during one frame.
    let generated = 0;
    while (this.pendingStreamChunks.length > 0 && generated < MAX_STREAM_CHUNKS_PER_FRAME) {
      if (performance.now() - frameWorkStartedAt >= boundedWorkBudgetMs) break;
      const next = this.pendingStreamChunks.shift();
      if (!next) break;
      const { cx, cz } = next;
      const key = World.getChunkKey(cx, cz);
      if (!this.activeChunkKeys.has(key)) continue;
      const chunk = this.getOrCreateChunk(cx, cz);
      if (!chunk.mesh) {
        chunk.isDirty = true;
        this.dirtyChunks.add(chunk);
      }
      generated++;
    }

    // Process dirty chunks
    let updates = 0;
    const maxUpdatesPerFrame = MAX_CHUNK_MESHES_PER_FRAME;

    for (const chunk of this.dirtyChunks) {
      if (updates >= maxUpdatesPerFrame) break;
      if (performance.now() - frameWorkStartedAt >= boundedWorkBudgetMs) break;
      const key = World.getChunkKey(chunk.cx, chunk.cz);
      if (!this.activeChunkKeys.has(key)) continue;
      if (
        this.crossLayerPublicationChunks.has(key)
        && !this.microVoxels.isDeferredPublicationReady(key, this.activeChunkKeys)
      ) continue;

      this.publishChunkMesh(
        chunk,
        this.mesher.buildChunkMeshData(chunk),
        chunk.dataVersion,
      );
      this.commitCrossLayerPublication(key);

      chunk.isDirty = false;
      this.dirtyChunks.delete(chunk);
      this.interactiveDirtyChunks.delete(chunk);
      updates++;
    }

  }

  /** Current publication progress for the detailed terrain AOI. */
  getTerrainAoiLoadProgress(): TerrainAoiLoadProgress {
    const totalChunks = this.activeChunkKeys.size;
    const pendingMicro = this.microVoxels.getPendingStandardChunkKeys(this.activeChunkKeys);
    let readyChunks = 0;
    for (const key of this.activeChunkKeys) {
      const chunk = this.chunks.get(key);
      if (
        chunk?.mesh
        && !chunk.isDirty
        && !this.dirtyChunks.has(chunk)
        && !this.crossLayerPublicationChunks.has(key)
        && !this.pendingRemoteChunkUpdates.has(key)
        && this.pendingRemoteChunkApply?.key !== key
        && !this.pendingTerrainSnapshots.has(key)
        && !this.pendingProceduralMicroChunks.has(key)
        && !pendingMicro.has(key)
      ) readyChunks++;
    }
    return {
      readyChunks,
      totalChunks,
      ready: totalChunks > 0 && readyChunks === totalChunks,
    };
  }

  /**
   * Build and publish every detailed chunk in the initial active AOI before
   * gameplay begins. Browser generation stays in the terrain worker and this
   * loop yields every frame so the entry screen can repaint its progress.
   */
  async preloadTerrainAoi(
    playerX: number,
    playerZ: number,
    onProgress?: (progress: TerrainAoiLoadProgress) => void,
  ) {
    this.updateChunksAround(playerX, playerZ, false);
    let lastReadyChunks = -1;

    while (true) {
      let progress = this.getTerrainAoiLoadProgress();
      if (progress.readyChunks !== lastReadyChunks || progress.ready) {
        onProgress?.(progress);
        lastReadyChunks = progress.readyChunks;
      }
      if (progress.ready) return progress;

      if (this.requireOffThreadTerrainStreaming && !this.terrainWorker) {
        throw new Error('The terrain worker stopped before the initial AOI finished loading.');
      }
      // Each pass publishes what fits its streaming budget. Repeat passes
      // within the loading budget while they still make progress.
      const turnStarted = performance.now();
      for (;;) {
        this.updateChunksAround(
          playerX,
          playerZ,
          true,
          STREAM_WORK_BUDGET_MS,
          this.requireOffThreadTerrainStreaming,
        );
        if (performance.now() - turnStarted >= LOADING_TURN_BUDGET_MS) break;
        const next = this.getTerrainAoiLoadProgress();
        if (next.ready || next.readyChunks === progress.readyChunks) break;
        progress = next;
      }
      const waitingForWorker = this.terrainWorker !== null && this.completedTerrainWorkerJobs.length === 0;
      await nextLoadingTurn(waitingForWorker
        ? () => new Promise<void>(resolve => { this.terrainResultWaiters.push(resolve); })
        : undefined);
    }
  }

  private publishChunkMesh(
    chunk: Chunk,
    meshData: ChunkMeshData,
    dataVersion = chunk.dataVersion,
  ) {
    const previousMesh = chunk.mesh;
    const nextMesh = this.mesher.createChunkMeshFromData(chunk, meshData);
    nextMesh.userData.bentSphere = computeChunkBentSphere(
      chunk.cx,
      chunk.cz,
      null,
      nextMesh.userData.occupiedMinY,
      nextMesh.userData.occupiedMaxY,
    );
    nextMesh.userData.bentSphereRevision = getWorldProjectionRevision();
    // Install the projection and matching shadow shader before publication so
    // the first visible frame cannot flash in flat coordinates.
    this.distantSurface.handoff.hook(nextMesh);
    hookSceneMaterials(nextMesh);
    nextMesh.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) child.frustumCulled = false;
    });

    // Publish first, then retire the previous mesh. The far-surface ownership
    // mask remains set throughout an edit, so rendering and collision never
    // observe an empty transition state.
    const active = this.activeChunkKeys.has(World.getChunkKey(chunk.cx, chunk.cz));
    nextMesh.visible = active;
    // The first hidden strip can publish before updateHandoffs copies the
    // layer setting into the shader uniform. Use the selected mode here.
    this.nearTerrainBatches.add(nextMesh, active || !this.distantSurface.isEnabled()
      ? undefined : this.distantSurface.handoff.getPrefetchDraw(nextMesh));
    chunk.mesh = nextMesh;
    chunk.publishedDataVersion = dataVersion;
    let geometryBytes = 0;
    nextMesh.traverse(child => {
      const geometry = (child as THREE.Mesh).geometry;
      if (!geometry) return;
      for (const attr of Object.values(geometry.attributes)) geometryBytes += attr.array.byteLength;
      geometryBytes += geometry.index?.array.byteLength ?? 0;
    });
    // Reserve the editable footprint. Inspecting dense arrays here would
    // expand the compact worker data on every publication.
    nextMesh.userData.terrainResidentBytes = DENSE_CHUNK_BYTES
      + chunk.terrainDetails.byteLength + (chunk.terrainDetailBricks?.byteLength ?? 0) + 2 * geometryBytes;
    if (meshData.positions && meshData.positions.buffer === meshData.indices?.buffer) {
      nextMesh.userData.terrainResidentBytes += Math.max(0, meshData.positions.buffer.byteLength - geometryBytes);
    }
    this.estimatedNearChunkBytes += (nextMesh.userData.terrainResidentBytes - this.estimatedNearChunkBytes) / 8;
    this.distantSurface.setDetailChunkReady(chunk.cx, chunk.cz, active);
    if (previousMesh) this.disposeDetachedChunkMesh(previousMesh);
  }

  private disposeDetachedChunkMesh(mesh: THREE.Object3D) {
    this.nearTerrainBatches.remove(mesh);
    mesh.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return;
      const geometry = child.geometry;
      geometry.dispose();
      // Only the worker publishes a single allocation shared by these
      // attributes. Recycle it after detaching all draws, including shadows.
      const buffer = geometry.getAttribute('position')?.array.buffer;
      if (this.terrainWorker && this.retiredMeshBuffers.length < MAX_RETIRED_MESH_BUFFERS
        && buffer instanceof ArrayBuffer && buffer.byteLength && buffer.byteLength <= MAX_REUSABLE_MESH_BYTES
        && this.retiredMeshBytes + buffer.byteLength <= MAX_RETIRED_MESH_BYTES
        && geometry.index?.array.buffer === buffer && geometry.getAttribute('normal')?.array.buffer === buffer
        && geometry.getAttribute('color')?.array.buffer === buffer) {
        this.retiredMeshBuffers.push(buffer);
        this.retiredMeshBytes += buffer.byteLength;
      }
    });
  }

  /**
   * Publish finished worker results. The first publication is always allowed;
   * later ones start only while the running cost estimate still fits the
   * budget, so one slice does not overrun it by a whole publication.
   */
  private publishCompletedTerrainWorkerJob(budgetMs = BACKGROUND_MAIN_THREAD_BUDGET_MS, maxPublications = 1) {
    const started = performance.now();
    let attempts = this.completedTerrainWorkerJobs.length;
    let published = 0;
    while (attempts-- > 0 && this.completedTerrainWorkerJobs.length > 0) {
      const next = this.completedTerrainWorkerJobs[0];
      const publicationStarted = performance.now();
      if (this.publishNextTerrainWorkerJob()) {
        const cost = performance.now() - publicationStarted;
        this.terrainPublicationCostMs = this.terrainPublicationCostMs * 0.8 + cost * 0.2;
        published++;
        if (published >= maxPublications) break;
        attempts = this.completedTerrainWorkerJobs.length;
        if (performance.now() - started + this.terrainPublicationCostMs > budgetMs) break;
        continue;
      }
      // A micro publication barrier belongs to one chunk. Independent ready
      // results may pass it, without releasing its geometry/collision barrier.
      if (this.completedTerrainWorkerJobs[0] === next) {
        this.completedTerrainWorkerJobs.push(this.completedTerrainWorkerJobs.shift()!);
      }
      if (performance.now() - started >= budgetMs) break;
    }
    return published > 0;
  }

  private publishNextTerrainWorkerJob() {
    const nextCompleted = this.completedTerrainWorkerJobs[0];
    if (!nextCompleted) return false;
    const { job: nextJob, result: nextResult } = nextCompleted;
    // Worker results created before terrain materials existed (and lightweight
    // test workers that emulate that protocol) represent every voxel with the
    // default material. Accept that shape without weakening the new protocol.
    if (nextResult.type === 'generate' && nextResult.blocks && !nextResult.terrainMaterials) {
      nextResult.terrainMaterials = new Uint8Array(nextResult.blocks.length);
    }
    if (nextJob.type === 'remesh' && (
      this.pendingRemoteChunkUpdates.has(nextJob.key)
      || this.pendingRemoteChunkApply?.key === nextJob.key
      || this.pendingTerrainSnapshots.has(nextJob.key)
    )) {
      // This local remesh predates an authoritative replacement. Its dataVersion
      // can still match the old live chunk, but publishing it would release the
      // new snapshot's micro barrier against the old standard blocks. Discard it
      // before the micro-ready check so it cannot hold up the replacement worker.
      this.completedTerrainWorkerJobs.shift();
      return false;
    }
    const nextChunk = this.chunks.get(nextJob.key) ?? null;
    if (
      this.crossLayerPublicationChunks.has(nextJob.key)
      && !this.activeChunkKeys.has(nextJob.key)
    ) {
      this.abortCrossLayerPublication(nextJob.key);
    }
    let waitsForMicroPublication = false;
    if (
      this.crossLayerPublicationChunks.has(nextJob.key)
      && this.activeChunkKeys.has(nextJob.key)
    ) {
      if (nextJob.type === 'remesh') {
        waitsForMicroPublication = nextChunk?.dataVersion === nextJob.dataVersion
          && Boolean(nextResult.mesh);
      } else if (nextJob.snapshot) {
        const queuedRevision = Number(
          this.pendingRemoteChunkUpdates.get(nextJob.key)?.revision ?? -1,
        );
        const applyingRevision = this.pendingRemoteChunkApply?.key === nextJob.key
          ? this.pendingRemoteChunkApply.revision
          : -1;
        const snapshotIsCurrent = (this.remoteChunkRevisions.get(nextJob.key) ?? -1)
          === nextJob.snapshot.revision
          && queuedRevision <= nextJob.snapshot.revision
          && applyingRevision <= nextJob.snapshot.revision;
        const replacementIsCurrent = nextJob.replacingChunk
          ? nextChunk === nextJob.replacingChunk && nextChunk.dataVersion === nextJob.dataVersion
          : nextChunk === null;
        waitsForMicroPublication = snapshotIsCurrent
          && replacementIsCurrent
          && Boolean(nextResult.blocks && nextResult.terrainColors && nextResult.terrainMaterials && nextResult.mesh);
        if (waitsForMicroPublication) {
          this.prepareProceduralMicroWorkerResult(nextJob, nextResult);
        }
      } else {
        const blockedByRemoteSnapshot = this.pendingRemoteChunkUpdates.has(nextJob.key)
          || this.pendingRemoteChunkApply?.key === nextJob.key
          || this.pendingTerrainSnapshots.has(nextJob.key);
        waitsForMicroPublication = nextChunk === null
          && !blockedByRemoteSnapshot
          && Boolean(nextResult.blocks && nextResult.terrainColors && nextResult.terrainMaterials && nextResult.mesh);
      }
    }
    if (
      waitsForMicroPublication
      && !this.microVoxels.isDeferredPublicationReady(
        nextCompleted.job.key,
        this.activeChunkKeys,
      )
    ) return false;
    const completed = this.completedTerrainWorkerJobs.shift()!;
    const { job, result } = completed;

    if (job.type === 'remesh') {
      const chunk = this.chunks.get(job.key);
      if (
        !chunk
        || !this.activeChunkKeys.has(job.key)
        || (job.remeshChunk && chunk !== job.remeshChunk)
        || !result.mesh
      ) return false;

      const resultDataVersion = job.dataVersion ?? -1;
      if (chunk.dataVersion !== resultDataVersion) {
        // Continuous placement can make every in-flight result stale. Publish
        // monotonically newer intermediate meshes so visual feedback keeps
        // advancing, then leave the latest chunk state queued for one more
        // rebuild. Cross-layer replacements retain their atomic barrier.
        if (
          !this.crossLayerPublicationChunks.has(job.key)
          && resultDataVersion > chunk.publishedDataVersion
        ) {
          this.publishChunkMesh(chunk, result.mesh, resultDataVersion);
          return true;
        }
        return false;
      }

      this.publishChunkMesh(chunk, result.mesh, resultDataVersion);
      this.commitCrossLayerPublication(job.key);
      chunk.isDirty = false;
      this.dirtyChunks.delete(chunk);
      this.interactiveDirtyChunks.delete(chunk);
      return true;
    }

    if (job.snapshot) {
      const snapshot = job.snapshot;
      const queuedRevision = Number(this.pendingRemoteChunkUpdates.get(job.key)?.revision ?? -1);
      const applyingRevision = this.pendingRemoteChunkApply?.key === job.key
        ? this.pendingRemoteChunkApply.revision
        : -1;
      const snapshotIsCurrent = (this.remoteChunkRevisions.get(job.key) ?? -1) === snapshot.revision
        && queuedRevision <= snapshot.revision
        && applyingRevision <= snapshot.revision;
      const replacingChunk = job.replacingChunk ?? null;
      const currentChunk = this.chunks.get(job.key) ?? null;
      const replacementIsCurrent = replacingChunk
        ? currentChunk === replacingChunk && currentChunk.dataVersion === job.dataVersion
        : currentChunk === null;
      if (
        !snapshotIsCurrent
        || !this.activeChunkKeys.has(job.key)
        || !replacementIsCurrent
        || !result.blocks
        || !result.terrainColors
        || !result.terrainMaterials
        || !result.mesh
      ) {
        if (snapshotIsCurrent) this.requeueTerrainSnapshot(snapshot);
        this.recycleCompletedWorkerChunk(job, result);
        return false;
      }

      const chunk = replacingChunk
        ?? job.recycledChunk
        ?? new Chunk(job.cx, job.cz, this, {
          blocks: result.blocks, colors: result.terrainColors, materials: result.terrainMaterials, compactChannels: result.compactChannels,
        });
      if (!replacingChunk) chunk.reuseAt(job.cx, job.cz, this);
      this.prepareProceduralMicroWorkerResult(job, result);
      chunk.installGeneratedData(
        result.blocks,
        result.terrainColors,
        result.terrainMaterials,
        result.mesh.occupiedMinY,
        result.mesh.occupiedMaxY - 1,
        result.hasUserEdits === true,
        result.terrainDetails ?? new Uint32Array(0), result.terrainDetailBricks,
      );
      if (!replacingChunk) this.chunks.set(job.key, chunk);
      this.publishChunkMesh(chunk, result.mesh, chunk.dataVersion);
      this.commitCrossLayerPublication(job.key);
      chunk.isDirty = false;
      this.dirtyChunks.delete(chunk);
      this.interactiveDirtyChunks.delete(chunk);
      return true;
    }

    const blockedByRemoteSnapshot = this.pendingRemoteChunkUpdates.has(job.key)
      || this.pendingRemoteChunkApply?.key === job.key
      || this.pendingTerrainSnapshots.has(job.key);
    if (
      !this.streamCandidateKeys.has(job.key)
      || this.chunks.has(job.key)
      || blockedByRemoteSnapshot
      || !result.blocks
      || !result.terrainColors
      || !result.terrainMaterials
      || !result.mesh
    ) {
      if (blockedByRemoteSnapshot && this.activeChunkKeys.has(job.key) && !this.chunks.has(job.key)) {
        this.pendingStreamChunks.unshift({ cx: job.cx, cz: job.cz, distanceSq: 0 });
      }
      this.recycleCompletedWorkerChunk(job, result);
      return false;
    }

    const chunk = job.recycledChunk ?? new Chunk(job.cx, job.cz, this, {
      blocks: result.blocks, colors: result.terrainColors, materials: result.terrainMaterials, compactChannels: result.compactChannels,
    });
    chunk.reuseAt(job.cx, job.cz, this);
    chunk.installGeneratedData(
      result.blocks,
      result.terrainColors,
      result.terrainMaterials,
      result.mesh.occupiedMinY,
      result.mesh.occupiedMaxY - 1,
      result.hasUserEdits === true,
      result.terrainDetails ?? new Uint32Array(0), result.terrainDetailBricks,
    );
    this.chunks.set(job.key, chunk);
    const active = this.activeChunkKeys.has(job.key);
    if (active) this.rebuildMicroChunk(chunk);
    this.publishChunkMesh(chunk, result.mesh, chunk.dataVersion);
    chunk.isDirty = false;
    this.nearStreamStats.generated++;
    if (!active) {
      this.nearStreamStats.prefetched++;
      this.pendingChunkEvictions.set(job.key, chunk);
    }
    this.commitCrossLayerPublication(job.key);
    return true;
  }

  private recycleCompletedWorkerChunk(job: TerrainWorkerJob, result: TerrainWorkerSuccess) {
    const chunk = job.recycledChunk;
    if (!chunk || !result.blocks || !result.terrainColors || !result.terrainMaterials) return;
    chunk.blocks = result.blocks;
    chunk.colors = result.terrainColors;
    chunk.materials = result.terrainMaterials;
    chunk.terrainDetails = result.terrainDetails ?? new Uint32Array(0);
    chunk.terrainDetailBricks = result.terrainDetailBricks;
    if (this.recycledProceduralChunks.length < MAX_RECYCLED_PROCEDURAL_CHUNKS) {
      this.recycledProceduralChunks.push(chunk);
    }
  }

  private dispatchTerrainWorkerJob() {
    let dispatched = false;
    const workers = [this.terrainWorker, ...this.extraTerrainWorkers.map(slot => slot.worker)].slice(0, this.terrainWorkerLimit);
    for (const worker of workers) {
      if (!worker || this.getTerrainWorkerJob(worker)) continue;
      if (this.completedTerrainWorkerJobs.length + this.inFlightTerrainJobs.length >= MAX_COMPLETED_TERRAIN_JOBS) break;
      dispatched = this.dispatchTerrainWorkerSlot(worker) || dispatched;
    }
    return dispatched;
  }

  private dispatchTerrainWorkerSlot(worker: Worker) {
    const awaitingPublication = new Set([
      ...this.completedTerrainWorkerJobs.map(({ job }) => job.key), ...this.inFlightTerrainJobs.map(job => job.key),
    ]);

    // A distant snapshot backlog must not postpone a direct edit. A same-chunk
    // authoritative replacement still takes precedence over its local remesh.
    let remeshChunk: Chunk | null = null;
    for (const chunk of this.interactiveDirtyChunks) {
      const key = World.getChunkKey(chunk.cx, chunk.cz);
      if (awaitingPublication.has(key)) continue;
      if (!this.activeChunkKeys.has(key) || !this.dirtyChunks.has(chunk)) {
        this.interactiveDirtyChunks.delete(chunk);
        continue;
      }
      const replacing = this.pendingTerrainSnapshots.has(key)
        || this.pendingRemoteChunkUpdates.has(key)
        || this.pendingRemoteChunkApply?.key === key;
      if (replacing) continue;
      remeshChunk = chunk;
      break;
    }
    if (remeshChunk) return this.dispatchChunkRemesh(worker, remeshChunk);

    // Authoritative snapshots replace a published chunk only after their full
    // generated data and mesh are ready. Until then, the previous collision
    // arrays and detailed mesh remain live.
    for (const [key, snapshot] of this.pendingTerrainSnapshots) {
      if (awaitingPublication.has(key)) continue;
      if (!this.activeChunkKeys.has(key)) continue;
      if (this.pendingRemoteChunkApply?.key === key) continue;
      const queuedRevision = Number(this.pendingRemoteChunkUpdates.get(key)?.revision ?? -1);
      if (queuedRevision > snapshot.revision) continue;

      const replacingChunk = this.chunks.get(key) ?? null;
      const recycledChunk = replacingChunk
        ? null
        : (this.recycledProceduralChunks.pop() ?? null);
      const job: TerrainWorkerJob = {
        requestId: this.nextTerrainWorkerRequestId++,
        type: 'generate',
        key,
        cx: snapshot.cx,
        cz: snapshot.cz,
        dataVersion: replacingChunk?.dataVersion,
        recycledChunk,
        replacingChunk,
        snapshot,
      };
      const request: GenerateRequest = {
        type: 'generate',
        requestId: job.requestId,
        seed: this.terrainSeed,
        terrainGeneratorVersion: this.terrainGeneratorVersion,
        cx: job.cx,
        cz: job.cz,
        standardEdits: snapshot.standardEdits,
      };
      this.pendingTerrainSnapshots.delete(key);
      this.setTerrainWorkerJob(worker, job);
      this.postGeneration(worker, request, recycledChunk);
      return true;
    }

    for (const chunk of this.dirtyChunks) {
      const key = World.getChunkKey(chunk.cx, chunk.cz);
      if (awaitingPublication.has(key)) continue;
      if (!this.activeChunkKeys.has(key)
        || this.pendingTerrainSnapshots.has(key)
        || this.pendingRemoteChunkUpdates.has(key)
        || this.pendingRemoteChunkApply?.key === key) continue;
      return this.dispatchChunkRemesh(worker, chunk);
    }

    let index = 0;
    while (index < this.pendingStreamChunks.length) {
      const next = this.pendingStreamChunks[index];
      const key = World.getChunkKey(next.cx, next.cz);
      if (awaitingPublication.has(key) || !this.streamCandidateKeys.has(key) || this.chunks.has(key)) {
        this.pendingStreamChunks.splice(index, 1);
        continue;
      }
      if (this.pendingRemoteChunkUpdates.has(key) || this.pendingRemoteChunkApply?.key === key
        || this.pendingTerrainSnapshots.has(key)) {
        // Preserve visible-first ordering while an authoritative update blocks
        // this job. Cache pressure can pause the speculative tail indefinitely.
        index++;
        continue;
      }

      if (!this.activeChunkKeys.has(key)) {
        if (!this.nearCacheEnabled || (worker !== this.terrainWorker && !this.parallelTerrainPrefetch)) return false;
        let reserved = 1;
        for (const pendingKey of awaitingPublication) if (!this.activeChunkKeys.has(pendingKey)) reserved++;
        if (this.nearCachedChunks.size + reserved > MAX_CACHED_NEAR_CHUNKS
          || this.nearCacheBytes + reserved * this.estimatedNearChunkBytes > this.nearCacheLimitBytes) {
          this.evictTrailingCacheForPrefetch(reserved);
          if (this.nearCachedChunks.size + reserved > MAX_CACHED_NEAR_CHUNKS
            || this.nearCacheBytes + reserved * this.estimatedNearChunkBytes > this.nearCacheLimitBytes) return false;
        }
      }
      this.pendingStreamChunks.splice(index, 1);
      const standardEdits = [...(this.editPersistence?.getStandardEditsForChunk(next.cx, next.cz)
        ?? [])].map(edit => packStandardEdit(
        edit.x,
        edit.y,
        edit.z,
        edit.block,
        edit.color,
        edit.material,
      ));
      const recycledChunk = this.recycledProceduralChunks.pop() ?? null;
      const job: TerrainWorkerJob = {
        requestId: this.nextTerrainWorkerRequestId++,
        type: 'generate',
        key,
        cx: next.cx,
        cz: next.cz,
        recycledChunk,
      };
      const request: GenerateRequest = {
        type: 'generate',
        requestId: job.requestId,
        seed: this.terrainSeed,
        terrainGeneratorVersion: this.terrainGeneratorVersion,
        cx: job.cx,
        cz: job.cz,
        standardEdits,
      };
      this.setTerrainWorkerJob(worker, job);
      this.postGeneration(worker, request, recycledChunk);
      return true;
    }
    return false;
  }

  private postGeneration(worker: Worker, request: GenerateRequest, recycled: Chunk | null) {
    request.compactChannels = true;
    const transfer: ArrayBuffer[] = [];
    const mesh = this.retiredMeshBuffers.pop();
    if (mesh) {
      this.retiredMeshBytes -= mesh.byteLength;
      request.meshBuffer = mesh;
      transfer.push(mesh);
    }
    const blocks = recycled?.retiredBlockBuffer;
    if (recycled && blocks) {
      request.blocksBuffer = blocks;
      transfer.push(request.blocksBuffer);
      // Return the actual color storage without expanding short channels
      // on the main thread. A one-byte default material prefix stays local.
      const colors = recycled.retiredColorBuffer;
      if (colors && colors !== request.blocksBuffer) {
        request.colorsBuffer = colors;
        transfer.push(colors);
      }
      if (recycled.hasDenseChannels && recycled.materials.buffer instanceof ArrayBuffer
        && recycled.materials.byteLength === recycled.materials.buffer.byteLength
        && recycled.materials.buffer !== request.blocksBuffer) {
        request.materialsBuffer = recycled.materials.buffer;
        transfer.push(request.materialsBuffer);
      }
    }
    worker.postMessage(request, transfer);
  }

  private dispatchChunkRemesh(worker: Worker, remeshChunk: Chunk) {
    const key = World.getChunkKey(remeshChunk.cx, remeshChunk.cz);
    const occupied = remeshChunk.getOccupiedYRange();
    const blocks = remeshChunk.copyBlocks();
    const colors = remeshChunk.copyColors();
    const materials = remeshChunk.copyMaterials();
    const job: TerrainWorkerJob = {
      requestId: this.nextTerrainWorkerRequestId++,
      type: 'remesh',
      key,
      cx: remeshChunk.cx,
      cz: remeshChunk.cz,
      dataVersion: remeshChunk.dataVersion,
      remeshChunk,
    };
    this.setTerrainWorkerJob(worker, job);
    worker.postMessage({
      type: 'remesh',
      requestId: job.requestId,
      seed: this.terrainSeed,
      terrainGeneratorVersion: this.terrainGeneratorVersion,
      cx: job.cx,
      cz: job.cz,
      dataVersion: remeshChunk.dataVersion,
      minOccupiedY: occupied?.min ?? 0,
      maxOccupiedY: occupied?.max ?? -1,
      blocksBuffer: blocks.buffer,
      colorsBuffer: colors.buffer,
      materialsBuffer: materials.buffer,
    } satisfies TerrainWorkerRequest, [blocks.buffer, colors.buffer, materials.buffer]);
    return true;
  }

  private preparePublishedMicroMeshes() {
    // A merged batch keeps its input partitions for edits and collision.
    // Only the attached draws need material variants. Culling also hooks
    // any partition that later becomes a standalone draw.
    for (const mesh of this.microVoxels.takeRecentlyRebuiltMeshes()) {
      if (mesh.parent) this.distantSurface.handoff.hook(mesh);
    }
  }

  /**
   * Service player-authored terrain before the next draw. Background chunk
   * generation remains idle-budgeted, but an edit can publish a finished job
   * and launch its high-priority remesh even while movement keeps the browser
   * too busy to grant requestIdleCallback time.
   */
  processInteractiveTerrainWork() {
    this.terrainDecorationMeshes.sync(this.activeChunkKeys);
    // The layer's dirty queue is the single source of truth. Priority markers
    // only reorder work; losing or invalidating one can never make a dirty
    // partition ineligible for these guaranteed foreground slices.
    const microUpdated = this.microVoxels.updateMesh(
      MAX_MICRO_MESH_CHUNKS_PER_FRAME,
      this.activeChunkKeys,
      this.microMeshBuildBlockedChunks,
      INTERACTIVE_MICRO_WORK_BUDGET_MS,
      this.crossLayerPublicationChunks,
    );
    this.preparePublishedMicroMeshes();

    // Drain completed generation on render frames too. Waiting for an idle
    // timeout here previously added up to 50 ms to every single chunk.
    if (!this.terrainWorker) return microUpdated;
    const published = this.publishCompletedTerrainWorkerJob();
    const dispatched = this.dispatchTerrainWorkerJob();
    return microUpdated || published || dispatched;
  }

  private commitCrossLayerPublication(key: string) {
    if (!this.crossLayerPublicationChunks.has(key)) return;
    this.microVoxels.publishDeferredForStandardChunk(key, (mesh: THREE.Object3D) => { this.distantSurface.handoff.hook(mesh); hookSceneMaterials(mesh); });
    this.crossLayerPublicationChunks.delete(key);
    this.crossLayerPublishedStandardCells.delete(key);
  }

  private abortCrossLayerPublication(key: string) {
    if (!this.crossLayerPublicationChunks.delete(key)) return;
    this.microVoxels.abortDeferredForStandardChunk(key);
    if (!this.suspendedCrossLayerPublicationChunks.has(key)) {
      this.crossLayerPublishedStandardCells.delete(key);
    }
  }

  private suspendCrossLayerPublication(key: string) {
    if (!this.crossLayerPublicationChunks.has(key)) return;
    this.suspendedCrossLayerPublicationChunks.add(key);
    this.abortCrossLayerPublication(key);
  }

  /**
   * Prefer idle time after rendering, with bounded progress under sustained
   * render load. A missing detailed chunk must never remain far LOD forever.
   */
  scheduleStreamingWork() {
    if (this.streamWorkScheduled || !this.lastStreamCenterKey) return;
    this.streamWorkScheduled = true;
    const run = (budgetMs: number) => {
      this.streamWorkScheduled = false;
      if (!this.lastStreamCenterKey) return;
      const [centerCx, centerCz] = this.lastStreamCenterKey.split(',').map(Number);
      this.updateChunksAround(
        centerCx * CHUNK_SIZE_X + CHUNK_SIZE_X * 0.5,
        centerCz * CHUNK_SIZE_Z + CHUNK_SIZE_Z * 0.5,
        true,
        budgetMs,
        this.requireOffThreadTerrainStreaming,
      );
    };
    const requestIdle = globalThis.requestIdleCallback;
    if (typeof requestIdle === 'function') {
      // Timeout callbacks normally have no idle budget. Some browsers also
      // exhaust a normal callback's budget before dispatch. Both must still
      // publish completed chunks and launch the next nearest worker job.
      // If idle time never comes, cached detail would otherwise get only
      // one slice every three or four frames at 60 Hz. Resume the ordinary timeout
      // when the queue drains or the browser supplies a real idle slice.
      const timeout = this.lastTerrainSliceTimedOut && this.pendingProceduralMicroChunks.size
        ? CACHED_DETAIL_RETRY_MS : STREAM_MAX_WAIT_MS;
      requestIdle(deadline => {
        this.lastTerrainSliceTimedOut = deadline?.didTimeout === true;
        run(idleStreamingBudgetMs(deadline));
      }, { timeout });
      return;
    }
    // Older browsers still run the work after the submitted render, using a
    // tighter cap so the timer cannot monopolize the next animation frame.
    globalThis.setTimeout(() => run(1), 0);
  }

  /** Pin a local lesson's detailed terrain to its spawn and omit all far terrain. */
  setFixedTerrainWindow(x: number, z: number, radius: number) {
    this.fixedTerrainCenter = null;
    this.setRenderDistance(radius, radius);
    this.fixedTerrainCenter = {
      cx: Math.floor(wrapX(x) / CHUNK_SIZE_X),
      cz: Math.floor(wrapZ(z) / CHUNK_SIZE_Z),
    };
    this.distantSurface.setEnabled(false);
  }

  setRenderDistance(distance: number, radiusZ?: number) {
    if (this.fixedTerrainCenter) return;
    this.renderDistance = Math.max(3, Math.min(MAX_RENDER_DISTANCE, Math.round(Number(distance)) || DEFAULT_RENDER_DISTANCE));
    this.renderDistanceZOverride = radiusZ === undefined ? null
      : Math.max(1, Math.min(this.renderDistance, Math.round(radiusZ) || 1));
    this.lastStreamCenterKey = null;
  }

  getDistantSurfaceSettings(): DistantSurfaceSettings {
    return this.distantSurface.getSettings();
  }

  setDistantSurfaceSettings(settings: Partial<DistantSurfaceSettings>): DistantSurfaceSettings {
    return this.distantSurface.setSettings(settings);
  }

  setDistantSurfaceEnabled(enabled: boolean): boolean {
    return this.distantSurface.setEnabled(enabled && !this.fixedTerrainCenter);
  }

  installSurfaceZone(zone: SurfaceZoneSnapshot) {
    if (this.fixedTerrainCenter) return;
    this.distantSurface.installZone(zone);
  }

  finalizeSurfaceConnections(waitForIdle = true) {
    return this.distantSurface.finalizeConnections(waitForIdle);
  }

  removeSurfaceZone(zoneX: number, zoneZ: number) {
    this.distantSurface.removeZone(zoneX, zoneZ);
  }

  private readonly distantChunkVersions = new WeakMap<Chunk, string>();
  private readonly distantChunkRevisions = new Map<string, number>();

  private captureDistantChunk(chunk: Chunk) {
    if (this.fixedTerrainCenter) return;
    const microRevision = this.microVoxels.getChunkRevision(chunk.cx, chunk.cz);
    const getMicroEditsForChunk = this.editPersistence?.getMicroEditsForChunk;
    const hasAuthoredMicro = typeof getMicroEditsForChunk === 'function'
      ? !getMicroEditsForChunk.call(this.editPersistence, chunk.cx, chunk.cz).next().done
      : microRevision > 0;
    if (!chunk.hasUserEdits && !hasAuthoredMicro) return;
    const pending = !this.editPersistence || this.editPersistence.hasPendingEditsForChunk(chunk.cx, chunk.cz);
    const key = World.getChunkKey(chunk.cx, chunk.cz);
    const revision = pending ? Infinity : Math.max(this.remoteChunkRevisions.get(key) ?? 0,
      this.distantChunkRevisions.get(key) ?? 0);
    const version = `${chunk.dataVersion}:${microRevision}:${revision}`;
    if (this.distantChunkVersions.get(chunk) === version) return;
    this.distantSurface.authoredChunks.install(captureDistantChunk(chunk, this.microVoxels, revision), true);
    this.distantChunkVersions.set(chunk, version);
  }

  disposeChunkMesh(chunk: Chunk | null | undefined) {
    if (!chunk?.mesh) return;
    this.releaseNearCacheKey(World.getChunkKey(chunk.cx, chunk.cz));
    this.captureDistantChunk(chunk);
    this.distantSurface.setDetailChunkReady(chunk.cx, chunk.cz, false, true);
    this.disposeDetachedChunkMesh(chunk.mesh);
    chunk.mesh = null;
  }

  private evictChunk(key: string, chunk: Chunk) {
    this.pendingChunkEvictions.delete(key);
    this.releaseNearCacheKey(key);
    this.nearStreamStats.evicted++;
    if (chunk.mesh) this.disposeChunkMesh(chunk);
    this.unloadProceduralMicroChunk(chunk);
    this.dirtyChunks.delete(chunk);
    this.interactiveDirtyChunks.delete(chunk);
    if (!chunk.hasUserEdits) {
      this.chunks.delete(key);
      if (this.recycledProceduralChunks.length < MAX_RECYCLED_PROCEDURAL_CHUNKS) {
        this.recycledProceduralChunks.push(chunk);
      }
    }
  }

  /** Reclaim cached chunks behind the player so forward flight prefetch is not starved. */
  private evictTrailingCacheForPrefetch(reserved: number) {
    for (const cachedKey of [...this.nearCachedChunks.keys()]) {
      if (this.nearCachedChunks.size + reserved <= MAX_CACHED_NEAR_CHUNKS
        && this.nearCacheBytes + reserved * this.estimatedNearChunkBytes <= this.nearCacheLimitBytes) break;
      if (this.streamCandidateKeys.has(cachedKey)) continue;
      const chunk = this.chunks.get(cachedKey);
      if (!chunk) { this.releaseNearCacheKey(cachedKey); continue; }
      if (this.distantSurface.retainsDetailChunk(chunk.cx, chunk.cz)) continue;
      this.evictChunk(cachedKey, chunk);
    }
  }

  private processPendingChunkEvictions(frameWorkStartedAt: number, workBudgetMs: number) {
    if (!this.pendingChunkEvictions.size) return;
    let processed = 0;
    const [cx, cz] = (this.lastStreamCenterKey || '0,0').split(',').map(Number);
    // The reversal strip stays resident for many frames. Do not allocate
    // an entry tuple for every cached chunk on every idle slice.
    for (const key of this.pendingChunkEvictions.keys()) {
      if (processed >= MAX_CHUNK_EVICTIONS_PER_FRAME) break;
      if (performance.now() - frameWorkStartedAt >= workBudgetMs) break;
      const chunk = this.pendingChunkEvictions.get(key)!;
      if (this.distantSurface.retainsDetailChunk(chunk.cx, chunk.cz)) continue;
      if (this.activeChunkKeys.has(key)) { this.pendingChunkEvictions.delete(key); this.releaseNearCacheKey(key); continue; }
      // Keep a one-chunk margin for reversals, plus the forward flight strip.
      const inForwardStrip = this.streamCandidateKeys.has(key);
      const nearby = inForwardStrip
        || (Math.abs(World._wrappedDelta(cx, chunk.cx, TORUS_SIZE_X / CHUNK_SIZE_X)) <= this.renderDistance + 1
          && Math.abs(World._wrappedDelta(cz, chunk.cz, TORUS_SIZE_Z / CHUNK_SIZE_Z)) <= this.renderDistanceZ + 1);
      const bytes = Number(chunk.mesh?.userData.terrainResidentBytes ?? Infinity);
      const cacheable = this.nearCacheEnabled && nearby && !this.fixedTerrainCenter && chunk.mesh
        && !chunk.isDirty && !chunk.hasUserEdits && !this.pendingRemoteChunkUpdates.has(key)
        && !this.pendingTerrainSnapshots.has(key) && this.pendingRemoteChunkApply?.key !== key
        && !this.suspendedCrossLayerPublicationChunks.has(key);
      const byteCap = inForwardStrip || !this.pendingStreamChunks.length
        ? this.nearCacheLimitBytes
        : this.nearCacheLimitBytes * 0.75;
      if (cacheable && ((this.nearCachedChunks.has(key) && this.nearCacheBytes <= byteCap)
        || (this.nearCachedChunks.size < MAX_CACHED_NEAR_CHUNKS && this.nearCacheBytes + bytes <= byteCap))) {
        chunk.mesh!.visible = false;
        if (!this.nearCachedChunks.has(key)) {
          this.nearCachedChunks.set(key, bytes); this.nearCacheBytes += bytes;
          this.unloadProceduralMicroChunk(chunk);
        }
        continue;
      }
      this.evictChunk(key, chunk);
      processed++;
    }
  }

  /**
   * Fast 3D DDA Voxel Raycaster
   */
  raycast(origin: THREE.Vector3, direction: THREE.Vector3, maxDistance = 10) {
    const startX = origin.x;
    const startY = origin.y;
    const startZ = origin.z;

    const dirX = direction.x;
    const dirY = direction.y;
    const dirZ = direction.z;

    let x = Math.floor(startX);
    let y = Math.floor(startY);
    let z = Math.floor(startZ);

    const stepX = Math.sign(dirX);
    const stepY = Math.sign(dirY);
    const stepZ = Math.sign(dirZ);

    const tDeltaX = stepX !== 0 ? Math.abs(1 / dirX) : Infinity;
    const tDeltaY = stepY !== 0 ? Math.abs(1 / dirY) : Infinity;
    const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dirZ) : Infinity;

    let tMaxX = stepX === 0 ? Infinity : stepX > 0
      ? (Math.floor(startX) + 1 - startX) * tDeltaX
      : (startX - Math.floor(startX)) * tDeltaX;
    let tMaxY = stepY === 0 ? Infinity : stepY > 0
      ? (Math.floor(startY) + 1 - startY) * tDeltaY
      : (startY - Math.floor(startY)) * tDeltaY;
    let tMaxZ = stepZ === 0 ? Infinity : stepZ > 0
      ? (Math.floor(startZ) + 1 - startZ) * tDeltaZ
      : (startZ - Math.floor(startZ)) * tDeltaZ;

    let normal = { x: 0, y: 0, z: 0 };
    let distance = 0;

    while (distance <= maxDistance) {
      const block = this.getBlock(x, y, z);
      if (block !== BlockTypes.AIR) {
        return {
          hit: true as const,
          kind: 'standard',
          hitPos: { x, y, z },
          placePos: { x: x + normal.x, y: y + normal.y, z: z + normal.z },
          normal,
          block,
          color: this.getBlockColor(x, y, z),
          size: 1,
          distance
        };
      }

      if (tMaxX < tMaxY) {
        if (tMaxX < tMaxZ) {
          distance = tMaxX;
          tMaxX += tDeltaX;
          x = wrapX(x + stepX);
          normal = { x: -stepX, y: 0, z: 0 };
        } else {
          distance = tMaxZ;
          tMaxZ += tDeltaZ;
          z = wrapZ(z + stepZ);
          normal = { x: 0, y: 0, z: -stepZ };
        }
      } else {
        if (tMaxY < tMaxZ) {
          distance = tMaxY;
          tMaxY += tDeltaY;
          y += stepY;
          normal = { x: 0, y: -stepY, z: 0 };
        } else {
          distance = tMaxZ;
          tMaxZ += tDeltaZ;
          z = wrapZ(z + stepZ);
          normal = { x: 0, y: 0, z: -stepZ };
        }
      }
    }

    return { hit: false as const };
  }

  /**
   * Super Glue: BFS Connected Component Flood Fill
   * Returns array of {x, y, z, blockType}
   */
  getConnectedBlocks(startX: number, startY: number, startZ: number, maxBlocks = 512) {
    const originBlock = this.getBlock(startX, startY, startZ);
    if (!originBlock || originBlock === BlockTypes.AIR) return [];

    const queue = [{ x: startX, y: startY, z: startZ }];
    const visited = new Set();
    const result = [];
    const originKey = `${wrapX(startX)},${startY},${wrapZ(startZ)}`;
    visited.add(originKey);

    const neighbors = [
      { x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 },
      { x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 },
      { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 }
    ];

    while (queue.length > 0 && result.length < maxBlocks) {
      const current = queue.shift()!;
      const b = this.getBlock(current.x, current.y, current.z);

      if (b !== BlockTypes.AIR) {
        result.push({
          x: wrapX(current.x),
          y: current.y,
          z: wrapZ(current.z),
          block: b,
          color: this.getBlockColor(current.x, current.y, current.z),
          materialId: this.getBlockMaterial(current.x, current.y, current.z),
        });

        for (const n of neighbors) {
          const nx = current.x + n.x;
          const ny = current.y + n.y;
          const nz = current.z + n.z;
          const key = `${wrapX(nx)},${ny},${wrapZ(nz)}`;

          if (!visited.has(key)) {
            visited.add(key);
            const nb = this.getBlock(nx, ny, nz);
            if (nb !== BlockTypes.AIR) {
              queue.push({ x: nx, y: ny, z: nz });
            }
          }
        }
      }
    }

    return result;
  }

  /**
   * Extract region bounding box for contraption assembly
   */
  extractRegion(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number) {
    const blocks = [];
    const affectedChunks: Set<Chunk> = new Set();

    for (let x = minX; x <= maxX; x++) {
      for (let y = minY; y <= maxY; y++) {
        for (let z = minZ; z <= maxZ; z++) {
          const block = this.getBlock(x, y, z);
          if (block !== BlockTypes.AIR) {
            blocks.push({
              worldX: x,
              worldY: y,
              worldZ: z,
              block,
              color: this.getBlockColor(x, y, z),
              materialId: this.getBlockMaterial(x, y, z),
            });
            // Clear block from world
            this.setBlock(x, y, z, BlockTypes.AIR, false);
            const { cx, cz } = this.worldToChunkCoords(x, z);
            const chunk = this.getChunk(cx, cz);
            if (chunk) affectedChunks.add(chunk);
          }
        }
      }
    }

    // Mark affected chunks dirty to update meshes
    for (const chunk of affectedChunks) {
      chunk.isDirty = true;
      this.dirtyChunks.add(chunk);
    }

    return blocks;
  }

  extractMicroRegion(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number) {
    const extracted = this.microVoxels.extractRegion(minX, minY, minZ, maxX, maxY, maxZ);
    if (extracted.length > 0) {
      this.persistExtractedMicroCells(extracted);
      this.terrainVersion++;
    }
    return extracted;
  }

  /**
   * Remove and return microcells inside an inclusive integer micro-index box.
   * Unlike extractMicroRegion the bounds are 0.125 m grid coordinates, so a
   * single cell is addressed by equal min/max values without float artifacts.
   */
  extractMicroCellRegion(minMx: number, minMy: number, minMz: number, maxMx: number, maxMy: number, maxMz: number) {
    const extracted = this.microVoxels.extractCellsInBox(minMx, minMy, minMz, maxMx, maxMy, maxMz);
    if (extracted.length > 0) {
      this.persistExtractedMicroCells(extracted);
      this.terrainVersion++;
    }
    return extracted;
  }

  private persistExtractedMicroCells(
    extracted: Array<{ mx: number; my: number; mz: number }>,
  ) {
    const materializedParents = new Map<string, [number, number, number]>();
    for (const cell of extracted) {
      this.microVoxels.prioritizeMeshAt(cell.mx, cell.mz, cell.my);
      if (!this.isProceduralMicroCell(cell.mx, cell.my, cell.mz)) continue;
      const wx = Math.floor(cell.mx / MICRO_DIVISIONS);
      const wy = Math.floor(cell.my / MICRO_DIVISIONS);
      const wz = Math.floor(cell.mz / MICRO_DIVISIONS);
      materializedParents.set(this.proceduralParentKey(wx, wy, wz), [wx, wy, wz]);
    }
    for (const [wx, wy, wz] of materializedParents.values()) {
      this.persistProceduralMicroParent(wx, wy, wz);
    }
    for (const cell of extracted) {
      const parentKey = this.proceduralParentKey(
        Math.floor(cell.mx / MICRO_DIVISIONS),
        Math.floor(cell.my / MICRO_DIVISIONS),
        Math.floor(cell.mz / MICRO_DIVISIONS),
      );
      if (materializedParents.has(parentKey)) continue;
      this.editPersistence?.removeMicro(cell.mx, cell.my, cell.mz);
      this.trackPendingRemoteMicroOverride({
        type: 'delete',
        mx: cell.mx,
        my: cell.my,
        mz: cell.mz,
      });
    }
  }

  /** Capture a revision-checked conversion without creating an outbox entry. */
  captureRemoteAssembly(apply: () => void) {
    if (!this.editPersistence) throw new Error('Terrain sync is unavailable.');
    const edits = this.editPersistence.captureConversion(apply);
    return this.editPersistence.assemblyTerrain(edits, key => {
      if (this.pendingRemoteChunkUpdates.has(key) || this.pendingRemoteChunkApply?.key === key
          || this.pendingTerrainSnapshots.has(key)) throw new Error('Terrain is updating. Try again shortly.');
      return this.remoteChunkRevisions.get(key) ?? 0;
    });
  }

  flushPersistedEdits() {
    return this.editPersistence?.flush() ?? false;
  }

  private acknowledgeLocalTerrainBatch(mutations: TerrainMutation[], result: unknown) {
    const chunks = (result as { chunks?: unknown })?.chunks;
    if (!Array.isArray(chunks) || this.editPersistence?.getSyncStatus().blockedCode) return;
    const touched = new Set(mutations.map(mutation => {
      const micro = mutation.kind === 'set_micro' || mutation.kind === 'remove_micro';
      const x = micro ? mutation.mx / MICRO_DIVISIONS : mutation.x;
      const z = micro ? mutation.mz / MICRO_DIVISIONS : mutation.z;
      const { cx, cz } = this.worldToChunkCoords(x, z);
      return World.getChunkKey(cx, cz);
    }));
    for (const value of chunks) {
      const cx = Number(value?.chunk_x);
      const cz = Number(value?.chunk_z);
      const revision = Number(value?.revision);
      if (![cx, cz, revision].every(Number.isSafeInteger) || revision < 1) continue;
      const key = World.getChunkKey(cx, cz);
      if (!touched.has(key)) continue;
      this.distantChunkRevisions.set(key, Math.max(this.distantChunkRevisions.get(key) ?? 0, revision));
      setTimeout(() => {
        if (!this.editPersistence?.hasPendingEditsForChunk(cx, cz)) {
          this.distantSurface.authoredChunks.acknowledge(cx, cz, Math.max(revision,
            this.remoteChunkRevisions.get(key) ?? 0, this.distantChunkRevisions.get(key) ?? 0));
        }
      }, 0);
      if (!this.chunks.get(key)?.mesh) continue;
      const previous = this.remoteChunkRevisions.get(key);
      // A consecutive per-chunk revision proves no other writer changed this
      // chunk between the installed baseline and our accepted edit. A gap must
      // fetch/apply the authoritative snapshot, even if our local edit is newer.
      if (previous === undefined || revision !== previous + 1) continue;
      if (this.pendingRemoteChunkApply?.key === key
        || this.pendingTerrainSnapshots.has(key)
        || this.inFlightTerrainJobs.some(job => job.key === key && job.snapshot)
        || this.completedTerrainWorkerJobs.some(({ job }) => job.key === key && job.snapshot)
        || this.suspendedCrossLayerPublicationChunks.has(key)) continue;
      this.remoteChunkRevisions.set(key, revision);
      if (Number(this.pendingRemoteChunkUpdates.get(key)?.revision ?? Infinity) <= revision) {
        this.pendingRemoteChunkUpdates.delete(key);
      }
      // Deliberately do not advance the global heartbeat/event cursor: another
      // chunk can contain intervening edits that this ACK says nothing about.
    }
  }

  /**
   * Coalesce network/AOI updates and apply a small bounded batch per animation
   * frame. A direct synchronous entry point remains for tests and explicit
   * callers that need immediate visibility.
   */
  queueRemoteChunkUpdates(updates: TerrainEditChunk[]) {
    if (!Array.isArray(updates) || updates.length === 0) return;
    for (const update of updates) {
      const cx = wrapChunkX(update.chunk_x);
      const cz = wrapChunkZ(update.chunk_z);
      const key = World.getChunkKey(cx, cz);
      const revision = Number.isFinite(Number(update.revision)) ? Number(update.revision) : 0;
      if ((this.remoteChunkRevisions.get(key) ?? -1) >= revision) continue;
      if (this.pendingRemoteChunkApply?.key === key
        && this.pendingRemoteChunkApply.revision >= revision) continue;
      const previous = this.pendingRemoteChunkUpdates.get(key);
      if (previous && Number(previous.revision) >= revision) continue;
      this.pendingRemoteChunkUpdates.set(key, {
        chunk_x: cx,
        chunk_z: cz,
        revision,
        standard: Array.isArray(update.standard) ? update.standard : [],
        micro: Array.isArray(update.micro) ? update.micro : [],
        decorations: Array.isArray(update.decorations) ? update.decorations : [],
      });
    }
  }

  private processPendingRemoteChunkUpdates(
    frameWorkStartedAt: number,
    workBudgetMs: number,
    offThreadStreaming: boolean,
  ) {
    const maxEdits = offThreadStreaming
      ? MAX_BACKGROUND_REMOTE_EDITS_PER_FRAME
      : MAX_REMOTE_EDITS_PER_FRAME;
    let completedChunks = 0;
    while (completedChunks < MAX_REMOTE_CHUNKS_PER_FRAME) {
      if (!this.pendingRemoteChunkApply) {
        const entries = this.pendingRemoteChunkUpdates.entries();
        let next = entries.next();
        while (!next.done && this.reservedChunks?.has(next.value[0])) next = entries.next();
        if (next.done) return;
        const [key, update] = next.value;
        this.pendingRemoteChunkUpdates.delete(key);
        if ((this.remoteChunkRevisions.get(key) ?? -1) >= Number(update.revision)) continue;
        this.pendingRemoteChunkApply = this.beginPendingRemoteChunkApply(update);
      }

      if (!this.advancePendingRemoteChunkApply(
        frameWorkStartedAt,
        workBudgetMs,
        maxEdits,
        offThreadStreaming,
      )) return;
      completedChunks++;
      if (performance.now() - frameWorkStartedAt >= workBudgetMs) return;
    }
  }

  private beginPendingRemoteChunkApply(update: TerrainEditChunk): PendingRemoteChunkApplyJob {
    const cx = wrapChunkX(update.chunk_x);
    const cz = wrapChunkZ(update.chunk_z);
    const key = World.getChunkKey(cx, cz);
    const revision = Number.isFinite(Number(update.revision)) ? Number(update.revision) : 0;
    const persistenceCursor = this.editPersistence
      ? this.editPersistence.beginRemoteChunkReplacement(update)
      : null;
    // Persistence replays the outbox over decorations when its cursor completes.
    if (!persistenceCursor) this.replaceTerrainDecorationsFromSnapshot(key, update.decorations);
    // Compare the canonical snapshot (including the pending local outbox)
    // before touching the rendered cells. Echoes of our own edits commonly
    // advance the server revision without changing any local geometry.
    const microClearCursor = persistenceCursor ? null : this.beginRemoteMicroReplacement(key, cx, cz);
    return {
      update,
      key,
      cx,
      cz,
      revision,
      phase: persistenceCursor ? 'persistence' : 'micro-clear',
      microClearCursor,
      previousChunk: this.chunks.get(key) ?? null,
      persistenceCursor,
      microIterator: null,
      standardIterator: null,
      rawMicroIndex: 0,
      rawStandardIndex: 0,
      chunk: null,
      chunkPrepared: false,
      standardComplete: false,
      workerStandardEdits: [],
      localStandardOverrides: [],
      localMicroOverrides: [],
    };
  }

  private beginRemoteMicroReplacement(key: string, cx: number, cz: number) {
    if (this.activeChunkKeys.has(key) && this.chunks.get(key)?.mesh) {
      this.crossLayerPublicationChunks.add(key);
    }
    this.proceduralMicroChunks.delete(key);
    this.proceduralMicroParentsByChunk.delete(key);
    this.microMeshBuildBlockedChunks.add(key);
    return this.microVoxels.beginClearChunk(cx, cz);
  }

  private canKeepRemoteChunkGeometry(job: PendingRemoteChunkApplyJob) {
    // Persistence can already contain a newer staged snapshot whose mesh has
    // not arrived. Only skip an echo when the live chunk is still the same
    // installed chunk, with no authoritative replacement waiting to publish.
    return Boolean(job.previousChunk?.mesh)
      && this.chunks.get(job.key) === job.previousChunk
      && !this.pendingTerrainSnapshots.has(job.key)
      && !this.inFlightTerrainJobs.some(pending => pending.key === job.key && pending.snapshot)
      && !this.completedTerrainWorkerJobs.some(({ job: pending }) => pending.key === job.key && pending.snapshot)
      && !this.suspendedCrossLayerPublicationChunks.has(job.key);
  }

  private advancePendingRemoteChunkApply(
    frameWorkStartedAt: number,
    workBudgetMs: number,
    maxEdits: number,
    offThreadStreaming: boolean,
  ): boolean {
    const job = this.pendingRemoteChunkApply;
    if (!job) return true;

    if (job.phase === 'persistence' && job.persistenceCursor) {
      const persistenceComplete = this.editPersistence!.continueRemoteChunkReplacement(
        job.persistenceCursor,
        maxEdits,
      );
      if (!persistenceComplete) return false;
      if (job.persistenceCursor.unchanged && this.canKeepRemoteChunkGeometry(job)) {
        this.remoteChunkRevisions.set(job.key, job.revision);
        this.pendingRemoteChunkApply = null;
        return true;
      }
      job.microIterator = this.editPersistence!.getMicroEditsForChunk(job.cx, job.cz);
      job.standardIterator = this.editPersistence!.getStandardEditsForChunk(job.cx, job.cz);
      job.microClearCursor = this.beginRemoteMicroReplacement(job.key, job.cx, job.cz);
      job.phase = 'micro-clear';
      if (performance.now() - frameWorkStartedAt >= workBudgetMs) return false;
    }

    if (job.phase === 'micro-clear') {
      if (!this.microVoxels.continueClearChunk(job.microClearCursor!, maxEdits)) return false;
      job.phase = 'micro';
      if (performance.now() - frameWorkStartedAt >= workBudgetMs) return false;
    }

    let processed = 0;
    if (job.phase === 'micro') {
      while (processed < maxEdits) {
        const next = this.nextPendingRemoteMicroEdit(job);
        if (next.done) {
          job.phase = 'standard';
          break;
        }
        const edit = next.value;
        this.microVoxels.set(edit.mx, edit.my, edit.mz, edit.color, edit.part, edit.material);
        processed++;
        if (
          processed % REMOTE_EDIT_TIME_CHECK_INTERVAL === 0
          && performance.now() - frameWorkStartedAt >= workBudgetMs
        ) return false;
      }
      if (job.phase === 'micro') return false;
    }

    if (!job.chunkPrepared) {
      job.chunk = this.chunks.get(job.key) ?? null;
      if (job.chunk && !offThreadStreaming) {
        // Startup/tests can explicitly request immediate visibility before the
        // animation loop exists. Runtime streaming never takes this branch.
        this.terrainGen.generateChunk(job.chunk, this.terrainDetailsEnabled);
      }
      job.chunkPrepared = true;
      processed = 0;
    }

    while (processed < maxEdits) {
      const next = this.nextPendingRemoteStandardEdit(job);
      if (next.done) {
        job.standardComplete = true;
        break;
      }
      const edit = next.value;
      job.workerStandardEdits.push([
        edit.x,
        edit.y,
        edit.z,
        edit.block,
        edit.color,
        edit.material,
      ]);
      if (!offThreadStreaming && job.chunk) {
        const lx = edit.x - job.cx * CHUNK_SIZE_X;
        const lz = edit.z - job.cz * CHUNK_SIZE_Z;
        job.chunk.setLocalBlock(lx, edit.y, lz, edit.block, edit.color, edit.material);
      }
      processed++;
      if (
        processed % REMOTE_EDIT_TIME_CHECK_INTERVAL === 0
        && performance.now() - frameWorkStartedAt >= workBudgetMs
      ) return false;
    }
    if (!job.standardComplete) return false;

    this.replayPendingRemoteMicroOverrides(job.localMicroOverrides);

    if (offThreadStreaming) {
      const snapshot: PendingTerrainSnapshot = {
        key: job.key,
        cx: job.cx,
        cz: job.cz,
        revision: job.revision,
        // Local writes can race any phase of a remote replacement. Append
        // them last so the worker preserves the user's newest intent.
        standardEdits: job.workerStandardEdits.concat(job.localStandardOverrides),
      };
      this.pendingTerrainSnapshots.set(job.key, snapshot);
      if (this.activeChunkKeys.has(job.key)) this.pendingChunkEvictions.delete(job.key);
    } else if (job.chunk) {
      if (job.chunk.terrainDetails.length > 0) {
        const microEdits = this.snapshotMicroEditsForChunk(job.cx, job.cz);
        this.rebuildMicroChunk(
          job.chunk,
          this.unpackStandardEdits(job.workerStandardEdits.concat(job.localStandardOverrides)),
          microEdits,
        );
      }
      job.chunk.hasUserEdits = true;
      if (this.activeChunkKeys.has(job.key)) {
        job.chunk.isDirty = true;
        this.dirtyChunks.add(job.chunk);
      } else {
        if (job.chunk.mesh) this.disposeChunkMesh(job.chunk);
        this.pendingChunkEvictions.delete(job.key);
        job.chunk.isDirty = false;
      }
    } else if (this.activeChunkKeys.has(job.key) && !this.chunks.has(job.key)) {
      this.pendingStreamChunks.unshift({ cx: job.cx, cz: job.cz, distanceSq: 0 });
    }
    this.remoteChunkRevisions.set(job.key, job.revision);
    if (job.chunk && !this.activeChunkKeys.has(job.key)) this.captureDistantChunk(job.chunk);
    this.terrainVersion++;
    this.microMeshBuildBlockedChunks.delete(job.key);
    this.microVoxels.finalizeCollisionSnapshots(job.microClearCursor!.targetMeshChunks);
    this.pendingRemoteChunkApply = null;
    return true;
  }

  private replayPendingRemoteMicroOverrides(overrides: PendingMicroOverride[]) {
    for (const override of overrides) {
      if (override.type === 'set') {
        this.microVoxels.set(
          override.mx,
          override.my,
          override.mz,
          override.color,
          override.part,
          override.material,
        );
      } else if (override.type === 'delete') {
        this.microVoxels.delete(override.mx, override.my, override.mz);
      } else if (override.type === 'clear-standard') {
        this.microVoxels.clearStandardCell(override.wx, override.wy, override.wz);
      } else {
        this.microVoxels.subdivide(override.wx, override.wy, override.wz, override.color, override.material);
      }
    }
  }

  private nextPendingRemoteMicroEdit(
    job: PendingRemoteChunkApplyJob,
  ): IteratorResult<PersistedMicroEdit> {
    if (job.microIterator) return job.microIterator.next();
    while (job.rawMicroIndex < job.update.micro.length) {
      const packed = job.update.micro[job.rawMicroIndex++];
      if (!Array.isArray(packed) || packed.length < 4) continue;
      const mx = Number(packed[0]);
      const my = Number(packed[1]);
      const mz = Number(packed[2]);
      const color = Number(packed[3]);
      if (![mx, my, mz, color].every(Number.isFinite)) continue;
      if (my < 0 || my >= CHUNK_SIZE_Y * MICRO_DIVISIONS) continue;
      return {
        done: false,
        value: {
          mx: Math.floor(wrapMicroX(mx)),
          my: Math.floor(my),
          mz: Math.floor(wrapMicroZ(mz)),
          color: color & 0xffffff,
          part: typeof packed[4] === 'string' ? packed[4].slice(0, 64) : null,
          material: normalizeVoxelMaterialId(packed[5]),
        },
      };
    }
    return { done: true, value: undefined };
  }

  private nextPendingRemoteStandardEdit(
    job: PendingRemoteChunkApplyJob,
  ): IteratorResult<PersistedStandardEdit> {
    if (job.standardIterator) return job.standardIterator.next();
    while (job.rawStandardIndex < job.update.standard.length) {
      const packed = job.update.standard[job.rawStandardIndex++];
      if (!Array.isArray(packed) || packed.length < 5) continue;
      const x = Number(packed[0]);
      const y = Number(packed[1]);
      const z = Number(packed[2]);
      const block = Number(packed[3]);
      const color = Number(packed[4]);
      if (![x, y, z, block, color].every(Number.isFinite)) continue;
      if (y < 0 || y >= CHUNK_SIZE_Y) continue;
      const value = {
        x: Math.floor(wrapX(x)),
        y: Math.floor(y),
        z: Math.floor(wrapZ(z)),
        block: Math.max(0, Math.min(255, Math.floor(block))),
        color: color & 0xffffff,
        material: block === 0 ? VoxelMaterialIds.DEFAULT : normalizeVoxelMaterialId(packed[5]),
      };
      return { done: false, value };
    }
    return { done: true, value: undefined };
  }

  private replaceTerrainDecorationsFromSnapshot(chunkKey: string, values: unknown) {
    const parsed = (Array.isArray(values) ? values : []).map(parseStoredTerrainDecoration)
      .filter((value): value is TerrainDecoration => value !== null);
    this.terrainDecorations.replaceChunk(chunkKey, parsed);
  }

  /**
   * Add or replace a terrain decoration on an existing standard voxel. Throws
   * when the value is invalid, the anchor is empty or the chunk is full.
   */
  setTerrainDecoration(value: unknown): TerrainDecoration {
    const candidate = normalizeWorldTerrainDecoration(value);
    if (this.isReserved(candidate.x, candidate.y, candidate.z)) throw new Error('Wait for the previous edit to finish saving.');
    if (this.getBlock(candidate.x, candidate.y, candidate.z) === BlockTypes.AIR) {
      throw new Error('Decorations attach to standard terrain blocks.');
    }
    if (!this.terrainDecorations.get(candidate.x, candidate.z, candidate.id)
      && this.terrainDecorations.countInChunkOf(candidate.x, candidate.z) >= MAX_TERRAIN_DECORATIONS_PER_CHUNK) {
      throw new Error(`A chunk may contain at most ${MAX_TERRAIN_DECORATIONS_PER_CHUNK} terrain decorations.`);
    }
    const stored = this.terrainDecorations.upsert(candidate);
    this.editPersistence?.recordDecoration(stored);
    return stored;
  }

  removeTerrainDecoration(value: Pick<TerrainDecoration, 'x' | 'y' | 'z' | 'id'>) {
    if (this.isReserved(value.x, value.y, value.z)) return null;
    const removed = this.terrainDecorations.remove(value.x, value.z, value.id);
    if (removed) this.editPersistence?.recordDecorationRemoval(removed);
    return removed;
  }

  applyRemoteChunkUpdates(updates: TerrainEditChunk[]) {
    if (!Array.isArray(updates) || updates.length === 0) return;
    for (const update of updates) {
      if (this.reservedChunks?.has(World.getChunkKey(wrapChunkX(update.chunk_x), wrapChunkZ(update.chunk_z)))) {
        this.queueRemoteChunkUpdates([update]);
      } else this.applyRemoteChunkUpdate(update);
    }
  }

  private applyRemoteChunkUpdate(update: TerrainEditChunk) {
    const cx = wrapChunkX(update.chunk_x);
    const cz = wrapChunkZ(update.chunk_z);
    const key = World.getChunkKey(cx, cz);
    const revision = Number.isFinite(Number(update.revision)) ? Number(update.revision) : 0;
    if ((this.remoteChunkRevisions.get(key) ?? -1) >= revision) return;
    this.editPersistence?.replaceRemoteChunk({
      chunk_x: cx,
      chunk_z: cz,
      revision,
      standard: update.standard,
      micro: update.micro,
      decorations: update.decorations,
    });
    if (!this.editPersistence) this.replaceTerrainDecorationsFromSnapshot(key, update.decorations);

    this.microVoxels.clearChunk(cx, cz);
    this.proceduralMicroChunks.delete(key);
    this.proceduralMicroParentsByChunk.delete(key);

    const microEdits = this.editPersistence
      ? [...this.editPersistence.getMicroEditsForChunk(cx, cz)]
      : (Array.isArray(update.micro) ? update.micro : [])
        .filter((edit): edit is unknown[] => Array.isArray(edit) && edit.length >= 4)
        .map(edit => ({ mx: Number(edit[0]), my: Number(edit[1]), mz: Number(edit[2]), color: normalizeColor(edit[3]),
          part: typeof edit[4] === 'string' ? edit[4] : null,
          material: normalizeVoxelMaterialId(edit[5]) }));
    for (const edit of microEdits) {
      this.microVoxels.set(edit.mx, edit.my, edit.mz, edit.color, edit.part, edit.material);
    }

    const standardEdits = this.editPersistence
      ? [...this.editPersistence.getStandardEditsForChunk(cx, cz)]
      : (Array.isArray(update.standard) ? update.standard : [])
        .filter((edit): edit is unknown[] => Array.isArray(edit) && edit.length >= 5)
        .map(edit => ({ x: Number(edit[0]), y: Number(edit[1]), z: Number(edit[2]), block: Number(edit[3]), color: normalizeColor(edit[4]),
          material: normalizeVoxelMaterialId(edit[5]) }));

    // If chunk is currently loaded in memory, regenerate and apply standard blocks
    const chunk = this.chunks.get(key);
    if (chunk) {
      this.terrainGen.generateChunk(chunk, this.terrainDetailsEnabled);
      for (const edit of standardEdits) {
        const lx = edit.x - cx * CHUNK_SIZE_X;
        const lz = edit.z - cz * CHUNK_SIZE_Z;
        chunk.setLocalBlock(lx, edit.y, lz, edit.block, edit.color, edit.material);
      }
      if (chunk.terrainDetails.length > 0) {
        this.rebuildMicroChunk(chunk, standardEdits, microEdits);
      }
      chunk.hasUserEdits = true;
      if (this.activeChunkKeys.has(key)) {
        chunk.isDirty = true;
        this.dirtyChunks.add(chunk);
      } else {
        if (chunk.mesh) this.disposeChunkMesh(chunk);
        this.pendingChunkEvictions.delete(key);
        chunk.isDirty = false;
      }
    }
    this.remoteChunkRevisions.set(key, revision);
    if (chunk && !this.activeChunkKeys.has(key)) this.captureDistantChunk(chunk);
    this.terrainVersion++;
  }
}
