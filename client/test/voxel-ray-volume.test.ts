import test from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { Chunk } from '@entropydrop/space-engine/voxel/Chunk.ts';
import { VoxelMaterialIds } from '@entropydrop/space-engine/voxel/VoxelMaterials.ts';
import { TORUS_CHUNKS_X, TORUS_CHUNKS_Z } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { RAY_VOLUME_REACH, RAY_VOLUME_SIZE, VoxelRayVolume } from '../src/engine/render/VoxelRayVolume.ts';

function sample(volume: VoxelRayVolume, x: number, y: number, z: number) {
  const size = RAY_VOLUME_SIZE, mask = size - 1;
  const i = ((y * size + (z & mask)) * size + (x & mask)) * 4;
  const data = volume.texture.image.data as Uint8Array;
  return Array.from(data.subarray(i, i + 4));
}

function source(...chunks: Chunk[]) {
  return { getChunk: (cx: number, cz: number) => chunks.find(c => c.cx === cx && c.cz === cz) ?? null };
}

test('RT volume follows published terrain and skips stationary, empty and pending uploads', () => {
  const volume = new VoxelRayVolume(), position = new Vector3(32, 32, 32);
  const chunk = new Chunk(1, 1, null), world = source(chunk);
  const initial = volume.texture.version;
  assert.equal(volume.texture.image.data?.byteLength, 1024 * 1024);
  chunk.setLocalBlock(1, 26, 2, 1, 0x125689, VoxelMaterialIds.EMISSIVE_MAX);
  chunk.setLocalBlock(2, 26, 2, 1, 0xffffff, VoxelMaterialIds.TRANSLUCENT);
  assert.equal(volume.update(world, position, true), false);
  assert.equal(volume.texture.version, initial);
  chunk.publishedDataVersion = chunk.dataVersion;
  assert.equal(volume.update(world, position, true), true);
  assert.deepEqual(sample(volume, 17, 26, 18), [0x12, 0x56, 0x89, 101]);
  assert.equal(sample(volume, 18, 26, 18)[3], 0);
  position.x += 6.25;
  volume.update(world, position, true);
  assert.equal(volume.eye.x, 38.25);
  chunk.setLocalBlock(1, 26, 2, 1, 0xaaff66, VoxelMaterialIds.METAL);
  volume.update(world, position, true);
  assert.equal(volume.texture.version, initial + 1);
  assert.deepEqual(sample(volume, 17, 26, 18), [0x12, 0x56, 0x89, 101]);
  chunk.publishedDataVersion = chunk.dataVersion;
  volume.update(world, position, true);
  assert.deepEqual(sample(volume, 17, 26, 18), [0xaa, 0xff, 0x66, 255]);
  chunk.setLocalBlock(1, 26, 2, 0);
  chunk.publishedDataVersion = chunk.dataVersion;
  assert.equal(volume.update(world, position, true), false);
  assert.equal(sample(volume, 17, 26, 18)[3], 0);
  volume.update(null, position, true);
  assert.equal(volume.texture.version, initial + 3);
  volume.dispose();
});

test('RT clip rolls by chunk, tracks the height window and clears evicted or recycled columns', () => {
  const volume = new VoxelRayVolume(), position = new Vector3(32, 32, 32);
  const left = new Chunk(0, 1, null), right = new Chunk(4, 1, null);
  left.setLocalBlock(3, 35, 1, 1, 0xff0000);
  right.setLocalBlock(3, 35, 1, 1, 0x00ff00);
  left.publishedDataVersion = left.dataVersion;
  right.publishedDataVersion = right.dataVersion;
  const world = source(left, right);
  volume.update(world, position, true);
  assert.deepEqual(sample(volume, 3, 35, 17), [255, 0, 0, 1]);
  position.x += 16;
  volume.update(world, position, true);
  assert.deepEqual(sample(volume, 67, 35, 17), [0, 255, 0, 1]);
  position.y += 16;
  volume.update(world, position, true);
  assert.equal(sample(volume, 67, 35, 17)[3], 0);
  assert.deepEqual(sample(volume, 67, 19, 17), [0, 255, 0, 1]);
  right.reuseAt(8, 1, null);
  position.x += 64;
  assert.equal(volume.update(world, position, true), false);
  assert.equal(sample(volume, 131, 19, 17)[3], 0);
  position.set(32, 32, 32);
  volume.update(world, position, true);
  assert.equal(volume.update(null, position, true), false);
  assert.equal(sample(volume, 3, 35, 17)[3], 0);
  volume.dispose();
});

