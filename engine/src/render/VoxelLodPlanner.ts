import * as THREE from 'three';
import { bendTorusPoint, computeBentBoundsSphere, type WorldProjection } from '../torus/TorusWorld.ts';
import { voxelSubdivisionWorldArea, SURFACE_AREA_HYSTERESIS } from './SurfaceSubdivision.ts';
import type { VoxelSurfaceMip } from '../voxel/SurfaceZoneSnapshot.ts';
import { prepareVisibilityTree } from './VoxelVisibilityTree.ts';
import { voxelFaceVisibility } from './VoxelFaceVisibility.ts';
import { bakeVoxelTile, type BakedVoxelTile, type VoxelTextureBakeSettings } from './VoxelTextureBake.ts';

export type VoxelLodSource = { key: string; x: number; z: number; token: number; mips: VoxelSurfaceMip[] };
export type VoxelLodView = { camera: [number, number, number]; focal: number; area: number;
  distance: number; faceBudget: number; hasView: boolean; projection?: WorldProjection;
  /** Explicit development reference; never silently relax its quality to fit a budget. */
  fixedCellSize?: number; bake?: VoxelTextureBakeSettings; bakeRevision?: number };
export type VoxelLodStats = { faces: number; budget: number; requestedAreaPx2: number; effectiveAreaPx2: number };
export type VoxelLodTile = { key: string; token: number; tile: number; count: number;
  bounds: [number, number, number, number]; offset: Uint16Array; span: Uint16Array;
  flatBounds: [number, number, number, number];
  color: Uint8Array; direction: Uint8Array; emission: Uint8Array;
  arenaRecords?: Uint32Array; visibility?: Float32Array; projection?: WorldProjection;
  baked?: BakedVoxelTile; bakeRevision?: number };
export type PackedVoxelPart = Pick<VoxelLodTile, 'count' | 'bounds' | 'flatBounds'> & {
  column: number; arenaRecords: Uint32Array; visibility: Float32Array; tree: Float64Array;
};
/** A packet publishes all changed columns of a tile together, including empties.
 * count is the delta size, while VoxelLodStats.faces counts the entire view. */
export type VoxelLodUpdate = VoxelLodTile | (Pick<VoxelLodTile, 'key' | 'token' | 'tile' | 'count' | 'projection' | 'bakeRevision'>
  & { parts: PackedVoxelPart[]; split: boolean });
type FaceRange = { faces: Uint8Array; start: number; end: number; column: number };
type Range = { start: number; end: number };
type Brick = { x: number; y: number; z: number; size: number; candidate: number; bounds: THREE.Sphere };
type Zone = { source: VoxelLodSource; mips: Map<number, { faces: Uint8Array; ranges: Map<number, Range> }>;
  sizes: number[]; bricks: Map<number, Brick>; tiles: [number, Brick][][]; signatures: Map<number, string[]> };
function indexTiles(bricks: Map<number, Brick>) {
  const tiles = Array.from({ length: 16 }, (): [number, Brick][] => []);
  for (const [id, brick] of bricks) {
    const tx = brick.x >> 1, tz = brick.z >> 1;
    if (tx >= 0 && tx < 4 && tz >= 0 && tz < 4) tiles[tx * 4 + tz].push([id, brick]);
  }
  return tiles;
}

// Split at 64 KiB of packed faces. A lower merge threshold avoids redoing
// the layout near the boundary as the camera moves in and out.
const SPLIT_FACES = 4096;
const LINEAR = Uint8Array.from({ length: 256 }, (_, n) => Math.round(255 * (n / 255 <= .04045
  ? n / 255 / 12.92 : ((n / 255 + .055) / 1.055) ** 2.4)));
