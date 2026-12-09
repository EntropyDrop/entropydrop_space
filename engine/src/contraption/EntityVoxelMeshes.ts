import { hookSceneMaterials } from '../torus/TorusWorld.ts';
import { createVoxelTranslucentMaterial } from '../render/VoxelTranslucency.ts';
import * as THREE from 'three/webgpu';
import type { RuntimeVoxel } from './EntityTypes.ts';
import { MICRO_DIVISIONS, MICRO_SIZE } from '../voxel/MicroGrid.ts';
import { DEFAULT_BLOCK_COLOR } from '../voxel/BlockTypes.ts';
import {
  normalizeVoxelMaterialId,
  isEmissiveVoxelMaterial,
  isMetalVoxelMaterial,
  isTranslucentVoxelMaterial,
  voxelMaterialRenderBucket,
  voxelMaterialAlphaByte,
} from '../voxel/VoxelMaterials.ts';
import { createVoxelEmissiveMaterial } from '../render/VoxelEmission.ts';
import { createVoxelSolidMaterial } from '../render/VoxelMetal.ts';

export type VoxelMeshIndex = Map<string, RuntimeVoxel | number>;

const FAST_COORD_BIAS = 32768;
const FAST_COORD_SPAN = 65536;
const FAST_COORD_MIN = -FAST_COORD_BIAS;
const FAST_COORD_MAX = FAST_COORD_BIAS - 1;
const CHUNK_CELL_SPAN = 8;

interface FastVoxelLookup {
  voxels: Map<number, RuntimeVoxel>;
  microCounts: Map<number, number>;
  fallback: VoxelMeshIndex;
}

interface CellBucketArrays {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
}

interface CellMeshEntry {
  blocks: Set<RuntimeVoxel>;
  alphaCount: number;
  colorSize: 3 | 4;
  buckets: [CellBucketArrays, CellBucketArrays, CellBucketArrays] | null;
}

interface ChunkCellMeshCache {
  originX: number;
  originY: number;
  originZ: number;
  alphaCount: number;
  cells: Map<number, CellMeshEntry>;
}

/** Mesh ownership lives on the node and survives incremental geometry edits. */
export interface VoxelMeshNode {
  id: string;
  group: THREE.Group;
  pivotLocal: THREE.Vector3;
  voxelChunkGroup?: THREE.Group;
  voxelChunks?: Map<string, THREE.Mesh>;
  voxelChunkBlocks?: Map<string, Set<RuntimeVoxel>>;
  meshCellMap?: VoxelMeshIndex;
  meshCellFastLookup?: FastVoxelLookup;
  voxelChunkCellCaches?: Map<string, ChunkCellMeshCache>;
}

const FACES = [
  { nx: 0, ny: 1, nz: 0, norm: [0, 1, 0], quad: [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]], shade: 1.0 },
  { nx: 0, ny: -1, nz: 0, norm: [0, -1, 0], quad: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]], shade: 0.6 },
  { nx: 0, ny: 0, nz: -1, norm: [0, 0, -1], quad: [[1, 1, 0], [1, 0, 0], [0, 0, 0], [0, 1, 0]], shade: 0.85 },
  { nx: 0, ny: 0, nz: 1, norm: [0, 0, 1], quad: [[0, 1, 1], [0, 0, 1], [1, 0, 1], [1, 1, 1]], shade: 0.85 },
  { nx: -1, ny: 0, nz: 0, norm: [-1, 0, 0], quad: [[0, 1, 0], [0, 0, 0], [0, 0, 1], [0, 1, 1]], shade: 0.85 },
  { nx: 1, ny: 0, nz: 0, norm: [1, 0, 0], quad: [[1, 1, 1], [1, 0, 1], [1, 0, 0], [1, 1, 0]], shade: 0.85 }
] as const;

const EMPTY_F32 = new Float32Array(0);

function fastVoxelKey(gx: number, gy: number, gz: number, isStd: number): number {
  if (gx < FAST_COORD_MIN || gx > FAST_COORD_MAX
    || gy < FAST_COORD_MIN || gy > FAST_COORD_MAX
    || gz < FAST_COORD_MIN || gz > FAST_COORD_MAX) return -1;
  return (((gx + FAST_COORD_BIAS) * FAST_COORD_SPAN + (gy + FAST_COORD_BIAS)) * FAST_COORD_SPAN + (gz + FAST_COORD_BIAS)) * 2 + isStd;
}

function fastCellKey(cx: number, cy: number, cz: number): number {
  if (cx < FAST_COORD_MIN || cx > FAST_COORD_MAX
    || cy < FAST_COORD_MIN || cy > FAST_COORD_MAX
    || cz < FAST_COORD_MIN || cz > FAST_COORD_MAX) return -1;
  return ((cx + FAST_COORD_BIAS) * FAST_COORD_SPAN + (cy + FAST_COORD_BIAS)) * FAST_COORD_SPAN + (cz + FAST_COORD_BIAS);
}

