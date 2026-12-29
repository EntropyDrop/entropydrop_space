import { createVoxelTranslucentMaterial } from '../render/VoxelTranslucency.ts';
import { alignedVertexAttribute } from '../render/NodeMaterials.ts';
import * as THREE from 'three/webgpu';
import { Chunk, CHUNK_SIZE_X, CHUNK_SIZE_Y, CHUNK_SIZE_Z } from '../voxel/Chunk.ts';
import { BlockTypes } from '../voxel/BlockTypes.ts';
import {
  isEmissiveVoxelMaterial,
  isMetalVoxelMaterial,
  isTranslucentVoxelMaterial,
  voxelMaterialAlphaByte,
  voxelMaterialRenderBucket,
} from '../voxel/VoxelMaterials.ts';
import { createVoxelEmissiveMaterial } from '../render/VoxelEmission.ts';
import { createVoxelSolidMaterial } from '../render/VoxelMetal.ts';
import { getTerrainKernels } from '../wasm/TerrainKernels.ts';
import { linearSrgbLookup } from '../wasm/ColorLookup.ts';

type FaceDefinition = Readonly<{
  dir: readonly [number, number, number];
  face: 'top' | 'bottom' | 'side';
  norm: readonly [number, number, number];
  quad: readonly (readonly [number, number, number])[];
}>;

// Module constants keep chunk rebuilds from recreating the same nested arrays.
// Winding stays 0-1-2, 0-2-3 because bent-world raycasts mirror it exactly.
const FACES: readonly FaceDefinition[] = [
  { dir: [0, 1, 0], face: 'top', norm: [0, 1, 0], quad: [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]] },
  { dir: [0, -1, 0], face: 'bottom', norm: [0, -1, 0], quad: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]] },
  { dir: [0, 0, -1], face: 'side', norm: [0, 0, -1], quad: [[1, 1, 0], [1, 0, 0], [0, 0, 0], [0, 1, 0]] },
  { dir: [0, 0, 1], face: 'side', norm: [0, 0, 1], quad: [[0, 1, 1], [0, 0, 1], [1, 0, 1], [1, 1, 1]] },
  { dir: [-1, 0, 0], face: 'side', norm: [-1, 0, 0], quad: [[0, 1, 0], [0, 0, 0], [0, 0, 1], [0, 1, 1]] },
  { dir: [1, 0, 0], face: 'side', norm: [1, 0, 0], quad: [[1, 1, 1], [1, 0, 1], [1, 0, 0], [1, 1, 0]] }
] as const;

// Packed neighbor occupancy flags shared with wasm/standard-mesh.ts.
const CUT_EDGE_FLAG = 0x100;
const TRANSLUCENT_FLAG = 0x200;
const VISIBLE_FACE_STRIDE = 8;

export type ChunkMeshData = {
  occupiedMinY: number;
  occupiedMaxY: number;
  /** Local-space sort bounds computed before transfer. */
  boundingSphere?: [number, number, number, number];
  /** Worker publications can already use the WebGPU snorm8x4 layout. */
  normalItemSize?: 4;
  positions: Uint8Array | Uint16Array | Float32Array | null;
  normals: Int8Array | null;
  colors: Uint8Array | null;
  indices: Uint16Array | Uint32Array | null;
  materialIndexCounts: [number, number, number];
};

export class LowPolyMesher {
  private mode: string;
  private solidMaterial: THREE.MeshStandardNodeMaterial;
  private emissiveMaterial: THREE.MeshBasicNodeMaterial;
  private waterMaterial: THREE.MeshStandardNodeMaterial;
  private translucentMaterial: THREE.MeshStandardNodeMaterial;
  private glassMaterial: THREE.MeshStandardNodeMaterial;
  private _tempColor: THREE.Color;

  constructor() {
    this.mode = 'beveled_lowpoly'; // 'beveled_lowpoly' | 'classic_cubes'

    this.solidMaterial = createVoxelSolidMaterial({ shadowSide: THREE.DoubleSide });
    this.emissiveMaterial = createVoxelEmissiveMaterial();
    this.translucentMaterial = createVoxelTranslucentMaterial();

    this.waterMaterial = new THREE.MeshStandardNodeMaterial({
      color: 0x2980b9,
      vertexColors: true,
      flatShading: true,
      roughness: 0.1,
      metalness: 0.2,
      transparent: true,
      opacity: 0.72,
      side: THREE.DoubleSide,
      depthWrite: false
    });

    this.glassMaterial = new THREE.MeshStandardNodeMaterial({
      color: 0xdff9fb,
      transparent: true,
      opacity: 0.5,
      roughness: 0.1,
      metalness: 0.25,
      side: THREE.DoubleSide
    });

    this._tempColor = new THREE.Color();
  }