test('RT clip wraps both torus seams without leaking the opposite edge into flat views', () => {
  const volume = new VoxelRayVolume(), position = new Vector3(-.25, 0, .25);
  const corner = new Chunk(TORUS_CHUNKS_X - 1, TORUS_CHUNKS_Z - 1, null);
  corner.setLocalBlock(15, 0, 15, 1, 0x123456);
  corner.publishedDataVersion = corner.dataVersion;
  const world = source(corner);
  assert.equal(volume.update(world, position, true), true);
  assert.deepEqual(volume.eye.toArray(), [63.75, 32, .25]);
  assert.deepEqual(sample(volume, -1, 32, -1), [0x12, 0x34, 0x56, 1]);
  assert.equal(volume.update(world, position, false), false);
  assert.equal(sample(volume, -1, 32, -1)[3], 0);
  volume.dispose();
});

test('camera bob near a clip boundary does not re-upload static terrain or wrap a ray', () => {
  const volume = new VoxelRayVolume(), position = new Vector3(39, 39, 39);
  const chunk = new Chunk(0, 0, null);
  chunk.setLocalBlock(14, 15, 14, 1, 0xffffff);
  chunk.publishedDataVersion = chunk.dataVersion;
  const world = source(chunk);
  assert.equal(volume.update(world, position, true), true);
  const version = volume.texture.version;
  for (const offset of [.15, -.5, .75, -.1, .6]) {
    position.setScalar(40 + offset);
    assert.equal(volume.update(world, position, true), true);
    assert.equal(volume.texture.version, version);
    assert.ok(volume.eye.y + RAY_VOLUME_REACH + .045 < RAY_VOLUME_SIZE);
  }
  position.setScalar(41);
  assert.equal(volume.update(world, position, true), false);
  assert.equal(volume.texture.version, version + 1);
  volume.dispose();
});

test('review: an intermediate remesh keeps unchanged occupied cells visible to RT', () => {
  const volume = new VoxelRayVolume(), position = new Vector3(20, 32, 20);
  const chunk = new Chunk(1, 1, null), world = source(chunk);
  try {
    chunk.setLocalBlock(1, 32, 1, 1, 0xff0000);
    chunk.publishedDataVersion = chunk.dataVersion;
    assert.equal(volume.update(world, position, true), true);
    chunk.setLocalBlock(2, 32, 1, 1, 0x00ff00);
    const intermediate = chunk.dataVersion;
    chunk.setLocalBlock(3, 32, 1, 1, 0x0000ff);
    chunk.publishedDataVersion = intermediate;
    volume.update(world, position, true);
    assert.equal(sample(volume, 17, 32, 17)[3], 1);
    assert.equal(sample(volume, 19, 32, 17)[3], 0);
  } finally {
    volume.dispose();
  }
});

test('a recycled chunk at the same clip slot cannot retain a previous RT column', () => {
  const volume = new VoxelRayVolume(), position = new Vector3(20, 32, 20);
  const chunk = new Chunk(1, 1, null), world = source(chunk);
  try {
    chunk.setLocalBlock(1, 32, 1, 1, 0xff0000);
    chunk.publishedDataVersion = chunk.dataVersion;
    assert.ok(volume.update(world, position, true));
    chunk.reuseAt(5, 1, null);
    chunk.publishedDataVersion = chunk.dataVersion;
    chunk.setLocalBlock(2, 32, 1, 1, 0x00ff00);
    position.x += 64;
    assert.equal(volume.update(world, position, true), false);
    assert.equal(sample(volume, 81, 32, 17)[3], 0);
  } finally {
    volume.dispose();
  }
});
