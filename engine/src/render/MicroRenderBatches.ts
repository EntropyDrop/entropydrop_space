import { alignedVertexAttribute } from './NodeMaterials.ts';
import { MicroPartitionDraw, partitionMesh, type MicroBatchPart } from './MicroPartitionDraw.ts';
import * as THREE from 'three';
import { CHUNK_SIZE_X } from '../voxel/Chunk.ts';
import { MICRO_SIZE } from '../voxel/MicroGrid.ts';
import { computeChunkBentSphere, getWorldProjectionRevision } from '../torus/TorusWorld.ts';

// Bound each synchronous copy. One merged batch never exceeds this many
// vertices, so a small edit rebuilds at most one bounded batch.
export const MAX_MICRO_BATCH_VERTICES = 32_768;
// Sparse chunks keep the existing chunk-wide batches. At higher densities,
// group nearby partitions so the batches can be culled with smaller bounds.
const DENSE_MICRO_CHUNK_VERTICES = 131_072;
const DENSE_BATCH_SPAN = CHUNK_SIZE_X / 2;

interface MicroBatchBin {
  key: string;
  region: string;
  parts: Map<string, MicroBatchPart>;
  vertices: number;
  /** Published render mesh: the merged batch, or the only partition mesh. */
  output: THREE.Mesh | null;
  outputKey: string;
}

export interface MicroRenderSink {
  add(mesh: THREE.Mesh): void;
  remove(mesh: THREE.Mesh): void;
  geometryUpdated?(mesh: THREE.Mesh): void;
}

const vertexCountOf = (mesh: MicroBatchPart) => mesh instanceof MicroPartitionDraw
  ? mesh.data.positions.length / 3 : mesh.geometry.getAttribute('position').count;

function writeVertices(mesh: MicroBatchPart, originX: number, originY: number, originZ: number, vertexOffset: number,
  positions: Float32Array, normals: Int8Array, colors: Uint8Array) {
  const source = mesh instanceof MicroPartitionDraw ? mesh.data.positions : mesh.geometry.getAttribute('position').array;
  const dx = (mesh.position.x - originX) / MICRO_SIZE;
  const dy = (mesh.position.y - originY) / MICRO_SIZE;
  const dz = (mesh.position.z - originZ) / MICRO_SIZE;
  const base = vertexOffset * 3;
  for (let i = 0; i < source.length; i += 3) {
    positions[base + i] = source[i] + dx;
    positions[base + i + 1] = source[i + 1] + dy;
    positions[base + i + 2] = source[i + 2] + dz;
  }
  if (mesh instanceof MicroPartitionDraw) {
    const packed = mesh.data.normals;
    for (let i = 0, to = vertexOffset * 4; i < packed.length; i += 3, to += 4) {
      normals[to] = packed[i]; normals[to + 1] = packed[i + 1]; normals[to + 2] = packed[i + 2];
    }
    colors.set(mesh.data.colors, vertexOffset * 4);
    return;
  }
  const normal = mesh.geometry.getAttribute('normal'), color = mesh.geometry.getAttribute('color');
  const normalArray = normal.array, normalStride = normal.itemSize;
  if (normalStride === 4) normals.set(normalArray, vertexOffset * 4);
  else for (let i = 0, from = 0, to = vertexOffset * 4; i < normal.count; i++, from += normalStride, to += 4) {
    normals[to] = normalArray[from]; normals[to + 1] = normalArray[from + 1]; normals[to + 2] = normalArray[from + 2];
  }
  if (color.itemSize === 4) colors.set(color.array, vertexOffset * 4);
  else for (let i = 0; i < color.count; i++) for (let c = 0; c < 4; c++) {
    colors[(vertexOffset + i) * 4 + c] = c === 3 && color.itemSize === 3 ? 255 : color.array[i * color.itemSize + c];
  }
}