function localCellId(cx: number, cy: number, cz: number): number {
  const lx = cx - Math.floor(cx / CHUNK_CELL_SPAN) * CHUNK_CELL_SPAN;
  const ly = cy - Math.floor(cy / CHUNK_CELL_SPAN) * CHUNK_CELL_SPAN;
  const lz = cz - Math.floor(cz / CHUNK_CELL_SPAN) * CHUNK_CELL_SPAN;
  return (lx << 6) | (ly << 3) | lz;
}

function voxelMeshKey(x: number, y: number, z: number, size: number): string {
  return `${Math.round(x * MICRO_DIVISIONS)},${Math.round(y * MICRO_DIVISIONS)},${Math.round(z * MICRO_DIVISIONS)},${Math.round(size * MICRO_DIVISIONS)}`;
}

function microMeshCellKey(x: number, y: number, z: number): string {
  return `micro:${Math.floor(x + 1e-6)},${Math.floor(y + 1e-6)},${Math.floor(z + 1e-6)}`;
}

function blockNeedsMaterialAlpha(block: RuntimeVoxel): boolean {
  const materialId = block.materialId;
  return isTranslucentVoxelMaterial(materialId)
    || isEmissiveVoxelMaterial(materialId)
    || isMetalVoxelMaterial(materialId);
}

function createFastLookup(fallback: VoxelMeshIndex): FastVoxelLookup {
  return { voxels: new Map(), microCounts: new Map(), fallback };
}

function indexVoxelMeshBlock(index: VoxelMeshIndex, block: RuntimeVoxel, add: boolean, fast?: FastVoxelLookup) {
  const size = block.size || 1;
  const isStd = size >= 1 ? 1 : 0;
  const gx = Math.round(block.localX * MICRO_DIVISIONS);
  const gy = Math.round(block.localY * MICRO_DIVISIONS);
  const gz = Math.round(block.localZ * MICRO_DIVISIONS);
  const span = Math.round(size * MICRO_DIVISIONS);
  const key = `${gx},${gy},${gz},${span}`;
  if (add) index.set(key, block);
  else index.delete(key);

  if (fast) {
    const fKey = fastVoxelKey(gx, gy, gz, isStd);
    if (fKey >= 0) {
      if (add) fast.voxels.set(fKey, block);
      else fast.voxels.delete(fKey);
    }
  }

  if (size < 1) {
    const cx = Math.floor(block.localX + 1e-6);
    const cy = Math.floor(block.localY + 1e-6);
    const cz = Math.floor(block.localZ + 1e-6);
    const cellKey = `micro:${cx},${cy},${cz}`;
    const count = (typeof index.get(cellKey) === 'number' ? index.get(cellKey) as number : 0) + (add ? 1 : -1);
    if (count > 0) index.set(cellKey, count);
    else index.delete(cellKey);

    if (fast) {
      const fcKey = fastCellKey(cx, cy, cz);
      if (fcKey >= 0) {
        if (count > 0) fast.microCounts.set(fcKey, count);
        else fast.microCounts.delete(fcKey);
      }
    }
  }
}

function occludesVoxelFace(neighbor: RuntimeVoxel | number | undefined, materialId: number | undefined) {
  return !!neighbor && (typeof neighbor === 'number' || !isTranslucentVoxelMaterial(neighbor.materialId)
    || isTranslucentVoxelMaterial(materialId));
}

function lookupVoxel(lookup: FastVoxelLookup, gx: number, gy: number, gz: number, isStd: number): RuntimeVoxel | number | undefined {
  const fKey = fastVoxelKey(gx, gy, gz, isStd);
  if (fKey >= 0) return lookup.voxels.get(fKey);
  return lookup.fallback.get(`${gx},${gy},${gz},${isStd ? MICRO_DIVISIONS : 1}`);
}

function hasMicroInCell(lookup: FastVoxelLookup, cx: number, cy: number, cz: number): boolean {
  const fcKey = fastCellKey(cx, cy, cz);
  if (fcKey >= 0) return lookup.microCounts.has(fcKey);
  return lookup.fallback.has(`micro:${cx},${cy},${cz}`);
}

