import { ASTRA_LAYOUT_REVISION } from '@entropydrop/space-engine/worldgen/astra63/AstraSites.ts';
import { ASTRA_CITY_ZONE, ASTRA_OVERLOOK_ZONES, TERRAIN_GENERATOR_ASTRA } from '@entropydrop/space-engine/worldgen/astra63/AstraSpec.ts';
import type { SurfaceZoneSnapshot } from '@entropydrop/space-engine/voxel/SurfaceZoneSnapshot.ts';
import type {
  SpaceSurfaceSnapshotRemote,
  SurfaceStreamOptions,
  SurfaceStreamProgressDetails,
} from './SpaceSurfaceSnapshot.ts';
import { createSurfaceDiskCache, MAX_SURFACE_MANIFEST_BYTES, type SurfaceByteCache } from './SurfaceDiskCache.ts';
import { selectSurfaceLevels } from './SurfaceRefinement.ts';
import { createSurfaceCacheWrites, surfaceByteLength, type SurfaceBytes } from './SurfaceCacheWrites.ts';
import { parseSurfaceZoneSnapshot, STREAM_SURFACE_BYTES } from './SurfaceSnapshotCodec.ts';
import { parseLocalSurfaceZone } from './SurfaceSnapshotWorkerClient.ts';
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
  /** Player coordinates in metres, used to warm adjacent Astra zones. */
  entry?: { x: number; z: number };
  byteCache?: SurfaceByteCache;
  createWorker?: () => LocalDistantWorkerLike;
  yieldMs?: number;
  now?: () => number;
}