  /**
   * CPU-only mesh construction. Keeping this separate from the Three.js scene
   * objects lets streamed chunks run the expensive voxel scan in a Web Worker.
   */
  buildChunkMeshData(chunk: Chunk): ChunkMeshData {
    const origin = chunk.getWorldOrigin();
    const occupiedRange = chunk.getOccupiedYRange?.() ?? null;
    const minOccupiedY = occupiedRange?.min ?? 0;
    const maxOccupiedY = occupiedRange?.max ?? -1;
    if (!occupiedRange) {
      return {
        occupiedMinY: minOccupiedY,
        occupiedMaxY: maxOccupiedY + 1,
        positions: null,
        normals: null,
        colors: null,
        indices: null,
        materialIndexCounts: [0, 0, 0],
      };
    }

    // Resolve the four horizontal neighbor chunks once. The previous hot loop
    // repeated wrapped world-coordinate conversion and map lookup for every
    // boundary voxel face (up to thousands of times per rebuild).
    const world = chunk.world;
    const neighborChunks = new Map<number, Chunk | null | undefined>();
    if (world) {
      const resolve = (faceIndex: number, wx: number, wz: number) => {
        const { cx, cz } = world.worldToChunkCoords(wx, wz);
        neighborChunks.set(faceIndex, world.getChunk(cx, cz));
      };
      resolve(2, origin.x, origin.z - 1);
      resolve(3, origin.x, origin.z + CHUNK_SIZE_Z);
      resolve(4, origin.x - 1, origin.z);
      resolve(5, origin.x + CHUNK_SIZE_X, origin.z);
    }

    const kernels = getTerrainKernels(), linear = kernels ? linearSrgbLookup() : null;
    if (kernels && linear) {
      const height = maxOccupiedY - minOccupiedY + 1;
      const halo = new Uint16Array(4 * height * 16);
      if (world) for (let face = 2; face < 6; face++) {
        const neighbor = neighborChunks.get(face), base = (face - 2) * height * 16;
        if (!neighbor?.hasGenerated) { halo.fill(CUT_EDGE_FLAG, base, base + height * 16); continue; }
        for (let y = minOccupiedY; y <= maxOccupiedY; y++) for (let along = 0; along < 16; along++) {
          halo[base + (y - minOccupiedY) * 16 + along] = face < 4
            ? neighbor.getLocalBlock(along, y, face === 2 ? 15 : 0) | (isTranslucentVoxelMaterial(neighbor.getLocalMaterial(along, y, face === 2 ? 15 : 0)) ? TRANSLUCENT_FLAG : 0)
            : neighbor.getLocalBlock(face === 4 ? 15 : 0, y, along) | (isTranslucentVoxelMaterial(neighbor.getLocalMaterial(face === 4 ? 15 : 0, y, along)) ? TRANSLUCENT_FLAG : 0);
        }
      }
      return kernels.meshStandardChunk(chunk, halo, minOccupiedY, maxOccupiedY, linear);
    }

    const sampleNeighbor = (
      lx: number,
      ly: number,
      lz: number,
      faceIndex: number
    ): number => {
      const face = FACES[faceIndex];
      const nx = lx + face.dir[0];
      const ny = ly + face.dir[1];
      const nz = lz + face.dir[2];
      if (
        nx >= 0 && nx < CHUNK_SIZE_X
        && ny >= 0 && ny < CHUNK_SIZE_Y
        && nz >= 0 && nz < CHUNK_SIZE_Z
      ) {
        const index = (ny * CHUNK_SIZE_Z + nz) * CHUNK_SIZE_X + nx;
        return chunk.blocks[index] | (isTranslucentVoxelMaterial(chunk.materials[index]) ? TRANSLUCENT_FLAG : 0);
      }
      if (!world || ny < 0 || ny >= CHUNK_SIZE_Y) return BlockTypes.AIR;

      const neighborChunk = neighborChunks.get(faceIndex);
      // A predicted procedural neighbour is not renderable geometry. Culling
      // against it leaves a transparent wall at the active streaming edge and
      // around not-yet-published edited chunks. Keep a temporary opaque cut
      // face. Meshes that can see a real neighbour still cull shared faces;
      // isolated worker meshes retain a harmless sealed internal boundary.
      if (!neighborChunk?.hasGenerated) return CUT_EDGE_FLAG;
      if (faceIndex === 2) return neighborChunk.getLocalBlock(lx, ny, CHUNK_SIZE_Z - 1) | (isTranslucentVoxelMaterial(neighborChunk.getLocalMaterial(lx, ny, CHUNK_SIZE_Z - 1)) ? TRANSLUCENT_FLAG : 0);
      if (faceIndex === 3) return neighborChunk.getLocalBlock(lx, ny, 0) | (isTranslucentVoxelMaterial(neighborChunk.getLocalMaterial(lx, ny, 0)) ? TRANSLUCENT_FLAG : 0);
      if (faceIndex === 4) return neighborChunk.getLocalBlock(CHUNK_SIZE_X - 1, ny, lz) | (isTranslucentVoxelMaterial(neighborChunk.getLocalMaterial(CHUNK_SIZE_X - 1, ny, lz)) ? TRANSLUCENT_FLAG : 0);
      if (faceIndex === 5) return neighborChunk.getLocalBlock(0, ny, lz) | (isTranslucentVoxelMaterial(neighborChunk.getLocalMaterial(0, ny, lz)) ? TRANSLUCENT_FLAG : 0);
      return BlockTypes.AIR;
    };

    const visitVisibleFaces = (visitor: (
      lx: number,
      ly: number,
      lz: number,
      faceIndex: number,
      face: FaceDefinition,
      cutEdge: boolean,
      color: number,
      materialId: number,
    ) => void) => {
      const blocks = chunk.blocks as Uint8Array;
      const colors = chunk.colors as Uint32Array;
      const materials = chunk.materials as Uint8Array;
      for (let ly = minOccupiedY; ly <= maxOccupiedY; ly++) {
        const layerOffset = ly * CHUNK_SIZE_Z * CHUNK_SIZE_X;
        for (let lz = 0; lz < CHUNK_SIZE_Z; lz++) {
          let index = layerOffset + lz * CHUNK_SIZE_X;
          for (let lx = 0; lx < CHUNK_SIZE_X; lx++, index++) {
            if (blocks[index] === BlockTypes.AIR) continue;
            for (let faceIndex = 0; faceIndex < FACES.length; faceIndex++) {
              const neighbor = sampleNeighbor(lx, ly, lz, faceIndex);
              if ((neighbor & 0xff) !== BlockTypes.AIR
                && (!(neighbor & TRANSLUCENT_FLAG) || isTranslucentVoxelMaterial(materials[index]))) continue;
              visitor(
                lx,
                ly,
                lz,
                faceIndex,
                FACES[faceIndex],
                (neighbor & CUT_EDGE_FLAG) !== 0,
                colors[index],
                materials[index],
              );
            }
          }
        }
      }
    };

    // Cache the compact face descriptors found by the visibility pass. The old
    // implementation walked the full chunk and repeated neighbour sampling a
    // second time after allocating its typed buffers.
    const visibleFaces: number[] = [];
    const cutFaceRuns = new Map<number, number>();
    visitVisibleFaces((lx: number, ly: number, lz: number, faceIndex, face, cutEdge, color, materialId) => {
      // Streaming cut faces can span the whole solid depth of a terrain
      // column. Merge vertically adjacent faces with the same color so fixing
      // the hole does not add one quad per voxel layer.
      if (cutEdge && face.face === 'side') {
        const runKey = (
          ((faceIndex * CHUNK_SIZE_X + lx) * CHUNK_SIZE_Z + lz) * 0x1000000
        ) + color + materialId * 0x800000000;
        const runOffset = cutFaceRuns.get(runKey);
        if (
          runOffset !== undefined
          && visibleFaces[runOffset + 1] + visibleFaces[runOffset + 7] === ly
        ) {
          visibleFaces[runOffset + 7]++;
          return;
        }
        cutFaceRuns.set(runKey, visibleFaces.length);
      }
      visibleFaces.push(lx, ly, lz, faceIndex, cutEdge ? 1 : 0, color, materialId, 1);
    });
    // Geometry groups require each material's triangles to occupy one
    // contiguous index range. Keep default first so old single-material data
    // and distant LOD retain their original fast path.
    const groupedFaces: number[] = [];
    const materialFaceCounts: [number, number, number] = [0, 0, 0];
    for (const materialId of [0, 1, 2]) {
      for (let offset = 0; offset < visibleFaces.length; offset += VISIBLE_FACE_STRIDE) {
        if (voxelMaterialRenderBucket(visibleFaces[offset + 6]) !== materialId) continue;
        groupedFaces.push(...visibleFaces.slice(offset, offset + VISIBLE_FACE_STRIDE));
        materialFaceCounts[materialId]++;
      }
    }
    visibleFaces.length = 0;
    for (let index = 0; index < groupedFaces.length; index++) {
      visibleFaces[index] = groupedFaces[index];
    }
    const faceCount = visibleFaces.length / VISIBLE_FACE_STRIDE;
    if (faceCount === 0) {
      return {
        occupiedMinY: minOccupiedY,
        occupiedMaxY: maxOccupiedY + 1,
        positions: null,
        normals: null,
        colors: null,
        indices: null,
        materialIndexCounts: [0, 0, 0],
      };
    }

    // Four indexed vertices replace six duplicated triangle vertices per face.
    // Apart from reducing uploads, this also cuts the torus vertex-shader work
    // by one third while retaining one-metre tessellation along curved terrain.
    const vertexCount = faceCount * 4;
    // Chunk-local coordinates are integral and bounded by 0..256. Compact
    // integer attributes are expanded by WebGL during vertex fetch, avoiding
    // 32-bit floats for data that only needs 16 bits (similar to Sodium's
    // compact terrain vertex formats).
    const PositionArray = Math.max(CHUNK_SIZE_X, CHUNK_SIZE_Y, CHUNK_SIZE_Z) <= 0xff
      ? Uint8Array
      : Uint16Array;
    const positions = new PositionArray(vertexCount * 3);
    const normals = new Int8Array(vertexCount * 3);
    const colors = new Uint8Array(vertexCount * 4);
    const indices = vertexCount <= 0xffff
      ? new Uint16Array(faceCount * 6)
      : new Uint32Array(faceCount * 6);

    let vertexOffset = 0;
    let attributeOffset = 0;
    let colorOffset = 0;
    let indexOffset = 0;
    for (
      let faceOffset = 0;
      faceOffset < visibleFaces.length;
      faceOffset += VISIBLE_FACE_STRIDE
    ) {
      const lx = visibleFaces[faceOffset];
      const ly = visibleFaces[faceOffset + 1];
      const lz = visibleFaces[faceOffset + 2];
      const face = FACES[visibleFaces[faceOffset + 3]];
      const cutEdge = visibleFaces[faceOffset + 4] === 1;
      const color = visibleFaces[faceOffset + 5];
      const materialId = visibleFaces[faceOffset + 6];
      const verticalSpan = visibleFaces[faceOffset + 7];
      // Emission decodes sRGB in its shader; converting before byte packing
      // would round the darkest tints to zero. Lit geometry stays linear.
      const emissive = isEmissiveVoxelMaterial(materialId);
      const metal = isMetalVoxelMaterial(materialId);
      this._tempColor.setHex(color, emissive
        ? THREE.LinearSRGBColorSpace : THREE.SRGBColorSpace);
      const shade = emissive || metal
        ? 1
        : face.face === 'top' ? 1 : face.face === 'bottom' ? 0.6 : cutEdge ? 1 : 0.85;
      const r = this._tempColor.r * shade;
      const g = this._tempColor.g * shade;
      const b = this._tempColor.b * shade;

      const alphaByte = voxelMaterialAlphaByte(materialId);
      for (let vertexIndex = 0; vertexIndex < 4; vertexIndex++) {
        const vertex = face.quad[vertexIndex];
        positions[attributeOffset] = lx + vertex[0];
        normals[attributeOffset] = face.norm[0] * 127;
        attributeOffset++;
        colors[colorOffset++] = Math.round(r * 255);
        positions[attributeOffset] = ly + vertex[1] * verticalSpan;
        normals[attributeOffset] = face.norm[1] * 127;
        attributeOffset++;
        colors[colorOffset++] = Math.round(g * 255);
        positions[attributeOffset] = lz + vertex[2];
        normals[attributeOffset] = face.norm[2] * 127;
        attributeOffset++;
        colors[colorOffset++] = Math.round(b * 255);
        colors[colorOffset++] = alphaByte;
      }

      indices[indexOffset++] = vertexOffset;
      indices[indexOffset++] = vertexOffset + 1;
      indices[indexOffset++] = vertexOffset + 2;
      indices[indexOffset++] = vertexOffset;
      indices[indexOffset++] = vertexOffset + 2;
      indices[indexOffset++] = vertexOffset + 3;
      vertexOffset += 4;
    }

    return {
      occupiedMinY: minOccupiedY,
      occupiedMaxY: maxOccupiedY + 1,
      positions,
      normals,
      colors,
      indices,
      materialIndexCounts: [materialFaceCounts[0] * 6, materialFaceCounts[1] * 6, materialFaceCounts[2] * 6],
    };
  }