/** Shared face tessellation for rendering and picking on the curved world. */
export function* visibleVoxelFaceQuads(block: RuntimeVoxel, normal: number[], quad: number[][], index?: VoxelMeshIndex) {
  const size = block.size || 1;
  const nx = block.localX + normal[0] * size;
  const ny = block.localY + normal[1] * size;
  const nz = block.localZ + normal[2] * size;
  if (occludesVoxelFace(index?.get(voxelMeshKey(nx, ny, nz, size)), block.materialId)) return;
  if (size < 1 && occludesVoxelFace(index?.get(voxelMeshKey(
    Math.floor(nx + 1e-6), Math.floor(ny + 1e-6), Math.floor(nz + 1e-6), 1
  )), block.materialId)) return;

  // Standard-only faces remain compact. At mixed-grid boundaries, emit only
  // the micro patches exposed by the cut, with no coplanar internal faces.
  if (size !== 1 || !index?.has(microMeshCellKey(nx, ny, nz))) {
    yield quad;
    return;
  }
  const at = (a: number, b: number) => quad[0].map((origin, axis) => (
    origin + (quad[1][axis] - origin) * a / MICRO_DIVISIONS
    + (quad[3][axis] - origin) * b / MICRO_DIVISIONS
  ));
  const exposed: number[][][] = [];
  for (let u = 0; u < MICRO_DIVISIONS; u++) {
    for (let v = 0; v < MICRO_DIVISIONS; v++) {
      const center = at(u + 0.5, v + 0.5);
      const mx = Math.floor((block.localX + center[0] + normal[0] * MICRO_SIZE / 2) * MICRO_DIVISIONS + 1e-6) * MICRO_SIZE;
      const my = Math.floor((block.localY + center[1] + normal[1] * MICRO_SIZE / 2) * MICRO_DIVISIONS + 1e-6) * MICRO_SIZE;
      const mz = Math.floor((block.localZ + center[2] + normal[2] * MICRO_SIZE / 2) * MICRO_DIVISIONS + 1e-6) * MICRO_SIZE;
      if (occludesVoxelFace(index.get(voxelMeshKey(mx, my, mz, MICRO_SIZE)), block.materialId)) continue;
      exposed.push([at(u, v), at(u + 1, v), at(u + 1, v + 1), at(u, v + 1)]);
    }
  }
  // Interior micro cells do not change this face. Keep its original triangles
  // until a micro cell actually touches it, matching chunk invalidation.
  if (exposed.length === MICRO_DIVISIONS ** 2) yield quad;
  else yield* exposed;
}

const _tempColor = new THREE.Color();

function emitQuad(
  positions: number[],
  normals: number[],
  colors: number[],
  colorSize: 3 | 4,
  ox: number, oy: number, oz: number,
  blockSize: number,
  q0x: number, q0y: number, q0z: number,
  q1x: number, q1y: number, q1z: number,
  q2x: number, q2y: number, q2z: number,
  q3x: number, q3y: number, q3z: number,
  nx: number, ny: number, nz: number,
  r: number, g: number, b: number, alpha: number
) {
  const x0 = ox + q0x * blockSize, y0 = oy + q0y * blockSize, z0 = oz + q0z * blockSize;
  const x1 = ox + q1x * blockSize, y1 = oy + q1y * blockSize, z1 = oz + q1z * blockSize;
  const x2 = ox + q2x * blockSize, y2 = oy + q2y * blockSize, z2 = oz + q2z * blockSize;
  const x3 = ox + q3x * blockSize, y3 = oy + q3y * blockSize, z3 = oz + q3z * blockSize;

  positions.push(x0, y0, z0, x1, y1, z1, x2, y2, z2, x0, y0, z0, x2, y2, z2, x3, y3, z3);
  normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
  if (colorSize === 4) {
    colors.push(r, g, b, alpha, r, g, b, alpha, r, g, b, alpha, r, g, b, alpha, r, g, b, alpha, r, g, b, alpha);
  } else {
    colors.push(r, g, b, r, g, b, r, g, b, r, g, b, r, g, b, r, g, b);
  }
}

