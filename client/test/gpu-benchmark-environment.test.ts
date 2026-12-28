import test from 'node:test';
import assert from 'node:assert/strict';
import { benchmarkElementVisible, assertGpuBenchmarkEnvironment } from '../src/dev/GpuBenchmarkEnvironment.ts';
import { sceneReplayRoles } from '../src/dev/GpuSceneReplay.ts';
import { routePose, summarizeCrossings } from '../src/dev/TurnPerformanceBenchmark.ts';
import { summarizeCadence, summarizeGC } from '../tools/benchmark-gc.ts';

test('motion diagnostics distinguish a cadence change from isolated long gaps at either rate', () => {
  const samples = Array.from({ length: 161 }, (_, i) => ({ gap: i <= 80 ? 16.6 : 33.3, gcMs: 0 }));
  samples[0].gap = 200; // The first callback has no measured predecessor.
  samples[30] = { gap: 33.3, gcMs: 4 };
  samples[94] = { gap: 33.3, gcMs: 3 };
  samples[160].gap = 55;
  assert.deepEqual(summarizeCadence(samples), {
    intervals: 160, blockMedianMs: [16.6, 33.3], longGaps: 2, longGapsWithGC: 1,
  });
  const plain = Array.from({ length: 82 }, () => ({ gap: 8.3 }));
  plain[81].gap = 16.6;
  assert.deepEqual(summarizeCadence(plain), { intervals: 81, blockMedianMs: [8.3], longGaps: 1 });
});

test('motion GC diagnostics match pauses to the next gap and exclude workers, warmup and teardown', () => {
  const mark = (ts: number) => ({ ts, pid: 4, tid: 7, name: 'space-benchmark-frame' });
  const pause = (ts: number, dur: number, name = 'MinorGC') => ({ ...mark(ts), name, ph: 'X', dur });
  const events = [mark(0), pause(-1000, 500), pause(2000, 1500),
    { ...pause(2100, 500), tid: 9 }, { ...pause(3000, 120), pid: 2 },
    pause(6000, 8250, 'MajorGC'), mark(30000), pause(33000, 600), mark(46000), pause(46000, 750)];
  const samples = [{ gap: 17 }, { gap: 30 }, { gap: 16 }];
  const result = summarizeGC(events.reverse(), samples);
  assert.deepEqual(samples, [{ gap: 17 }, { gap: 30, gcMs: 9.75 }, { gap: 16, gcMs: .6 }]);
  assert.deepEqual(result.minor, { count: 2, totalMs: 2.1, p95Ms: 1.5, maxMs: 1.5 });
  assert.equal(result.major.count, 1);
  assert.equal(result.gapsWithGC, 2);
  assert.equal(result.over25msWithGC, 1);
  assert.throws(() => summarizeGC(events.filter(e => e.ts !== 0), samples), /markers/);
  assert.deepEqual(summarizeGC([mark(0), mark(10)], samples.slice(0, 2)).major,
    { count: 0, totalMs: 0, p95Ms: 0, maxMs: 0 });
});

test('the turn route alternates rapid yaw with 45 frames of exact stillness', () => {
  const pose = (i: number) => routePose(i, { frames: 720, kind: 'turns' }, .25, -.5);
  for (let i = 0; i < 720; i += 60) {
    assert.notEqual(pose(i).yaw, pose(i + 14).yaw);
    for (let idle = 15; idle < 60; idle++) assert.deepEqual(pose(i + idle), pose(i + 14));
  }
  assert.deepEqual(pose(719), { x: 0, y: 0, yaw: .25, pitch: -.5 });
});

test('the diagonal benchmark crosses both chunk axes together and settles at the end', () => {
  for (const frames of [240, 241, 720, 1081, 3600]) {
    const pose = (i: number) => routePose(i, { frames, kind: 'crossings' }, 0, -.45);
    for (let i = 0; i < frames; i++) {
      const p = pose(i);
      assert.equal(Math.floor((8200 + p.x) / 16) - 512, 64 - Math.floor((1032 + p.z!) / 16));
      assert.equal(p.yaw, -Math.PI / 4);
    }
    assert.deepEqual(pose(frames - 60), { x: 192, z: -192, y: 0, yaw: -Math.PI / 4, pitch: -.45 });
    assert.deepEqual(pose(frames - 1), pose(frames - 60));
  }
});