export function voxelTileTransfers(tile: VoxelLodUpdate): ArrayBuffer[] {
  if ('parts' in tile) return tile.parts.flatMap(p =>
    p.count ? [p.arenaRecords.buffer, p.visibility.buffer, p.tree.buffer] : []) as ArrayBuffer[];
  const buffers = (part: BakedVoxelTile | VoxelLodTile) => [part.offset.buffer, part.span.buffer, part.color.buffer,
    part.direction.buffer, part.emission.buffer, ...(part.visibility ? [part.visibility.buffer] : [])];
  return [...buffers(tile), ...(tile.arenaRecords ? [tile.arenaRecords.buffer] : []),
    ...(tile.baked ? [...buffers(tile.baked), tile.baked.pixels.buffer] : [])] as ArrayBuffer[];
}

export const voxelTileBytes = (tile: VoxelLodUpdate) =>
  voxelTileTransfers(tile).reduce((total, buffer) => total + buffer.byteLength, 0);

const projectFor = (projection: WorldProjection) => projection === 'torus' ? bendTorusPoint : (x: number, y: number, z: number, out = new THREE.Vector3()) => out.set(x, y, z);

function* packFaces(zone: Zone, tx: number, tz: number, projection: WorldProjection,
  ranges: FaceRange[], count: number, packed: boolean, column = 0) {
  const attributes = packed ? undefined : { offset: new Uint16Array(count * 3), span: new Uint16Array(count * 2),
    color: new Uint8Array(count * 3), direction: new Uint8Array(count), emission: new Uint8Array(count) };
  const arenaRecords = packed ? new Uint32Array(count * 4) : undefined;
  let index = 0, minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const range of ranges) {
    const data = new DataView(range.faces.buffer, range.faces.byteOffset, range.faces.byteLength);
    for (let at = range.start; at < range.end; at += 16) {
      const ox = data.getUint16(at, true);
      const oy = data.getUint16(at + 2, true);
      const oz = data.getUint16(at + 4, true);
      const su = data.getUint16(at + 6, true);
      const sv = data.getUint16(at + 8, true);
      const dir = range.faces[at + 10];
      const em = range.faces[at + 11];
      // Include all four corners of every selected quad, including cave
      // ceilings and vertical walls. Curvature is bounded after packing.
      const x = ox / 8, y = oy / 8, z = oz / 8;
      const u = su / 8, v = sv / 8, axis = dir >> 1;
      minX = Math.min(minX, x); minY = Math.min(minY, y); minZ = Math.min(minZ, z);
      maxX = Math.max(maxX, x + (axis === 0 ? 0 : axis === 1 ? v : u));
      maxY = Math.max(maxY, y + (axis === 1 ? 0 : axis === 0 ? u : v));
      maxZ = Math.max(maxZ, z + (axis === 2 ? 0 : axis === 0 ? v : u));
      const r0 = em ? range.faces[at + 12] : LINEAR[range.faces[at + 12]];
      const r1 = em ? range.faces[at + 13] : LINEAR[range.faces[at + 13]];
      const r2 = em ? range.faces[at + 14] : LINEAR[range.faces[at + 14]];
      if (attributes) {
        const { offset, span, direction, emission, color } = attributes;
        offset[index * 3] = ox;
        offset[index * 3 + 1] = oy;
        offset[index * 3 + 2] = oz;
        span[index * 2] = su; span[index * 2 + 1] = sv;
        direction[index] = dir; emission[index] = em;
        color[index * 3] = r0;
        color[index * 3 + 1] = r1;
        color[index * 3 + 2] = r2;
      } else if (arenaRecords) {
        const recAt = index * 4;
        arenaRecords[recAt] = ox | (oy << 16);
        arenaRecords[recAt + 1] = oz | (su << 16);
        arenaRecords[recAt + 2] = sv | (dir << 16) | (em << 24);
        arenaRecords[recAt + 3] = r0 | (r1 << 8) | (r2 << 16) | 0xff000000;
      }
      if ((++index & 2047) === 0) yield;
    }
  }
  if (!count) { minX = maxX = tx * 128; minY = maxY = 0; minZ = maxZ = tz * 128; }
  minX += zone.source.x * 512; maxX += zone.source.x * 512;
  minZ += zone.source.z * 512; maxZ += zone.source.z * 512;
  const bounds = computeBentBoundsSphere({ minX, maxX, minY, maxY, minZ, maxZ }, undefined, projection);
  const project = projectFor(projection);
  const visibility = yield* voxelFaceVisibility(attributes ? { count, ...attributes } : { count, records: arenaRecords! },
    zone.source.x * 512, zone.source.z * 512, project);
  const base = { count, visibility,
    bounds: [bounds.center.x, bounds.center.y, bounds.center.z, bounds.radius] as VoxelLodTile['bounds'],
    flatBounds: [minX, maxX, minZ, maxZ] as VoxelLodTile['flatBounds'] };
  return attributes ? { ...base, ...attributes, minY, maxY }
    : { ...base, column, arenaRecords: arenaRecords!, tree: prepareVisibilityTree(visibility) };
}