function samePartitionLayout(old: MicroBatchPart, mesh: MicroBatchPart) {
  if (old instanceof MicroPartitionDraw || mesh instanceof MicroPartitionDraw) {
    if (!(old instanceof MicroPartitionDraw && mesh instanceof MicroPartitionDraw)
      || old.userData.occupiedMinY !== mesh.userData.occupiedMinY
      || old.userData.occupiedMaxY !== mesh.userData.occupiedMaxY
      || old.data.indices.length !== mesh.data.indices.length
      || old.data.positions.length !== mesh.data.positions.length) return false;
    // Same partition key fixes the origin. Raw parts have just the solid range.
    for (let i = 0; i < old.data.indices.length; i++) if (old.data.indices[i] !== mesh.data.indices[i]) return false;
    return true;
  }
  const a = old.geometry, b = mesh.geometry;
  if (vertexCountOf(old) !== vertexCountOf(mesh) || a.index!.count !== b.index!.count
    || a.groups.length !== b.groups.length || !old.position.equals(mesh.position)
    || old.userData.occupiedMinY !== mesh.userData.occupiedMinY || old.userData.occupiedMaxY !== mesh.userData.occupiedMaxY
    || old.userData.bentSpan !== mesh.userData.bentSpan) return false;
  if (!a.groups.every((g, i) => g.materialIndex === b.groups[i].materialIndex
    && g.start === b.groups[i].start && g.count === b.groups[i].count)) return false;
  const oldIndices = a.index!.array, indices = b.index!.array;
  for (let i = 0; i < indices.length; i++) if (oldIndices[i] !== indices[i]) return false;
  return true;
}

/** Edit/collision partitions stay independent; only published render data is
 * combined. A batch never crosses a standard chunk (the terrain fade owner). */
export class MicroRenderBatches {
  readonly meshes = new Map<string, THREE.Mesh>();
  private readonly members = new Map<string, Map<string, MicroBatchPart>>();
  private readonly published = new Map<string, string[]>();
  private readonly bins = new Map<string, MicroBatchBin[]>();
  private readonly dirty = new Set<string>();
  private readonly denseChunks = new Set<string>();
  private readonly splitPartitions = new WeakMap<THREE.Mesh, { opaque?: THREE.Mesh; glass?: THREE.Mesh }>();
  private enabled = true;
  private binSerial = 0;

  private readonly materials: THREE.Material[];
  /** Where published draw meshes live: the group itself, or a command cache
   * (NearTerrainBatches) that keeps opaque meshes in a reusable bundle. */
  private readonly sink: MicroRenderSink;

  constructor(group: THREE.Group, materials: THREE.Material[], sink?: MicroRenderSink) {
    this.materials = materials;
    this.sink = sink ?? { add: mesh => group.add(mesh), remove: mesh => { group.remove(mesh); } };
  }

  setEnabled(enabled: boolean) {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    for (const key of this.members.keys()) this.dirty.add(key);
  }

  replace(partition: string, chunk: string, mesh: MicroBatchPart | null) {
    let members = this.members.get(chunk);
    if (mesh) {
      if (!members) this.members.set(chunk, members = new Map());
      members.set(partition, mesh);
    } else if (!members?.delete(partition)) return;
    this.dirty.add(chunk);
  }

  flush(): THREE.Mesh[] {
    const rebuilt: THREE.Mesh[] = [];
    for (const chunk of this.dirty) {
      const members = this.members.get(chunk);
      const next = new Map<string, THREE.Mesh>();
      if (members?.size) {
        if (this.enabled) {
          this.packChunk(chunk, members, next);
        } else {
          // Unbatched publication: the published-mesh diff below disposes
          // any merged batches that this chunk previously owned.
          this.bins.delete(chunk);
          for (const [key, mesh] of members) next.set(key, partitionMesh(mesh));
        }
      } else {
        this.bins.delete(chunk);
        this.denseChunks.delete(chunk);
      }
      // Retire only what changed; unchanged batches keep their GPU buffers,
      // pipelines and cached render bundles.
      for (const key of this.published.get(chunk) ?? []) {
        const old = this.meshes.get(key)!;
        if (next.get(key) === old) continue;
        this.sink.remove(old);
        if (old.userData.microRenderBatch) {
          old.geometry.dispose();
          const source = old.userData.microSplitSource as THREE.Mesh | undefined;
          const split = source ? this.splitPartitions.get(source) : undefined;
          if (split) {
            if (split.opaque === old) split.opaque = undefined;
            if (split.glass === old) split.glass = undefined;
          }
        }
        this.meshes.delete(key);
      }
      if (!members?.size) {
        this.members.delete(chunk);
        this.published.delete(chunk);
        continue;
      }
      this.published.set(chunk, [...next.keys()]);
      for (const [key, mesh] of next) {
        if (this.meshes.get(key) === mesh) continue;
        this.meshes.set(key, mesh);
        this.sink.add(mesh);
        rebuilt.push(mesh);
      }
    }
    this.dirty.clear();
    return rebuilt;
  }