test('crossing costs include the second draw and the gaps following both callbacks', () => {
  const samples = Array.from({ length: 12 }, () => [
    { crossing: 1, handoffs: 74, cpu: 7, gap: 50, background: 0 },
    { crossing: 0, handoffs: 74, cpu: 9, gap: 16, background: 1 },
    { crossing: 0, handoffs: 0, cpu: 6, gap: 31, background: 2 },
    { crossing: 0, handoffs: 0, cpu: 8, gap: 16, background: 3 },
  ]).flat();
  const result = summarizeCrossings(samples);
  assert.equal(result.cpu.mean, 7);
  assert.equal(result.peakCpu.mean, 9);
  assert.equal(result.peakGap.mean, 31);
  assert.equal(result.settlingPeakCpu.mean, 8);
  assert.equal(result.settlingPeakCpu.count, 12);
  assert.equal(result.background.mean, 1.5);
  assert.throws(() => summarizeCrossings(samples.slice(1)), /12 paired/);
  assert.throws(() => summarizeCrossings(samples.slice(0, -2)), /stationary tail/);
});

test('motion benchmarks keep a rotation-only lead and cover the full route at any frame count', () => {
  for (const frames of [241, 720, 3600]) for (const kind of ['cruise', 'flight'] as const) {
    const pose = (i: number) => routePose(i, { frames, kind }, .25, 1.4);
    assert.deepEqual(pose(0), { x: 0, y: 0, yaw: .25, pitch: 1.4 });
    assert.equal(pose(Math.floor((frames - 1) / 4)).x, 0);
    assert.equal(pose(Math.floor(frames / 16)).pitch, 1.5);
    const end = pose(frames - 1);
    assert.equal(end.x, kind === 'cruise' ? 120 : 384);
    assert.equal(end.y, 24);
    assert.equal(end.yaw, .25 + Math.PI * 7.5);
  }
});

test('GPU guard sees author CSS overriding hidden and rejects a visible start overlay', () => {
  const overlay: any = { hidden: true, parentElement: null };
  const visible = () => ({ display: 'flex', visibility: 'visible', opacity: '1' });
  assert.equal(benchmarkElementVisible(overlay, visible), true);
  assert.equal(benchmarkElementVisible(overlay, () => ({ ...visible(), display: 'none' })), false);
  const parent: any = { parentElement: null };
  overlay.parentElement = parent;
  assert.equal(benchmarkElementVisible(overlay, e => ({ ...visible(), visibility: e === parent ? 'hidden' : 'visible' })), true);
  assert.equal(benchmarkElementVisible(overlay, e => ({ ...visible(), opacity: e === parent ? '0' : '1' })), false);
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const oldStyle = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle');
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      visibilityState: 'visible', querySelector: (selector: string) => selector === '#pause-screen' ? overlay : null,
    } });
    Object.defineProperty(globalThis, 'getComputedStyle', { configurable: true, value: visible });
    assert.throws(assertGpuBenchmarkEnvironment, /Click Play/);
  } finally {
    if (oldDocument) Object.defineProperty(globalThis, 'document', oldDocument); else delete (globalThis as any).document;
    if (oldStyle) Object.defineProperty(globalThis, 'getComputedStyle', oldStyle); else delete (globalThis as any).getComputedStyle;
  }
});

test('sham replay keeps two reference and two candidate observations in every quartet', () => {
  const positions = [0, 0, 0, 0];
  for (let batch = 0; batch < 48; batch++) {
    const roles = sceneReplayRoles(batch);
    assert.equal(roles.filter(role => role === 'reference').length, 2);
    assert.equal(roles.filter(role => role === 'candidate').length, 2);
    roles.forEach((role, i) => { if (role === 'candidate') positions[i]++; });
  }
  assert.deepEqual(positions, [24, 24, 24, 24]);
});
