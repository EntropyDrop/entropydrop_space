import type { SpaceStorageNamespace } from './SpaceStorageNamespace.ts';
import type { SurfaceZoneSnapshot } from '@entropydrop/space-engine/voxel/SurfaceZoneSnapshot.ts';
import { sha256Hex } from './NetworkSafety.ts';
import { readSurfaceBytes, surfaceByteLength, type SurfaceBytes } from './SurfaceCacheWrites.ts';
import {
  assembleSurfaceBytes,
  decodeSurfaceCacheRecord,
  encodeSurfaceCacheRecord,
  parseSurfaceZoneSnapshot,
  type SurfaceCacheRecord,
} from './SurfaceSnapshotCodec.ts';

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
}

// Blink's CompressionStream / DecompressionStream executes zlib synchronously
// in microtasks on the calling thread. Running snapshot codec work in a module
// worker keeps 12+ MiB fine zones off the 120 Hz render thread.
let surfaceWorker: Worker | null = null;
let surfaceWorkerDisabled = false;
let nextRequestId = 0;
const pending = new Map<number, PendingRequest>();

function rejectPending(error: Error) {
  for (const request of pending.values()) request.reject(error);
  pending.clear();
}

function getSurfaceWorker(): Worker | null {
  if (surfaceWorkerDisabled) return null;
  if (surfaceWorker) return surfaceWorker;
  if (typeof document === 'undefined' || typeof Worker !== 'function') return null;
  try {
    surfaceWorker = new Worker(new URL('./SurfaceSnapshotWorker.ts', import.meta.url), {
      type: 'module',
      name: 'space-surface-snapshot',
    });
    surfaceWorker.onmessage = event => {
      const id = Number(event.data?.id);
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (event.data?.ok) entry.resolve(event.data);
      else entry.reject(new Error(event.data?.error || 'Surface snapshot worker failed.'));
    };
    surfaceWorker.onerror = event => {
      const error = new Error(event.message || 'Surface snapshot worker stopped unexpectedly.');
      rejectPending(error);
      surfaceWorker?.terminate();
      surfaceWorker = null;
      surfaceWorkerDisabled = true;
    };
    return surfaceWorker;
  } catch {
    surfaceWorker = null;
    surfaceWorkerDisabled = true;
    return null;
  }
}

function callWorker<T>(message: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> | null {
  const worker = getSurfaceWorker();
  if (!worker) return null;
  const id = ++nextRequestId;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try {
      worker.postMessage({ ...message, id }, transfer);
    } catch (error) {
      pending.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function transferableBuffer(bytes: Uint8Array): Transferable[] {
  return bytes.byteOffset === 0
    && bytes.buffer instanceof ArrayBuffer
    && bytes.byteLength === bytes.buffer.byteLength
    ? [bytes.buffer]
    : [];
}

/** Keep compressed buffers in the worker through IndexedDB commit. A row
 * is returned only when the page still needs to perform the write. */
export async function prepareSurfaceCacheWrite(
  digest: string,
  bytes: SurfaceBytes,
  namespace: SpaceStorageNamespace,
  budget: number,
): Promise<SurfaceCacheRecord | undefined> {
  if (surfaceByteLength(bytes) < 1024 || typeof CompressionStream !== 'function'
    || typeof DecompressionStream !== 'function') {
    return { digest, bytes: await readSurfaceBytes(bytes), encodingVersion: 1 };
  }
  const request = callWorker<{ stored: true } | { row: SurfaceCacheRecord }>({
    op: 'encodeCache', digest, bytes, namespace, budget,
  });
  if (!request) return encodeSurfaceCacheRecord(digest, bytes);
  try {
    const result = await request;
    return 'row' in result ? result.row : undefined;
  } catch {
    return encodeSurfaceCacheRecord(digest, bytes);
  }
}

/** Decode a gzip-compressed cache row in the worker when available. */
export async function decodeSurfaceCacheRecordOffThread(
  row: SurfaceCacheRecord,
): Promise<Uint8Array | undefined> {
  if (row?.codec !== 'gzip') return decodeSurfaceCacheRecord(row);
  const transfer = row.bytes instanceof Uint8Array ? transferableBuffer(row.bytes) : [];
  const request = callWorker<{ bytes?: Uint8Array }>({ op: 'decodeCache', row }, transfer);
  if (!request) return decodeSurfaceCacheRecord(row);
  try {
    return (await request).bytes;
  } catch {
    return decodeSurfaceCacheRecord(row);
  }
}

export interface VerifiedSurfaceZoneResult {
  checksumMismatch: boolean;
  zone?: SurfaceZoneSnapshot;
  rawBytes?: Uint8Array;
  cacheBlob?: Blob;
}

/** Read, decompress and parse a local level in one worker turn. Missing
 * storage, older rows and worker loss retry through the normal byte reader. */
export async function readLocalZoneOffThread(
  namespace: SpaceStorageNamespace,
  digest: string,
  expectedLength: number,
): Promise<SurfaceZoneSnapshot | undefined> {
  const request = callWorker<{ zone?: SurfaceZoneSnapshot }>({
    op: 'readLocal', namespace, digest, expectedLength,
  });
  if (!request) return;
  try {
    return (await request).zone;
  } catch {
    return undefined;
  }
}

/** Share a fresh bake's Blob with the cache writer and expand it only inside
 * the parser. Existing disk reads still own their Uint8Array until validated. */
export async function parseLocalSurfaceZone(bytes: SurfaceBytes): Promise<SurfaceZoneSnapshot> {
  if (surfaceByteLength(bytes) >= 128 * 1024) {
    const request = callWorker<{ zone: SurfaceZoneSnapshot }>({ op: 'parseLocal', bytes });
    if (request) {
      try {
        return (await request).zone;
      } catch (error) {
        // A worker crash does not invalidate the cache. Preserve codec
        // errors from a healthy worker so corrupt levels are still evicted.
        if (!surfaceWorkerDisabled) throw error;
      }
    }
  }
  return parseSurfaceZoneSnapshot(await readSurfaceBytes(bytes));
}

/** Verify SHA-256 digest and parse EDSZ binary snapshot off the main thread. */
export async function verifyAndParseSurfaceZoneOffThread(
  input: Uint8Array | Uint8Array[],
  expectedDigest: string,
  expectedLength: number,
  keepRawBytes: boolean,
  streamVoxelBlobs = false,
): Promise<VerifiedSurfaceZoneResult> {
  // Only transfer complete buffers. Copy views into pooled storage before
  // posting so other consumers keep their data and unused capacity stays put.
  const payload = Array.isArray(input) ? input.map(chunk =>
    chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength && chunk.buffer instanceof ArrayBuffer
      ? chunk : new Uint8Array(chunk)) : input;
  const transfer = Array.isArray(payload) ? [...new Set(payload.flatMap(transferableBuffer))] : transferableBuffer(payload);
  const request = callWorker<VerifiedSurfaceZoneResult>({
    op: 'verifyAndParse',
    bytes: payload,
    expectedDigest,
    expectedLength,
    keepRawBytes,
    streamVoxelBlobs,
  }, transfer);
  if (request) return request;
  const bytes = assembleSurfaceBytes(payload, expectedLength);
  if (!bytes || await sha256Hex(bytes) !== expectedDigest) {
    return { checksumMismatch: true };
  }
  const zone = parseSurfaceZoneSnapshot(bytes);
  return { checksumMismatch: false, zone, rawBytes: keepRawBytes ? bytes : undefined };
}
