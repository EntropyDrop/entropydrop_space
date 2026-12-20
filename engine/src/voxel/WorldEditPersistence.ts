import { CHUNK_SIZE_X, CHUNK_SIZE_Y, CHUNK_SIZE_Z } from './Chunk.ts';
import { MICRO_DIVISIONS } from './MicroVoxelLayer.ts';
import {
  TORUS_SIZE_X,
  TORUS_SIZE_Z,
  wrapMicroX,
  wrapMicroZ,
  wrapX,
  wrapZ,
} from '../torus/TorusWorld.ts';
import type { SpaceStorage } from '../storage/SpaceStorage.ts';
import { normalizeVoxelMaterialId, VoxelMaterialIds } from './VoxelMaterials.ts';
import { MAX_STORED_STANDARD_EDITS, MAX_TERRAIN_DECORATIONS_PER_CHUNK } from '../constants/SpaceConstants.ts';
import {
  parseStoredTerrainDecoration,
  storedTerrainDecoration,
  type TerrainDecoration,
  type TerrainDecorationLayer,
} from './TerrainDecorationLayer.ts';

const STORAGE_SCHEMA_VERSION = 3;
const STORAGE_PREFIX = 'space.world-edits.v3';
const DEFAULT_SAVE_DELAY_MS = 150;
// A subdivision spans several batches. Drain its queued suffix after each ACK;
// the initial save delay still coalesces clicks, and failures retain retry backoff.
const DEFAULT_REMOTE_BATCH_DELAY_MS = 0;
const REMOTE_RETRY_DELAY_MS = 2_000;
const MAX_TRANSIENT_REMOTE_RETRY_DELAY_MS = 30_000;
const MAX_SERVER_RETRY_DELAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_MUTATIONS_PER_BATCH = 256;
export const MAX_SUPPORTED_TERRAIN_BATCH_MUTATIONS = 1_024;
const MAX_CHUNKS_PER_BATCH = 16;
const MAX_ZONES_PER_BATCH = 4;
const SURFACE_ZONE_SIZE_CHUNKS = 32;
const OUTBOX_HIGH_WATER_MUTATIONS = 16_384;
const OUTBOX_LOW_WATER_MUTATIONS = 8_192;
const MAX_STORED_MICRO_EDITS = 500_000;

export interface WorldEditStorage extends SpaceStorage {}

export type TerrainMutation =
  | { kind: 'set_standard'; x: number; y: number; z: number; block: number; color: number; material?: number }
  | { kind: 'set_micro'; mx: number; my: number; mz: number; color: number; part?: string | null; material?: number }
  | { kind: 'remove_micro'; mx: number; my: number; mz: number }
  | { kind: 'clear_micro_cell'; x: number; y: number; z: number }
  | {
    kind: 'set_decoration'; x: number; y: number; z: number; id: string; color: number; material?: number;
    position?: number[]; rotation?: number[]; scale?: number[];
  }
  | { kind: 'remove_decoration'; x: number; y: number; z: number; id: string };

/** Server rejections of one decoration edit; the batch is split and the edit dropped. */
export const TERRAIN_DECORATION_REJECTIONS = new Set([
  'TERRAIN_DECORATION_ANCHOR_EMPTY', 'TERRAIN_DECORATION_LIMIT', 'INVALID_TERRAIN_DECORATION',
]);
const SPLITTABLE_REJECTIONS = new Set([
  'TERRAIN_BATCH_TOO_MANY_CHUNKS', 'TERRAIN_BATCH_TOO_MANY_ZONES', 'TERRAIN_EVENT_TOO_LARGE',
  'STANDARD_CELL_OCCUPIED', ...TERRAIN_DECORATION_REJECTIONS,
]);

export interface TerrainEditChunk {
  chunk_x: number;
  chunk_z: number;
  revision: number;
  standard: unknown[];
  micro: unknown[];
  /** Server object form; omitted or empty means the chunk has no decorations. */
  decorations?: unknown[];
}

export interface AssemblyTerrain {
  chunks: { chunk_x: number; chunk_z: number; revision: number }[];
  batches: { batch_id: string; dedupe_epoch: 1; created_at_ms: number; mutations: TerrainMutation[] }[];
}

export interface WorldEditRemote {
  chunks: TerrainEditChunk[];
  /** Advertised size for new batches. Recovery retries the original batch size. */
  maxBatchMutations?: number;
  loadArea?(
    centerChunkX: number,
    centerChunkZ: number,
    radiusChunks: number,
    onPage?: (chunks: TerrainEditChunk[]) => void,
    radiusChunksZ?: number,
    signal?: AbortSignal,
  ): Promise<TerrainEditChunk[]>;
  sendBatch(
    batchId: string,
    mutations: TerrainMutation[],
    metadata?: { dedupeEpoch: number; createdAtMs: number | null }
  ): Promise<unknown>;
}

export interface WorldEditSyncStatus {
  pendingBatches: number;
  pendingMutations: number;
  sending: boolean;
  retrying: boolean;
  retryDelayMs: number;
  acknowledgedBatches: number;
  acknowledgedMutations: number;
  backpressured: boolean;
  quota: TerrainEditQuota | null;
  blockedCode: string | null;
}

export interface TerrainEditQuota {
  dailyLimit: number;
  usedToday: number;
  remainingToday: number;
  resetAt: string;
}

export interface WorldEditPersistenceOptions {
  worldId: string;
  storage?: WorldEditStorage | null;
  saveDelayMs?: number;
  remoteBatchDelayMs?: number;
  maxMutationsPerBatch?: number;
  remote?: WorldEditRemote | null;
  onSyncStatus?: (status: WorldEditSyncStatus) => void;
  onResyncRequired?: () => void;
  /** Terrain decorations are stored here and replayed with the outbox. */
  decorations?: TerrainDecorationLayer | null;
}

export interface PersistedStandardEdit {
  x: number;
  y: number;
  z: number;
  block: number;
  color: number;
  material: number;
}

export interface PersistedMicroEdit {
  mx: number;
  my: number;
  mz: number;
  color: number;
  part: string | null;
  material: number;
}

interface RemoteChunkPendingBatch {
  batchId: string;
  mutations: TerrainMutation[];
  state: 'pending' | 'preserve' | 'resolved';
}

export interface RemoteChunkReplacementCursor {
  chunkKey: string;
  revision: number | null;
  previousStandardIterator: Iterator<[string, PersistedStandardEdit]> | null;
  previousMicroIterator: Iterator<[string, PersistedMicroEdit]> | null;
  standard: unknown[];
  micro: unknown[];
  decorations: unknown[];
  standardIndex: number;
  microIndex: number;
  standardLimit: number;
  microLimit: number;
  previousStandard: Map<string, PersistedStandardEdit> | null;
  previousMicro: Map<string, PersistedMicroEdit> | null;
  comparisonStarted: boolean;
  comparisonStandardIterator: Iterator<[string, PersistedStandardEdit]> | null;
  comparisonMicroIterator: Iterator<[string, PersistedMicroEdit]> | null;
  baselineReady: boolean;
  baselineMutations: TerrainMutation[];
  baselineMutationIndex: number;
  localMutations: TerrainMutation[];
  localMutationIndex: number;
  pendingReplayed: boolean;
  pendingBatches: RemoteChunkPendingBatch[];
  acknowledgementVersion: number;
  replayedAcknowledgementVersion: number;
  /** Reliable only once complete: the replacement preserves the previous overlay. */
  unchanged: boolean;
  complete: boolean;
}

interface PersistedMutationBatch {
  batchId: string;
  mutations: TerrainMutation[];
  dedupeEpoch: number;
  createdAtMs: number | null;
  submitted: boolean;
}

function standardKey(x: number, y: number, z: number) {
  return `${x},${y},${z}`;
}

function microKey(mx: number, my: number, mz: number) {
  return `${mx},${my},${mz}`;
}

function chunkKeyForWorldCell(x: number, z: number) {
  return `${Math.floor(x / CHUNK_SIZE_X)},${Math.floor(z / CHUNK_SIZE_Z)}`;
}

function chunkKeyForMicroCell(mx: number, mz: number) {
  return `${Math.floor(mx / (CHUNK_SIZE_X * MICRO_DIVISIONS))},${Math.floor(mz / (CHUNK_SIZE_Z * MICRO_DIVISIONS))}`;
}