  private packChunk(chunk: string, members: Map<string, MicroBatchPart>, next: Map<string, THREE.Mesh>) {
    let dense = this.denseChunks.has(chunk);
    if (!dense) {
      let vertices = 0;
      for (const mesh of members.values()) vertices += vertexCountOf(mesh);
      if (vertices > DENSE_MICRO_CHUNK_VERTICES) {
        // Keep the spatial layout for the rest of this chunk's residency so an
        // edit near the threshold can't repeatedly tear down all its batches.
        this.denseChunks.add(chunk);
        this.bins.delete(chunk);
        dense = true;
      }
    }

    let hasGlass = false;
    for (const mesh of members.values()) {
      if (this.isTransparent(mesh)) {
        hasGlass = true;
        break;
      }
    }
    if (!hasGlass) {
      this.packBins(chunk, members, next, dense);
      return;
    }

    // Separate opaque/emissive ranges from translucent glass so opaque geometry
    // enters the command bundle while glass packs into local depth-sorted batches.
    const packed = new Map<string, MicroBatchPart>();
    const glassEntries: [string, THREE.Mesh][] = [];
    for (const [key, mesh] of members) {
      if (mesh instanceof MicroPartitionDraw) { packed.set(key, mesh); continue; }
      const glassGroup = mesh.geometry.groups.find(group => this.materials[group.materialIndex!]?.transparent);
      if (!glassGroup) packed.set(key, mesh);
      else if (glassGroup.start === 0) glassEntries.push([key, mesh]);
      else {
        let split = this.splitPartitions.get(mesh);
        if (!split) { split = {}; this.splitPartitions.set(mesh, split); }
        split.opaque ??= this.partitionDraw(mesh, 0, glassGroup.start);
        split.glass ??= this.partitionDraw(mesh, glassGroup.start, glassGroup.count);
        packed.set(`${key}#opaque`, split.opaque);
        glassEntries.push([key, split.glass]);
      }
    }
    for (const [key, mesh] of glassEntries) packed.set(key, mesh);
    this.packBins(chunk, packed, next, dense);
  }

  private partitionDraw(source: THREE.Mesh, start: number, count: number) {
    const original = source.geometry;
    const geometry = new THREE.BufferGeometry();
    // Micro meshes store four consecutive vertices per quad, ordered by
    // material along with the six indices. Keep immutable CPU array views,
    // with separate attribute objects so Three owns each GPU buffer separately.
    const firstVertex = start / 6 * 4, endVertex = (start + count) / 6 * 4;
    for (const name of ['position', 'normal', 'color']) {
      const attribute = original.getAttribute(name) as THREE.BufferAttribute;
      const { array, itemSize, normalized } = attribute;
      geometry.setAttribute(name, new THREE.BufferAttribute(
        array.subarray(firstVertex * itemSize, endVertex * itemSize), itemSize, normalized,
      ));
    }
    const indices = original.index!.array.subarray(start, start + count);
    const rebased = firstVertex === 0 ? indices : indices.map(index => index - firstVertex);
    geometry.setIndex(new THREE.BufferAttribute(rebased, 1));
    for (const group of original.groups) {
      if (group.start < start || group.start >= start + count) continue;
      geometry.addGroup(group.start - start, group.count, group.materialIndex);
    }
    if (!original.boundingSphere) original.computeBoundingSphere();
    geometry.boundingSphere = original.boundingSphere;
    const draw = new THREE.Mesh(geometry, this.materials);
    draw.name = source.name;
    draw.position.copy(source.position);
    draw.scale.copy(source.scale);
    draw.matrixAutoUpdate = false;
    draw.updateMatrix();
    draw.frustumCulled = source.frustumCulled;
    draw.castShadow = source.castShadow;
    draw.receiveShadow = source.receiveShadow;
    Object.assign(draw.userData, source.userData, { microRenderBatch: true, microSplitSource: source });
    return draw;
  }

  private isTransparent(mesh: MicroBatchPart) {
    if (mesh instanceof MicroPartitionDraw) return false;
    for (const group of mesh.geometry.groups) if (this.materials[group.materialIndex!]?.transparent) return true;
    return false;
  }