  /** Three sorts even meshes with custom frustum culling. Do the two vertex
   * scans here so a whole incoming strip never computes bounds on first draw. */
  buildStreamedChunkMeshData(chunk: Chunk, recycled?: ArrayBuffer): ChunkMeshData {
    const data = this.buildChunkMeshData(chunk);
    if (data.positions?.length && data.indices && data.normals && data.colors) {
      // One transferable allocation for all four WebGPU-ready views. A
      // retired mesh can have a different number of quads. Keep the views
      // tight, including the index count used by Three's draw and sort.
      const vertices = data.positions.length / 3;
      const bytes = vertices * 20 + data.indices.length * 4;
      const buffer = recycled && recycled.byteLength >= bytes && recycled.byteLength <= bytes * 1.125
        ? recycled : new ArrayBuffer(bytes);
      const positions = new Float32Array(buffer, 0, data.positions.length);
      const normals = new Int8Array(buffer, vertices * 12, vertices * 4);
      const colors = new Uint8Array(buffer, vertices * 16, vertices * 4);
      const indices = new Uint32Array(buffer, vertices * 20, data.indices.length);
      positions.set(data.positions);
      const packed = data.normals;
      for (let i = 0, dest = 0; i < packed.length; i += 3, dest += 4) {
        normals[dest] = packed[i]; normals[dest + 1] = packed[i + 1];
        normals[dest + 2] = packed[i + 2]; normals[dest + 3] = 0;
      }
      colors.set(data.colors);
      // r183 widens 16-bit indices at first upload. The mesher emits only
      // triangles and switches to 32 bits before vertex 65535 is reachable.
      indices.set(data.indices);
      data.positions = positions;
      data.normals = normals;
      data.normalItemSize = 4;
      data.colors = colors;
      data.indices = indices;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
      geometry.computeBoundingSphere();
      const { center, radius } = geometry.boundingSphere!;
      data.boundingSphere = [center.x, center.y, center.z, radius];
    }
    return data;
  }

