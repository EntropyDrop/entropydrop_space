import { createSurfaceCacheStore } from './SurfaceCacheStore.ts';
import type { SpaceStorageNamespace } from './SpaceStorageNamespace.ts';
import type { SurfaceZoneSnapshot } from '@entropydrop/space-engine/voxel/SurfaceZoneSnapshot.ts';
import { summarizeVoxelZone } from '@entropydrop/space-engine/render/VoxelBrickBounds.ts';
import type { SurfaceBytes } from './SurfaceCacheWrites.ts';
import {
  assembleSurfaceBytes,
  decodeSurfaceCacheRecord,
  encodeSurfaceCacheRecord,
  parseStreamingSurfaceZone,
  parseSurfaceZoneSnapshot,
  STREAM_SURFACE_BYTES,
  type SurfaceCacheRecord,
} from './SurfaceSnapshotCodec.ts';

type SurfaceWorkerRequest =
  | { id: number; op: 'encodeCache'; digest: string; bytes: SurfaceBytes; namespace: SpaceStorageNamespace; budget: number }
  | { id: number; op: 'decodeCache'; row: SurfaceCacheRecord }
  | { id: number; op: 'parseLocal'; bytes: SurfaceBytes }
  | { id: number; op: 'readLocal'; namespace: SpaceStorageNamespace; digest: string; expectedLength: number }
  | {
    id: number;
    op: 'verifyAndParse';
    bytes: Uint8Array | Uint8Array[];
    expectedDigest: string;
    expectedLength: number;
    keepRawBytes: boolean;
    streamVoxelBlobs?: boolean;
  };

async function sha256HexInWorker(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto is unavailable; resource integrity cannot be verified.');
  const view = bytes.buffer instanceof ArrayBuffer
    ? bytes as Uint8Array<ArrayBuffer>
    : new Uint8Array(bytes);
  const digest = new Uint8Array(await subtle.digest('SHA-256', view));
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    const byte = digest[i];
    hex += (byte < 16 ? '0' : '') + byte.toString(16);
  }
  return hex;
}

function collectZoneTransfers(zone: SurfaceZoneSnapshot, transfers: Set<ArrayBuffer>) {
  const add = (view?: ArrayBufferView) => {
    if (view?.buffer instanceof ArrayBuffer) transfers.add(view.buffer);
  };
  add(zone.heightsMicro);
  add(zone.colors);
  add(zone.minHeightsMicro);
  add(zone.colorErrors);
  if (zone.detailChunks) {
    for (const chunk of zone.detailChunks) {
      add(chunk.boxes);
      add(chunk.colors);
    }
  }
  if (zone.voxelMips) {
    for (const mip of zone.voxelMips) add(mip.faces);
  }
  add(zone.voxelSummary?.bounds);
}

const stores: Partial<Record<SpaceStorageNamespace, ReturnType<typeof createSurfaceCacheStore>>> = {};
function getStore(namespace: SpaceStorageNamespace) {
  return stores[namespace] ??= createSurfaceCacheStore(namespace);
}

self.onmessage = async (event: MessageEvent<SurfaceWorkerRequest>) => {
  const request = event.data;
  try {
    if (request.op === 'encodeCache') {
      const row = await encodeSurfaceCacheRecord(request.digest, request.bytes);
      if (await getStore(request.namespace).write(row, request.budget)) {
        self.postMessage({ id: request.id, ok: true, stored: true });
        return;
      }
      // Some contexts permit storage on the page but restrict worker access.
      const transfers: Transferable[] = row.bytes.buffer instanceof ArrayBuffer ? [row.bytes.buffer] : [];
      self.postMessage({ id: request.id, ok: true, row }, { transfer: transfers });
      return;
    }
    if (request.op === 'decodeCache') {
      const bytes = await decodeSurfaceCacheRecord(request.row);
      const transfers: Transferable[] = bytes?.buffer instanceof ArrayBuffer ? [bytes.buffer] : [];
      self.postMessage({ id: request.id, ok: true, bytes }, { transfer: transfers });
      return;
    }
    if (request.op === 'verifyAndParse' || request.op === 'parseLocal' || request.op === 'readLocal') {
      let zone: SurfaceZoneSnapshot;
      let rawBytes: Uint8Array | undefined;
      let cacheBlob: Blob | undefined;
      if (request.op === 'readLocal') {
        const row = await getStore(request.namespace).read(request.digest);
        const bytes = row?.encodingVersion === 1 ? await decodeSurfaceCacheRecord(row) : undefined;
        if (!bytes || bytes.byteLength !== request.expectedLength) {
          self.postMessage({ id: request.id, ok: true });
          return;
        }
        zone = (await parseStreamingSurfaceZone(bytes)).zone;
      } else if (request.op === 'parseLocal') {
        zone = (await parseStreamingSurfaceZone(request.bytes)).zone;
      } else {
        const bytes = assembleSurfaceBytes(request.bytes, request.expectedLength);
        if (!bytes || await sha256HexInWorker(bytes) !== request.expectedDigest) {
          self.postMessage({ id: request.id, ok: true, checksumMismatch: true });
          return;
        }
        if (request.streamVoxelBlobs && bytes.byteLength >= STREAM_SURFACE_BYTES) {
          const decoded = await parseStreamingSurfaceZone(bytes);
          zone = decoded.zone;
          if (request.keepRawBytes) {
            if (decoded.source instanceof Uint8Array) rawBytes = decoded.source;
            else cacheBlob = decoded.source;
          }
        } else {
          zone = parseSurfaceZoneSnapshot(bytes);
          if (request.keepRawBytes) rawBytes = bytes;
        }
      }
      if (zone.voxelMips || zone.voxelBlobMips) zone.voxelSummary = summarizeVoxelZone(zone);
      const transfers = new Set<ArrayBuffer>();
      collectZoneTransfers(zone, transfers);
      if (rawBytes?.buffer instanceof ArrayBuffer) transfers.add(rawBytes.buffer);
      self.postMessage(
        { id: request.id, ok: true, checksumMismatch: false, zone, rawBytes, cacheBlob },
        { transfer: [...transfers] },
      );
    }
  } catch (error) {
    self.postMessage({
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
