/// <reference lib="webworker" />

import { LowPolyMesher, type ChunkMeshData } from '../mesher/LowPolyMesher.ts';
import { TerrainGenerator } from '../worldgen/TerrainGenerator.ts';
import { Chunk, CHUNK_SIZE_X, CHUNK_SIZE_Y, CHUNK_SIZE_Z, trimDefaultTail } from './Chunk.ts';
import { DEFAULT_BLOCK_COLOR } from './BlockTypes.ts';
import { indexTerrainDetails } from './TerrainDetailBricks.ts';
import { wrapChunkX, wrapChunkZ, wrapX, wrapZ } from '../torus/TorusWorld.ts';

import type { TerrainWorkerRequest, TerrainWorkerResult } from './TerrainStreamProtocol.ts';

const workerScope = self as unknown as DedicatedWorkerGlobalScope;
const meshers = new Map<number, LowPolyMesher>();
const generators = new Map<string, TerrainGenerator>();
// One reusable set per worker. Generation resets every cell before use.
// Remeshing must always use the exact buffers supplied by the caller.
const VOLUME = CHUNK_SIZE_X * CHUNK_SIZE_Y * CHUNK_SIZE_Z;
let spareBlocks: Uint8Array | undefined;
let spareColors: Uint32Array | undefined;
let spareMaterials: Uint8Array | undefined;

function terrainSystems(seed: number, terrainGeneratorVersion: number) {
  const generatorKey = `${seed}:${terrainGeneratorVersion}`;
  let terrainGen = generators.get(generatorKey);
  let mesher = meshers.get(seed);
  if (!terrainGen) {
    terrainGen = new TerrainGenerator(seed, terrainGeneratorVersion);
    generators.set(generatorKey, terrainGen);
  }
  if (!mesher) {
    mesher = new LowPolyMesher();
    meshers.set(seed, mesher);
  }
  return { terrainGen, mesher };
}

function makeWorkerWorld(terrainGen: TerrainGenerator) {
  return {
    terrainGen,
    worldToChunkCoords(wx: number, wz: number) {
      const x = wrapX(wx);
      const z = wrapZ(wz);
      return {
        cx: Math.floor(x / CHUNK_SIZE_X),
        cz: Math.floor(z / CHUNK_SIZE_Z),
      };
    },
    // Worker jobs are self-contained. Missing neighbors are sampled from the
    // same deterministic generator by LowPolyMesher instead of being loaded.
    getChunk() {
      return null;
    },
    markChunkDirty() { },
  };
}

function transferableMeshBuffers(mesh: ChunkMeshData) {
  const buffers: ArrayBuffer[] = [];
  for (const array of [mesh.positions, mesh.normals, mesh.colors, mesh.indices]) {
    if (array?.buffer instanceof ArrayBuffer && !buffers.includes(array.buffer)) buffers.push(array.buffer);
  }
  return buffers;
}

workerScope.onmessage = (event: MessageEvent<TerrainWorkerRequest>) => {
  const request = event.data;
  try {
    const { terrainGen, mesher } = terrainSystems(
      request.seed,
      request.terrainGeneratorVersion,
    );
    const world = makeWorkerWorld(terrainGen);
    const blockPrefix = request.type === 'generate' && request.compactChannels
      && request.blocksBuffer && request.blocksBuffer.byteLength < VOLUME ? request.blocksBuffer : undefined;
    const prefix = request.type === 'generate' && request.compactChannels
      && request.colorsBuffer && request.colorsBuffer.byteLength < VOLUME * 4 ? request.colorsBuffer : undefined;
    const storage = {
      blocks: request.blocksBuffer && !blockPrefix ? new Uint8Array(request.blocksBuffer) : spareBlocks ?? new Uint8Array(VOLUME),
      colors: request.colorsBuffer && !prefix ? new Uint32Array(request.colorsBuffer) : spareColors ?? new Uint32Array(VOLUME),
      materials: request.materialsBuffer ? new Uint8Array(request.materialsBuffer) : spareMaterials ?? new Uint8Array(VOLUME),
    };
    const chunk = new Chunk(wrapChunkX(request.cx), wrapChunkZ(request.cz), world, storage);

    if (request.type === 'generate') {
      spareBlocks = undefined;
      spareColors = undefined;
      spareMaterials = undefined;
      const generated = terrainGen.generateChunk(chunk);
      const indexed = chunk.terrainDetailBricks ? undefined : indexTerrainDetails(generated);
      const terrainDetails = indexed?.records ?? generated;
      const terrainDetailBricks = indexed?.bricks ?? chunk.terrainDetailBricks;
      for (const [x, y, z, block, color, materialId] of request.standardEdits) {
        chunk.setLocalBlock(x - chunk.cx * CHUNK_SIZE_X, y, z - chunk.cz * CHUNK_SIZE_Z, block, color, materialId);
      }
      const mesh = mesher.buildStreamedChunkMeshData(chunk, request.meshBuffer);
      const blocks = request.compactChannels ? trimDefaultTail(chunk.blocks, 0, blockPrefix) : chunk.blocks;
      const terrainColors = request.compactChannels ? trimDefaultTail(chunk.colors, DEFAULT_BLOCK_COLOR, prefix) : chunk.colors;
      const terrainMaterials = request.compactChannels ? trimDefaultTail(chunk.materials, 0) : chunk.materials;
      if (blocks !== chunk.blocks) spareBlocks = chunk.blocks;
      if (terrainColors !== chunk.colors) spareColors = chunk.colors;
      if (terrainMaterials !== chunk.materials) spareMaterials = chunk.materials;
      const response: TerrainWorkerResult = {
        ok: true,
        type: request.type,
        requestId: request.requestId,
        cx: chunk.cx,
        cz: chunk.cz,
        hasUserEdits: request.standardEdits.length > 0,
        blocks,
        terrainColors, terrainMaterials, compactChannels: request.compactChannels,
        terrainDetails,
        terrainDetailBricks,
        mesh,
      };
      workerScope.postMessage(response, [
        blocks.buffer,
        terrainColors.buffer,
        terrainMaterials.buffer,
        terrainDetails.buffer,
        ...(terrainDetailBricks ? [terrainDetailBricks.buffer] : []),
        ...transferableMeshBuffers(mesh),
      ]);
      return;
    }

    chunk.setGeneratedOccupiedYRange(request.minOccupiedY, request.maxOccupiedY);
    chunk.hasGenerated = true;
    const mesh = mesher.buildStreamedChunkMeshData(chunk);
    workerScope.postMessage({
      ok: true,
      type: request.type,
      requestId: request.requestId,
      cx: chunk.cx,
      cz: chunk.cz,
      dataVersion: request.dataVersion,
      mesh,
    } satisfies TerrainWorkerResult, [
      ...transferableMeshBuffers(mesh),
    ]);
  } catch (error) {
    workerScope.postMessage({
      ok: false,
      type: request.type,
      requestId: request.requestId,
      error: error instanceof Error ? error.message : String(error),
    } satisfies TerrainWorkerResult);
  }
};

export { };