  /** Fast main-thread publication of mesh buffers already built elsewhere. */
  createChunkMeshFromData(
    chunk: Chunk,
    data: ChunkMeshData,
  ) {
    const origin = chunk.getWorldOrigin();
    const group = new THREE.Group();
    group.name = `Chunk_${chunk.cx}_${chunk.cz}`;
    group.position.set(origin.x, origin.y, origin.z);
    group.matrixAutoUpdate = false;
    group.updateMatrix();
    group.userData.occupiedMinY = data.occupiedMinY;
    group.userData.occupiedMaxY = data.occupiedMaxY;

    const addMesh = (meshData: ChunkMeshData, name: string) => {
      if (!meshData.positions || !meshData.normals || !meshData.colors || !meshData.indices) return;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', alignedVertexAttribute(meshData.positions, 3));
      geometry.setAttribute('normal', alignedVertexAttribute(meshData.normals, meshData.normalItemSize ?? 3, true));
      geometry.setAttribute('color', alignedVertexAttribute(meshData.colors, 4, true));
      geometry.setIndex(new THREE.BufferAttribute(meshData.indices, 1));
      if (meshData.boundingSphere) {
        const [x, y, z, radius] = meshData.boundingSphere;
        geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(x, y, z), radius);
      }
      const [defaultCount, emissiveCount, translucentCount] = meshData.materialIndexCounts
        ?? [meshData.indices.length, 0, 0];
      if (defaultCount > 0) geometry.addGroup(0, defaultCount, 0);
      if (emissiveCount > 0) geometry.addGroup(defaultCount, emissiveCount, 1);
      if (translucentCount > 0) geometry.addGroup(defaultCount + emissiveCount, translucentCount, 2);
      const mesh = new THREE.Mesh(geometry, [this.solidMaterial, this.emissiveMaterial, this.translucentMaterial]);
      mesh.name = name;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
    };
    addMesh(data, 'StandardTerrain');

    return group;
  }

  buildChunkMesh(chunk: Chunk) {
    return this.createChunkMeshFromData(chunk, this.buildChunkMeshData(chunk));
  }
}
