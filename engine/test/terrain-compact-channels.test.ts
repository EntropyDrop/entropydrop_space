import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { LowPolyMesher } from '../src/mesher/LowPolyMesher.ts';
import { DEFAULT_BLOCK_COLOR } from '../src/voxel/BlockTypes.ts';
import { Chunk, CHUNK_SIZE_X, CHUNK_SIZE_Y, CHUNK_SIZE_Z, trimDefaultTail } from '../src/voxel/Chunk.ts';
import type { GenerateRequest, TerrainWorkerResult } from '../src/voxel/TerrainStreamProtocol.ts';

const volume = CHUNK_SIZE_X * CHUNK_SIZE_Y * CHUNK_SIZE_Z;

test('channel prefixes preserve trailing air colors, default solid cells and the mutable dense array API', () => {
  const original = new Chunk(0, 0, null);
  original.setLocalBlock(0, 0, 0, 1, 0x123456, 61);
  original.setLocalBlock(2, 104, 4, 1);
  original.setLocalBlock(3, 128, 5, 1);
  original.setLocalBlock(3, 128, 5, 0, 0);
  const colors = trimDefaultTail(original.colors, DEFAULT_BLOCK_COLOR);
  const materials = trimDefaultTail(original.materials, 0);
  assert.equal(colors.length, Chunk.getIndex(3, 128, 5) + 1);
  assert.equal(materials.length, 1);
  const storage = { blocks: trimDefaultTail(original.blocks, 0), colors, materials, compactChannels: true };
  assert.ok(storage.blocks.length < volume);
  const chunk = new Chunk(0, 0, null, storage);
  assert.equal(chunk.getLocalColor(3, 128, 5), 0);
  assert.equal(chunk.getLocalColor(2, 104, 4), DEFAULT_BLOCK_COLOR);
  assert.equal(chunk.getLocalMaterial(0, 0, 0), 61);
  assert.equal(chunk.getLocalMaterial(15, 255, 15), 0);
  assert.equal(chunk.setLocalBlock(2, 104, 4, 1), false);
  const remeshBlocks = chunk.copyBlocks(), remeshColors = chunk.copyColors(), remeshMaterials = chunk.copyMaterials();
  assert.deepEqual(remeshBlocks, original.blocks);
  assert.deepEqual(remeshColors, original.colors);
  assert.deepEqual(remeshMaterials, original.materials);
  structuredClone([remeshBlocks, remeshColors, remeshMaterials], {
    transfer: [remeshBlocks.buffer, remeshColors.buffer, remeshMaterials.buffer],
  });
  assert.equal(chunk.getLocalBlock(0, 0, 0), 1);
  assert.equal(chunk.getLocalBlock(15, 255, 15), 0);
  assert.equal(chunk.retiredBlockBuffer, storage.blocks.buffer);
  assert.equal(chunk.getLocalColor(0, 0, 0), 0x123456);
  assert.equal(chunk.getLocalMaterial(0, 0, 0), 61);
  assert.equal(chunk.hasDenseChannels, false);
  assert.equal(chunk.setLocalBlock(15, 255, 15, 1, 0x424242, 209), true);
  original.setLocalBlock(15, 255, 15, 1, 0x424242, 209);
  assert.equal(chunk.hasDenseChannels, true);
  assert.deepEqual(chunk.blocks, original.blocks);
  assert.deepEqual(chunk.colors, original.colors);
  assert.deepEqual(chunk.materials, original.materials);
  assert.equal(trimDefaultTail(chunk.colors, DEFAULT_BLOCK_COLOR), chunk.colors);
  chunk.colors[0] = 0;
  assert.equal(chunk.getLocalColor(0, 0, 0), 0);
  assert.equal(colors[0], 0x123456);
});

test('compact channel adoption requires explicit valid prefixes and reuse restores generation storage', () => {
  const blocks = new Uint8Array([1, 1, 0, 1]);
  const colors = trimDefaultTail(new Uint32Array(volume).fill(DEFAULT_BLOCK_COLOR), DEFAULT_BLOCK_COLOR);
  const materials = trimDefaultTail(new Uint8Array(volume), 0);
  assert.equal(colors.length, 1);
  assert.equal(materials.length, 1);
  const storage = { blocks, colors, materials, compactChannels: true };
  for (const invalid of [{ compactChannels: false }, { blocks: new Uint8Array() }, { blocks: new Uint8Array(volume + 1) }, { colors: new Uint32Array() },
    { materials: new Uint8Array() }, { colors: new Uint32Array(volume + 1) }, { materials: new Uint8Array(volume + 1) }]) {
    assert.throws(() => new Chunk(0, 0, null, { ...storage, ...invalid }), RangeError);
  }
  colors[0] = 123;
  materials[0] = 209;
  const chunk = new Chunk(0, 0, null, storage);
  chunk.reuseAt(11, 12, null);
  chunk.resetForTerrainGeneration();
  assert.equal(chunk.hasDenseChannels, true);
  assert.deepEqual(chunk.blocks, new Uint8Array(volume));
  assert.deepEqual(chunk.colors, new Uint32Array(volume).fill(DEFAULT_BLOCK_COLOR));
  assert.deepEqual(chunk.materials, new Uint8Array(volume));
});

