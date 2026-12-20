import type { SurfaceZoneSnapshot } from '@entropydrop/space-engine/voxel/SurfaceZoneSnapshot.ts';
import type {
  SpaceSurfaceSnapshotRemote,
  SurfaceStreamOptions,
  SurfaceStreamProgressDetails,
} from './SpaceSurfaceSnapshot.ts';
import { createSurfaceDiskCache, MAX_SURFACE_MANIFEST_BYTES, type SurfaceByteCache } from './SurfaceDiskCache.ts';
import { SurfaceCacheWrites } from './SurfaceCacheWrites.ts';
import { parseSurfaceZoneSnapshot } from './SurfaceSnapshotCodec.ts';
import type {
  LocalSurfaceWorkerRequest,
  LocalSurfaceWorkerResponse,
} from './LocalDistantTerrainWorker.ts';

const ZONE_COUNT_X = 32;
const ZONE_COUNT_Z = 4;
const TOTAL_ZONES = ZONE_COUNT_X * ZONE_COUNT_Z;
const DEFAULT_DATA_BUDGET_BYTES = 4 * 1024 * 1024;
const POLL_ACTIVE_WINDOW_MS = 5_000;
const WORKER_YIELD_MS = 40;
const MAX_RECENT_ZONES_IN_MEMORY = 2;

interface LocalLodIndexEntry {
  sample_size: number;
  digest: string;
  byte_length: number;
}

interface LocalZoneIndexEntry {
  zone_x: number;
  zone_z: number;
  sample_size: number;
  digest: string;
  byte_length: number;
  lods: LocalLodIndexEntry[];
}

interface LocalSurfaceManifest {
  version: 1;
  seed: number;
  generator_version: number;
  zones: LocalZoneIndexEntry[];
}

export interface LocalDistantWorkerLike {
  onmessage: ((event: MessageEvent<LocalSurfaceWorkerResponse>) => any) | null;
  onerror: ((event: ErrorEvent) => any) | null;
  postMessage(message: LocalSurfaceWorkerRequest): void;
  terminate(): void;
}

export interface CreateLocalDistantTerrainOptions {
  byteCache?: SurfaceByteCache;
  createWorker?: () => LocalDistantWorkerLike;
  yieldMs?: number;
  now?: () => number;
}

function zoneKey(zoneX: number, zoneZ: number): string {
  return `${zoneX},${zoneZ}`;
}

function validDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function parseLocalManifest(raw: string, expectedSeed: number, expectedVersion: number): LocalZoneIndexEntry[] {
  const parsed = JSON.parse(raw) as Partial<LocalSurfaceManifest>;
  if (
    parsed?.version !== 1
    || parsed.seed !== expectedSeed
    || parsed.generator_version !== expectedVersion
    || !Array.isArray(parsed.zones)
  ) {
    return [];
  }
  const seen = new Set<string>();
  const zones: LocalZoneIndexEntry[] = [];
  for (const entry of parsed.zones) {
    if (
      !entry || typeof entry !== 'object'
      || !Number.isInteger(entry.zone_x) || entry.zone_x < 0 || entry.zone_x >= ZONE_COUNT_X
      || !Number.isInteger(entry.zone_z) || entry.zone_z < 0 || entry.zone_z >= ZONE_COUNT_Z
      || !Number.isInteger(entry.sample_size) || entry.sample_size < 1 || entry.sample_size > 64
      || !validDigest(entry.digest)
      || !Number.isSafeInteger(entry.byte_length) || entry.byte_length < 36
      || !Array.isArray(entry.lods)
    ) {
      continue;
    }
    const key = zoneKey(entry.zone_x, entry.zone_z);
    if (seen.has(key)) continue;
    const lods = entry.lods.filter(level =>
      level && typeof level === 'object'
      && Number.isInteger(level.sample_size) && level.sample_size >= 2 && level.sample_size <= 64
      && validDigest(level.digest)
      && Number.isSafeInteger(level.byte_length) && level.byte_length >= 36,
    );
    seen.add(key);
    zones.push({
      zone_x: entry.zone_x,
      zone_z: entry.zone_z,
      sample_size: entry.sample_size,
      digest: entry.digest,
      byte_length: entry.byte_length,
      lods,
    });
  }
  return zones;
}

function levelsCoarseToFine(entry: LocalZoneIndexEntry): LocalLodIndexEntry[] {
  return [
    { sample_size: entry.sample_size, digest: entry.digest, byte_length: entry.byte_length },
    ...entry.lods,
  ].sort((a, b) => b.sample_size - a.sample_size);
}

