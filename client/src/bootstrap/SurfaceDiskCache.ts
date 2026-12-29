import type { SurfaceZoneSnapshot } from '@entropydrop/space-engine/voxel/SurfaceZoneSnapshot.ts';
import { defaultSpaceStorageNamespace } from './SpaceStorageNamespace.ts';
import { ACCOUNTING, MANIFESTS, META, STORE, TOTAL, createSurfaceCacheStore } from './SurfaceCacheStore.ts';
import { SurfaceCacheWrites, surfaceByteLength, type SurfaceBytes } from './SurfaceCacheWrites.ts';
import {
  encodeSurfaceCacheRecord,
  decodeSurfaceCacheRecord,
  MAX_SURFACE_ZONE_BYTES,
  type SurfaceCacheRecord,
} from './SurfaceSnapshotCodec.ts';
import {
  prepareSurfaceCacheWrite,
  readLocalZoneOffThread,
  decodeSurfaceCacheRecordOffThread,
} from './SurfaceSnapshotWorkerClient.ts';
export { encodeSurfaceCacheRecord, decodeSurfaceCacheRecord, type SurfaceCacheRecord };

/** Optional, content-addressed cache. Previously authenticated manifests can
 * restore terrain while revalidating; bytes are always checked by digest. */
export interface SurfaceByteCache {
  get(digest: string): Promise<Uint8Array | undefined>;
  /** Local bakes only. Network snapshots must still verify their digest. */
  getLocalZone?(digest: string, expectedLength: number): Promise<SurfaceZoneSnapshot | undefined>;
  put(digest: string, bytes: Uint8Array): Promise<void>;
  putBlob?(digest: string, bytes: Blob): Promise<void>;
  remove(digest: string): Promise<void>;
  getManifest?(key: string): Promise<string | undefined>;
  putManifest?(key: string, manifest: string): Promise<void>;
  clearWorldSnapshots?(key: string, currentDigests: ReadonlySet<string>): Promise<void>;
}

export const MAX_SURFACE_MANIFEST_BYTES = 512 * 1024;
const MAX_CACHED_MANIFESTS = 16;
const MiB = 1024 * 1024;
// Match the snapshot decoder's per-zone limit, including after decompression.
const MAX_ENTRY_BYTES = MAX_SURFACE_ZONE_BYTES;

export function surfaceDiskBudget(quota?: number): number {
  // Share quota with edits, inventory and other site storage. Never request
  // persistent-storage permission or fill the disk unconditionally.
  return Math.max(0, Math.min(2048 * MiB, Number.isFinite(quota) ? quota! * 0.2 : 512 * MiB));
}

function manifestDigests(serialized: string): string[] {
  try {
    const { zones } = JSON.parse(serialized) as { zones?: Array<{
      digest?: unknown;
      lods?: Array<{ digest?: unknown } | null>;
    }> };
    if (!Array.isArray(zones)) return [];
    return zones.flatMap(zone => zone && typeof zone === 'object'
      ? [zone.digest, ...(Array.isArray(zone.lods) ? zone.lods.map(level => level?.digest) : [])]
      : []).filter((digest): digest is string => typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest));
  } catch { return []; }
}