function buildBucketsForBlocks(
  blocks: Iterable<RuntimeVoxel>,
  originX: number,
  originY: number,
  originZ: number,
  colorSize: 3 | 4,
  lookup: FastVoxelLookup | null,
  fallbackMap: VoxelMeshIndex | null
): [CellBucketArrays, CellBucketArrays, CellBucketArrays] {
  const b0 = { positions: [] as number[], normals: [] as number[], colors: [] as number[] };
  const b1 = { positions: [] as number[], normals: [] as number[], colors: [] as number[] };
  const b2 = { positions: [] as number[], normals: [] as number[], colors: [] as number[] };
  const buckets = [b0, b1, b2];

  for (const b of blocks) {
    const blockSize = b.size || 1;
    const isStd = blockSize >= 1 ? 1 : 0;
    const span = isStd ? MICRO_DIVISIONS : 1;
    const gx = Math.round(b.localX * MICRO_DIVISIONS);
    const gy = Math.round(b.localY * MICRO_DIVISIONS);
    const gz = Math.round(b.localZ * MICRO_DIVISIONS);
    const materialId = normalizeVoxelMaterialId(b.materialId);

    let colorComputed = false;
    let baseR = 0, baseG = 0, baseB = 0;
    let unshaded = false;
    let alpha = 1;
    let bucket = b0;

    const ox = b.localX - originX;
    const oy = b.localY - originY;
    const oz = b.localZ - originZ;

    for (let fi = 0; fi < 6; fi++) {
      const f = FACES[fi];
      const ngx = gx + f.nx * span;
      const ngy = gy + f.ny * span;
      const ngz = gz + f.nz * span;

      const sameResNeighbor = lookup
        ? lookupVoxel(lookup, ngx, ngy, ngz, isStd)
        : fallbackMap?.get(`${ngx},${ngy},${ngz},${span}`);
      if (occludesVoxelFace(sameResNeighbor, materialId)) continue;

      if (!isStd) {
        const scx = Math.floor(ngx / MICRO_DIVISIONS) * MICRO_DIVISIONS;
        const scy = Math.floor(ngy / MICRO_DIVISIONS) * MICRO_DIVISIONS;
        const scz = Math.floor(ngz / MICRO_DIVISIONS) * MICRO_DIVISIONS;
        const stdNeighbor = lookup
          ? lookupVoxel(lookup, scx, scy, scz, 1)
          : fallbackMap?.get(`${scx},${scy},${scz},${MICRO_DIVISIONS}`);
        if (occludesVoxelFace(stdNeighbor, materialId)) continue;
      }

      if (!colorComputed) {
        colorComputed = true;
        const emissive = isEmissiveVoxelMaterial(materialId);
        const metal = isMetalVoxelMaterial(materialId);
        unshaded = emissive || metal;
        bucket = buckets[voxelMaterialRenderBucket(materialId)];
        alpha = voxelMaterialAlphaByte(materialId) / 255;
        const hexColor = b.color ?? DEFAULT_BLOCK_COLOR;
        if (emissive) {
          if (typeof hexColor === 'string') _tempColor.setStyle(hexColor, THREE.LinearSRGBColorSpace);
          else _tempColor.setHex(hexColor, THREE.LinearSRGBColorSpace);
        } else {
          _tempColor.set(hexColor);
        }
        baseR = _tempColor.r;
        baseG = _tempColor.g;
        baseB = _tempColor.b;
      }

      const shade = unshaded ? 1.0 : f.shade;
      const r = baseR * shade;
      const g = baseG * shade;
      const bCol = baseB * shade;
      const q = f.quad;

      if (blockSize === 1) {
        const ncx = Math.floor(b.localX + f.nx + 1e-6);
        const ncy = Math.floor(b.localY + f.ny + 1e-6);
        const ncz = Math.floor(b.localZ + f.nz + 1e-6);
        const mixedMicro = lookup
          ? hasMicroInCell(lookup, ncx, ncy, ncz)
          : !!fallbackMap?.has(`micro:${ncx},${ncy},${ncz}`);
        if (mixedMicro) {
          const q0 = q[0], q1 = q[1], q3 = q[3];
          const ux = (q1[0] - q0[0]) / MICRO_DIVISIONS;
          const uy = (q1[1] - q0[1]) / MICRO_DIVISIONS;
          const uz = (q1[2] - q0[2]) / MICRO_DIVISIONS;
          const vx = (q3[0] - q0[0]) / MICRO_DIVISIONS;
          const vy = (q3[1] - q0[1]) / MICRO_DIVISIONS;
          const vz = (q3[2] - q0[2]) / MICRO_DIVISIONS;
          const exposed: number[] = [];
          for (let u = 0; u < MICRO_DIVISIONS; u++) {
            for (let v = 0; v < MICRO_DIVISIONS; v++) {
              const cxLocal = q0[0] + ux * (u + 0.5) + vx * (v + 0.5);
              const cyLocal = q0[1] + uy * (u + 0.5) + vy * (v + 0.5);
              const czLocal = q0[2] + uz * (u + 0.5) + vz * (v + 0.5);
              const mgx = Math.floor((b.localX + cxLocal + f.nx * MICRO_SIZE / 2) * MICRO_DIVISIONS + 1e-6);
              const mgy = Math.floor((b.localY + cyLocal + f.ny * MICRO_SIZE / 2) * MICRO_DIVISIONS + 1e-6);
              const mgz = Math.floor((b.localZ + czLocal + f.nz * MICRO_SIZE / 2) * MICRO_DIVISIONS + 1e-6);
              const microNeighbor = lookup
                ? lookupVoxel(lookup, mgx, mgy, mgz, 0)
                : fallbackMap?.get(`${mgx},${mgy},${mgz},1`);
              if (occludesVoxelFace(microNeighbor, materialId)) continue;
              exposed.push(u, v);
            }
          }
          if (exposed.length === MICRO_DIVISIONS * MICRO_DIVISIONS * 2) {
            emitQuad(
              bucket.positions, bucket.normals, bucket.colors, colorSize,
              ox, oy, oz, blockSize,
              q[0][0], q[0][1], q[0][2], q[1][0], q[1][1], q[1][2],
              q[2][0], q[2][1], q[2][2], q[3][0], q[3][1], q[3][2],
              f.nx, f.ny, f.nz, r, g, bCol, alpha
            );
          } else {
            for (let ei = 0; ei < exposed.length; ei += 2) {
              const u = exposed[ei], v = exposed[ei + 1];
              const p0x = q0[0] + ux * u + vx * v, p0y = q0[1] + uy * u + vy * v, p0z = q0[2] + uz * u + vz * v;
              const p1x = p0x + ux, p1y = p0y + uy, p1z = p0z + uz;
              const p2x = p1x + vx, p2y = p1y + vy, p2z = p1z + vz;
              const p3x = p0x + vx, p3y = p0y + vy, p3z = p0z + vz;
              emitQuad(
                bucket.positions, bucket.normals, bucket.colors, colorSize,
                ox, oy, oz, blockSize,
                p0x, p0y, p0z, p1x, p1y, p1z, p2x, p2y, p2z, p3x, p3y, p3z,
                f.nx, f.ny, f.nz, r, g, bCol, alpha
              );
            }
          }
          continue;
        }
      }

      emitQuad(
        bucket.positions, bucket.normals, bucket.colors, colorSize,
        ox, oy, oz, blockSize,
        q[0][0], q[0][1], q[0][2], q[1][0], q[1][1], q[1][2],
        q[2][0], q[2][1], q[2][2], q[3][0], q[3][1], q[3][2],
        f.nx, f.ny, f.nz, r, g, bCol, alpha
      );
    }
  }

  return [
    {
      positions: b0.positions.length ? new Float32Array(b0.positions) : EMPTY_F32,
      normals: b0.normals.length ? new Float32Array(b0.normals) : EMPTY_F32,
      colors: b0.colors.length ? new Float32Array(b0.colors) : EMPTY_F32
    },
    {
      positions: b1.positions.length ? new Float32Array(b1.positions) : EMPTY_F32,
      normals: b1.normals.length ? new Float32Array(b1.normals) : EMPTY_F32,
      colors: b1.colors.length ? new Float32Array(b1.colors) : EMPTY_F32
    },
    {
      positions: b2.positions.length ? new Float32Array(b2.positions) : EMPTY_F32,
      normals: b2.normals.length ? new Float32Array(b2.normals) : EMPTY_F32,
      colors: b2.colors.length ? new Float32Array(b2.colors) : EMPTY_F32
    }
  ];
}