function chunkKeyForMutation(mutation: TerrainMutation) {
  if (mutation.kind === 'set_micro' || mutation.kind === 'remove_micro') {
    return chunkKeyForMicroCell(mutation.mx, mutation.mz);
  }
  return chunkKeyForWorldCell(mutation.x, mutation.z);
}

function zoneKeyForChunkKey(chunkKey: string) {
  const [chunkX, chunkZ] = chunkKey.split(',').map(Number);
  return `${Math.floor(chunkX / SURFACE_ZONE_SIZE_CHUNKS)},${Math.floor(chunkZ / SURFACE_ZONE_SIZE_CHUNKS)}`;
}

interface BatchFootprint {
  indexedMutations: number;
  chunkKeys: Set<string>;
  zoneKeys: Set<string>;
}

// Keep derived bookkeeping outside the durable/wire payload. Mutation arrays
// are append-only while collecting; a server size split creates fresh arrays.
const batchFootprints = new WeakMap<TerrainMutation[], BatchFootprint>();

function batchAcceptsMutation(batch: Pick<PersistedMutationBatch, 'mutations'>, mutation: TerrainMutation) {
  let footprint = batchFootprints.get(batch.mutations);
  if (!footprint || footprint.indexedMutations > batch.mutations.length) {
    footprint = { indexedMutations: 0, chunkKeys: new Set(), zoneKeys: new Set() };
    batchFootprints.set(batch.mutations, footprint);
  }
  // Index each appended operation once instead of rescanning up to 256 prior
  // operations for every one of a spoon subdivision's 512 microcells.
  while (footprint.indexedMutations < batch.mutations.length) {
    const chunkKey = chunkKeyForMutation(batch.mutations[footprint.indexedMutations++]);
    if (footprint.chunkKeys.has(chunkKey)) continue;
    footprint.chunkKeys.add(chunkKey);
    footprint.zoneKeys.add(zoneKeyForChunkKey(chunkKey));
  }
  const chunkKey = chunkKeyForMutation(mutation);
  if (footprint.chunkKeys.has(chunkKey)) return true;
  if (footprint.chunkKeys.size >= MAX_CHUNKS_PER_BATCH) return false;
  return footprint.zoneKeys.has(zoneKeyForChunkKey(chunkKey))
    || footprint.zoneKeys.size < MAX_ZONES_PER_BATCH;
}

function acknowledgedChunkRevision(result: unknown, chunkKey: string): number | null {
  const chunks = (result as { chunks?: unknown })?.chunks;
  if (!Array.isArray(chunks)) return null;
  let revision: number | null = null;
  for (const chunk of chunks) {
    if (!Number.isSafeInteger(chunk?.chunk_x) || !Number.isSafeInteger(chunk?.chunk_z)
      || `${chunk.chunk_x},${chunk.chunk_z}` !== chunkKey) continue;
    if (!Number.isSafeInteger(chunk.revision) || chunk.revision < 0) return null;
    if (revision !== null && revision !== chunk.revision) return null;
    revision = chunk.revision;
  }
  return revision;
}

function parseTerrainEditQuota(value: unknown): TerrainEditQuota | null {
  const quota = value as any;
  const dailyLimit = finiteInteger(quota?.daily_limit);
  const usedToday = finiteInteger(quota?.used_today);
  const remainingToday = finiteInteger(quota?.remaining_today);
  if (dailyLimit === null || usedToday === null || remainingToday === null) return null;
  return {
    dailyLimit,
    usedToday,
    remainingToday,
    resetAt: typeof quota?.reset_at === 'string' ? quota.reset_at : '',
  };
}

function finiteInteger(value: unknown) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.floor(numeric) : null;
}

