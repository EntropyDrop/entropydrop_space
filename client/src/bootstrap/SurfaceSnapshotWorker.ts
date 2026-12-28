import type { SurfaceZoneSnapshot } from '@entropydrop/space-engine/voxel/SurfaceZoneSnapshot.ts';
import { summarizeVoxelZone } from '@entropydrop/space-engine/render/VoxelBrickBounds.ts';
import { readSurfaceBytes, type SurfaceBytes } from './SurfaceCacheWrites.ts';
import {
  assembleSurfaceBytes,
  decodeSurfaceCacheRecord,
  encodeSurfaceCacheRecord,
  parseSurfaceZoneSnapshot,
  type SurfaceCacheRecord,
} from './SurfaceSnapshotCodec.ts';

type SurfaceWorkerRequest =
  | { id: number; op: 'encodeCache'; digest: string; bytes: SurfaceBytes }
  | { id: number; op: 'decodeCache'; row: SurfaceCacheRecord }
  | { id: number; op: 'parseLocal'; bytes: SurfaceBytes }
  | {
    id: number;
    op: 'verifyAndParse';
    bytes: Uint8Array | Uint8Array[];
    expectedDigest: string;
    expectedLength: number;
    keepRawBytes: boolean;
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
    add(zone.voxelSummary?.bounds);
  }
}

self.onmessage = async (event: MessageEvent<SurfaceWorkerRequest>) => {
  const request = event.data;
  try {
    if (request.op === 'encodeCache') {
      const row = await encodeSurfaceCacheRecord(request.digest, request.bytes);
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
    if (request.op === 'verifyAndParse' || request.op === 'parseLocal') {
      const bytes = request.op === 'verifyAndParse'
        ? assembleSurfaceBytes(request.bytes, request.expectedLength) : await readSurfaceBytes(request.bytes);
      if (!bytes || (request.op === 'verifyAndParse' && await sha256HexInWorker(bytes) !== request.expectedDigest)) {
        self.postMessage({ id: request.id, ok: true, checksumMismatch: true });
        return;
      }
      const zone = parseSurfaceZoneSnapshot(bytes);
      if (zone.voxelMips) zone.voxelSummary = summarizeVoxelZone(zone);
      const transfers = new Set<ArrayBuffer>();
      collectZoneTransfers(zone, transfers);
      const rawBytes = request.op === 'verifyAndParse' && request.keepRawBytes ? bytes : undefined;
      if (rawBytes?.buffer instanceof ArrayBuffer) transfers.add(rawBytes.buffer);
      self.postMessage(
        { id: request.id, ok: true, checksumMismatch: false, zone, rawBytes },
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
