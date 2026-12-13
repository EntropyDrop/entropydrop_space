import test from 'node:test';
import assert from 'node:assert/strict';
import { throughputSummary } from '../src/dev/RenderThroughput.ts';

test('completed throughput uses the total elapsed time across equal frame batches', () => {
  const result = throughputSummary([8,24], 8);
  assert.equal(result.frames, 16);
  assert.equal(result.completedPerSecond, 500);
  assert.equal(result.batchMsPerFrame.mean, 2);
  assert.equal(result.batchMsPerFrame.max, 3);
  for (const invalid of [[], [0], [-1], [NaN], [Infinity]]) assert.throws(() => throughputSummary(invalid, 8));
  for (const frames of [0, -1, .5]) assert.throws(() => throughputSummary([4], frames));
});