  /** Stable first-fit packing: unchanged partitions keep their previous batch,
   * so an edit rebuilds only the bounded batch that contains it. */
  private packBins(chunk: string, members: Map<string, MicroBatchPart>, next: Map<string, THREE.Mesh>, dense: boolean) {
    const previous = this.bins.get(chunk) ?? [];
    const bins: MicroBatchBin[] = previous.map(bin => ({ key: bin.key, region: bin.region, parts: new Map(), vertices: 0,
      output: bin.output, outputKey: bin.outputKey }));
    // Most procedural strips fit in a single bin. Its parts already index
    // the retained members, so only multi-bin chunks need a second index.
    const placed = previous.length > 1 ? new Set<string>() : null;
    for (let index = 0; index < previous.length; index++) {
      const old = previous[index].parts, bin = bins[index];
      for (const key of old.keys()) {
        const mesh = old.get(key)!;
        if (members.get(key) !== mesh) continue;
        bin.parts.set(key, mesh); bin.vertices += vertexCountOf(mesh); placed?.add(key);
      }
    }
    for (const key of members.keys()) {
      if (placed ? placed.has(key) : bins[0]?.parts.has(key)) continue;
      const mesh = members.get(key)!;
      const vertices = vertexCountOf(mesh);
      if (vertices > MAX_MICRO_BATCH_VERTICES) { next.set(key, partitionMesh(mesh)); continue; }
      const transparent = this.isTransparent(mesh);
      const prefix = transparent ? 'g' : 'o';
      const region = dense
        ? `${prefix}:${Math.floor(mesh.position.x / DENSE_BATCH_SPAN)},${Math.floor(mesh.userData.occupiedMinY / DENSE_BATCH_SPAN)},${Math.floor(mesh.position.z / DENSE_BATCH_SPAN)}`
        : prefix;
      // Prefer the old bin when it still fits. Otherwise use the first fit.
      let bin: MicroBatchBin | undefined;
      for (let i = 0; i < bins.length; i++) {
        const candidate = bins[i];
        if (candidate.region !== region || candidate.vertices + vertices > MAX_MICRO_BATCH_VERTICES) continue;
        if (previous.length <= 1 || previous[i]?.parts.has(key)) { bin = candidate; break; }
        bin ??= candidate;
      }
      if (!bin) {
        // The first batch keeps the chunk key; extra batches get unique keys.
        const key = bins.some(candidate => candidate.key === chunk) ? `${chunk}#${++this.binSerial}` : chunk;
        bin = { key, region, parts: new Map(), vertices: 0, output: null, outputKey: '' };
        bins.push(bin);
      }
      bin.parts.set(key, mesh); bin.vertices += vertices;
    }
    const kept: MicroBatchBin[] = [];
    bins.forEach((bin, index) => {
      const before = previous[index];
      let unchanged = !!before?.output && before.parts.size === bin.parts.size;
      if (unchanged) for (const key of bin.parts.keys()) {
        if (before.parts.get(key) !== bin.parts.get(key)) { unchanged = false; break; }
      }
      if (!unchanged) {
        if (bin.parts.size === 1) {
          const [key, mesh] = bin.parts.entries().next().value!;
          bin.output = partitionMesh(mesh); bin.outputKey = key;
        } else if (bin.parts.size > 1) {
          if (!before || !this.updateMergedBin(before, bin)) {
            bin.output = this.merge(chunk, [...bin.parts.values()], bin.vertices, dense, bin.region.startsWith('g'));
            bin.outputKey = bin.key;
          }
        } else { bin.output = null; bin.outputKey = ''; }
      }
      if (bin.output) { kept.push(bin); next.set(bin.outputKey, bin.output); }
    });
    this.bins.set(chunk, kept);
  }

  /** Validate every replacement before touching a published buffer. Its vertex
   * order is the previous bin's insertion order, including across repeated edits. */
  private updateMergedBin(before: MicroBatchBin, bin: MicroBatchBin) {
    const output = before.output;
    if (!output || before.parts.size !== bin.parts.size || before.vertices !== bin.vertices) return false;
    for (const [key, old] of before.parts) {
      const mesh = bin.parts.get(key);
      if (!mesh || (mesh !== old && !samePartitionLayout(old, mesh))) return false;
    }

    const geometry = output.geometry;
    const position = geometry.getAttribute('position') as THREE.BufferAttribute;
    const normal = geometry.getAttribute('normal') as THREE.BufferAttribute;
    const color = geometry.getAttribute('color') as THREE.BufferAttribute;
    let offset = 0;
    for (const [key, old] of before.parts) {
      const mesh = bin.parts.get(key)!;
      const count = vertexCountOf(mesh);
      if (mesh !== old) {
        writeVertices(mesh, output.position.x, output.position.y, output.position.z, offset,
          position.array as Float32Array, normal.array as Int8Array, color.array as Uint8Array);
        for (const attribute of [position, normal, color]) {
          const start = offset * attribute.itemSize;
          // A hidden partition can be edited repeatedly between GPU uploads.
          // Its fixed vertex slot needs at most one pending write.
          if (!attribute.updateRanges.some(range => range.start === start)) {
            attribute.addUpdateRange(start, count * attribute.itemSize);
          }
          attribute.needsUpdate = true;
        }
        before.parts.set(key, mesh);
      }
      offset += count;
    }
    bin.parts = before.parts;
    geometry.boundingBox = null;
    geometry.boundingSphere = null;
    this.sink.geometryUpdated?.(output);
    return true;
  }