test('reused mesh and color views have exact lengths and ignore oversized or undersized buffers', () => {
  const colors = new Uint32Array(128).fill(DEFAULT_BLOCK_COLOR);
  colors[47] = 0;
  const previous = new ArrayBuffer(50 * 4);
  const prefix = trimDefaultTail(colors, DEFAULT_BLOCK_COLOR, previous);
  assert.equal(prefix.buffer, previous);
  assert.deepEqual(prefix, colors.slice(0, 48));
  for (const invalid of [new ArrayBuffer(47 * 4), new ArrayBuffer(96 * 4)]) {
    assert.notEqual(trimDefaultTail(colors, DEFAULT_BLOCK_COLOR, invalid).buffer, invalid);
  }

  const mesher = new LowPolyMesher(), chunk = new Chunk(0, 0, null);
  chunk.setLocalBlock(1, 20, 3, 1, 0x902314);
  const expected = mesher.buildStreamedChunkMeshData(chunk);
  const bytes = expected.positions!.buffer.byteLength;
  const recycled = new ArrayBuffer(bytes + 16);
  new Uint8Array(recycled).fill(0xff);
  const actual = mesher.buildStreamedChunkMeshData(chunk, recycled);
  for (const view of [actual.positions, actual.normals, actual.colors, actual.indices]) assert.equal(view!.buffer, recycled);
  assert.deepEqual(actual, expected);
  for (const invalid of [new ArrayBuffer(bytes - 4), new ArrayBuffer(bytes * 2)]) {
    const result = mesher.buildStreamedChunkMeshData(chunk, invalid);
    assert.notEqual(result.positions!.buffer, invalid);
    assert.deepEqual(result, expected);
  }
});

test('repeated worker generation with recycled blocks matches dense meshes and every channel in both worlds', async t => {
  const url = new URL('../src/voxel/TerrainStreamWorker.ts', import.meta.url).href;
  const worker = new Worker(`
    const { parentPort } = require('node:worker_threads');
    globalThis.self = { postMessage: (data, transfer) => parentPort.postMessage(data, transfer) };
    import(${JSON.stringify(url)}).then(() => {
      parentPort.on('message', data => self.onmessage({ data }));
    });
  `, { eval: true, execArgv: [] });
  t.after(async () => { await worker.terminate(); });
  const generate = async (request: GenerateRequest) => {
    const next = once(worker, 'message');
    const buffers = [request.blocksBuffer, request.colorsBuffer, request.meshBuffer].filter(b => b !== undefined);
    worker.postMessage(request, buffers);
    for (const buffer of buffers) assert.equal(buffer.byteLength, 0);
    const [result] = await next as [TerrainWorkerResult];
    if (!result.ok) throw new Error(result.error);
    assert.equal(result.type, 'generate');
    assert.equal(result.requestId, request.requestId);
    assert.ok(result.terrainMaterials);
    return { ...result, terrainMaterials: result.terrainMaterials };
  };
  const requests: GenerateRequest[] = [
    [2, 512, 64], [2, 0, 0], [3, 1023, 127], [3, 512, 64], [2, 512, 64], [3, 0, 0],
  ].map(([terrainGeneratorVersion, cx, cz], requestId) => ({
    type: 'generate', seed: 42, requestId, terrainGeneratorVersion, cx, cz,
    standardEdits: requestId === 4 ? [[cx * 16 + 1, 255, cz * 16 + 1, 1, 0x123456, 61]] : [],
  }));
  const dense: Awaited<ReturnType<typeof generate>>[] = [];
  for (const request of requests) dense.push(await generate(request));
  let blocksBuffer: ArrayBuffer | undefined, colorsBuffer: ArrayBuffer | undefined, meshBuffer: ArrayBuffer | undefined;
  for (const request of requests) {
    const expected = dense[request.requestId];
    const actual = await generate({ ...request, blocksBuffer, colorsBuffer, meshBuffer, compactChannels: true });
    assert.equal(actual.compactChannels, true);
    assert.deepEqual(actual.mesh, expected.mesh);
    assert.deepEqual(actual.terrainDetails, expected.terrainDetails);
    assert.deepEqual(actual.terrainDetailBricks, expected.terrainDetailBricks);
    const chunk = new Chunk(actual.cx, actual.cz, null, {
      blocks: actual.blocks, colors: actual.terrainColors, materials: actual.terrainMaterials, compactChannels: true,
    });
    if (request.standardEdits.length) {
      assert.equal(chunk.getLocalMaterial(1, 255, 1), 61);
      assert.equal(chunk.getLocalBlock(1, 255, 1), 1);
    } else assert.equal(chunk.hasDenseChannels, false);
    for (let i = 0; i < volume; ++i) {
      assert.equal(chunk.blockAtIndex(i), expected.blocks[i]);
      assert.equal(chunk.colorAtIndex(i), expected.terrainColors[i]);
      assert.equal(chunk.materialAtIndex(i), expected.terrainMaterials[i]);
    }
    colorsBuffer = chunk.retiredColorBuffer;
    meshBuffer = actual.mesh.positions?.buffer instanceof ArrayBuffer ? actual.mesh.positions.buffer : undefined;
    assert.deepEqual(chunk.blocks, expected.blocks);
    assert.deepEqual(chunk.colors, expected.terrainColors);
    assert.deepEqual(chunk.materials, expected.terrainMaterials);
    assert.ok(actual.blocks.buffer instanceof ArrayBuffer);
    blocksBuffer = actual.blocks.buffer;
  }
});
