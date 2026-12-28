import test from 'node:test';
import assert from 'node:assert/strict';
import { benchmarkElementVisible, assertGpuBenchmarkEnvironment } from '../src/dev/GpuBenchmarkEnvironment.ts';
import { sceneReplayRoles } from '../src/dev/GpuSceneReplay.ts';
import { routePose, summarizeCrossings } from '../src/dev/TurnPerformanceBenchmark.ts';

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