function publishMeshGeometry(
  positions: Float32Array,
  normals: Float32Array,
  colors: Float32Array,
  bucketPosLengths: [number, number, number],
  colorSize: 3 | 4,
  parentGroup: THREE.Group,
  existingMesh: THREE.Mesh | null = null
): THREE.Mesh | null {
  if (positions.length === 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, colorSize));
  let groupStart = 0;
  for (let materialIndex = 0; materialIndex < 3; materialIndex++) {
    const len = bucketPosLengths[materialIndex];
    if (len === 0) continue;
    const vertexCount = len / 3;
    geo.addGroup(groupStart, vertexCount, materialIndex);
    groupStart += vertexCount;
  }

  const makeSolidMaterial = () => colorSize === 4
    ? createVoxelSolidMaterial()
    : new THREE.MeshStandardNodeMaterial({
      vertexColors: true,
      flatShading: true,
      roughness: 0.65,
      metalness: 0.15
    });

  if (existingMesh) {
    existingMesh.geometry.dispose();
    existingMesh.geometry = geo;
    const materials = existingMesh.material as THREE.Material[];
    let needsHook = false;
    const hasSolidNode = Boolean((materials[0] as THREE.MeshStandardNodeMaterial | undefined)?.roughnessNode);
    if ((colorSize === 4) !== hasSolidNode) {
      materials[0]?.dispose();
      materials[0] = makeSolidMaterial();
      needsHook = true;
    }
    if (bucketPosLengths[2] > 0 && materials.length === 2) {
      materials.push(createVoxelTranslucentMaterial());
      needsHook = true;
    }
    if (needsHook) hookSceneMaterials(existingMesh);
    return existingMesh;
  }
  const mat = [
    makeSolidMaterial(),
    createVoxelEmissiveMaterial()
  ];

  if (bucketPosLengths[2] > 0) mat.push(createVoxelTranslucentMaterial());
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  parentGroup.add(mesh);
  if (bucketPosLengths[2] > 0 || colorSize === 4) hookSceneMaterials(mesh);
  return mesh;
}

export function createVoxelMesh(blocks: readonly RuntimeVoxel[], coordinateOrigin: THREE.Vector3Like, parentGroup: THREE.Group, externalMeshCellMap: VoxelMeshIndex | null = null, existingMesh: THREE.Mesh | null = null) {
  if (blocks.length === 0) return null;
  // Keep existing lit-only entity chunks at RGB32F; glass, glow and metal carry alpha.
  const hasMaterialAlpha = blocks.some(blockNeedsMaterialAlpha);
  const colorSize: 3 | 4 = hasMaterialAlpha ? 4 : 3;

  let lookup: FastVoxelLookup | null = null;
  let fallbackMap: VoxelMeshIndex | null = externalMeshCellMap;
  if (!externalMeshCellMap) {
    fallbackMap = new Map();
    lookup = createFastLookup(fallbackMap);
    for (const b of blocks) indexVoxelMeshBlock(fallbackMap, b, true, lookup);
  }

  const buckets = buildBucketsForBlocks(blocks, coordinateOrigin.x, coordinateOrigin.y, coordinateOrigin.z, colorSize, lookup, fallbackMap);
  const bucketPosLengths: [number, number, number] = [
    buckets[0].positions.length,
    buckets[1].positions.length,
    buckets[2].positions.length
  ];
  const totalPos = bucketPosLengths[0] + bucketPosLengths[1] + bucketPosLengths[2];
  if (totalPos === 0) return null;

  let positions: Float32Array;
  let normals: Float32Array;
  let colors: Float32Array;
  const nonEmptyCount = (bucketPosLengths[0] > 0 ? 1 : 0) + (bucketPosLengths[1] > 0 ? 1 : 0) + (bucketPosLengths[2] > 0 ? 1 : 0);
  if (nonEmptyCount === 1) {
    const only = bucketPosLengths[0] > 0 ? buckets[0] : bucketPosLengths[1] > 0 ? buckets[1] : buckets[2];
    positions = only.positions;
    normals = only.normals;
    colors = only.colors;
  } else {
    const totalCol = buckets[0].colors.length + buckets[1].colors.length + buckets[2].colors.length;
    positions = new Float32Array(totalPos);
    normals = new Float32Array(totalPos);
    colors = new Float32Array(totalCol);
    let pOff = 0, cOff = 0;
    for (let i = 0; i < 3; i++) {
      if (buckets[i].positions.length === 0) continue;
      positions.set(buckets[i].positions, pOff);
      normals.set(buckets[i].normals, pOff);
      colors.set(buckets[i].colors, cOff);
      pOff += buckets[i].positions.length;
      cOff += buckets[i].colors.length;
    }
  }

  return publishMeshGeometry(positions, normals, colors, bucketPosLengths, colorSize, parentGroup, existingMesh);
}