/** No scene objects or GPU resources. Yield boundaries also serve the cooperative
 * fallback when workers are unavailable. Sources remain immutable after install. */
export class VoxelLodPlanner {
  private projection: WorldProjection = 'torus';
  private readonly zones = new Map<string, Zone>();
  private readonly indices = new WeakMap<VoxelSurfaceMip[], { mips: Zone['mips'];
    bricks: { id: number; x: number; y: number; z: number }[] }>();

  *install(source: VoxelLodSource): Generator<void> {
    const previous = this.zones.get(source.key), mips: Zone['mips'] = new Map(), bricks = new Map<number, Brick>();
    const cached = this.indices.get(source.mips);
    if (cached) {
      for (const { id, x, y, z } of cached.bricks) {
        bricks.set(id, { x, y, z, candidate: 64, size: previous?.bricks.get(id)?.size ?? 64,
          bounds: computeBentBoundsSphere({ minX: source.x * 512 + x * 64, maxX: source.x * 512 + (x + 1) * 64,
            minY: y * 64, maxY: (y + 1) * 64, minZ: source.z * 512 + z * 64, maxZ: source.z * 512 + (z + 1) * 64 }, undefined, this.projection) });
        if (bricks.size % 64 === 0) yield;
      }
      this.zones.set(source.key, { source, mips: cached.mips, sizes: [...cached.mips.keys()].sort((a, b) => b - a),
        bricks, tiles: indexTiles(bricks), signatures: new Map() });
      return;
    }
    for (const mip of source.mips) {
      const view = new DataView(mip.faces.buffer, mip.faces.byteOffset, mip.faces.byteLength);
      const ranges = new Map<number, Range>();
      for (let at = 0; at < mip.faces.length; at += 16) {
        const direction = mip.faces[at + 10], axis = direction >> 1, adjust = direction & 1 ? -.5 : .5;
        const x = Math.floor((view.getUint16(at, true) + (axis === 0 ? adjust : 0)) / 512);
        const y = Math.floor((view.getUint16(at + 2, true) + (axis === 1 ? adjust : 0)) / 512);
        const z = Math.floor((view.getUint16(at + 4, true) + (axis === 2 ? adjust : 0)) / 512);
        const id = x * 32 + y * 8 + z, range = ranges.get(id);
        if (range) range.end = at + 16; else ranges.set(id, { start: at, end: at + 16 });
        if (!bricks.has(id)) bricks.set(id, { x, y, z, candidate: 64, size: previous?.bricks.get(id)?.size ?? 64,
          bounds: computeBentBoundsSphere({ minX: source.x * 512 + x * 64, maxX: source.x * 512 + (x + 1) * 64,
            minY: y * 64, maxY: (y + 1) * 64, minZ: source.z * 512 + z * 64, maxZ: source.z * 512 + (z + 1) * 64 }, undefined, this.projection) });
        if ((at & 16383) === 16368) yield;
      }
      mips.set(mip.cellSize, { faces: mip.faces, ranges });
      yield;
    }
    this.zones.set(source.key, { source, mips, sizes: [...mips.keys()].sort((a, b) => b - a), bricks, tiles: indexTiles(bricks), signatures: new Map() });
    this.indices.set(source.mips, { mips, bricks: [...bricks].map(([id, { x, y, z }]) => ({ id, x, y, z })) });
  }