/**
 * Generates volumetric 3D distant terrain snapshots locally in a background Web Worker
 * and persists them into the isolated offline IndexedDB cache (zero server or S3 storage).
 */
export function createLocalDistantTerrainRemote(
  seed: number,
  generatorVersion: number,
  options: CreateLocalDistantTerrainOptions = {},
): SpaceSurfaceSnapshotRemote {
  const byteCache = options.byteCache ?? createSurfaceDiskCache();
  const yieldMs = options.yieldMs ?? WORKER_YIELD_MS;
  const now = options.now ?? (() => Date.now());
  const createWorker = options.createWorker ?? (() => new Worker(
    new URL('./LocalDistantTerrainWorker.ts', import.meta.url),
    { type: 'module', name: 'space-local-distant-terrain' },
  ));

  const manifestKey = JSON.stringify(['local-distant-v7', seed, generatorVersion]);
  const cacheWrites = new SurfaceCacheWrites((digest, bytes) => byteCache.put(digest, bytes));
  const readyZones = new Map<string, LocalZoneIndexEntry>();
  const installed = new Map<string, { digest: string; sampleSize: number }>();
  const overviews = new Map<string, { digest: string; zone: SurfaceZoneSnapshot }>();
  const recentRaw = new Map<string, Map<string, Uint8Array>>();
  const priorities = new Map<string, number>();

  let hydrated = false;
  let manifestWrites = Promise.resolve();
  let inFlight: ReturnType<SpaceSurfaceSnapshotRemote['loadAll']> | null = null;
  let clearingCache: Promise<void> | null = null;
  let worker: LocalDistantWorkerLike | null = null;
  let workerBusy = false;
  let workerTimer: ReturnType<typeof setTimeout> | undefined;
  let workerFailed = false;
  let restarts = 0;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const failures = new Map<string, { attempts: number; retryAt: number }>();
  function coolDown(key: string) {
    const attempts = (failures.get(key)?.attempts ?? 0) + 1;
    failures.set(key, { attempts, retryAt: now() + Math.min(30_000, 500 * 2 ** Math.min(6, attempts - 1)) });
  }
  let nextRequestId = 0;
  let activeRequestId = 0;
  let generationEpoch = 0;
  let lastPollAt = 0;
  let stopped = false;

  const allCoords: Array<[number, number]> = [];
  for (let x = 0; x < ZONE_COUNT_X; x++) {
    for (let z = 0; z < ZONE_COUNT_Z; z++) {
      allCoords.push([x, z]);
      priorities.set(zoneKey(x, z), Math.hypot(x - 16, z - 2));
    }
  }

  function stopWorker() {
    clearTimeout(watchdog);
    watchdog = undefined;
    if (workerTimer !== undefined) {
      clearTimeout(workerTimer);
      workerTimer = undefined;
    }
    workerBusy = false;
    activeRequestId = 0;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
      worker = null;
    }
  }

  function rememberRecentZone(key: string, levels: Map<string, Uint8Array>) {
    recentRaw.delete(key);
    recentRaw.set(key, levels);
    while (recentRaw.size > MAX_RECENT_ZONES_IN_MEMORY) {
      const oldest = recentRaw.keys().next().value;
      if (oldest === undefined) break;
      recentRaw.delete(oldest);
    }
  }

  function persistManifest() {
    const manifest: LocalSurfaceManifest = {
      version: 1,
      seed,
      generator_version: generatorVersion,
      zones: [...readyZones.values()],
    };
    const serialized = JSON.stringify(manifest);
    if (serialized.length > MAX_SURFACE_MANIFEST_BYTES) return;
    manifestWrites = manifestWrites
      .then(() => byteCache.putManifest?.(manifestKey, serialized))
      .catch(() => {});
  }

  function nextUnbakedZone(): [number, number] | null {
    let best: [number, number] | null = null;
    let bestPriority = Infinity;
    const time = now();
    for (const [x, z] of allCoords) {
      const key = zoneKey(x, z);
      if (readyZones.has(key) || (failures.get(key)?.retryAt ?? 0) > time) continue;
      const priority = priorities.get(key) ?? Infinity;
      if (priority < bestPriority) {
        bestPriority = priority;
        best = [x, z];
      }
    }
    return best;
  }

  function restartWorker() {
    stopWorker();
    if (++restarts > 3) {
      workerFailed = true;
      console.warn('Local distant terrain paused after repeated worker failures.');
      return;
    }
    wakeAfter(500 * 2 ** (restarts - 1));
  }

  function wakeAfter(delay: number) {
    workerTimer = setTimeout(() => {
      workerTimer = undefined;
      scheduleNextBake(true);
    }, Math.max(1, delay));
    workerTimer.unref?.();
  }

  function scheduleNextBake(immediate = false) {
    if (stopped || workerFailed || clearingCache || workerBusy) return;
    if (readyZones.size >= TOTAL_ZONES) {
      stopWorker();
      return;
    }
    if (now() - lastPollAt > POLL_ACTIVE_WINDOW_MS) {
      stopWorker();
      return;
    }
    if (workerTimer !== undefined) return;
    const dispatch = () => {
      workerTimer = undefined;
      if (stopped || workerFailed || clearingCache || workerBusy) return;
      if (now() - lastPollAt > POLL_ACTIVE_WINDOW_MS) {
        stopWorker();
        return;
      }
      const next = nextUnbakedZone();
      if (!next) {
        stopWorker();
        const earliest = Math.min(...Array.from(failures.values(), failure => failure.retryAt));
        if (Number.isFinite(earliest)) wakeAfter(earliest - now());
        return;
      }
      let activeWorker = worker;
      if (!activeWorker) {
        try {
          activeWorker = createWorker();
          worker = activeWorker;
        } catch {
          restartWorker();
          return;
        }
        const workerEpoch = generationEpoch;
        activeWorker.onmessage = event => {
          const data = event.data;
          if (stopped || workerEpoch !== generationEpoch || data.requestId !== activeRequestId) return;
          clearTimeout(watchdog);
          watchdog = undefined;
          workerBusy = false;
          activeRequestId = 0;
          restarts = 0;
          if (data.error || !data.levels?.length) {
            coolDown(zoneKey(data.zoneX, data.zoneZ));
            console.warn('Local distant terrain zone bake failed:', data.error || 'empty output');
            scheduleNextBake(false);
            return;
          }
          const key = zoneKey(data.zoneX, data.zoneZ);
          failures.delete(key);
          const sorted = [...data.levels].sort((a, b) => a.sampleSize - b.sampleSize);
          const finest = sorted[0];
          const recentMap = new Map<string, Uint8Array>();
          // Persist coarse-to-fine so the tiny 64m overview is durable first.
          const writePromises = [...sorted].reverse().map(level => {
            recentMap.set(level.digest, level.bytes);
            if (level.sampleSize === 64) {
              try {
                overviews.set(key, {
                  digest: level.digest,
                  zone: parseSurfaceZoneSnapshot(level.bytes),
                });
              } catch { /* Corrupted overview will be ignored. */ }
            }
            return cacheWrites.enqueue(level.digest, level.bytes);
          });
          rememberRecentZone(key, recentMap);
          readyZones.set(key, {
            zone_x: data.zoneX,
            zone_z: data.zoneZ,
            sample_size: finest.sampleSize,
            digest: finest.digest,
            byte_length: finest.byteLength,
            lods: sorted.slice(1).map(level => ({
              sample_size: level.sampleSize,
              digest: level.digest,
              byte_length: level.byteLength,
            })),
          });
          void Promise.all(writePromises).then(() => {
            if (!stopped && workerEpoch === generationEpoch) persistManifest();
          });
          scheduleNextBake(false);
        };
        activeWorker.onerror = event => {
          if (workerEpoch !== generationEpoch || worker !== activeWorker || stopped) return;
          console.warn('Local distant terrain worker stopped:', event.message || 'worker error');
          restartWorker();
        };
      }
      workerBusy = true;
      activeRequestId = ++nextRequestId;
      const requestId = activeRequestId;
      watchdog = setTimeout(() => {
        if (requestId !== activeRequestId) return;
        coolDown(zoneKey(...next));
        restartWorker();
      }, 60_000);
      watchdog.unref?.();
      try {
        activeWorker.postMessage({ requestId, seed, version: generatorVersion, zoneX: next[0], zoneZ: next[1] });
      } catch {
        restartWorker();
      }
    };
    if (immediate || yieldMs <= 0) {
      dispatch();
    } else {
      workerTimer = setTimeout(dispatch, yieldMs);
      workerTimer.unref?.();
    }
  }

  async function ensureHydrated() {
    if (hydrated) return;
    hydrated = true;
    try {
      const raw = await byteCache.getManifest?.(manifestKey);
      if (!raw || raw.length > MAX_SURFACE_MANIFEST_BYTES) return;
      for (const entry of parseLocalManifest(raw, seed, generatorVersion)) {
        readyZones.set(zoneKey(entry.zone_x, entry.zone_z), entry);
      }
    } catch { /* Corrupt or unavailable local manifest starts fresh. */ }
  }

  async function readZoneLevel(key: string, level: LocalLodIndexEntry): Promise<SurfaceZoneSnapshot | null> {
    if (level.sample_size === 64) {
      const cachedOverview = overviews.get(key);
      if (cachedOverview?.digest === level.digest) return cachedOverview.zone;
    }
    const recentBytes = recentRaw.get(key)?.get(level.digest);
    const bytes = recentBytes ?? await byteCache.get(level.digest).catch(() => undefined);
    if (!bytes || bytes.byteLength !== level.byte_length) return null;
    try {
      const parsed = parseSurfaceZoneSnapshot(bytes);
      if (parsed.seed !== seed || parsed.terrainGeneratorVersion !== generatorVersion) return null;
      if (level.sample_size === 64) overviews.set(key, { digest: level.digest, zone: parsed });
      return parsed;
    } catch {
      await byteCache.remove(level.digest).catch(() => {});
      return null;
    }
  }

  function updatePriorities(streamOptions?: SurfaceStreamOptions) {
    if (!streamOptions?.getZoneDemand) return;
    for (const [x, z] of allCoords) {
      const demand = streamOptions.getZoneDemand(x, z);
      priorities.set(zoneKey(x, z), Number.isFinite(demand.priority) ? demand.priority : Infinity);
    }
  }

  function selectTargets(streamOptions?: SurfaceStreamOptions): Map<string, LocalLodIndexEntry> {
    const targets = new Map<string, LocalLodIndexEntry>();
    const candidates = [...readyZones.values()].map(entry => {
      const key = zoneKey(entry.zone_x, entry.zone_z);
      const demand = streamOptions?.getZoneDemand(entry.zone_x, entry.zone_z)
        ?? { sampleSize: entry.sample_size, priority: priorities.get(key) ?? 0 };
      const available = levelsCoarseToFine(entry);
      targets.set(key, available[0]);
      const previous = installed.get(key);
      const priority = demand.priority - (previous && previous.sampleSize < 64
        ? Math.min(128, Math.max(0, demand.priority) * 0.1) : 0);
      const sampleSize = Math.min(demand.sampleSize, previous?.sampleSize ?? 64);
      return { key, sampleSize, available, priority, index: 0 };
    }).sort((a, b) => a.priority - b.priority);

    let refinementBytes = 0;
    const budget = streamOptions?.getDataBudgetBytes?.() ?? DEFAULT_DATA_BUDGET_BYTES;
    for (let round = 0; round < 6; round++) {
      for (const candidate of candidates) {
        const current = candidate.available[candidate.index];
        const next = candidate.available[candidate.index + 1];
        if (!next || current.sample_size <= candidate.sampleSize) continue;
        const cost = next.byte_length - current.byte_length;
        if (candidate.available[0].sample_size === 64 && refinementBytes + cost > budget) continue;
        refinementBytes += cost;
        candidate.index++;
        targets.set(candidate.key, next);
      }
    }
    return targets;
  }

  const run: SpaceSurfaceSnapshotRemote['loadAll'] = async (onZone, _onZoneRemoved, streamOptions) => {
    const signal = streamOptions?.signal;
    signal?.throwIfAborted();
    lastPollAt = now();
    updatePriorities(streamOptions);
    await ensureHydrated();
    signal?.throwIfAborted();

    // Always kick off background generation immediately without blocking entry.
    scheduleNextBake(true);

    const targets = streamOptions?.overviewOnly ? null : selectTargets(streamOptions);
    const orderedEntries = [...readyZones.values()].sort(
      (a, b) => (priorities.get(zoneKey(a.zone_x, a.zone_z)) ?? Infinity)
        - (priorities.get(zoneKey(b.zone_x, b.zone_z)) ?? Infinity),
    );

    const makeDetails = (phase: SurfaceStreamProgressDetails['phase'], completedFiles: number, totalFiles: number): SurfaceStreamProgressDetails => ({
      phase,
      availableZones: readyZones.size,
      completedFiles,
      totalFiles,
      processedBytes: 0,
      totalBytes: 0,
      cacheHits: 0,
      cacheBytes: 0,
      downloadedFiles: 0,
      downloadedBytes: 0,
      reading: 0,
      downloading: 0,
      verifying: 0,
      preparing: 0,
    });

    let loaded = 0;
    let evicted = false;
    for (const entry of orderedEntries) {
      signal?.throwIfAborted();
      const key = zoneKey(entry.zone_x, entry.zone_z);
      const levels = levelsCoarseToFine(entry);
      const current = installed.get(key);
      const desired = streamOptions?.overviewOnly ? levels[0] : (targets?.get(key) ?? levels[0]);
      if (current && current.digest === desired.digest && current.sampleSize === desired.sample_size) {
        continue;
      }

      // Try desired level first, falling back to coarser cached levels if browser LRU evicted fine bytes.
      const candidates = streamOptions?.overviewOnly
        ? levels
        : levels.filter(level => level.sample_size >= desired.sample_size).reverse();
      let zone: SurfaceZoneSnapshot | null = null;
      let chosen: LocalLodIndexEntry | null = null;
      for (const candidate of candidates) {
        if (current && current.digest === candidate.digest && current.sampleSize === candidate.sample_size) {
          chosen = candidate;
          break;
        }
        const parsed = await readZoneLevel(key, candidate);
        if (parsed) {
          zone = parsed;
          chosen = candidate;
          break;
        }
      }

      if (!chosen) {
        // All cached LODs for this zone were evicted; queue it for transparent re-generation.
        readyZones.delete(key);
        installed.delete(key);
        overviews.delete(key);
        recentRaw.delete(key);
        evicted = true;
        continue;
      }
      if (zone) {
        onZone(zone);
        installed.set(key, { digest: chosen.digest, sampleSize: chosen.sample_size });
        loaded++;
      }
    }

    if (evicted) {
      persistManifest();
      scheduleNextBake(false);
    }

    const complete = readyZones.size >= TOTAL_ZONES && installed.size >= TOTAL_ZONES;
    if (!streamOptions?.overviewOnly && !workerFailed && readyZones.size < TOTAL_ZONES) {
      streamOptions?.onProgress?.({
        loadedZones: installed.size,
        totalZones: TOTAL_ZONES,
        details: makeDetails('detail', readyZones.size, TOTAL_ZONES),
      });
    } else {
      streamOptions?.onProgress?.({
        loadedZones: installed.size,
        totalZones: TOTAL_ZONES,
        details: makeDetails('complete', readyZones.size, TOTAL_ZONES),
      });
    }

    return {
      loaded,
      coverageComplete: installed.size >= TOTAL_ZONES,
      ...(workerFailed ? { generationPaused: true } : {}),
      complete,
    };
  };

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', () => {
      stopped = true;
      generationEpoch++;
      stopWorker();
    });
    window.addEventListener('pageshow', event => {
      if (!event.persisted || !stopped) return;
      stopped = false;
      restarts = 0;
      workerFailed = false;
      lastPollAt = now();
      scheduleNextBake();
    });
  }

  const remote: SpaceSurfaceSnapshotRemote = {
    clearCache() {
      if (clearingCache) return clearingCache;
      clearingCache = (async () => {
        generationEpoch++;
        stopWorker();
        await inFlight?.catch(() => {});
        await Promise.all([cacheWrites.drain(), manifestWrites]);
        const digests = new Set<string>();
        for (const entry of readyZones.values()) {
          digests.add(entry.digest);
          for (const level of entry.lods) digests.add(level.digest);
        }
        await byteCache.clearWorldSnapshots?.(manifestKey, digests);
        failures.clear();
        restarts = 0;
        readyZones.clear();
        installed.clear();
        overviews.clear();
        recentRaw.clear();
        hydrated = true;
        workerFailed = false;
      })().finally(() => { clearingCache = null; });
      return clearingCache;
    },
    loadAll(onZone, onZoneRemoved, streamOptions) {
      if (clearingCache) {
        return clearingCache.catch(() => {}).then(() => remote.loadAll(onZone, onZoneRemoved, streamOptions));
      }
      if (inFlight) return inFlight;
      inFlight = run(onZone, onZoneRemoved, streamOptions).finally(() => { inFlight = null; });
      return inFlight;
    },
  };

  return remote;
}