function getOrCreateChunkCache(node: VoxelMeshNode, ck: string): ChunkCellMeshCache {
  let caches = node.voxelChunkCellCaches;
  if (!caches) node.voxelChunkCellCaches = caches = new Map();
  let cache = caches.get(ck);
  if (!cache) {
    cache = {
      originX: node.pivotLocal.x,
      originY: node.pivotLocal.y,
      originZ: node.pivotLocal.z,
      alphaCount: 0,
      cells: new Map()
    };
    caches.set(ck, cache);
  }
  return cache;
}

function addBlockToChunkCache(cache: ChunkCellMeshCache, block: RuntimeVoxel) {
  const cx = Math.floor(block.localX + 1e-6);
  const cy = Math.floor(block.localY + 1e-6);
  const cz = Math.floor(block.localZ + 1e-6);
  const cellId = localCellId(cx, cy, cz);
  let cell = cache.cells.get(cellId);
  if (!cell) {
    cell = { blocks: new Set(), alphaCount: 0, colorSize: 3, buckets: null };
    cache.cells.set(cellId, cell);
  }
  if (!cell.blocks.has(block)) {
    cell.blocks.add(block);
    if (blockNeedsMaterialAlpha(block)) {
      cell.alphaCount++;
      cache.alphaCount++;
    }
  }
  cell.buckets = null;
}

function removeBlockFromChunkCache(cache: ChunkCellMeshCache | undefined, block: RuntimeVoxel) {
  if (!cache) return;
  const cx = Math.floor(block.localX + 1e-6);
  const cy = Math.floor(block.localY + 1e-6);
  const cz = Math.floor(block.localZ + 1e-6);
  const cellId = localCellId(cx, cy, cz);
  const cell = cache.cells.get(cellId);
  if (!cell) return;
  if (cell.blocks.delete(block)) {
    if (blockNeedsMaterialAlpha(block)) {
      cell.alphaCount = Math.max(0, cell.alphaCount - 1);
      cache.alphaCount = Math.max(0, cache.alphaCount - 1);
    }
  }
  if (cell.blocks.size === 0) cache.cells.delete(cellId);
  else cell.buckets = null;
}

function invalidateNeighborCell(node: VoxelMeshNode, cx: number, cy: number, cz: number) {
  const ck = `${Math.floor(cx / CHUNK_CELL_SPAN)},${Math.floor(cy / CHUNK_CELL_SPAN)},${Math.floor(cz / CHUNK_CELL_SPAN)}`;
  const cache = node.voxelChunkCellCaches?.get(ck);
  if (!cache) return;
  const cell = cache.cells.get(localCellId(cx, cy, cz));
  if (cell) cell.buckets = null;
}

function invalidateAdjacentCellsForBlock(node: VoxelMeshNode, block: RuntimeVoxel) {
  const cx = Math.floor(block.localX + 1e-6);
  const cy = Math.floor(block.localY + 1e-6);
  const cz = Math.floor(block.localZ + 1e-6);
  if ((block.size || 1) >= 1) {
    invalidateNeighborCell(node, cx - 1, cy, cz);
    invalidateNeighborCell(node, cx + 1, cy, cz);
    invalidateNeighborCell(node, cx, cy - 1, cz);
    invalidateNeighborCell(node, cx, cy + 1, cz);
    invalidateNeighborCell(node, cx, cy, cz - 1);
    invalidateNeighborCell(node, cx, cy, cz + 1);
    return;
  }
  const mx = Math.round((block.localX - cx) * MICRO_DIVISIONS);
  const my = Math.round((block.localY - cy) * MICRO_DIVISIONS);
  const mz = Math.round((block.localZ - cz) * MICRO_DIVISIONS);
  if (mx <= 0) invalidateNeighborCell(node, cx - 1, cy, cz);
  if (mx >= MICRO_DIVISIONS - 1) invalidateNeighborCell(node, cx + 1, cy, cz);
  if (my <= 0) invalidateNeighborCell(node, cx, cy - 1, cz);
  if (my >= MICRO_DIVISIONS - 1) invalidateNeighborCell(node, cx, cy + 1, cz);
  if (mz <= 0) invalidateNeighborCell(node, cx, cy, cz - 1);
  if (mz >= MICRO_DIVISIONS - 1) invalidateNeighborCell(node, cx, cy, cz + 1);
}