function resolveDefaultStorage(): WorldEditStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function createBatchId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, marker => {
    const random = Math.floor(Math.random() * 16);
    const value = marker === 'x' ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

export function worldEditStorageKey(worldId: string) {
  return `${STORAGE_PREFIX}.${encodeURIComponent(worldId)}`;
}

/**
 * Sparse local cache plus durable remote outbox for player-authored terrain.
 *
 * Standard AIR entries are tombstones over deterministic generated terrain.
 * Remote mutations are grouped into stable, idempotent batches of at most 256
 * operations, 16 chunks and 4 surface zones; a batch is committed to browser
 * storage before transmission and removed only after the server acknowledges it.
 */
export class WorldEditPersistence {
  readonly worldId: string;
  readonly storageKey: string;
  private readonly storage: WorldEditStorage | null;
  private readonly saveDelayMs: number;
  private readonly remoteBatchDelayMs: number;
  private readonly maxMutationsPerBatch: number;
  private readonly remote: WorldEditRemote | null;
  private readonly onSyncStatus: ((status: WorldEditSyncStatus) => void) | null;
  private readonly onResyncRequired: (() => void) | null;
  private readonly decorations: TerrainDecorationLayer | null;
  private readonly standardEdits = new Map<string, PersistedStandardEdit>();
  private readonly standardEditsByChunk = new Map<string, Map<string, PersistedStandardEdit>>();
  private readonly microEdits = new Map<string, PersistedMicroEdit>();
  private readonly microEditsByChunk = new Map<string, Map<string, PersistedMicroEdit>>();
  private readonly activeRemoteReplacements = new Map<string, RemoteChunkReplacementCursor>();
  private readonly pendingBatches: PersistedMutationBatch[] = [];
  /** A transmitted (or reload-restored) batch id must never gain new mutations. */
  private readonly sealedBatchIds = new Set<string>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private remoteRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private syncStatusTimer: ReturnType<typeof setTimeout> | null = null;
  private sendingBatchId: string | null = null;
  private remoteFailureCount = 0;
  private currentRetryDelayMs = 0;
  private acknowledgedBatches = 0;
  private acknowledgedMutations = 0;
  private backpressured = false;
  private quota: TerrainEditQuota | null = null;
  private blockedCode: string | null = null;
  private lastSyncStatusKey = '';
  private dirty = false;
  private resyncRequired = false;

  constructor(options: WorldEditPersistenceOptions) {
    this.worldId = String(options.worldId || '').trim();
    this.storageKey = worldEditStorageKey(this.worldId);
    this.storage = options.storage === undefined ? resolveDefaultStorage() : options.storage;
    this.remote = options.remote ?? null;
    this.onSyncStatus = options.onSyncStatus ?? null;
    this.onResyncRequired = options.onResyncRequired ?? null;
    this.decorations = options.decorations ?? null;
    const configuredSaveDelay = Number(options.saveDelayMs);
    this.saveDelayMs = Number.isFinite(configuredSaveDelay)
      ? Math.max(0, configuredSaveDelay)
      : DEFAULT_SAVE_DELAY_MS;
    const configuredRemoteBatchDelay = Number(options.remoteBatchDelayMs);
    this.remoteBatchDelayMs = Number.isFinite(configuredRemoteBatchDelay)
      ? Math.max(0, configuredRemoteBatchDelay)
      : DEFAULT_REMOTE_BATCH_DELAY_MS;
    const configuredMaxBatch = Number(options.maxMutationsPerBatch ?? options.remote?.maxBatchMutations);
    this.maxMutationsPerBatch = Number.isInteger(configuredMaxBatch) && configuredMaxBatch >= 1
      ? Math.min(MAX_SUPPORTED_TERRAIN_BATCH_MUTATIONS, configuredMaxBatch)
      : DEFAULT_MAX_MUTATIONS_PER_BATCH;

    if (this.remote) this.loadRemoteChunks(this.remote.chunks);
    this.loadLocalState();
    this.reconcileStandardMicroExclusion();
    this.installLifecycleFlush();

    if (this.remote) {
      this.dirty = true;
      this.refreshBackpressure();
      this.scheduleSave();
      this.scheduleRemoteFlush();
      this.notifySyncStatus(true);
    }
  }

  getSyncStatus(): WorldEditSyncStatus {
    return {
      pendingBatches: this.pendingBatches.length,
      pendingMutations: this.pendingMutationCount(),
      sending: this.sendingBatchId !== null,
      retrying: this.remoteFailureCount > 0 && this.remoteRetryTimer !== null,
      retryDelayMs: this.currentRetryDelayMs,
      acknowledgedBatches: this.acknowledgedBatches,
      acknowledgedMutations: this.acknowledgedMutations,
      backpressured: this.backpressured,
      quota: this.quota,
      blockedCode: this.blockedCode,
    };
  }

  hasPendingEditsForChunk(cx: number, cz: number): boolean {
    const key = `${cx},${cz}`;
    return this.pendingBatches.some(batch => batch.mutations.some(mutation => chunkKeyForMutation(mutation) === key));
  }

  getStandardEditsForChunk(cx: number, cz: number): IterableIterator<PersistedStandardEdit> {
    return this.standardEditsByChunk.get(`${cx},${cz}`)?.values() ?? [][Symbol.iterator]();
  }

  getMicroEdits() {
    return this.microEdits.values();
  }

  getMicroEditsForChunk(cx: number, cz: number): IterableIterator<PersistedMicroEdit> {
    return this.microEditsByChunk.get(`${cx},${cz}`)?.values() ?? [][Symbol.iterator]();
  }

  /** Replace one server-authored chunk snapshot without creating an outgoing echo batch. */
  replaceRemoteChunk(chunk: TerrainEditChunk) {
    const cursor = this.beginRemoteChunkReplacement(chunk);
    this.continueRemoteChunkReplacement(cursor);
  }

  /** Begin a replace operation that callers may install over several frames. */
  beginRemoteChunkReplacement(chunk: TerrainEditChunk): RemoteChunkReplacementCursor {
    const chunkCountX = TORUS_SIZE_X / CHUNK_SIZE_X;
    const chunkCountZ = TORUS_SIZE_Z / CHUNK_SIZE_Z;
    const cx = ((Math.floor(chunk.chunk_x) % chunkCountX) + chunkCountX) % chunkCountX;
    const cz = ((Math.floor(chunk.chunk_z) % chunkCountZ) + chunkCountZ) % chunkCountZ;
    const chunkKey = `${cx},${cz}`;
    const previousStandard = this.standardEditsByChunk.get(chunkKey);
    const previousMicro = this.microEditsByChunk.get(chunkKey);
    // Detach the per-chunk indexes immediately, but clear their global entries
    // incrementally in continueRemoteChunkReplacement. This avoids a 100k-cell
    // snapshot replacement becoming one long main-thread task.
    this.standardEditsByChunk.delete(chunkKey);
    this.microEditsByChunk.delete(chunkKey);

    const standard = Array.isArray(chunk.standard) ? chunk.standard : [];
    const micro = Array.isArray(chunk.micro) ? chunk.micro : [];
    const cursor: RemoteChunkReplacementCursor = {
      chunkKey,
      revision: Number.isSafeInteger(chunk.revision) && chunk.revision >= 0 ? chunk.revision : null,
      previousStandardIterator: previousStandard?.entries() ?? null,
      previousMicroIterator: previousMicro?.entries() ?? null,
      standard,
      micro,
      decorations: Array.isArray(chunk.decorations) ? chunk.decorations : [],
      standardIndex: 0,
      microIndex: 0,
      standardLimit: Math.min(standard.length, MAX_STORED_STANDARD_EDITS),
      microLimit: Math.min(micro.length, MAX_STORED_MICRO_EDITS),
      previousStandard: previousStandard ?? null,
      previousMicro: previousMicro ?? null,
      comparisonStarted: false,
      comparisonStandardIterator: null,
      comparisonMicroIterator: null,
      baselineReady: false,
      baselineMutations: [],
      baselineMutationIndex: 0,
      localMutations: [],
      localMutationIndex: 0,
      pendingReplayed: false,
      pendingBatches: this.pendingBatches.flatMap(batch => {
        const mutations = batch.mutations.filter(mutation => chunkKeyForMutation(mutation) === chunkKey);
        return mutations.length > 0 ? [{ batchId: batch.batchId, mutations, state: 'pending' as const }] : [];
      }),
      acknowledgementVersion: 0,
      replayedAcknowledgementVersion: -1,
      unchanged: false,
      complete: false,
    };
    this.activeRemoteReplacements.set(chunkKey, cursor);
    return cursor;
  }

  /** Continue a bounded remote replacement; returns true once it is complete. */
  continueRemoteChunkReplacement(
    cursor: RemoteChunkReplacementCursor,
    maxPackedEdits = Number.POSITIVE_INFINITY,
  ): boolean {
    if (cursor.complete) return true;
    if (cursor.pendingReplayed
      && cursor.replayedAcknowledgementVersion !== cursor.acknowledgementVersion) {
      // ACKs establish whether the fetched snapshot predates a local commit.
      // Reinstall using the resolved per-chunk order, retaining newer commits.
      this.restartRemoteChunkTarget(cursor);
    }
    let remaining = Number.isFinite(maxPackedEdits)
      ? Math.max(1, Math.floor(maxPackedEdits))
      : Number.POSITIVE_INFINITY;

    while (cursor.previousStandardIterator && remaining > 0) {
      const next = cursor.previousStandardIterator.next();
      if (next.done) {
        cursor.previousStandardIterator = null;
        break;
      }
      const [key, previous] = next.value;
      if (this.standardEdits.get(key) === previous) this.standardEdits.delete(key);
      remaining--;
    }
    while (!cursor.previousStandardIterator && cursor.previousMicroIterator && remaining > 0) {
      const next = cursor.previousMicroIterator.next();
      if (next.done) {
        cursor.previousMicroIterator = null;
        break;
      }
      const [key, previous] = next.value;
      if (this.microEdits.get(key) === previous) this.microEdits.delete(key);
      remaining--;
    }

    if (cursor.previousStandardIterator || cursor.previousMicroIterator) return false;

    // The old maps also drive global-cache cleanup. Do not mutate their keys
    // until those iterators finish, or a local deletion could skip stale keys.
    while (!cursor.baselineReady && cursor.baselineMutationIndex < cursor.baselineMutations.length
      && remaining > 0) {
      this.applyMutationToReplacementBaseline(cursor, cursor.baselineMutations[cursor.baselineMutationIndex++]);
      remaining--;
    }
    if (cursor.baselineMutationIndex < cursor.baselineMutations.length) return false;
    cursor.baselineReady = true;

    while (cursor.standardIndex < cursor.standardLimit && remaining > 0) {
      this.loadPackedStandardEdit(cursor.standard[cursor.standardIndex++]);
      remaining--;
    }
    while (cursor.standardIndex >= cursor.standardLimit
      && cursor.microIndex < cursor.microLimit
      && remaining > 0) {
      this.loadPackedMicroEdit(cursor.micro[cursor.microIndex++]);
      remaining--;
    }
    if (cursor.standardIndex < cursor.standardLimit || cursor.microIndex < cursor.microLimit) {
      return false;
    }

    if (!cursor.pendingReplayed) {
      // Replay the captured outbox in its original order, keeping acknowledged
      // writes only when their chunk revision is newer than this snapshot.
      // Clicks made after the snapshot was fetched are always replayed last.
      this.replayPendingBatchesForReplacement(cursor);
      cursor.pendingReplayed = true;
      cursor.replayedAcknowledgementVersion = cursor.acknowledgementVersion;
    }
    while (cursor.localMutationIndex < cursor.localMutations.length && remaining > 0) {
      this.applyMutationLocally(cursor.localMutations[cursor.localMutationIndex++]);
      remaining--;
    }
    if (cursor.localMutationIndex < cursor.localMutations.length) return false;
    if (!cursor.comparisonStarted) {
      this.reconcileStandardMicroExclusionForChunk(cursor.chunkKey);
      cursor.comparisonStarted = true;
      cursor.comparisonStandardIterator = cursor.previousStandard?.entries() ?? null;
      cursor.comparisonMicroIterator = cursor.previousMicro?.entries() ?? null;
    }
    return this.continueRemoteChunkComparison(cursor, remaining);
  }

  private restartRemoteChunkTarget(cursor: RemoteChunkReplacementCursor) {
    cursor.previousStandardIterator = this.standardEditsByChunk.get(cursor.chunkKey)?.entries() ?? null;
    cursor.previousMicroIterator = this.microEditsByChunk.get(cursor.chunkKey)?.entries() ?? null;
    this.standardEditsByChunk.delete(cursor.chunkKey);
    this.microEditsByChunk.delete(cursor.chunkKey);
    cursor.standardIndex = cursor.microIndex = cursor.localMutationIndex = 0;
    cursor.pendingReplayed = cursor.comparisonStarted = false;
    cursor.comparisonStandardIterator = cursor.comparisonMicroIterator = null;
  }

  private finishRemoteChunkReplacement(cursor: RemoteChunkReplacementCursor, unchanged = false) {
    cursor.unchanged = unchanged;
    cursor.complete = true;
    this.replaceRemoteChunkDecorations(cursor);
    if (this.activeRemoteReplacements.get(cursor.chunkKey) === cursor) {
      this.activeRemoteReplacements.delete(cursor.chunkKey);
    }
    return true;
  }

  private continueRemoteChunkComparison(cursor: RemoteChunkReplacementCursor, remaining: number) {
    const standard = this.standardEditsByChunk.get(cursor.chunkKey);
    const micro = this.microEditsByChunk.get(cursor.chunkKey);
    if (
      cursor.acknowledgementVersion > 0
      || this.activeRemoteReplacements.get(cursor.chunkKey) !== cursor
      || (cursor.previousStandard?.size ?? 0) !== (standard?.size ?? 0)
      || (cursor.previousMicro?.size ?? 0) !== (micro?.size ?? 0)
    ) {
      // A pre-existing outbox entry crossing an ACK boundary may have hidden a
      // later remote write. Keep the authoritative replacement in that case.
      return this.finishRemoteChunkReplacement(cursor);
    }
    while (cursor.comparisonStandardIterator && remaining > 0) {
      const next = cursor.comparisonStandardIterator.next();
      if (next.done) {
        cursor.comparisonStandardIterator = null;
        break;
      }
      const [key, previous] = next.value;
      const current = standard?.get(key);
      if (!current || current.block !== previous.block || current.color !== previous.color
        || current.material !== previous.material) {
        return this.finishRemoteChunkReplacement(cursor);
      }
      remaining--;
    }
    while (!cursor.comparisonStandardIterator && cursor.comparisonMicroIterator && remaining > 0) {
      const next = cursor.comparisonMicroIterator.next();
      if (next.done) {
        cursor.comparisonMicroIterator = null;
        break;
      }
      const [key, previous] = next.value;
      const current = micro?.get(key);
      if (!current || current.color !== previous.color || current.part !== previous.part
        || current.material !== previous.material) {
        return this.finishRemoteChunkReplacement(cursor);
      }
      remaining--;
    }
    if (cursor.comparisonStandardIterator || cursor.comparisonMicroIterator) return false;
    return this.finishRemoteChunkReplacement(cursor, true);
  }

  /** Small per-chunk sets: install the snapshot, then replay unacknowledged edits in order. */
  private replaceRemoteChunkDecorations(cursor: RemoteChunkReplacementCursor) {
    const layer = this.decorations;
    if (!layer) return;
    const snapshot = cursor.decorations.map(parseStoredTerrainDecoration)
      .filter((value): value is TerrainDecoration => value !== null);
    layer.replaceChunk(cursor.chunkKey, snapshot);
    for (const batch of cursor.pendingBatches) {
      if (batch.state === 'resolved') continue;
      for (const mutation of batch.mutations) this.applyDecorationMutation(mutation);
    }
    for (const mutation of cursor.localMutations) this.applyDecorationMutation(mutation);
  }

  private applyDecorationMutation(mutation: TerrainMutation) {
    const layer = this.decorations;
    if (!layer) return;
    if (mutation.kind === 'set_standard') {
      if (Number(mutation.block) === 0) layer.removeAtAnchor(mutation.x, Math.floor(mutation.y), mutation.z);
    } else if (mutation.kind === 'set_decoration') {
      const value = parseStoredTerrainDecoration(mutation);
      if (value) layer.upsert(value);
    } else if (mutation.kind === 'remove_decoration') {
      layer.remove(mutation.x, mutation.z, mutation.id);
    }
  }

  private applyMutationToReplacementBaseline(cursor: RemoteChunkReplacementCursor, mutation: TerrainMutation) {
    if (mutation.kind === 'set_decoration' || mutation.kind === 'remove_decoration') return;
    if (mutation.kind === 'set_micro') {
      const edit = this.normalizeMicroEdit(mutation.mx, mutation.my, mutation.mz, mutation.color, mutation.part, mutation.material);
      if (edit) (cursor.previousMicro ??= new Map()).set(microKey(edit.mx, edit.my, edit.mz), edit);
      return;
    }
    if (mutation.kind === 'remove_micro') {
      cursor.previousMicro?.delete(microKey(mutation.mx, mutation.my, mutation.mz));
      return;
    }
    if (mutation.kind === 'set_standard') {
      const edit = this.normalizeStandardEdit(mutation.x, mutation.y, mutation.z, mutation.block, mutation.color, mutation.material);
      if (!edit) return;
      (cursor.previousStandard ??= new Map()).set(standardKey(edit.x, edit.y, edit.z), edit);
      if (edit.block === 0) return;
    }
    const baseX = mutation.x * MICRO_DIVISIONS;
    const baseY = mutation.y * MICRO_DIVISIONS;
    const baseZ = mutation.z * MICRO_DIVISIONS;
    for (let dx = 0; dx < MICRO_DIVISIONS; dx++) {
      for (let dy = 0; dy < MICRO_DIVISIONS; dy++) {
        for (let dz = 0; dz < MICRO_DIVISIONS; dz++) {
          cursor.previousMicro?.delete(microKey(baseX + dx, baseY + dy, baseZ + dz));
        }
      }
    }
  }

  private noteRemoteBatchResolution(batchId: string, result?: unknown) {
    for (const cursor of this.activeRemoteReplacements.values()) {
      const batch = cursor.pendingBatches.find(batch => batch.batchId === batchId);
      if (!batch) continue;
      // A snapshot older than the ACK cannot contain that committed mutation.
      // Dropping its overlay would restore a microcell the server just deleted.
      // Equal/newer snapshots may contain a later player's write and win instead.
      const revision = acknowledgedChunkRevision(result, cursor.chunkKey);
      batch.state = revision !== null && cursor.revision !== null && revision > cursor.revision
        ? 'preserve'
        : 'resolved';
      cursor.acknowledgementVersion++;
    }
  }

  recordStandard(x: number, y: number, z: number, block: number, color: number, material = 0) {
    const edit = this.normalizeStandardEdit(x, y, z, block, color, material);
    if (!edit) return;
    this.addStandardEdit(edit);
    if (edit.block !== 0) this.removeMicroStandardCell(edit.x, edit.y, edit.z, false);
    this.enqueueMutation({
      kind: 'set_standard',
      x: edit.x,
      y: edit.y,
      z: edit.z,
      block: edit.block,
      color: edit.color,
      ...(edit.material !== VoxelMaterialIds.DEFAULT ? { material: edit.material } : {}),
    });
  }

  recordMicro(mx: number, my: number, mz: number, color: number, part: unknown = null, material = 0) {
    const edit = this.normalizeMicroEdit(mx, my, mz, color, part, material);
    if (!edit) return;
    this.addMicroEdit(edit);
    this.enqueueMutation({
      kind: 'set_micro',
      mx: edit.mx,
      my: edit.my,
      mz: edit.mz,
      color: edit.color,
      ...(edit.part ? { part: edit.part } : {}),
      ...(edit.material !== VoxelMaterialIds.DEFAULT ? { material: edit.material } : {}),
    });
  }

  removeMicro(mx: number, my: number, mz: number, enqueueIfMissing = false) {
    const normalizedX = Math.floor(wrapMicroX(mx));
    const normalizedY = Math.floor(my);
    const normalizedZ = Math.floor(wrapMicroZ(mz));
    const removed = this.deleteMicroEdit(normalizedX, normalizedY, normalizedZ);
    if (removed || enqueueIfMissing) {
      this.enqueueMutation({ kind: 'remove_micro', mx: normalizedX, my: normalizedY, mz: normalizedZ });
    }
    return removed;
  }

  /** Queue a terrain decoration that the caller already stored in the layer. */
  recordDecoration(value: TerrainDecoration) {
    this.enqueueMutation({ kind: 'set_decoration', ...storedTerrainDecoration(value) });
  }

  recordDecorationRemoval(value: Pick<TerrainDecoration, 'x' | 'y' | 'z' | 'id'>) {
    this.enqueueMutation({ kind: 'remove_decoration', x: value.x, y: value.y, z: value.z, id: value.id });
  }

  removeMicroStandardCell(
    wx: number,
    wy: number,
    wz: number,
    enqueue = true,
    enqueueIfEmpty = false,
  ) {
    const normalizedX = Math.floor(wrapX(wx));
    const normalizedY = Math.floor(wy);
    const normalizedZ = Math.floor(wrapZ(wz));
    const removed = this.removeMicroStandardCellLocal(normalizedX, normalizedY, normalizedZ);
    if ((removed > 0 || enqueueIfEmpty) && enqueue) {
      this.enqueueMutation({
        kind: 'clear_micro_cell',
        x: normalizedX,
        y: normalizedY,
        z: normalizedZ,
      });
    }
    return removed;
  }

  private snapshot() {
    if (!this.remote && (this.standardEdits.size > MAX_STORED_STANDARD_EDITS || this.microEdits.size > MAX_STORED_MICRO_EDITS)) {
      throw new Error('World edit capacity exceeded. Export your build before closing this tab.');
    }
    // The server is authoritative in remote mode. Persist only the durable
    // outbox: acknowledged world snapshots are fetched by AOI and must not be
    // copied into every player's IndexedDB or synchronously JSON-stringified
    // after every local edit.
    const hasLocalOverlay = !this.remote && (
      this.standardEdits.size > 0 || this.microEdits.size > 0 || (this.decorations?.size ?? 0) > 0
    );
    if (!hasLocalOverlay && this.pendingBatches.length === 0) {
      return null;
    } else {
      const payload = {
        version: STORAGE_SCHEMA_VERSION,
        worldId: this.worldId,
        ...(!this.remote ? {
          standard: [...this.standardEdits.values()].map(edit => (
            edit.material === VoxelMaterialIds.DEFAULT
              ? [edit.x, edit.y, edit.z, edit.block, edit.color]
              : [edit.x, edit.y, edit.z, edit.block, edit.color, edit.material]
          )),
          micro: [...this.microEdits.values()].map(edit => (
            edit.part || edit.material !== VoxelMaterialIds.DEFAULT
              ? [edit.mx, edit.my, edit.mz, edit.color, edit.part, edit.material]
              : [edit.mx, edit.my, edit.mz, edit.color]
          )),
          ...(this.decorations?.size
            ? { decorations: [...this.decorations.all()].map(storedTerrainDecoration) }
            : {}),
        } : {}),
        pendingBatches: this.pendingBatches,
        savedAt: Date.now(),
      };
      return JSON.stringify(payload);
    }
  }

  private committingPair = false;
  private localWrite = 0;

  /** Do not let a lifecycle flush split a terrain/entity conversion. */
  commitWithEntities(storage: SpaceStorage | null, key: string, entities: string) {
    if (this.remote || !storage?.commit || storage !== this.storage || this.committingPair) {
      throw new Error('Atomic saves are unavailable. Try again when storage is ready.');
    }
    const values = new Map([[this.storageKey, this.snapshot()], [key, entities]]);
    const write = storage.commit(values);
    this.localWrite++;
    this.dirty = false;
    if (!write) return;
    this.committingPair = true;
    return write.then(() => {
      this.committingPair = false;
      if (this.dirty) this.scheduleSave();
    }, error => {
      this.committingPair = false;
      this.dirty = true;
      throw error;
    });
  }

  flush() {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.dirty || !this.storage || !this.worldId || this.committingPair) return false;
    try {
      const value = this.snapshot();
      if (!this.remote && this.storage.commit) {
        const write = ++this.localWrite;
        const pending = this.storage.commit(new Map([[this.storageKey, value]]));
        pending?.catch(() => {
          // A newer snapshot already includes these changes.
          if (write === this.localWrite) this.dirty = true;
        });
      } else if (value === null) this.storage.removeItem(this.storageKey);
      else this.storage.setItem(this.storageKey, value);
      this.dirty = false;
      return true;
    } catch (error) {
      this.storage.onWriteError?.(error);
      console.warn('Space could not persist world edits in browser storage.', error);
      return false;
    }
  }

  private normalizeStandardEdit(x: number, y: number, z: number, block: number, color: number, material: unknown = 0) {
    if (![x, y, z, block, color].every(value => Number.isFinite(Number(value)))) return null;
    const normalizedX = Math.floor(wrapX(x));
    const normalizedY = Math.floor(y);
    const normalizedZ = Math.floor(wrapZ(z));
    if (normalizedY < 0 || normalizedY >= CHUNK_SIZE_Y) return null;
    const normalizedBlock = Math.max(0, Math.min(255, Math.floor(Number(block) || 0)));
    return {
      x: normalizedX,
      y: normalizedY,
      z: normalizedZ,
      block: normalizedBlock,
      color: Number(color) & 0xffffff,
      material: normalizedBlock === 0 ? VoxelMaterialIds.DEFAULT : normalizeVoxelMaterialId(material),
    };
  }

  private normalizeMicroEdit(mx: number, my: number, mz: number, color: number, part: unknown = null, material: unknown = 0) {
    if (![mx, my, mz, color].every(value => Number.isFinite(Number(value)))) return null;
    const normalizedX = Math.floor(wrapMicroX(mx));
    const normalizedY = Math.floor(my);
    const normalizedZ = Math.floor(wrapMicroZ(mz));
    if (normalizedY < 0 || normalizedY >= CHUNK_SIZE_Y * MICRO_DIVISIONS) return null;
    return {
      mx: normalizedX,
      my: normalizedY,
      mz: normalizedZ,
      color: Number(color) & 0xffffff,
      part: typeof part === 'string' ? part.slice(0, 64) : null,
      material: normalizeVoxelMaterialId(material),
    };
  }

  private addStandardEdit(edit: PersistedStandardEdit) {
    const key = standardKey(edit.x, edit.y, edit.z);
    this.standardEdits.set(key, edit);
    const chunkKey = chunkKeyForWorldCell(edit.x, edit.z);
    let chunkEdits = this.standardEditsByChunk.get(chunkKey);
    if (!chunkEdits) {
      chunkEdits = new Map();
      this.standardEditsByChunk.set(chunkKey, chunkEdits);
    }
    chunkEdits.set(key, edit);
  }

  private addMicroEdit(edit: PersistedMicroEdit) {
    const key = microKey(edit.mx, edit.my, edit.mz);
    this.microEdits.set(key, edit);
    const chunkKey = chunkKeyForMicroCell(edit.mx, edit.mz);
    let chunkEdits = this.microEditsByChunk.get(chunkKey);
    if (!chunkEdits) {
      chunkEdits = new Map();
      this.microEditsByChunk.set(chunkKey, chunkEdits);
    }
    chunkEdits.set(key, edit);
  }

  private deleteMicroEdit(mx: number, my: number, mz: number) {
    const key = microKey(mx, my, mz);
    const removed = this.microEdits.delete(key);
    if (!removed) return false;
    const chunkKey = chunkKeyForMicroCell(mx, mz);
    const chunkEdits = this.microEditsByChunk.get(chunkKey);
    chunkEdits?.delete(key);
    if (chunkEdits?.size === 0) this.microEditsByChunk.delete(chunkKey);
    return true;
  }

  private removeMicroStandardCellLocal(wx: number, wy: number, wz: number) {
    const baseX = wx * MICRO_DIVISIONS;
    const baseY = wy * MICRO_DIVISIONS;
    const baseZ = wz * MICRO_DIVISIONS;
    let removed = 0;
    for (let dx = 0; dx < MICRO_DIVISIONS; dx++) {
      for (let dy = 0; dy < MICRO_DIVISIONS; dy++) {
        for (let dz = 0; dz < MICRO_DIVISIONS; dz++) {
          if (this.deleteMicroEdit(baseX + dx, baseY + dy, baseZ + dz)) removed++;
        }
      }
    }
    return removed;
  }

  private reconcileStandardMicroExclusion() {
    for (const edit of this.standardEdits.values()) {
      if (edit.block !== 0) this.removeMicroStandardCellLocal(edit.x, edit.y, edit.z);
    }
  }

  private reconcileStandardMicroExclusionForChunk(chunkKey: string) {
    for (const edit of this.standardEditsByChunk.get(chunkKey)?.values() ?? []) {
      if (edit.block !== 0) this.removeMicroStandardCellLocal(edit.x, edit.y, edit.z);
    }
  }

  private conversionEdits: TerrainMutation[] | null = null;

  /** Capture the actual edits, including generated microcell materialization.
   * These are sent with entity creation, never through the ordinary outbox. */
  captureConversion(apply: () => void) {
    if (!this.remote || this.conversionEdits) throw new Error('Invalid terrain conversion.');
    this.conversionEdits = [];
    try {
      apply();
      return this.conversionEdits;
    } finally {
      this.conversionEdits = null;
    }
  }

  assemblyTerrain(edits: TerrainMutation[], revision: (key: string) => number): AssemblyTerrain {
    const keys = new Set(edits.map(chunkKeyForMutation));
    if (this.blockedCode || this.resyncRequired || !keys.size) throw new Error('Terrain is not ready for assembly.');
    const chunks = Array.from(keys, key => {
      const [cx, cz] = key.split(',').map(Number);
      if (this.activeRemoteReplacements.has(key) || this.hasPendingEditsForChunk(cx, cz)) {
        throw new Error('Wait for the selected terrain to finish syncing, then try again.');
      }
      return { chunk_x: cx, chunk_z: cz, revision: revision(key) };
    });
    const batches: AssemblyTerrain['batches'] = [];
    for (const edit of edits) {
      let batch = batches.at(-1);
      if (!batch || batch.mutations.length >= this.maxMutationsPerBatch || !batchAcceptsMutation(batch, edit)) {
        batch = { batch_id: createBatchId(), dedupe_epoch: 1, created_at_ms: Date.now(), mutations: [] };
        batches.push(batch);
      }
      batch.mutations.push(edit);
    }
    return { chunks, batches };
  }

  private enqueueMutation(mutation: TerrainMutation) {
    if (this.conversionEdits) {
      this.conversionEdits.push(mutation);
      return;
    }
    const cursor = this.activeRemoteReplacements.get(chunkKeyForMutation(mutation));
    if (cursor) {
      if (cursor.baselineReady) this.applyMutationToReplacementBaseline(cursor, mutation);
      else cursor.baselineMutations.push(mutation);
      // Even during comparison retain the journal for a possible ACK-driven
      // authoritative reinstall, but do not replay over newer live writes now.
      cursor.localMutations.push(mutation);
      if (cursor.comparisonStarted) cursor.localMutationIndex = cursor.localMutations.length;
    }
    if (this.remote) {
      let batch = this.pendingBatches[this.pendingBatches.length - 1];
      if (
        !batch
        || batch.mutations.length >= this.maxMutationsPerBatch
        || this.sealedBatchIds.has(batch.batchId)
        || !batchAcceptsMutation(batch, mutation)
      ) {
        batch = {
          batchId: createBatchId(),
          mutations: [],
          dedupeEpoch: 1,
          createdAtMs: Date.now(),
          submitted: false,
        };
        this.pendingBatches.push(batch);
      }
      batch.mutations.push(mutation);
      this.refreshBackpressure();
      this.scheduleSyncStatusPublish();
      this.scheduleRemoteFlush();
    }
    this.scheduleSave();
  }

  private scheduleSave() {
    this.dirty = true;
    if (!this.storage || !this.worldId || this.saveTimer !== null) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, this.saveDelayMs);
  }

  private scheduleRemoteFlush(delay = this.saveDelayMs) {
    if (!this.remote || this.sendingBatchId || (this.pendingBatches.length === 0 && !this.resyncRequired)) return;
    if (this.remoteRetryTimer !== null) return;
    this.remoteRetryTimer = setTimeout(() => {
      this.remoteRetryTimer = null;
      void this.flushNextRemoteBatch();
    }, delay);
  }

  private async flushNextRemoteBatch() {
    if (!this.remote || this.sendingBatchId || (this.pendingBatches.length === 0 && !this.resyncRequired)) return;
    const batch = this.pendingBatches[0];
    const retryingSubmission = batch?.submitted;
    if (batch) {
      this.sealedBatchIds.add(batch.batchId);
      if (!batch.submitted) {
        // Persist the uncertainty before sending. A crash or a lost response
        // must leave the exact batch available for a deduplicated retry.
        batch.submitted = true;
        this.dirty = true;
      }
    }
    // Reserve the batch while its IndexedDB transaction commits so another
    // zero-delay mutation timer cannot start a concurrent send of the same id.
    // The final resync also reserves the queue while its removal commits.
    this.sendingBatchId = batch?.batchId ?? 'resync';
    this.currentRetryDelayMs = 0;
    this.notifySyncStatus();
    this.flush();
    try {
      // flush() retains dirty on a synchronous storage failure. An unchanged
      // already-saved outbox needs no write, but still awaits IndexedDB below.
      if (this.storage && this.worldId && this.dirty) {
        throw new Error('The terrain outbox could not be saved to browser storage.');
      }
      await this.storage?.whenIdle?.();
    } catch (error) {
      // Never transmit an outbox batch that did not become durable. Keep its
      // stable id sealed and retry the same persistence operation later.
      this.dirty = true;
      this.sendingBatchId = null;
      console.warn('Space terrain batch is waiting for durable browser storage.', error);
      this.remoteFailureCount++;
      const delay = this.resolveRetryDelay(error);
      this.currentRetryDelayMs = delay;
      this.scheduleRemoteFlush(delay);
      this.notifySyncStatus();
      return;
    }
    if (!batch) {
      this.sendingBatchId = null;
      this.remoteFailureCount = 0;
      this.currentRetryDelayMs = 0;
      if (this.pendingBatches.length === 0) {
        this.resyncRequired = false;
        this.notifySyncStatus();
        this.onResyncRequired?.();
      } else {
        // A local edit may have arrived while the final storage write settled.
        this.scheduleRemoteFlush(this.remoteBatchDelayMs);
      }
      return;
    }
    try {
      const result = await this.remote.sendBatch(batch.batchId, batch.mutations, {
        dedupeEpoch: batch.dedupeEpoch,
        createdAtMs: batch.createdAtMs,
      });
      const quota = parseTerrainEditQuota((result as any)?.quota);
      if (quota) this.quota = quota;
      this.blockedCode = null;
      this.noteRemoteBatchResolution(batch.batchId, result);
      if (retryingSubmission) {
        // A recovered receipt can predate the snapshot loaded before replaying
        // the outbox. Reconcile those optimistic edits after the queue drains.
        const touched = new Set(batch.mutations.map(chunkKeyForMutation));
        this.resyncRequired ||= this.remote.chunks.some(chunk => {
          const key = `${chunk.chunk_x},${chunk.chunk_z}`;
          if (!touched.has(key)) return false;
          const revision = acknowledgedChunkRevision(result, key);
          return revision !== null && revision < chunk.revision;
        });
      }
      const index = this.pendingBatches.findIndex(item => item.batchId === batch.batchId);
      if (index >= 0) this.pendingBatches.splice(index, 1);
      this.sealedBatchIds.delete(batch.batchId);
      this.dirty = true;
      this.flush();
      this.sendingBatchId = null;
      this.remoteFailureCount = 0;
      this.currentRetryDelayMs = 0;
      this.acknowledgedBatches++;
      this.acknowledgedMutations += batch.mutations.length;
      this.refreshBackpressure();
      this.scheduleRemoteFlush(this.remoteBatchDelayMs);
      this.notifySyncStatus();
    } catch (error) {
      this.sendingBatchId = null;
      this.blockedCode = typeof (error as any)?.code === 'string' ? (error as any).code : null;
      if (this.blockedCode && SPLITTABLE_REJECTIONS.has(this.blockedCode) && this.splitRejectedBatch(batch)) {
        this.remoteFailureCount = 0;
        this.currentRetryDelayMs = 0;
        this.dirty = true;
        this.flush();
        this.refreshBackpressure();
        this.scheduleRemoteFlush();
        this.notifySyncStatus();
        return;
      }
      if (this.blockedCode && SPLITTABLE_REJECTIONS.has(this.blockedCode)) {
        (error as any).permanent = true;
      }
      if ((error as any)?.permanent === true) {
        this.noteRemoteBatchResolution(batch.batchId);
        const index = this.pendingBatches.findIndex(item => item.batchId === batch.batchId);
        if (index >= 0) this.pendingBatches.splice(index, 1);
        this.sealedBatchIds.delete(batch.batchId);
        this.remoteFailureCount = 0;
        this.currentRetryDelayMs = 0;
        // Preserve valid edits from split/remainder batches before reloading
        // authoritative terrain. The final pass awaits durable outbox removal.
        this.resyncRequired = true;
        this.dirty = true;
        this.flush();
        this.refreshBackpressure();
        this.notifySyncStatus();
        this.scheduleRemoteFlush(this.remoteBatchDelayMs);
        return;
      }
      console.warn('Space terrain batch remains queued for retry.', error);
      this.remoteFailureCount++;
      const delay = this.resolveRetryDelay(error);
      this.currentRetryDelayMs = delay;
      this.scheduleRemoteFlush(delay);
      this.notifySyncStatus();
    }
  }

  private pendingMutationCount() {
    let count = 0;
    for (const batch of this.pendingBatches) count += batch.mutations.length;
    return count;
  }

  private splitRejectedBatch(batch: PersistedMutationBatch) {
    if (batch.mutations.length <= 1) return false;
    const index = this.pendingBatches.findIndex(item => item.batchId === batch.batchId);
    if (index < 0) return false;
    const midpoint = Math.ceil(batch.mutations.length / 2);
    const split = (mutations: TerrainMutation[]): PersistedMutationBatch => ({
      batchId: createBatchId(),
      mutations,
      dedupeEpoch: 1,
      createdAtMs: batch.createdAtMs ?? Date.now(),
      submitted: false,
    });
    const first = split(batch.mutations.slice(0, midpoint));
    const second = split(batch.mutations.slice(midpoint));
    this.pendingBatches.splice(index, 1, first, second);
    for (const cursor of this.activeRemoteReplacements.values()) {
      const capturedIndex = cursor.pendingBatches.findIndex(captured => captured.batchId === batch.batchId);
      if (capturedIndex < 0) continue;
      const replacements = [first, second].flatMap(split => {
        const mutations = split.mutations.filter(mutation => chunkKeyForMutation(mutation) === cursor.chunkKey);
        return mutations.length > 0
          ? [{ batchId: split.batchId, mutations, state: 'pending' as const }]
          : [];
      });
      cursor.pendingBatches.splice(capturedIndex, 1, ...replacements);
    }
    this.sealedBatchIds.delete(batch.batchId);
    this.sealedBatchIds.add(first.batchId);
    this.sealedBatchIds.add(second.batchId);
    return true;
  }

  private refreshBackpressure() {
    if (!this.remote) {
      this.backpressured = false;
      return;
    }
    const pending = this.pendingMutationCount();
    if (this.backpressured) {
      if (pending <= OUTBOX_LOW_WATER_MUTATIONS) this.backpressured = false;
    } else if (pending >= OUTBOX_HIGH_WATER_MUTATIONS) {
      this.backpressured = true;
    }
  }

  private resolveRetryDelay(error: unknown) {
    const requested = Number((error as any)?.retryAfterMs);
    if (Number.isFinite(requested) && requested >= 0) {
      return Math.min(MAX_SERVER_RETRY_DELAY_MS, Math.max(REMOTE_RETRY_DELAY_MS, requested));
    }
    return Math.min(
      MAX_TRANSIENT_REMOTE_RETRY_DELAY_MS,
      REMOTE_RETRY_DELAY_MS * (2 ** Math.max(0, this.remoteFailureCount - 1))
    );
  }

  private scheduleSyncStatusPublish() {
    if (!this.onSyncStatus || this.syncStatusTimer !== null) return;
    this.syncStatusTimer = setTimeout(() => {
      this.syncStatusTimer = null;
      this.notifySyncStatus();
    }, 50);
  }

  private notifySyncStatus(force = false) {
    if (!this.onSyncStatus) return;
    const status = this.getSyncStatus();
    const key = JSON.stringify(status);
    if (!force && key === this.lastSyncStatusKey) return;
    this.lastSyncStatusKey = key;
    this.onSyncStatus(status);
  }

  private loadRemoteChunks(chunks: TerrainEditChunk[]) {
    for (const chunk of Array.isArray(chunks) ? chunks : []) {
      this.loadPackedEdits(chunk.standard, chunk.micro);
      this.loadStoredDecorations(chunk.decorations);
    }
  }

  private loadStoredDecorations(values: unknown) {
    if (!this.decorations || !Array.isArray(values)) return;
    for (const stored of values) {
      const value = parseStoredTerrainDecoration(stored);
      if (value && this.decorations.countInChunkOf(value.x, value.z) < MAX_TERRAIN_DECORATIONS_PER_CHUNK) {
        this.decorations.upsert(value);
      }
    }
  }

  private loadPackedEdits(standardInput: unknown, microInput: unknown) {
    const standard = Array.isArray(standardInput)
      ? standardInput.slice(0, MAX_STORED_STANDARD_EDITS)
      : [];
    for (const packed of standard) this.loadPackedStandardEdit(packed);

    const micro = Array.isArray(microInput)
      ? microInput.slice(0, MAX_STORED_MICRO_EDITS)
      : [];
    for (const packed of micro) this.loadPackedMicroEdit(packed);
  }

  private loadPackedStandardEdit(packed: unknown) {
    if (!Array.isArray(packed) || packed.length < 5) return;
    const x = finiteInteger(packed[0]);
    const y = finiteInteger(packed[1]);
    const z = finiteInteger(packed[2]);
    const block = finiteInteger(packed[3]);
    const color = finiteInteger(packed[4]);
    if (x === null || y === null || z === null || block === null || color === null) return;
    if (x < 0 || x >= TORUS_SIZE_X || y < 0 || y >= CHUNK_SIZE_Y || z < 0 || z >= TORUS_SIZE_Z) return;
    this.addStandardEdit({
      x, y, z,
      block: Math.max(0, Math.min(255, block)),
      color: color & 0xffffff,
      material: block === 0 ? VoxelMaterialIds.DEFAULT : normalizeVoxelMaterialId(packed[5]),
    });
  }

  private loadPackedMicroEdit(packed: unknown) {
    if (!Array.isArray(packed) || packed.length < 4) return;
    const mx = finiteInteger(packed[0]);
    const my = finiteInteger(packed[1]);
    const mz = finiteInteger(packed[2]);
    const color = finiteInteger(packed[3]);
    if (mx === null || my === null || mz === null || color === null) return;
    if (
      mx < 0 || mx >= TORUS_SIZE_X * MICRO_DIVISIONS
      || my < 0 || my >= CHUNK_SIZE_Y * MICRO_DIVISIONS
      || mz < 0 || mz >= TORUS_SIZE_Z * MICRO_DIVISIONS
    ) return;
    this.addMicroEdit({
      mx,
      my,
      mz,
      color: color & 0xffffff,
      part: typeof packed[4] === 'string' ? packed[4].slice(0, 64) : null,
      material: normalizeVoxelMaterialId(packed[5]),
    });
  }

  private loadLocalState() {
    if (!this.storage || !this.worldId) return;
    try {
      const currentRaw = this.storage.getItem(this.storageKey);
      if (currentRaw) {
        const payload = JSON.parse(currentRaw);
        if (payload?.version !== STORAGE_SCHEMA_VERSION || payload?.worldId !== this.worldId) return;
        if (!this.remote) {
          this.loadPackedEdits(payload.standard, payload.micro);
          this.loadStoredDecorations(payload.decorations);
        }
        this.loadPendingBatches(payload.pendingBatches);
        this.migrateLegacyEmissiveState();
        this.replayPendingBatches();
        return;
      }

    } catch (error) {
      console.warn('Space ignored an invalid persisted world-edit payload.', error);
      if (!this.remote) {
        this.standardEdits.clear();
        this.standardEditsByChunk.clear();
        this.microEdits.clear();
        this.microEditsByChunk.clear();
        this.decorations?.clear();
      }
      this.pendingBatches.length = 0;
    }
  }

  private migrateLegacyEmissiveState() {
    let migrated = false;
    for (const edit of this.standardEdits.values()) {
      if (edit.material === VoxelMaterialIds.LEGACY_EMISSIVE) {
        edit.material = VoxelMaterialIds.EMISSIVE;
        migrated = true;
      }
    }
    for (const edit of this.microEdits.values()) {
      if (edit.material === VoxelMaterialIds.LEGACY_EMISSIVE) {
        edit.material = VoxelMaterialIds.EMISSIVE;
        migrated = true;
      }
    }
    if (this.decorations) {
      for (const value of [...this.decorations.all()]) {
        if (value.materialId === VoxelMaterialIds.LEGACY_EMISSIVE) {
          this.decorations.upsert({ ...value, materialId: VoxelMaterialIds.EMISSIVE });
          migrated = true;
        }
      }
    }
    for (const batch of this.pendingBatches) {
      for (const mutation of batch.mutations) {
        if (
          (mutation.kind === 'set_standard' || mutation.kind === 'set_micro' || mutation.kind === 'set_decoration')
          && mutation.material === VoxelMaterialIds.LEGACY_EMISSIVE
        ) {
          mutation.material = VoxelMaterialIds.EMISSIVE;
          migrated = true;
        }
      }
    }
    if (migrated) {
      this.dirty = true;
      this.flush();
    }
  }

  private loadPendingBatches(input: unknown) {
    if (!Array.isArray(input)) return;
    for (const item of input) {
      if (
        !item
        || typeof item.batchId !== 'string'
        || !Array.isArray(item.mutations)
        || item.mutations.length < 1
        || item.mutations.length > MAX_SUPPORTED_TERRAIN_BATCH_MUTATIONS
      ) continue;
      const mutations = item.mutations
        .map((mutation: any) => this.sanitizeMutation(mutation))
        .filter(Boolean) as TerrainMutation[];
      if (mutations.length > 0) {
        const hasBoundedDedupeMetadata = item.dedupeEpoch === 1
          && Number.isFinite(Number(item.createdAtMs));
        const batch: PersistedMutationBatch = {
          batchId: item.batchId,
          mutations,
          dedupeEpoch: hasBoundedDedupeMetadata ? 1 : 0,
          createdAtMs: hasBoundedDedupeMetadata ? Math.floor(Number(item.createdAtMs)) : null,
          // Older outboxes did not record whether a request was attempted.
          submitted: item.submitted !== false,
        };
        if (batch.submitted) {
          this.pendingBatches.push(batch);
          this.sealedBatchIds.add(batch.batchId);
        } else {
          this.appendUnsubmittedBatch(batch);
        }
      }
    }
  }

  private appendUnsubmittedBatch(restored: PersistedMutationBatch) {
    let batch: PersistedMutationBatch | null = null;
    for (const mutation of restored.mutations) {
      if (
        !batch
        || batch.mutations.length >= this.maxMutationsPerBatch
        || !batchAcceptsMutation(batch, mutation)
      ) {
        batch = {
          ...restored,
          batchId: batch ? createBatchId() : restored.batchId,
          mutations: [],
        };
        this.pendingBatches.push(batch);
        this.sealedBatchIds.add(batch.batchId);
      }
      batch.mutations.push(mutation);
    }
  }

  private sanitizeMutation(mutation: any): TerrainMutation | null {
    if (mutation?.kind === 'set_standard') {
      const edit = this.normalizeStandardEdit(
        mutation.x, mutation.y, mutation.z, mutation.block, mutation.color, mutation.material
      );
      if (!edit) return null;
      const { material, ...cell } = edit;
      return { kind: 'set_standard', ...cell, ...(material === VoxelMaterialIds.DEFAULT ? {} : { material }) };
    }
    if (mutation?.kind === 'set_micro') {
      const edit = this.normalizeMicroEdit(
        mutation.mx, mutation.my, mutation.mz, mutation.color, mutation.part, mutation.material
      );
      return edit ? {
        kind: 'set_micro',
        mx: edit.mx,
        my: edit.my,
        mz: edit.mz,
        color: edit.color,
        ...(edit.part ? { part: edit.part } : {}),
        ...(edit.material !== VoxelMaterialIds.DEFAULT ? { material: edit.material } : {}),
      } : null;
    }
    if (mutation?.kind === 'remove_micro') {
      if (![mutation.mx, mutation.my, mutation.mz].every(value => Number.isFinite(Number(value)))) return null;
      const my = Math.floor(Number(mutation.my));
      if (my < 0 || my >= CHUNK_SIZE_Y * MICRO_DIVISIONS) return null;
      return {
        kind: 'remove_micro',
        mx: Math.floor(wrapMicroX(Number(mutation.mx))),
        my,
        mz: Math.floor(wrapMicroZ(Number(mutation.mz))),
      };
    }
    if (mutation?.kind === 'set_decoration') {
      const value = parseStoredTerrainDecoration(mutation);
      return value ? { kind: 'set_decoration', ...storedTerrainDecoration(value) } : null;
    }
    if (mutation?.kind === 'remove_decoration') {
      if (![mutation.x, mutation.y, mutation.z].every(value => Number.isSafeInteger(Number(value)))
        || typeof mutation.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(mutation.id)) return null;
      return {
        kind: 'remove_decoration', x: Math.floor(wrapX(Number(mutation.x))), y: Number(mutation.y),
        z: Math.floor(wrapZ(Number(mutation.z))), id: mutation.id,
      };
    }
    if (mutation?.kind === 'clear_micro_cell') {
      if (![mutation.x, mutation.y, mutation.z].every(value => Number.isFinite(Number(value)))) return null;
      const y = Math.floor(Number(mutation.y));
      if (y < 0 || y >= CHUNK_SIZE_Y) return null;
      return {
        kind: 'clear_micro_cell',
        x: Math.floor(wrapX(Number(mutation.x))),
        y,
        z: Math.floor(wrapZ(Number(mutation.z))),
      };
    }
    return null;
  }

  private replayPendingBatches() {
    for (const batch of this.pendingBatches) {
      for (const mutation of batch.mutations) this.applyMutationLocally(mutation);
    }
  }

  private replayPendingBatchesForReplacement(cursor: RemoteChunkReplacementCursor) {
    for (const batch of cursor.pendingBatches) {
      if (batch.state === 'resolved') continue;
      for (const mutation of batch.mutations) this.applyMutationLocally(mutation);
    }
  }

  private applyMutationLocally(mutation: TerrainMutation) {
    if (mutation.kind === 'set_decoration' || mutation.kind === 'remove_decoration') {
      this.applyDecorationMutation(mutation);
      return;
    }
    if (mutation.kind === 'set_standard') {
      const edit = this.normalizeStandardEdit(
        mutation.x, mutation.y, mutation.z, mutation.block, mutation.color, mutation.material
      );
      if (!edit) return;
      this.addStandardEdit(edit);
      if (edit.block !== 0) this.removeMicroStandardCellLocal(edit.x, edit.y, edit.z);
      else this.applyDecorationMutation(mutation);
      return;
    }
    if (mutation.kind === 'set_micro') {
      const edit = this.normalizeMicroEdit(
        mutation.mx, mutation.my, mutation.mz, mutation.color, mutation.part, mutation.material
      );
      if (edit) this.addMicroEdit(edit);
      return;
    }
    if (mutation.kind === 'remove_micro') {
      this.deleteMicroEdit(
        Math.floor(wrapMicroX(mutation.mx)),
        Math.floor(mutation.my),
        Math.floor(wrapMicroZ(mutation.mz))
      );
      return;
    }
    this.removeMicroStandardCellLocal(
      Math.floor(wrapX(mutation.x)),
      Math.floor(mutation.y),
      Math.floor(wrapZ(mutation.z))
    );
  }

  private installLifecycleFlush() {
    if (typeof window === 'undefined') return;
    window.addEventListener('pagehide', () => this.flush());
    window.addEventListener('beforeunload', () => this.flush());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.flush();
    });
  }
}