  remove(key: string) { this.zones.delete(key); }

  private selection(zone: Zone, view: VoxelLodView, scale: number) {
    // A budget probe updates only scratch state. Commit the final probe once.
    for (const brick of zone.bricks.values()) {
      if (view.fixedCellSize !== undefined) {
        // Streaming may temporarily publish a coarse source. The benchmark
        // must wait for all fine sources before accepting samples.
        brick.candidate = zone.mips.has(view.fixedCellSize) ? view.fixedCellSize : Math.min(...zone.sizes); continue;
      }
      const center = brick.bounds.center;
      const distance = Math.max(1, Math.hypot(view.camera[0] - center.x, view.camera[1] - center.y,
        view.camera[2] - center.z) - brick.bounds.radius);
      let size = 64;
      if (view.hasView && distance <= view.distance) for (const candidate of zone.sizes) {
        size = candidate;
        const area = voxelSubdivisionWorldArea(size, brick.y * 64 + size, brick.y * 64);
        if (area * (view.focal / distance) ** 2 <= view.area * scale * (size > brick.size ? SURFACE_AREA_HYSTERESIS : 1)) break;
      }
      brick.candidate = size;
    }
  }

  private *measure(view: VoxelLodView, scale: number): Generator<void, number> {
    let count = 0;
    for (const zone of this.zones.values()) {
      this.selection(zone, view, scale);
      for (const [id, brick] of zone.bricks) {
        const range = zone.mips.get(brick.candidate)!.ranges.get(id);
        if (range) count += (range.end - range.start) / 16;
      }
      yield;
    }
    return count;
  }