function buildChunkMeshFromCache(
  node: VoxelMeshNode,
  cache: ChunkCellMeshCache,
  existingMesh: THREE.Mesh | null = null
): THREE.Mesh | null {
  if (cache.cells.size === 0 || !node.voxelChunkGroup) return null;
  const ox = node.pivotLocal.x;
  const oy = node.pivotLocal.y;
  const oz = node.pivotLocal.z;
  const originChanged = cache.originX !== ox || cache.originY !== oy || cache.originZ !== oz;
  if (originChanged) {
    cache.originX = ox;
    cache.originY = oy;
    cache.originZ = oz;
  }
  const colorSize: 3 | 4 = cache.alphaCount > 0 ? 4 : 3;
  const lookup = node.meshCellFastLookup || null;
  const fallbackMap = node.meshCellMap || null;

  const bucketPosLengths: [number, number, number] = [0, 0, 0];
  const bucketColLengths: [number, number, number] = [0, 0, 0];

  for (const cell of cache.cells.values()) {
    if (originChanged || !cell.buckets || cell.colorSize !== colorSize) {
      cell.buckets = buildBucketsForBlocks(cell.blocks, ox, oy, oz, colorSize, lookup, fallbackMap);
      cell.colorSize = colorSize;
    }
    bucketPosLengths[0] += cell.buckets[0].positions.length;
    bucketPosLengths[1] += cell.buckets[1].positions.length;
    bucketPosLengths[2] += cell.buckets[2].positions.length;
    bucketColLengths[0] += cell.buckets[0].colors.length;
    bucketColLengths[1] += cell.buckets[1].colors.length;
    bucketColLengths[2] += cell.buckets[2].colors.length;
  }

  const totalPos = bucketPosLengths[0] + bucketPosLengths[1] + bucketPosLengths[2];
  if (totalPos === 0) return null;
  const totalCol = bucketColLengths[0] + bucketColLengths[1] + bucketColLengths[2];

  const positions = new Float32Array(totalPos);
  const normals = new Float32Array(totalPos);
  const colors = new Float32Array(totalCol);

  const pOff = [0, bucketPosLengths[0], bucketPosLengths[0] + bucketPosLengths[1]];
  const cOff = [0, bucketColLengths[0], bucketColLengths[0] + bucketColLengths[1]];

  for (const cell of cache.cells.values()) {
    const cb = cell.buckets!;
    for (let bi = 0; bi < 3; bi++) {
      const pLen = cb[bi].positions.length;
      if (pLen === 0) continue;
      positions.set(cb[bi].positions, pOff[bi]);
      normals.set(cb[bi].normals, pOff[bi]);
      colors.set(cb[bi].colors, cOff[bi]);
      pOff[bi] += pLen;
      cOff[bi] += cb[bi].colors.length;
    }
  }

  return publishMeshGeometry(positions, normals, colors, bucketPosLengths, colorSize, node.voxelChunkGroup, existingMesh);
}

export function buildNodeChunkMeshes(node: VoxelMeshNode, blocks: readonly RuntimeVoxel[], rootId: string) {
  if (!node.voxelChunkGroup) {
    node.voxelChunkGroup = new THREE.Group();
    node.voxelChunkGroup.name = 'VoxelChunks';
    node.group.add(node.voxelChunkGroup);
  }
  if (node.voxelChunks) {
    for (const mesh of node.voxelChunks.values()) {
      node.voxelChunkGroup.remove(mesh);
      mesh.geometry.dispose();
      if (Array.isArray(mesh.material)) mesh.material.forEach((m) => m.dispose());
      else mesh.material.dispose();
    }
  }
  node.voxelChunks = new Map<string, THREE.Mesh>();
  node.meshCellMap = new Map<string, RuntimeVoxel | number>();
  node.meshCellFastLookup = createFastLookup(node.meshCellMap);
  node.voxelChunkBlocks = new Map<string, Set<RuntimeVoxel>>();
  node.voxelChunkCellCaches = new Map<string, ChunkCellMeshCache>();

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if ((b.entityId || rootId) !== node.id) continue;
    indexVoxelMeshBlock(node.meshCellMap, b, true, node.meshCellFastLookup);
    const ck = `${Math.floor(b.localX / CHUNK_CELL_SPAN)},${Math.floor(b.localY / CHUNK_CELL_SPAN)},${Math.floor(b.localZ / CHUNK_CELL_SPAN)}`;
    let cSet = node.voxelChunkBlocks.get(ck);
    if (!cSet) node.voxelChunkBlocks.set(ck, cSet = new Set());
    cSet.add(b);
    addBlockToChunkCache(getOrCreateChunkCache(node, ck), b);
  }

  for (const [ck, cache] of node.voxelChunkCellCaches) {
    const mesh = buildChunkMeshFromCache(node, cache);
    if (mesh) node.voxelChunks.set(ck, mesh);
  }
}

