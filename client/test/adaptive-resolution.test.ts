import test from 'node:test';
import assert from 'node:assert/strict';
import { AdaptiveResolutionController } from '../src/engine/render/AdaptiveResolution.ts';
import { coveredGpuMs, GpuFrameSampler } from '../src/engine/render/GpuFrameSampler.ts';

test('GPU pressure ignores the refresh limit, drops under load and recovers in steps', () => {
  const controller = new AdaptiveResolutionController();
  let now = 0;
  const samples = (n: number, ms: number) => {
    for (let i = 0; i < n; i++) controller.sampleGpu(now += 4 * 1000 / 60, ms);
    return controller.currentScale;
  };
  controller.setSetting('auto');
  assert.equal(samples(100, 2), 1);
  assert.equal(controller.getState().averageFrameMs, 2);
  controller.resetTiming();
  assert.equal(samples(12, 13), 1, 'wait for the full observation window');
  assert.equal(samples(1, 13), .8);
  assert.equal(samples(240, 2), .9);
  controller.setSetting(.5);
  assert.equal(samples(300, 1), .5);
  assert.equal(samples(100, 40), .5);
});

test('GPU samples merge overlapping passes, exclude gaps and reject incomplete intervals', () => {
  assert.equal(coveredGpuMs(BigUint64Array.of(5000000n, 6000000n, 0n, 2000000n, 1000000n, 3000000n)), 4);
  assert.equal(coveredGpuMs(BigUint64Array.of(3n, 2n)), null);
  assert.equal(coveredGpuMs(BigUint64Array.of(2n, 2n)), null);
  assert.equal(coveredGpuMs(BigUint64Array.of(1n)), null);
  const timer = new GpuFrameSampler();
  assert.equal(timer.begin({ device: { features: new Set() } }), undefined);
  assert.equal(timer.available, false);
  assert.equal(timer.take(), null);
});

function sampleFrames(
  controller: AdaptiveResolutionController,
  startAt: number,
  count: number,
  frameMs: number,
  visible = true,
) {
  let now = startAt;
  controller.sampleFrame(now, visible);
  for (let index = 0; index < count; index++) {
    now += frameMs;
    controller.sampleFrame(now, visible);
  }
  return now;
}

test('auto resolution quickly reduces drawing-buffer scale under sustained slow frames', () => {
  const controller = new AdaptiveResolutionController();
  controller.setSetting('auto');
  sampleFrames(controller, 0, 8, 125);

  assert.equal(controller.currentScale, 0.5);
  assert.equal(controller.getState().mode, 'auto');
});

test('auto resolution ignores isolated long frames and time spent in a hidden tab', () => {
  const controller = new AdaptiveResolutionController();
  controller.setSetting('auto');
  let now = sampleFrames(controller, 0, 30, 8.2);
  now = sampleFrames(controller, now, 1, 250);
  now = sampleFrames(controller, now, 60, 8.2);
  controller.sampleFrame(now + 5_000, false);
  sampleFrames(controller, now + 5_000, 60, 8.2);

  assert.equal(controller.currentScale, 1);
});

test('fixed resolution never changes in response to frame cadence', () => {
  const controller = new AdaptiveResolutionController();
  assert.equal(controller.getState().mode, 'fixed');
  sampleFrames(controller, 0, 60, 100);
  assert.equal(controller.currentScale, 1, 'default stays at full resolution under load');
  for (const scale of [0.5, 0.25, 1]) {
    controller.setSetting(scale);
    sampleFrames(controller, 0, 60, 100);
    assert.deepEqual(controller.getState(), {
      targetFps: 120,
      mode: 'fixed',
      scale,
      fixedScale: scale,
      averageFrameMs: 1000 / 120,
    });
  }
});

test('cinematic resolution targets a healthy 60 FPS and still adapts below target', () => {
  const controller = new AdaptiveResolutionController();
  controller.setSetting('auto');
  controller.setTargetFps(60);
  let now = sampleFrames(controller, 0, 600, 1000 / 60);
  assert.equal(controller.currentScale, 1);
  assert.equal(controller.getState().targetFps, 60);
  sampleFrames(controller, now, 500, 40);
  assert.equal(controller.currentScale, 0.5);
  controller.setTargetFps(120);
  assert.equal(controller.getState().targetFps, 120);
});

test('auto resolution treats a stable sub-120 cadence as too slow', () => {
  const controller = new AdaptiveResolutionController();
  controller.setSetting('auto');
  sampleFrames(controller, 0, 100, 12);

  assert.equal(controller.currentScale, 0.8);
});

test('auto resolution cautiously probes one step upward after a long healthy interval', () => {
  const controller = new AdaptiveResolutionController();
  controller.setSetting('auto');
  let now = sampleFrames(controller, 0, 60, 16.5);
  const reducedScale = controller.currentScale;
  now = sampleFrames(controller, now, 1_470, 8.2);

  assert.equal(reducedScale, 0.7);
  assert.ok(controller.currentScale > reducedScale);
  assert.equal(controller.currentScale, 0.8);
});

test('auto resolution stays at its floor under prolonged load and recovers directly by increasing scale', () => {
  const controller = new AdaptiveResolutionController();
  controller.setSetting('auto');
  let now = sampleFrames(controller, 0, 500, 12);

  assert.equal(controller.currentScale, 0.5);
  now = sampleFrames(controller, now, 2_000, 100);
  assert.equal(controller.currentScale, 0.5);
  sampleFrames(controller, now, 300, 8.2);
  assert.equal(controller.currentScale, 0.6);
});