  build(view: VoxelLodView): Generator<VoxelLodTile | void, VoxelLodStats>;
  build(view: VoxelLodView, arena: boolean): Generator<VoxelLodUpdate | void, VoxelLodStats>;
  *build(view: VoxelLodView, arena = false): Generator<VoxelLodUpdate | void, VoxelLodStats> {
    const packed = arena && !view.bake?.textureProxyEnabled;
    // Workers own their projection; never mutate the main thread's global mode
    // from the cooperative backend. Recompute cached bounds before selection.
    const projection = view.projection ?? 'torus';
    if (this.projection !== projection) {
      this.projection = projection;
      for (const zone of this.zones.values()) {
        zone.signatures.clear();
        for (const brick of zone.bricks.values()) {
          const { x, y, z } = brick;
          computeBentBoundsSphere({ minX: zone.source.x * 512 + x * 64, maxX: zone.source.x * 512 + (x + 1) * 64,
            minY: y * 64, maxY: (y + 1) * 64, minZ: zone.source.z * 512 + z * 64,
            maxZ: zone.source.z * 512 + (z + 1) * 64 }, brick.bounds, projection);
        }
        yield;
      }
    }
    // Budget probes must never mutate the hysteresis history.
    let scale = 1, lower = 1, faces = yield* this.measure(view, scale);
    if (view.fixedCellSize !== undefined && faces > view.faceBudget) throw Error(`Fixed LOD reference exceeds face budget: ${faces} > ${view.faceBudget}`);
    while (faces > view.faceBudget && scale < 65536) {
      lower = scale; scale *= 2; faces = yield* this.measure(view, scale);
    }
    if (scale > 1) {
      let upper = scale;
      for (let attempt = 0; attempt < 8; attempt++) {
        scale = (lower + upper) / 2;
        if ((yield* this.measure(view, scale)) > view.faceBudget) lower = scale;
        else upper = scale;
      }
      scale = upper; faces = yield* this.measure(view, scale);
    }
    const ordered = [...this.zones.values()];
    if (view.bake?.textureProxyEnabled) {
      const distances = new Map(ordered.map(zone => [zone, Math.min(...[...zone.bricks.values()].map(brick =>
        Math.hypot(view.camera[0] - brick.bounds.center.x, view.camera[1] - brick.bounds.center.y,
          view.camera[2] - brick.bounds.center.z) - brick.bounds.radius))]));
      ordered.sort((a, b) => distances.get(a)! - distances.get(b)!);
    }
    for (const zone of ordered) {
      for (const brick of zone.bricks.values()) brick.size = brick.candidate;
      for (let tx = 0; tx < 4; tx++) for (let tz = 0; tz < 4; tz++) {
        const tile = tx * 4 + tz, ranges: FaceRange[] = [];
        let bakeAllowed = false;
        if (view.bake?.textureProxyEnabled && view.hasView) {
          const tileBounds = computeBentBoundsSphere({ minX: zone.source.x * 512 + tx * 128, maxX: zone.source.x * 512 + (tx + 1) * 128,
            minY: 0, maxY: 256, minZ: zone.source.z * 512 + tz * 128, maxZ: zone.source.z * 512 + (tz + 1) * 128 }, undefined, projection);
          bakeAllowed = Math.hypot(view.camera[0] - tileBounds.center.x, view.camera[1] - tileBounds.center.y,
            view.camera[2] - tileBounds.center.z) - tileBounds.radius >= view.bake.textureProxyDistance;
        }
        const previous = zone.signatures.get(tile);
        const prefix = `${view.bakeRevision ?? 0}:${Number(bakeAllowed)}:${Number(packed)}`;
        const columns = ['', '', '', ''];
        let count = 0;
        for (const [id, brick] of zone.tiles[tile]) {
          const column = (brick.x & 1) * 2 + (brick.z & 1);
          columns[column] += `/${id}:${brick.size}`;
          const range = zone.mips.get(brick.size)!.ranges.get(id);
          if (range) count += (range.end - range.start) / 16;
        }
        // Keep tiny distant tiles together. Hysteresis limits layout changes
        // as a tile enters/leaves the detailed part of the working set.
        const split = packed && count >= (previous?.length === 4 ? SPLIT_FACES / 2 : SPLIT_FACES);
        const signatures = split ? columns.map(s => prefix + s) : [prefix + columns.join('')];
        if (previous?.length === signatures.length && signatures.every((v, i) => previous[i] === v)) continue;
        for (const [id, brick] of zone.tiles[tile]) {
          const mip = zone.mips.get(brick.size)!, range = mip.ranges.get(id);
          if (range) ranges.push({ faces: mip.faces, ...range, column: (brick.x & 1) * 2 + (brick.z & 1) });
        }
        const base = { key: zone.source.key, token: zone.source.token, tile, projection, bakeRevision: view.bakeRevision ?? 0 };
        if (packed) {
          const parts: PackedVoxelPart[] = [];
          let updated = 0;
          for (let column = 0; column < signatures.length; column++) {
            if (previous?.length === signatures.length && previous[column] === signatures[column]) continue;
            const subset = split ? ranges.filter(r => r.column === column) : ranges;
            const n = split ? subset.reduce((sum, r) => sum + (r.end - r.start) / 16, 0) : count;
            const part = yield* packFaces(zone, tx, tz, projection, subset, n, true, column);
            if (!('arenaRecords' in part)) throw Error('Expected packed geometry');
            parts.push(part); updated += n;
          }
          zone.signatures.set(tile, signatures);
          yield { ...base, count: updated, parts, split };
          continue;
        }
        const attributes = yield* packFaces(zone, tx, tz, projection, ranges, count, false);
        if (!('offset' in attributes)) throw Error('Expected attribute geometry');
        const { minY: bottom, maxY: top, ...geometry } = attributes;
        const result: VoxelLodTile = { ...base, ...geometry };
        zone.signatures.set(tile, signatures);
        if (bakeAllowed && count >= 64) {
          let proxy = result, projectionDepth = 0;
          if ((view.bake!.textureProxyLodBias ?? 0) > 0) {
            const coarse: { faces: Uint8Array; start: number; end: number }[] = [];
            let coarseCount = 0;
            for (const [id, brick] of zone.tiles[tile]) {
              const fineSize = brick.size;
              const size = zone.sizes.find(size => size <= Math.max(fineSize, Math.min(32, fineSize * 2 ** view.bake!.textureProxyLodBias)))!;
              projectionDepth = Math.max(projectionDepth, size);
              const mip = zone.mips.get(size)!, range = mip.ranges.get(id);
              if (range) { coarse.push({ faces: mip.faces, ...range }); coarseCount += (range.end - range.start) / 16; }
            }
            proxy = { ...result, count: coarseCount, offset: new Uint16Array(coarseCount * 3), span: new Uint16Array(coarseCount * 2),
              color: new Uint8Array(coarseCount * 3), direction: new Uint8Array(coarseCount), emission: new Uint8Array(coarseCount) };
            let i = 0;
            for (const range of coarse) {
              const data = new DataView(range.faces.buffer, range.faces.byteOffset, range.faces.byteLength);
              for (let at = range.start; at < range.end; at += 16) {
                for (let d = 0; d < 3; d++) proxy.offset[i * 3 + d] = data.getUint16(at + d * 2, true);
                proxy.span[i * 2] = data.getUint16(at + 6, true); proxy.span[i * 2 + 1] = data.getUint16(at + 8, true);
                proxy.direction[i] = range.faces[at + 10]; proxy.emission[i] = range.faces[at + 11];
                for (let d = 0; d < 3; d++) proxy.color[i * 3 + d] = proxy.emission[i] ? range.faces[at + 12 + d] : LINEAR[range.faces[at + 12 + d]];
                if ((++i & 1023) === 0) yield;
              }
            }
          }
          result.baked = yield* bakeVoxelTile(proxy, view.bake!.textureProxyEdge, view.bake!.textureProxyDensity, result, projectionDepth);
          if (result.baked) result.baked.visibility = yield* voxelFaceVisibility(result.baked, zone.source.x * 512, zone.source.z * 512, projectFor(projection));
          if (result.baked && proxy !== result) {
            let [minX, maxX, minZ, maxZ] = result.flatBounds;
            let minY = bottom, maxY = top;
            const bounds = new THREE.Sphere();
            // Coarsening can expand a silhouette. Culling must cover the proxy,
            // the reference fallback, and both generations during handoff.
            for (let i = 0; i < result.baked.count; i++) {
              const b = result.baked, axis = (b.direction[i] & 7) >> 1;
              const p = [b.offset[i * 3] / 8 + zone.source.x * 512, b.offset[i * 3 + 1] / 8, b.offset[i * 3 + 2] / 8 + zone.source.z * 512];
              const w = b.span[i * 2] / 8, h = b.span[i * 2 + 1] / 8;
              minX = Math.min(minX, p[0]); minY = Math.min(minY, p[1]); minZ = Math.min(minZ, p[2]);
              maxX = Math.max(maxX, p[0] + (axis === 0 ? 0 : axis === 1 ? h : w));
              maxY = Math.max(maxY, p[1] + (axis === 1 ? 0 : axis === 0 ? w : h));
              maxZ = Math.max(maxZ, p[2] + (axis === 2 ? 0 : axis === 0 ? h : w));
            }
            computeBentBoundsSphere({ minX, maxX, minY, maxY, minZ, maxZ }, bounds, projection);
            result.bounds = [bounds.center.x, bounds.center.y, bounds.center.z, bounds.radius];
            result.flatBounds = [minX, maxX, minZ, maxZ];
          }
        }
        yield result;
      }
      yield;
    }
    return { faces, budget: view.faceBudget, requestedAreaPx2: view.area, effectiveAreaPx2: view.area * scale };
  }
}
