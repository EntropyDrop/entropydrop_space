/** Optional cache writes retain at most this many uncompressed bytes, including
 * the active write. Saturation drops cache work, never terrain publication. */
export const MAX_PENDING_SURFACE_CACHE_BYTES = 64 * 1024 * 1024;

/** Large offline bakes are immutable and shared between two worker readers. */
export type SurfaceBytes = Uint8Array | Blob;

export function surfaceByteLength(bytes: SurfaceBytes) {
  return bytes instanceof Uint8Array ? bytes.byteLength : bytes.size;
}

export async function readSurfaceBytes(bytes: SurfaceBytes) {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(await bytes.arrayBuffer());
}

export function createSurfaceCacheWrites(cache: Pick<import('./SurfaceDiskCache.ts').SurfaceByteCache, 'put' | 'putBlob'>) {
  return new SurfaceCacheWrites<SurfaceBytes>(async (digest, bytes) => {
    if (!(bytes instanceof Uint8Array) && cache.putBlob) return cache.putBlob(digest, bytes);
    return cache.put(digest, await readSurfaceBytes(bytes));
  });
}

export class SurfaceCacheWrites<T extends SurfaceBytes = Uint8Array> {
  private readonly pending = new Map<string, Promise<void>>();
  private tail = Promise.resolve();
  private retainedBytes = 0;
  private readonly write: (digest: string, bytes: T) => Promise<void>;
  readonly byteLimit: number;
  readonly entryLimit: number;

  constructor(
    write: (digest: string, bytes: T) => Promise<void>,
    byteLimit = MAX_PENDING_SURFACE_CACHE_BYTES,
    entryLimit = 128,
  ) {
    this.write = write;
    this.byteLimit = byteLimit;
    this.entryLimit = entryLimit;
  }

  get pendingBytes() { return this.retainedBytes; }
  get pendingEntries() { return this.pending.size; }

  drain() { return this.tail; }

  enqueue(digest: string, bytes: T): Promise<void> {
    const existing = this.pending.get(digest);
    if (existing) return existing;
    const size = surfaceByteLength(bytes);
    if (this.pending.size >= this.entryLimit || this.retainedBytes + size > this.byteLimit) {
      return Promise.resolve();
    }
    this.retainedBytes += size;
    const result = this.tail.then(() => this.write(digest, bytes))
      .catch(() => { /* Caching must never fail a terrain load. */ })
      .finally(() => {
        this.retainedBytes -= size;
        this.pending.delete(digest);
      });
    this.pending.set(digest, result);
    this.tail = result;
    return result;
  }
}