  private merge(chunk: string, members: MicroBatchPart[], vertexCount: number, dense: boolean, transparent: boolean): THREE.Mesh {
    const [cx, cz] = chunk.split(',').map(Number);
    const positions = new Float32Array(vertexCount * 3);
    // Written directly in the padded 4-byte layout that alignedVertexAttribute
    // would otherwise build with one subarray per vertex.
    const normals = new Int8Array(vertexCount * 4);
    const colors = new Uint8Array(vertexCount * 4);
    const localBounds = dense || transparent;
    let indexCount = 0, minY = Infinity, maxY = -Infinity;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const mesh of members) {
      indexCount += mesh instanceof MicroPartitionDraw ? mesh.data.indices.length : mesh.geometry.index!.count;
      minY = Math.min(minY, mesh.userData.occupiedMinY);
      maxY = Math.max(maxY, mesh.userData.occupiedMaxY);
      if (localBounds) {
        minX = Math.min(minX, mesh.position.x);
        minZ = Math.min(minZ, mesh.position.z);
        maxX = Math.max(maxX, mesh.position.x + mesh.userData.bentSpan);
        maxZ = Math.max(maxZ, mesh.position.z + mesh.userData.bentSpan);
      }
    }
    // Translucent batches sit at their 3D cluster center so Three's transparent
    // pass sorts nearby glass windows accurately across towers and floors.
    const originX = transparent ? Math.round(((minX + maxX) * 0.5) / MICRO_SIZE) * MICRO_SIZE : cx * CHUNK_SIZE_X;
    const originY = transparent ? Math.round(((minY + maxY) * 0.5) / MICRO_SIZE) * MICRO_SIZE : 0;
    const originZ = transparent ? Math.round(((minZ + maxZ) * 0.5) / MICRO_SIZE) * MICRO_SIZE : cz * CHUNK_SIZE_X;
    const indices = new Uint16Array(indexCount);
    let vertexOffset = 0;
    for (const mesh of members) {
      writeVertices(mesh, originX, originY, originZ, vertexOffset, positions, normals, colors);
      vertexOffset += vertexCountOf(mesh);
    }
    const geometry = new THREE.BufferGeometry();
    let written = 0;
    // Material-contiguous indices keep each batch at at most three draw calls.
    for (let material = 0; material < this.materials.length; material++) {
      const start = written;
      vertexOffset = 0;
      for (const mesh of members) {
        if (mesh instanceof MicroPartitionDraw) {
          if (material === 0) {
            const source = mesh.data.indices;
            for (let i = 0; i < source.length; i++) indices[written++] = source[i] + vertexOffset;
          }
          vertexOffset += vertexCountOf(mesh);
          continue;
        }
        const source = mesh.geometry.index!.array;
        for (const group of mesh.geometry.groups) {
          if (group.materialIndex !== material) continue;
          for (let i = group.start; i < group.start + group.count; i++) {
            indices[written++] = source[i] + vertexOffset;
          }
        }
        vertexOffset += mesh.geometry.getAttribute('position').count;
      }
      if (written > start) geometry.addGroup(start, written - start, material);
    }
    // Same uploaded formats as alignedVertexAttribute: float positions (from the
    // integer micro lattice) and padded signed-normalized normals.
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 4, true));
    geometry.setAttribute('color', alignedVertexAttribute(colors, 4, true));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    const mesh = new THREE.Mesh(geometry, this.materials);
    mesh.name = `MicroVoxelBatch:${chunk}`;
    const projectionChunkCx = localBounds ? minX / CHUNK_SIZE_X : cx;
    const projectionChunkCz = localBounds ? minZ / CHUNK_SIZE_X : cz;
    const bentSpan = localBounds ? Math.max(maxX - minX, maxZ - minZ) : CHUNK_SIZE_X;
    Object.assign(mesh.userData, {
      microRenderBatch: true, standardChunkKey: chunk,
      projectionChunkCx, projectionChunkCz, bentSpan,
      occupiedMinY: minY, occupiedMaxY: maxY,
      bentSphere: computeChunkBentSphere(projectionChunkCx, projectionChunkCz, null, minY, maxY, bentSpan),
      bentSphereRevision: getWorldProjectionRevision(),
    });
    mesh.position.set(originX, originY, originZ);
    mesh.scale.setScalar(MICRO_SIZE);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.frustumCulled = false;
    mesh.castShadow = mesh.receiveShadow = true;
    return mesh;
  }
}