export function astraEntryZones(x: number, z: number): ReadonlyArray<readonly [number, number]> {
  if (Math.abs(x-8192)<100 && Math.abs(z-1024)<110) return ASTRA_OVERLOOK_ZONES;
  const u = Math.floor(x/512), v = Math.floor(z/512);
  const a = (u + (x-u*512 < 256 ? -1 : 1) + ZONE_COUNT_X) % ZONE_COUNT_X;
  const b = (v + (z-v*512 < 256 ? -1 : 1) + ZONE_COUNT_Z) % ZONE_COUNT_Z;
  return [[u,v],[a,v],[u,b],[a,b]];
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

  const manifestKey = JSON.stringify(generatorVersion === TERRAIN_GENERATOR_ASTRA
    ? ['local-distant-v7', seed, generatorVersion, ASTRA_LAYOUT_REVISION]
    : ['local-distant-v7', seed, generatorVersion]);
  const cacheWrites = createSurfaceCacheWrites(byteCache);
  const readyZones = new Map<string, LocalZoneIndexEntry>();
  const installed = new Map<string, { digest: string; sampleSize: number }>();
  const overviews = new Map<string, { digest: string; zone: SurfaceZoneSnapshot }>();
  const recentRaw = new Map<string, Map<string, SurfaceBytes>>();
  // A cold survey needs four zones before the first draw. Hold those exact
  // buffers across worker completions even when IndexedDB writes are slow.
  const entryZones = new Set<string>();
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

  function rememberRecentZone(key: string, levels: Map<string, SurfaceBytes>) {
    recentRaw.delete(key);
    recentRaw.set(key, levels);
    trimRecentZones();
  }

  function trimRecentZones() {
    for (const key of recentRaw.keys()) {
      if (recentRaw.size <= MAX_RECENT_ZONES_IN_MEMORY) break;
      if (!entryZones.has(key)) recentRaw.delete(key);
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
          const recentMap = new Map<string, SurfaceBytes>();
          // Persist coarse-to-fine so the tiny 64m overview is durable first.
          const writePromises = [...sorted].reverse().map(level => {
            recentMap.set(level.digest, level.bytes);
            if (level.sampleSize === 64 && level.bytes instanceof Uint8Array) {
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
    const recent = recentRaw.get(key)?.get(level.digest);
    let parsed: SurfaceZoneSnapshot | undefined;
    if (!recent && level.byte_length >= STREAM_SURFACE_BYTES) {
      parsed = await byteCache.getLocalZone?.(level.digest, level.byte_length).catch(() => undefined);
    }
    try {
      if (!parsed) {
        const bytes = recent ?? await byteCache.get(level.digest).catch(() => undefined);
        if (!bytes || surfaceByteLength(bytes) !== level.byte_length) return null;
        parsed = await parseLocalSurfaceZone(bytes);
      }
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
    const requests = [...readyZones.values()].map(entry => {
      const key = zoneKey(entry.zone_x, entry.zone_z);
      let demand = streamOptions?.getZoneDemand(entry.zone_x, entry.zone_z)
        ?? { sampleSize: entry.sample_size, priority: priorities.get(key) ?? 0 };
      if (streamOptions?.overviewOnly && generatorVersion === TERRAIN_GENERATOR_ASTRA && !entryZones.has(key)) {
        // On a return trip, cached terrain can sit directly behind the four
        // detailed entry zones. A uniform 64 m overview there builds a wall
        // across the skyline. Spend only the existing budget, doubling the
        // cell size for every doubling of wrap-aware viewing distance.
        let limit = 4;
        while (limit < 64 && demand.priority > limit * 128) limit *= 2;
        demand = { ...demand, sampleSize: Math.max(limit, demand.sampleSize) };
      }
      return { key, demand, available: levelsCoarseToFine(entry), previous: installed.get(key) };
    });
    const budget = streamOptions?.getDataBudgetBytes?.() ?? DEFAULT_DATA_BUDGET_BYTES;
    return selectSurfaceLevels(requests, budget, generatorVersion);
  }

  const run: SpaceSurfaceSnapshotRemote['loadAll'] = async (onZone, _onZoneRemoved, streamOptions) => {
    const signal = streamOptions?.signal;
    signal?.throwIfAborted();
    lastPollAt = now();
    updatePriorities(streamOptions);
    await ensureHydrated();
    signal?.throwIfAborted();

    // On a cold offline entry the generic 64 m overview would replace the
    // suspended city with solid columns. Overlap the four visible districts
    // with near terrain preparation, bounded even on a slow or failed worker.
    const survey = generatorVersion === TERRAIN_GENERATOR_ASTRA && streamOptions?.overviewOnly
      && (options.entry || streamOptions.getZoneDemand(ASTRA_CITY_ZONE.x, ASTRA_CITY_ZONE.z).priority < 192);
    if (survey) {
      const zones = options.entry ? astraEntryZones(options.entry.x,options.entry.z) : ASTRA_OVERLOOK_ZONES;
      for (const [x,z] of zones) {
        const key = zoneKey(x,z);
        entryZones.add(key);
        priorities.set(key,entryZones.size - 10);
      }
    }
    scheduleNextBake(true);
    if (survey) {
      const until = performance.now() + 6500;
      while (!workerFailed && !stopped && !failures.size && performance.now() < until) {
        const done = [...entryZones].filter(key => readyZones.has(key)).length;
        if (done === entryZones.size) break;
        signal?.throwIfAborted();
        lastPollAt = now();
        streamOptions.onProgress?.({ loadedZones: done, totalZones: entryZones.size });
        await new Promise(resolve => setTimeout(resolve, 60));
      }
    }

    const targets = streamOptions?.overviewOnly && !survey ? null : selectTargets(streamOptions);
    // Most polls move only a few districts to a different level. Sort and
    // build fallback lists only for zones that need an installation.
    const pending = [];
    for (const [key, entry] of readyZones) {
      const current = installed.get(key);
      const desired = targets?.get(key) ?? levelsCoarseToFine(entry)[0];
      if (current && current.digest === desired.digest && current.sampleSize === desired.sample_size) continue;
      pending.push({ key, entry, desired, priority: priorities.get(key) ?? Infinity });
    }
    pending.sort((a, b) => a.priority - b.priority);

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
    for (const { key, entry, desired } of pending) {
      signal?.throwIfAborted();
      const levels = levelsCoarseToFine(entry);
      const current = installed.get(key);
      // Try desired level first, falling back to coarser cached levels if browser LRU evicted fine bytes.
      const candidates = !targets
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
        signal?.throwIfAborted();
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
      inFlight = run(onZone, onZoneRemoved, streamOptions).finally(() => {
        entryZones.clear();
        trimRecentZones();
        inFlight = null;
      });
      return inFlight;
    },
  };

  return remote;
}