export function createSurfaceDiskCache(): SurfaceByteCache {
  const namespace = defaultSpaceStorageNamespace();
  const { open, transact, withTotal, read, write } = createSurfaceCacheStore(namespace);
  const touches = new Map<string, number>();
  let touchTimer: ReturnType<typeof setTimeout> | undefined;
  function touch(digest: string) {
    touches.set(digest, Date.now());
    if (touchTimer !== undefined) return;
    touchTimer = setTimeout(() => {
      touchTimer = undefined;
      const batch = [...touches];
      touches.clear();
      void transact<void>([META], 'readwrite', transaction => {
        const meta = transaction.objectStore(META);
        for (const [key, accessed] of batch) {
          const request = meta.get(key);
          request.onsuccess = () => {
            // Eviction/removal may have happened while the touch was queued.
            if (request.result) meta.put({ ...request.result, accessed });
          };
        }
      });
    }, 250);
    touchTimer.unref?.();
  }
  const writes = new SurfaceCacheWrites<SurfaceBytes>(async (digest, bytes) => {
    if (surfaceByteLength(bytes) > MAX_ENTRY_BYTES || !await open()) return;
    let quota: number | undefined;
    try { quota = (await navigator.storage?.estimate())?.quota; } catch { /* optional */ }
    const budget = surfaceDiskBudget(quota);
    if (budget === 0) return;
    const row = await prepareSurfaceCacheWrite(digest, bytes, namespace, budget);
    if (row) await write(row, budget);
  });
  const cache: SurfaceByteCache = {
    async getManifest(key) {
      return transact<string>([MANIFESTS], 'readwrite', (transaction, result) => {
        const store = transaction.objectStore(MANIFESTS);
        const request = store.get(key);
        request.onsuccess = () => {
          const row = request.result;
          if (typeof row?.manifest !== 'string' || row.manifest.length > MAX_SURFACE_MANIFEST_BYTES) return;
          result(row.manifest);
          store.put({ ...row, accessed: Date.now() });
        };
      });
    },
    async putManifest(key, manifest) {
      if (new TextEncoder().encode(manifest).byteLength > MAX_SURFACE_MANIFEST_BYTES) return;
      await transact<void>([MANIFESTS], 'readwrite', transaction => {
        const store = transaction.objectStore(MANIFESTS);
        store.put({ key, manifest, accessed: Date.now() });
        const count = store.count();
        count.onsuccess = () => {
          let remaining = count.result - MAX_CACHED_MANIFESTS;
          if (remaining <= 0) return;
          const cursor = store.index('accessed').openCursor();
          cursor.onsuccess = () => {
            const entry = cursor.result;
            if (!entry || remaining <= 0) return;
            if (entry.primaryKey !== key) { entry.delete(); remaining--; }
            if (remaining > 0) entry.continue();
          };
        };
      });
    },
    async clearWorldSnapshots(key, currentDigests) {
      await writes.drain();
      if (!await open()) return;
      const cleared = await transact<boolean>([MANIFESTS, STORE, META, ACCOUNTING], 'readwrite', (transaction, result) => {
        const manifests = transaction.objectStore(MANIFESTS);
        const request = manifests.getAll();
        request.onsuccess = () => {
          const digests = new Set(currentDigests);
          const retained = new Set<string>();
          for (const row of request.result) {
            const destination = row.key === key ? digests : retained;
            for (const digest of manifestDigests(row.manifest)) destination.add(digest);
          }
          for (const digest of retained) digests.delete(digest);
          manifests.delete(key);
          if (!digests.size) { result(true); return; }
          const store = transaction.objectStore(STORE), meta = transaction.objectStore(META);
          withTotal(transaction, total => {
            let remaining = digests.size;
            for (const digest of digests) {
              touches.delete(digest);
              const entry = meta.get(digest);
              entry.onsuccess = () => {
                total -= Number(entry.result?.size) || 0;
                store.delete(digest);
                meta.delete(digest);
                if (--remaining === 0) {
                  transaction.objectStore(ACCOUNTING).put(Math.max(0, total), TOTAL);
                  result(true);
                }
              };
            }
          });
        };
      });
      if (!cleared) throw new Error('Could not clear local terrain snapshots.');
    },
    async getLocalZone(digest, expectedLength) {
      const zone = await readLocalZoneOffThread(namespace, digest, expectedLength);
      if (zone) touch(digest);
      return zone;
    },
    async get(digest) {
      // Large blob reads use readonly transactions; LRU touches are batched.
      const row = await read(digest);
      if (!row) return undefined;
      const bytes = await decodeSurfaceCacheRecordOffThread(row).catch(() => undefined);
      if (!bytes) { await cache.remove(digest); return undefined; }
      touch(digest);
      // Mark even incompressible rows as migrated, avoiding recompression on
      // every read. This shares the bounded background-write queue.
      if (row.encodingVersion !== 1 && bytes.byteLength >= 1024) void writes.enqueue(digest, bytes);
      return bytes;
    },
    put: (digest, bytes) => writes.enqueue(digest, bytes),
    putBlob: (digest, bytes) => writes.enqueue(digest, bytes),
    async remove(digest) {
      touches.delete(digest);
      await transact<void>([STORE, META, ACCOUNTING], 'readwrite', transaction => {
        const meta = transaction.objectStore(META);
        withTotal(transaction, total => {
          const request = meta.get(digest);
          request.onsuccess = () => {
            transaction.objectStore(STORE).delete(digest);
            meta.delete(digest);
            transaction.objectStore(ACCOUNTING).put(Math.max(0, total - (Number(request.result?.size) || 0)), TOTAL);
          };
        });
      });
    },
  };
  return cache;
}
