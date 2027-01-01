import test from 'node:test';
import assert from 'node:assert/strict';
import { benchmarkRgba, throughputSummary } from '../src/dev/RenderThroughput.ts';

test('offscreen capture handles padded WebGPU rows at mobile resolutions', () => {
  for (const width of [844, 1688]) {
    const bytes = width * 4, stride = Math.ceil(bytes / 256) * 256;
    const expected = new Uint8ClampedArray(bytes * 3);
    for (let i = 0; i < expected.length; i++) expected[i] = i % 251;
    const storage = new Uint8Array(3 * stride + 16).fill(255);
    const padded = storage.subarray(16);
    for (let y = 0; y < 3; y++) padded.set(expected.subarray(y * bytes, (y + 1) * bytes), y * stride);
    assert.deepEqual(benchmarkRgba(padded, width, 3), expected);
    assert.deepEqual(benchmarkRgba(padded.subarray(0, 2 * stride + bytes), width, 3), expected);
    assert.throws(() => benchmarkRgba(padded.subarray(0, 2 * stride + bytes - 1), width, 3));
  }
});

test('packed readbacks share the exact byte range of the original image', () => {
  for (const width of [2560, 844]) {
    const bytes = new Uint8Array(width * 4 * 2 + 16).subarray(8, -8);
    const rgba = benchmarkRgba(bytes, width, 2);
    assert.equal(rgba.buffer, bytes.buffer);
    assert.equal(rgba.byteOffset, 8);
    assert.equal(rgba.byteLength, bytes.byteLength);
  }
});

test('completed throughput uses the total elapsed time across equal frame batches', () => {
  const result = throughputSummary([8,24], 8);
  assert.equal(result.frames, 16);
  assert.equal(result.completedPerSecond, 500);
  assert.equal(result.batchMsPerFrame.mean, 2);
  assert.equal(result.batchMsPerFrame.max, 3);
  for (const invalid of [[], [0], [-1], [NaN], [Infinity]]) assert.throws(() => throughputSummary(invalid, 8));
  for (const frames of [0, -1, .5]) assert.throws(() => throughputSummary([4], frames));
});