function invalidateCellForColor(node: VoxelMeshNode, cx: number, cy: number, cz: number) {
  const ck = `${Math.floor(cx / CHUNK_CELL_SPAN)},${Math.floor(cy / CHUNK_CELL_SPAN)},${Math.floor(cz / CHUNK_CELL_SPAN)}`;
  const cache = node.voxelChunkCellCaches?.get(ck);
  if (!cache) return;
  const cell = cache.cells.get(localCellId(cx, cy, cz));
  if (!cell) return;
  let cellAlpha = 0;
  for (const b of cell.blocks) {
    if (blockNeedsMaterialAlpha(b)) cellAlpha++;
  }
  cache.alphaCount += cellAlpha - cell.alphaCount;
  cell.alphaCount = cellAlpha;
  cell.buckets = null;
}

export function updateNodeChunkMeshes(node: VoxelMeshNode, blocks: readonly RuntimeVoxel[], rootId: string, dirtyChunkKeys: Set<string>, addedBlocks: readonly RuntimeVoxel[] = [], removedBlocks: readonly RuntimeVoxel[] = [], dirtyColorCell: readonly [number, number, number] | null = null) {
  if (!node.voxelChunkGroup || !node.voxelChunkBlocks || !node.meshCellMap || !node.voxelChunks || !node.voxelChunkCellCaches || !node.meshCellFastLookup) {
    buildNodeChunkMeshes(node, blocks, rootId);
    return;
  }

  const isColorOrFullDirty = addedBlocks.length === 0 && removedBlocks.length === 0;
  if (isColorOrFullDirty && dirtyColorCell) {
    const [cx, cy, cz] = dirtyColorCell;
    invalidateCellForColor(node, cx, cy, cz);
    invalidateNeighborCell(node, cx - 1, cy, cz);
    invalidateNeighborCell(node, cx + 1, cy, cz);
    invalidateNeighborCell(node, cx, cy - 1, cz);
    invalidateNeighborCell(node, cx, cy + 1, cz);
    invalidateNeighborCell(node, cx, cy, cz - 1);
    invalidateNeighborCell(node, cx, cy, cz + 1);
  }

  for (const b of removedBlocks) {
    if ((b.entityId || rootId) === node.id) {
      indexVoxelMeshBlock(node.meshCellMap, b, false, node.meshCellFastLookup);
      const ck = `${Math.floor(b.localX / CHUNK_CELL_SPAN)},${Math.floor(b.localY / CHUNK_CELL_SPAN)},${Math.floor(b.localZ / CHUNK_CELL_SPAN)}`;
      node.voxelChunkBlocks.get(ck)?.delete(b);
      removeBlockFromChunkCache(node.voxelChunkCellCaches.get(ck), b);
      invalidateAdjacentCellsForBlock(node, b);
    }
  }
  for (const b of addedBlocks) {
    if ((b.entityId || rootId) === node.id) {
      indexVoxelMeshBlock(node.meshCellMap, b, true, node.meshCellFastLookup);
      const ck = `${Math.floor(b.localX / CHUNK_CELL_SPAN)},${Math.floor(b.localY / CHUNK_CELL_SPAN)},${Math.floor(b.localZ / CHUNK_CELL_SPAN)}`;
      let cSet = node.voxelChunkBlocks.get(ck);
      if (!cSet) node.voxelChunkBlocks.set(ck, cSet = new Set());
      cSet.add(b);
      addBlockToChunkCache(getOrCreateChunkCache(node, ck), b);
      invalidateAdjacentCellsForBlock(node, b);
    }
  }

  for (const ck of dirtyChunkKeys) {
    const cache = node.voxelChunkCellCaches.get(ck);
    const existingMesh = node.voxelChunks.get(ck);
    if (cache && isColorOrFullDirty && !dirtyColorCell) {
      // Painting can change color or opacity/material bucket for blocks in place.
      let alphaCount = 0;
      for (const cell of cache.cells.values()) {
        let cellAlpha = 0;
        for (const b of cell.blocks) {
          if (blockNeedsMaterialAlpha(b)) cellAlpha++;
        }
        cell.alphaCount = cellAlpha;
        alphaCount += cellAlpha;
        cell.buckets = null;
      }
      cache.alphaCount = alphaCount;
    }
    const mesh = cache && cache.cells.size > 0
      ? buildChunkMeshFromCache(node, cache, existingMesh)
      : null;
    if (mesh) {
      node.voxelChunks.set(ck, mesh);
      continue;
    }
    if (cache && cache.cells.size === 0) node.voxelChunkCellCaches.delete(ck);
    if (existingMesh) {
      node.voxelChunkGroup.remove(existingMesh);
      existingMesh.geometry.dispose();
      if (Array.isArray(existingMesh.material)) existingMesh.material.forEach((m) => m.dispose());
      else existingMesh.material.dispose();
      node.voxelChunks.delete(ck);
    }
  }
}
