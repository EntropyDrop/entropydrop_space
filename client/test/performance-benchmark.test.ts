import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { uiStub } from './fixtures.ts';
import { SpaceUiStore } from '../src/ui/react/store/SpaceUiStore.ts';
import { SceneRenderer } from '../src/engine/render/SceneRenderer.ts';
import {
  DEFAULT_DISTANT_SURFACE_SETTINGS,
  normalizeDistantSurfaceSettings,
  type DistantSurfaceSettings,
} from '@entropydrop/space-engine/render/DistantSurfaceLayer.ts';
import {
  GRAPHICS_BENCHMARK_STORAGE_KEY,
  GRAPHICS_BENCHMARK_VERSION,
  GRAPHICS_SETTING_STORAGE_KEYS,
  classifyPerformanceTier,
  computeBenchmarkMetrics,
  computeEffectiveTargetPixels,
  measureCpuPerformance,
  detectBenchmarkEnvironment,
  measureWebGpuPerformance,
  needsFirstEntryGraphicsBenchmark,
  readStoredBenchmarkRecord,
  runGraphicsPerformanceBenchmark,
  saveStoredBenchmarkRecord,
  selectGraphicsPreset,
  type BenchmarkEnvironment,
  type BenchmarkStorageLike,
  type StoredGraphicsBenchmarkRecord,
} from '../src/engine/render/PerformanceBenchmark.ts';

function memoryStorage(initial: Record<string, string> = {}): BenchmarkStorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, String(value)); },
  };
}

function makeEnv(overrides: Partial<BenchmarkEnvironment> = {}): BenchmarkEnvironment {
  return {
    deviceClass: 'desktop',
    viewportWidth: 1920,
    viewportHeight: 1080,
    devicePixelRatio: 1,
    hardwareConcurrency: 8,
    deviceMemoryGiB: 16,
    maxTextureSize: 8192,
    maxBufferSize: 256 * 1024 * 1024,
    isFallbackAdapter: false,
    ...overrides,
  };
}

function createMockGpuDevice(options: {
  passMs: number;
  geometryMs?: number;
  readbackDelayMs?: number;
  timestamps?: 'valid' | 'zero';
  setupValidationError?: boolean;
  setupOomError?: boolean;
  submitValidationError?: boolean;
  pipelineReject?: boolean;
  clock?: { value: number };
}) {
  const clock = options.clock ?? { value: 0 };
  const destroyed: string[] = [];
  const scopes: string[] = [];
  const batchPassCounts: number[] = [];
  let pendingScopeErrors: Array<{ filter: string; error: Error | null }> = [];
  let submitCount = 0;
  let gpuCursorNs = 1_000_000n;
  const queryValues = new BigUint64Array(16);
  const draws = new Set<number>();

  const device = {
    features: new Set(options.timestamps ? ['timestamp-query'] : []),
    createQuerySet: () => ({ destroy: () => destroyed.push('query') }),
    limits: {
      minUniformBufferOffsetAlignment: 256,
      maxBufferSize: 256 * 1024 * 1024,
      maxTextureDimension2D: 8192,
    },
    pushErrorScope(filter: string) {
      scopes.push(filter);
      if (filter === 'out-of-memory' && options.setupOomError && submitCount === 0) {
        pendingScopeErrors.push({ filter, error: new Error('Simulated OOM') });
      } else if (filter === 'validation' && options.setupValidationError && submitCount === 0) {
        pendingScopeErrors.push({ filter, error: new Error('Simulated setup validation error') });
      } else if (filter === 'validation' && options.submitValidationError && submitCount > 0) {
        pendingScopeErrors.push({ filter, error: new Error('Simulated submit validation error') });
      } else {
        pendingScopeErrors.push({ filter, error: null });
      }
    },
    async popErrorScope() {
      scopes.pop();
      const entry = pendingScopeErrors.pop();
      return entry?.error ?? null;
    },
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    async createRenderPipelineAsync() {
      if (options.pipelineReject) throw new Error('Pipeline creation failed');
      return {};
    },
    createTexture: (desc: { label?: string }) => ({
      createView: () => ({}),
      destroy: () => destroyed.push(desc.label ?? 'texture'),
    }),
    createBuffer: (desc: { label?: string }) => {
      let mapped = false;
      return {
        async mapAsync() {
          mapped = true;
          if (options.readbackDelayMs) clock.value += options.readbackDelayMs;
        },
        getMappedRange(offset: number, size: number) {
          assert.ok(mapped);
          assert.equal(offset, 8);
          assert.ok(size >= 16 && size % 16 === 0);
          const count = size / 8;
          const out = new BigUint64Array(count);
          if (options.timestamps === 'valid') {
            out.set(queryValues.subarray(0, count));
          }
          return out.buffer;
        },
        unmap() { mapped = false; },
        get mapped() { return mapped; },
        destroy: () => destroyed.push(desc.label ?? 'buffer'),
      };
    },
    createBindGroup: () => ({}),
    createCommandEncoder() {
      const recordedPasses: Array<{
        terrain: boolean;
        beginIndex?: number;
        endIndex?: number;
      }> = [];
      let copied = false;
      return {
        resolveQuerySet() {},
        copyBufferToBuffer() {},
        beginRenderPass(descriptor: GPURenderPassDescriptor) {
          if (options.timestamps && recordedPasses.length === 0 && descriptor.timestampWrites) {
            assert.equal(descriptor.timestampWrites.beginningOfPassWriteIndex, 0);
          }
          const entry = {
            terrain: false,
            beginIndex: descriptor.timestampWrites?.beginningOfPassWriteIndex,
            endIndex: descriptor.timestampWrites?.endOfPassWriteIndex,
          };
          recordedPasses.push(entry);
          return {
            setPipeline() {},
            setBindGroup() {},
            draw(_vertices: number, instances: number) {
              draws.add(instances);
              entry.terrain = instances > 2048;
            },
            end() {},
          };
        },
        copyTextureToBuffer() {
          copied = true;
        },
        finish() {
          return { passes: recordedPasses.length, recordedPasses, copied };
        },
      };
    },
    queue: {
      writeBuffer() {},
      submit(buffers: Array<{
        passes: number;
        recordedPasses: Array<{ terrain: boolean; beginIndex?: number; endIndex?: number }>;
        copied: boolean;
      }>) {
        submitCount++;
        const totalPasses = buffers.reduce((sum, item) => sum + item.passes, 0);
        batchPassCounts.push(totalPasses);
        let gpuTime = 0;
        for (const item of buffers) {
          assert.equal(item.copied, true, 'each batch must copy a pixel to force GPU sync');
          for (const pass of item.recordedPasses) {
            const durationMs = pass.terrain ? options.geometryMs ?? options.passMs : options.passMs;
            if (pass.beginIndex !== undefined) queryValues[pass.beginIndex] = gpuCursorNs;
            gpuCursorNs += BigInt(Math.round(durationMs * 1e6));
            if (pass.endIndex !== undefined) queryValues[pass.endIndex] = gpuCursorNs;
            gpuTime += durationMs;
          }
        }
        clock.value += gpuTime + (options.timestamps && !options.readbackDelayMs ? 4 : 0);
      },
      async onSubmittedWorkDone() {},
    },
  };

  return { device, destroyed, scopes, batchPassCounts, clock, draws };
}

test('first-entry gate runs once on fresh storage and skips on second entry', () => {
  const storage = memoryStorage();
  assert.equal(needsFirstEntryGraphicsBenchmark(storage), true);
  assert.equal(readStoredBenchmarkRecord(storage), null);

  const record: StoredGraphicsBenchmarkRecord = {
    version: GRAPHICS_BENCHMARK_VERSION,
    completedAt: Date.now(),
    deviceClass: 'desktop',
    tier: 'high',
    score: 76,
    gpuPassMs: 2.1,
    cpuTaskMs: 8.5,
    gpuMeasured: true,
  };
  assert.equal(saveStoredBenchmarkRecord(record, storage), true);
  assert.equal(needsFirstEntryGraphicsBenchmark(storage), false);
  assert.deepEqual(readStoredBenchmarkRecord(storage), record);

  // Invalid or stale version records trigger a fresh benchmark.
  storage.setItem(GRAPHICS_BENCHMARK_STORAGE_KEY, JSON.stringify({ ...record, version: 999 }));
  assert.equal(needsFirstEntryGraphicsBenchmark(storage), true);
  storage.setItem(GRAPHICS_BENCHMARK_STORAGE_KEY, '{not-json');
  assert.equal(needsFirstEntryGraphicsBenchmark(storage), true);

  // If every graphics preference was already saved manually, skip first-entry calibration.
  const allSaved = memoryStorage({
    [GRAPHICS_SETTING_STORAGE_KEYS.lightingQuality]: 'high',
    [GRAPHICS_SETTING_STORAGE_KEYS.shadowsEnabled]: 'true',
    [GRAPHICS_SETTING_STORAGE_KEYS.resolutionScale]: '1',
    [GRAPHICS_SETTING_STORAGE_KEYS.renderDistance]: '10',
    [GRAPHICS_SETTING_STORAGE_KEYS.particlesEnabled]: 'true',
    [GRAPHICS_SETTING_STORAGE_KEYS.distantSurfaceEnabled]: 'true',
    [GRAPHICS_SETTING_STORAGE_KEYS.distantSurfaceSettings]: '{}',
  });
  assert.equal(needsFirstEntryGraphicsBenchmark(allSaved), false);
});

test('desktop presets scale cleanly across low, medium, high, and ultra tiers', () => {
  const env = makeEnv({ deviceClass: 'desktop', viewportWidth: 1920, viewportHeight: 1080, devicePixelRatio: 1 });

  const ultra = selectGraphicsPreset(
    computeBenchmarkMetrics({ gpuPassMs: 0.6, gpuMeasured: true, cpuTaskMs: 5, durationMs: 120, environment: env }),
    env,
  );
  assert.equal(ultra.tier, 'ultra');
  assert.equal(ultra.lightingQuality, 'ultra');
  assert.equal(ultra.shadowsEnabled, true);
  assert.equal(ultra.resolutionScale, '1');
  assert.equal(ultra.renderDistance, 12);
  assert.equal(ultra.particlesEnabled, true);
  assert.equal(ultra.distantSurfaceSettings.subdivisionSizePx2, 48);
  assert.equal(ultra.distantSurfaceSettings.geometryBudgetMiB, 256);

  const high = selectGraphicsPreset(
    computeBenchmarkMetrics({ gpuPassMs: 2.2, gpuMeasured: true, cpuTaskMs: 9, durationMs: 140, environment: env }),
    env,
  );
  assert.equal(high.tier, 'high');
  assert.equal(high.lightingQuality, 'high');
  assert.equal(high.shadowsEnabled, true);
  assert.equal(high.resolutionScale, '1');
  assert.equal(high.renderDistance, 10);

  const medium = selectGraphicsPreset(
    computeBenchmarkMetrics({ gpuPassMs: 6.5, gpuMeasured: true, cpuTaskMs: 18, durationMs: 160, environment: env }),
    env,
  );
  assert.equal(medium.tier, 'medium');
  assert.equal(medium.lightingQuality, 'medium');
  assert.equal(medium.shadowsEnabled, false);
  assert.equal(medium.resolutionScale, '1');
  assert.equal(medium.renderDistance, 8);

  const low = selectGraphicsPreset(
    computeBenchmarkMetrics({ gpuPassMs: 22, gpuMeasured: true, cpuTaskMs: 42, durationMs: 210, environment: env }),
    env,
  );
  assert.equal(low.tier, 'low');
  assert.equal(low.lightingQuality, 'low');
  assert.equal(low.shadowsEnabled, false);
  assert.equal(low.resolutionScale, '0.5');
  assert.equal(low.renderDistance, 6);
  assert.equal(low.particlesEnabled, false);
  assert.equal(low.distantSurfaceSettings.subdivisionSizePx2, 128);
});

test('mobile presets respect orientation invariance, HiDPI scaling, and memory safety caps', () => {
  const landscape = makeEnv({
    deviceClass: 'mobile',
    viewportWidth: 852,
    viewportHeight: 393,
    devicePixelRatio: 3,
    deviceMemoryGiB: 8,
  });
  const portrait = makeEnv({
    ...landscape,
    viewportWidth: 393,
    viewportHeight: 852,
  });
  assert.equal(computeEffectiveTargetPixels(landscape), computeEffectiveTargetPixels(portrait));

  const mobileUltra = selectGraphicsPreset(
    computeBenchmarkMetrics({ gpuPassMs: 0.7, gpuMeasured: true, cpuTaskMs: 5, durationMs: 110, environment: landscape }),
    landscape,
  );
  assert.equal(mobileUltra.tier, 'ultra');
  assert.equal(mobileUltra.deviceClass, 'mobile');
  assert.equal(mobileUltra.lightingQuality, 'high', 'mobile ultra stays cool without desktop-only CinematicEffects');
  assert.equal(mobileUltra.shadowsEnabled, true);
  assert.equal(mobileUltra.distantSurfaceSettings.dataBudgetMiB, 256);
  assert.equal(mobileUltra.distantSurfaceSettings.geometryBudgetMiB, 128);

  const mobileHigh = selectGraphicsPreset(
    computeBenchmarkMetrics({ gpuPassMs: 2.5, gpuMeasured: true, cpuTaskMs: 9, durationMs: 130, environment: landscape }),
    landscape,
  );
  assert.equal(mobileHigh.tier, 'high');
  assert.equal(mobileHigh.lightingQuality, 'medium');
  assert.equal(mobileHigh.shadowsEnabled, true);
  assert.equal(mobileHigh.resolutionScale, '0.5', 'HiDPI phones render at 1x CSS pixels by default');
  assert.equal(mobileHigh.renderDistance, 7);

  const mobileMedium = selectGraphicsPreset(
    computeBenchmarkMetrics({ gpuPassMs: 8.5, gpuMeasured: true, cpuTaskMs: 20, durationMs: 150, environment: landscape }),
    landscape,
  );
  assert.equal(mobileMedium.tier, 'medium');
  assert.equal(mobileMedium.shadowsEnabled, false);
  assert.equal(mobileMedium.resolutionScale, '0.5');
  assert.equal(mobileMedium.renderDistance, 6);
  assert.equal(mobileMedium.distantSurfaceSettings.dataBudgetMiB, 128);

  // 4 GiB Android phone is capped at medium even with fast GPU timing.
  const tightRamMobile = makeEnv({ ...landscape, deviceMemoryGiB: 4 });
  assert.equal(
    classifyPerformanceTier({ score: 92, gpuMeasured: true }, tightRamMobile),
    'medium',
  );

  // 2 GiB device or fallback software adapter always lands on low.
  const tinyRamMobile = makeEnv({ ...landscape, deviceMemoryGiB: 2 });
  const lowMobile = selectGraphicsPreset({ score: 16, targetPixels: computeEffectiveTargetPixels(tinyRamMobile), gpuMeasured: true }, tinyRamMobile);
  assert.equal(lowMobile.tier, 'low');
  assert.equal(lowMobile.lightingQuality, 'low');
  assert.equal(lowMobile.resolutionScale, '0.25');
  assert.equal(lowMobile.renderDistance, 4);
  assert.equal(lowMobile.particlesEnabled, false);
  assert.equal(lowMobile.distantSurfaceSettings.dataBudgetMiB, 64);

  const fallbackDesktop = makeEnv({ isFallbackAdapter: true });
  assert.equal(classifyPerformanceTier({ score: 99, gpuMeasured: true }, fallbackDesktop), 'low');
});

test('WebGPU micro-benchmark adapts batch size, cleans up resources, and handles error scopes safely', async () => {
  const fast = createMockGpuDevice({ passMs: 1.5 });
  const fastResult = await measureWebGpuPerformance(fast.device, {
    isVisible: () => true,
    now: () => fast.clock.value,
    yieldToMain: async () => {},
  });
  assert.equal(fastResult.measured, true);
  assert.ok(Math.abs(fastResult.gpuPassMs - 1.5) < 0.01);
  assert.equal(fast.scopes.length, 0, 'all WebGPU error scopes must be popped');
  assert.ok(fast.batchPassCounts.some(count => count > 1), 'fast GPUs should batch multiple passes');
  assert.ok(fast.destroyed.includes('Space.PerfBench.Color'));
  assert.ok(fast.destroyed.includes('Space.PerfBench.Depth'));
  assert.ok(fast.destroyed.includes('Space.PerfBench.Uniforms'));
  assert.ok(fast.destroyed.includes('Space.PerfBench.Readback'));

  // Slow GPU uses tiny 1-2 pass probes so startup never stalls.
  const slow = createMockGpuDevice({ passMs: 60 });
  const slowResult = await measureWebGpuPerformance(slow.device, {
    isVisible: () => true,
    now: () => slow.clock.value,
    yieldToMain: async () => {},
  });
  assert.equal(slowResult.measured, true);
  assert.ok(Math.abs(slowResult.gpuPassMs - 60) < 0.01);
  assert.ok(slow.batchPassCounts.every(count => count <= 2));
  assert.equal(slow.scopes.length, 0);
  assert.deepEqual([...slow.draws], [2048], 'a clear Low score needs no geometry probe');

  // Setup OOM / validation error / pipeline reject / submit validation error all fail safely.
  for (const failure of [
    { setupOomError: true },
    { setupValidationError: true },
    { pipelineReject: true },
    { submitValidationError: true },
  ]) {
    const mock = createMockGpuDevice({ passMs: 2, ...failure });
    const result = await measureWebGpuPerformance(mock.device, {
      isVisible: () => true,
      now: () => mock.clock.value,
      yieldToMain: async () => {},
    });
    assert.equal(result.measured, false);
    assert.equal(mock.scopes.length, 0, 'error scopes must drain on every failure path');
  }

  // Hidden tab skips GPU timing so throttled background scheduling cannot corrupt scores.
  const hidden = createMockGpuDevice({ passMs: 2 });
  const hiddenResult = await measureWebGpuPerformance(hidden.device, {
    isVisible: () => false,
    now: () => hidden.clock.value,
    yieldToMain: async () => {},
  });
  assert.equal(hiddenResult.measured, false);
  assert.equal(hidden.batchPassCounts.length, 0);
});

test('CPU micro-benchmark produces finite positive timing and pauses/resumes renderer cleanly', async () => {
  const cpu = measureCpuPerformance();
  assert.ok(Number.isFinite(cpu.cpuTaskMs) && cpu.cpuTaskMs > 0);
  assert.ok(Number.isFinite(cpu.checksum));

  const pauseEvents: boolean[] = [];
  const mock = createMockGpuDevice({ passMs: 1.2 });
  const result = await runGraphicsPerformanceBenchmark({
    gpuContext: {
      device: mock.device,
      maxTextureSize: 8192,
      setBenchmarkPaused: paused => pauseEvents.push(paused),
    },
    environment: makeEnv({ deviceClass: 'desktop' }),
    isVisible: () => true,
    now: () => {
      mock.clock.value += 0.25;
      return mock.clock.value;
    },
    yieldToMain: async () => {},
  });
  assert.deepEqual(pauseEvents, [true, false]);
  assert.equal(result.metrics.gpuMeasured, true);
  assert.equal(result.record.version, GRAPHICS_BENCHMARK_VERSION);
  assert.ok(result.metrics.score >= 0 && result.metrics.score <= 100);
});

test('SpaceUiStore runs benchmark on first entry, skips on second entry, preserves existing user preferences, and supports forced re-run', async t => {
  const storage = memoryStorage();
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  t.after(() => {
    if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
    else delete (globalThis as any).localStorage;
  });

  let appliedLighting = 'medium';
  let appliedShadows = false;
  let appliedScale = 1;
  let appliedRenderDistance = 8;
  let appliedParticles = true;
  let appliedDistantEnabled = true;
  let appliedDistantSettings: DistantSurfaceSettings = { ...DEFAULT_DISTANT_SURFACE_SETTINGS };
  let benchmarkPauseCount = 0;

  const mockGpu = createMockGpuDevice({ passMs: 0.7 });
  const createStoreHost = () => {
    const store = new SpaceUiStore();
    const toasts: string[] = [];
    t.mock.method(store, 'showToast', (msg: string) => { toasts.push(msg); });
    store.setWorld(uiStub('world', {
      renderDistance: appliedRenderDistance,
      distantSurface: { isEnabled: () => appliedDistantEnabled },
      setRenderDistance(distance: number) { appliedRenderDistance = distance; },
      setDistantSurfaceEnabled(enabled: boolean) { return appliedDistantEnabled = enabled; },
      getDistantSurfaceSettings: () => appliedDistantSettings,
      setDistantSurfaceSettings(value: Partial<DistantSurfaceSettings>) {
        return appliedDistantSettings = normalizeDistantSurfaceSettings(value);
      },
    }));
    store.setSceneRenderer(uiStub('sceneRenderer', {
      setLightingQuality(quality) { appliedLighting = quality; return quality; },
      getLightingQuality: () => appliedLighting as any,
      setShadowsEnabled(enabled) { appliedShadows = enabled; return enabled; },
      getShadowsEnabled: () => appliedShadows,
      setResolutionScale(scale) {
        appliedScale = typeof scale === 'number' ? scale : 1;
        return { mode: 'fixed', scale: appliedScale, fixedScale: appliedScale, targetFps: appliedLighting === 'ultra' ? 60 : 120, effectivePixelRatio: appliedScale };
      },
      getResolutionScaleState: () => ({
        mode: 'fixed', scale: appliedScale, fixedScale: appliedScale, targetFps: appliedLighting === 'ultra' ? 60 : 120, effectivePixelRatio: appliedScale,
      }),
      getPerformanceBenchmarkContext: () => ({
        device: mockGpu.device,
        maxTextureSize: 8192,
        setBenchmarkPaused: paused => { if (paused) benchmarkPauseCount++; },
      }),
    }));
    store.setParticleSystem({
      setEnabled(enabled: boolean) { return appliedParticles = enabled; },
    });
    return { store, toasts };
  };

  // First entry: fresh storage runs benchmark and applies desktop ultra preset silently.
  const first = createStoreHost();
  const firstResult = await first.store.runGraphicsPerformanceBenchmark({
    storage,
    benchmarkOptions: {
      environment: makeEnv({ deviceClass: 'desktop', viewportWidth: 1920, viewportHeight: 1080, devicePixelRatio: 1 }),
      isVisible: () => true,
      now: () => { mockGpu.clock.value += 0.1; return mockGpu.clock.value; },
      yieldToMain: async () => {},
    },
  });
  assert.ok(firstResult, 'first entry must execute the performance benchmark');
  assert.equal(firstResult.preset.tier, 'ultra');
  assert.equal(appliedLighting, 'ultra');
  assert.equal(appliedShadows, true);
  assert.equal(appliedScale, 1);
  assert.equal(appliedRenderDistance, 12);
  assert.equal(appliedParticles, true);
  assert.equal(appliedDistantSettings.subdivisionSizePx2, 48);
  assert.equal(first.toasts.length, 0, 'first-entry auto calibration must not spam toasts');
  assert.equal(storage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.lightingQuality), 'ultra');
  assert.equal(storage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.shadowsEnabled), 'true');
  assert.equal(storage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.renderDistance), '12');
  assert.ok(readStoredBenchmarkRecord(storage), 'benchmark record must be saved');
  assert.equal(benchmarkPauseCount, 1);

  // User later customizes lighting to low.
  first.store.setLightingQuality('low');
  assert.equal(storage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.lightingQuality), 'low');

  // Second entry: skips benchmark completely and preserves user's saved settings.
  const second = createStoreHost();
  const secondResult = await second.store.runGraphicsPerformanceBenchmark({ storage });
  assert.equal(secondResult, null, 'second entry must skip the performance benchmark');
  assert.equal(benchmarkPauseCount, 1, 'second entry must not run the GPU benchmark');
  assert.equal(second.store.getSnapshot().lightingQuality, 'low');
  assert.equal(second.store.getSnapshot().graphicsBenchmarkRecord?.tier, 'ultra');

  // Partial existing preference before first benchmark: preserves the explicit setting.
  const partialStorage = memoryStorage({
    [GRAPHICS_SETTING_STORAGE_KEYS.lightingQuality]: 'medium',
  });
  const third = createStoreHost();
  const slowGpu = createMockGpuDevice({ passMs: 30 });
  const partialResult = await third.store.runGraphicsPerformanceBenchmark({
    storage: partialStorage,
    benchmarkOptions: {
      gpuContext: { device: slowGpu.device, maxTextureSize: 8192 },
      environment: makeEnv({ deviceClass: 'mobile', viewportWidth: 800, viewportHeight: 360, devicePixelRatio: 2 }),
      isVisible: () => true,
      now: () => { slowGpu.clock.value += 0.5; return slowGpu.clock.value; },
      yieldToMain: async () => {},
    },
  });
  assert.ok(partialResult);
  assert.equal(partialResult.preset.tier, 'low');
  assert.equal(partialStorage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.lightingQuality), 'medium', 'pre-existing user setting must not be overwritten on first-entry calibration');
  assert.equal(partialStorage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.resolutionScale), '0.25');
  assert.equal(partialStorage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.renderDistance), '4');

  // Manual re-run from Settings forces test, overwrites settings, and shows a single summary toast.
  const forcedResult = await third.store.runGraphicsPerformanceBenchmark({
    force: true,
    overwriteExisting: true,
    notify: true,
    storage: partialStorage,
    benchmarkOptions: {
      gpuContext: { device: slowGpu.device, maxTextureSize: 8192 },
      environment: makeEnv({ deviceClass: 'mobile', viewportWidth: 800, viewportHeight: 360, devicePixelRatio: 2 }),
      isVisible: () => true,
      now: () => { slowGpu.clock.value += 0.5; return slowGpu.clock.value; },
      yieldToMain: async () => {},
    },
  });
  assert.ok(forcedResult);
  assert.equal(partialStorage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.lightingQuality), 'low');
  assert.equal(third.toasts.length, 1);
  assert.match(third.toasts[0], /Performance test: Low/);
});

test('SceneRenderer pauses regular rendering while benchmark is active and exposes GPU context', () => {
  const renderer = Object.create(SceneRenderer.prototype) as SceneRenderer;
  const fakeDevice = { id: 'gpu-device' };
  const fakeAdapter = { info: { isFallbackAdapter: false } };
  renderer.renderer = { backend: { device: fakeDevice, adapter: fakeAdapter }, maxTextureSize: 8192 } as any;
  let renderedFrames = 0;
  (renderer as any).updateAdaptiveResolution = () => {};
  (renderer as any).renderFrame = () => { renderedFrames++; };

  const ctx = renderer.getPerformanceBenchmarkContext();
  assert.equal(ctx.device, fakeDevice);
  assert.equal(ctx.adapter, fakeAdapter);
  assert.equal(ctx.maxTextureSize, 8192);

  renderer.render();
  assert.equal(renderedFrames, 1);

  ctx.setBenchmarkPaused?.(true);
  renderer.render();
  assert.equal(renderedFrames, 1, 'live frames must pause while benchmark owns the GPU queue');

  // Clean screenshots and terrain prep still work if explicitly requested.
  renderer.render(true);
  assert.equal(renderedFrames, 2);

  ctx.setBenchmarkPaused?.(false);
  renderer.render();
  assert.equal(renderedFrames, 3);
});

test('game entry flows wire first-entry calibration while dev offline benchmarks remain deterministic', () => {
  const mainSource = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  const devOfflineSource = readFileSync(new URL('../src/dev/OfflineEntry.ts', import.meta.url), 'utf8');
  const modalsSource = readFileSync(new URL('../src/ui/react/components/SimpleModals.tsx', import.meta.url), 'utf8');

  const callMatches = mainSource.match(/await game\.ensureFirstEntryGraphicsCalibration\(reportProgress\);/g) ?? [];
  assert.equal(callMatches.length, 3, 'Tutorial, Offline, and Online entry flows must run first-entry calibration');
  assert.doesNotMatch(devOfflineSource, /ensureFirstEntryGraphicsCalibration|runGraphicsPerformanceBenchmark/);
  assert.match(modalsSource, /id="setting-perf-benchmark-btn"/);
  assert.match(modalsSource, /Auto-Detect Graphics/);
});

test('timestamp and differential queue batches separate terrain from shading and cancel CPU readback delay', async () => {
  for (const timestamps of ['valid', 'zero'] as const) {
    const mock = createMockGpuDevice({ passMs: 1, geometryMs: 6, timestamps });
    const result = await measureWebGpuPerformance(mock.device, {
      now: () => mock.clock.value, isVisible: () => true, yieldToMain: async () => {},
    });
    assert.deepEqual([...mock.draws], [2048, 262144]);
    assert.equal(mock.scopes.length, 0);
    assert.ok(mock.destroyed.includes('query') && mock.destroyed.includes('Space.PerfBench.Resolve'));
    if (timestamps === 'valid') {
      assert.equal(result.timingSource, 'timestamp');
      assert.equal(result.gpuPassMs, 1);
      assert.equal(result.geometryPassMs, 6);
    } else {
      assert.equal(result.timingSource, 'queue');
      assert.ok(Math.abs(result.gpuPassMs - 1) < 0.01);
      assert.ok(Math.abs(result.geometryPassMs - 6) < 0.01);
    }
  }
});

test('geometry pressure lowers terrain independently of pixel resolution and reduces memory', () => {
  const environment = makeEnv({ viewportWidth: 1280, viewportHeight: 720, devicePixelRatio: 2 });
  const choose = (geometryPassMs: number, gpuPassMs = .5, cpuTaskMs = 5) => selectGraphicsPreset(
    computeBenchmarkMetrics({ gpuPassMs, geometryPassMs, cpuTaskMs, gpuMeasured: true, durationMs: 80, environment }),
    environment);
  const profiles = [2.5, 7, 15, 55].map(ms => choose(ms));
  assert.deepEqual(profiles.map(p => p.terrainTier), ['ultra', 'high', 'medium', 'low']);
  assert.deepEqual(profiles.map(p => p.distantSurfaceSettings.adaptiveLod), [false, false, true, true]);
  assert.deepEqual(profiles.map(p => p.distantSurfaceSettings.subdivisionSizePx2), [48, 64, 80, 128]);
  assert.deepEqual(profiles.map(p => p.distantSurfaceSettings.geometryBudgetMiB), [256, 192, 128, 64]);
  assert.deepEqual(profiles.map(p => p.renderDistance), [12, 10, 8, 6]);
  assert.equal(profiles[2].tier, 'high');
  assert.equal(profiles[3].resolutionScale, '1', 'geometry alone does not require fewer pixels');
  assert.equal(choose(2.5, 24).resolutionScale, '0.25');
  assert.equal(choose(2.5, .5, 120).terrainTier, 'low');
  assert.equal(profiles[3].distantSurfaceSettings.textureProxyBatching, 0);
});

test('graphics classification respects actual device storage, memory and fallback adapter limits', () => {
  const fast = { score: 95, gpuMeasured: true };
  const env = detectBenchmarkEnvironment({ device: {
    limits: { maxBufferSize: 268435456, maxStorageBufferBindingSize: 16777216 },
    adapterInfo: { isFallbackAdapter: true },
  } });
  assert.equal(env.isFallbackAdapter, true);
  assert.equal(env.maxBufferSize, 16777216);
  assert.equal(classifyPerformanceTier(fast, makeEnv({ maxBufferSize: env.maxBufferSize })), 'low');
  assert.equal(classifyPerformanceTier(fast, makeEnv({ deviceMemoryGiB: 4 })), 'medium');
  assert.equal(classifyPerformanceTier(fast, makeEnv({ maxTextureSize: 2048 })), 'high');
  const invalid = computeBenchmarkMetrics({
    gpuMeasured: true, gpuPassMs: NaN, geometryPassMs: Infinity, cpuTaskMs: NaN, durationMs: 40, environment: makeEnv(),
  });
  assert.equal(invalid.gpuMeasured, false);
  assert.equal(invalid.geometryPassMs, 0);
  assert.equal(invalid.timingSource, 'unavailable');
  assert.ok(Number.isFinite(invalid.score));
});

test('a hidden or failed GPU test leaves first entry retryable and never overwrites manual preferences', async () => {
  for (const visible of [true, false]) {
    const storage = memoryStorage({ [GRAPHICS_SETTING_STORAGE_KEYS.shadowsEnabled]: 'true' });
    const store = new SpaceUiStore();
    const mock = createMockGpuDevice({ passMs: 1, pipelineReject: true });
    const options = {
      storage, benchmarkOptions: {
        gpuContext: { device: mock.device }, environment: makeEnv(), isVisible: () => visible,
        yieldToMain: async () => {}, now: () => (mock.clock.value += .5),
      },
    };
    assert.equal(await store.runGraphicsPerformanceBenchmark(options), null);
    assert.equal(needsFirstEntryGraphicsBenchmark(storage), true);
    assert.equal(await store.runGraphicsPerformanceBenchmark({ ...options, force: true }), null);
    assert.deepEqual([...storage.map], [[GRAPHICS_SETTING_STORAGE_KEYS.shadowsEnabled, 'true']]);
    assert.equal(store.getSnapshot().graphicsBenchmarkRunning, false);
  }
});

test('1 ms timer quantization counts all CPU work between ticks', () => {
  let reads = 0;
  const fine = measureCpuPerformance(() => reads++ / 8);
  reads = 0;
  const coarse = measureCpuPerformance(() => Math.floor(reads++ / 8));
  assert.equal(fine.cpuTaskMs, 2.5);
  assert.equal(coarse.cpuTaskMs, fine.cpuTaskMs);
});

test('a stalled GPU compiler releases the error scopes and returns control', async () => {
  const mock = createMockGpuDevice({ passMs: 1 });
  mock.device.createRenderPipelineAsync = () => new Promise<never>(() => {});
  const result = await measureWebGpuPerformance(mock.device, { isVisible: () => true });
  assert.equal(result.measured, false);
  assert.equal(mock.scopes.length, 0);
});

test('a sub-tick GPU probe still measures full batches and rejects a frozen clock', async () => {
  for (const frozen of [false, true]) {
    const mock = createMockGpuDevice({ passMs: .25, geometryMs: 2 });
    const result = await measureWebGpuPerformance(mock.device, {
      now: () => frozen ? 0 : Math.floor(mock.clock.value),
      isVisible: () => true, yieldToMain: async () => {},
    });
    assert.equal(result.measured, !frozen);
    if (!frozen) {
      assert.equal(result.gpuPassMs, .25);
      assert.equal(result.geometryPassMs, 2);
      assert.equal(result.timingSource, 'queue');
    }
  }
});

test('a GPU speeding up after warmup gets two more batches within the sampling budget', async () => {
  const settings = { passMs: 2, geometryMs: 3 };
  const mock = createMockGpuDevice(settings);
  const result = await measureWebGpuPerformance(mock.device, {
    now: () => mock.clock.value, isVisible: () => true,
    yieldToMain: async () => { if (mock.batchPassCounts.length >= 4) settings.passMs = 1; },
  });
  assert.equal(result.samples.length, 5);
  assert.equal(result.geometrySamples.length, 3);
  assert.equal(result.gpuPassMs, 1);
  assert.equal(result.geometryPassMs, 3);
});

test('high-latency mapAsync readbacks (Firefox/Safari IPC) select Ultra on Apple Silicon instead of Low or timing out', async () => {
  const m1ProRetina = makeEnv({
    deviceClass: 'desktop',
    viewportWidth: 1512,
    viewportHeight: 982,
    devicePixelRatio: 2,
    hardwareConcurrency: 10,
    deviceMemoryGiB: null,
    maxTextureSize: 8192,
    maxBufferSize: 134217728,
  });

  // Firefox wgpu (~95 ms mapAsync polling latency) with hardware timestamp queries.
  const firefoxGpu = createMockGpuDevice({
    passMs: 0.85,
    geometryMs: 2.9,
    readbackDelayMs: 95,
    timestamps: 'valid',
  });
  const firefoxResult = await runGraphicsPerformanceBenchmark({
    gpuContext: { device: firefoxGpu.device, maxTextureSize: 8192 },
    environment: m1ProRetina,
    isVisible: () => true,
    now: () => { firefoxGpu.clock.value += 0.25; return firefoxGpu.clock.value; },
    yieldToMain: async () => {},
  });
  assert.equal(firefoxResult.metrics.gpuMeasured, true);
  assert.equal(firefoxResult.metrics.timingSource, 'timestamp');
  assert.ok(Math.abs(firefoxResult.metrics.gpuPassMs - 0.85) < 0.01);
  assert.ok(Math.abs(firefoxResult.metrics.geometryPassMs - 2.9) < 0.01);
  assert.equal(firefoxResult.preset.tier, 'ultra');
  assert.equal(firefoxResult.preset.terrainTier, 'ultra');
  assert.equal(firefoxResult.preset.lightingQuality, 'ultra');
  assert.equal(firefoxResult.preset.resolutionScale, '1');
  assert.equal(firefoxResult.preset.renderDistance, 12);

  // Queue-only browser without timestamp-query and 45 ms per-readback IPC delay.
  const queueIpcGpu = createMockGpuDevice({
    passMs: 0.72,
    geometryMs: 2.6,
    readbackDelayMs: 45,
  });
  const queueResult = await runGraphicsPerformanceBenchmark({
    gpuContext: { device: queueIpcGpu.device, maxTextureSize: 8192 },
    environment: m1ProRetina,
    isVisible: () => true,
    now: () => { queueIpcGpu.clock.value += 0.25; return queueIpcGpu.clock.value; },
    yieldToMain: async () => {},
  });
  assert.equal(queueResult.metrics.gpuMeasured, true);
  assert.equal(queueResult.metrics.timingSource, 'queue');
  assert.ok(Math.abs(queueResult.metrics.gpuPassMs - 0.72) < 0.05);
  assert.ok(Math.abs(queueResult.metrics.geometryPassMs - 2.6) < 0.05);
  assert.equal(queueResult.preset.tier, 'ultra');
  assert.equal(queueResult.preset.terrainTier, 'ultra');
});

test('stale v1/v2 miscalibrated Low records recalibrate to Ultra while preserving manual overrides', async t => {
  const staleLowDistant = JSON.stringify(normalizeDistantSurfaceSettings({
    subdivisionSizePx2: 128,
    renderDistanceChunks: 1024,
    dataBudgetMiB: 192,
    geometryBudgetMiB: 64,
    adaptiveLod: true,
    textureProxyBatching: 0,
  }));
  const storage = memoryStorage({
    [GRAPHICS_BENCHMARK_STORAGE_KEY]: JSON.stringify({
      version: 2,
      completedAt: 1700000000000,
      deviceClass: 'desktop',
      tier: 'low',
      terrainTier: 'low',
      timingSource: 'queue',
      geometryPassMs: 0,
      score: 12,
      gpuPassMs: 100,
      cpuTaskMs: 2.5,
      gpuMeasured: true,
    }),
    [GRAPHICS_SETTING_STORAGE_KEYS.lightingQuality]: 'low',
    [GRAPHICS_SETTING_STORAGE_KEYS.shadowsEnabled]: 'false',
    [GRAPHICS_SETTING_STORAGE_KEYS.resolutionScale]: '0.25',
    [GRAPHICS_SETTING_STORAGE_KEYS.renderDistance]: '6',
    [GRAPHICS_SETTING_STORAGE_KEYS.particlesEnabled]: 'false',
    [GRAPHICS_SETTING_STORAGE_KEYS.distantSurfaceEnabled]: 'true',
    [GRAPHICS_SETTING_STORAGE_KEYS.distantSurfaceSettings]: staleLowDistant,
  });

  // Even though all 7 setting keys exist, the outdated version=2 record must trigger recalibration.
  assert.equal(needsFirstEntryGraphicsBenchmark(storage), true);

  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  t.after(() => {
    if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
    else delete (globalThis as any).localStorage;
  });

  const fastGpu = createMockGpuDevice({ passMs: 0.7, geometryMs: 2.5, timestamps: 'valid' });
  const store = new SpaceUiStore();
  let appliedDistance = 6;
  let appliedDistant: DistantSurfaceSettings = { ...DEFAULT_DISTANT_SURFACE_SETTINGS };
  store.setWorld(uiStub('world', {
    renderDistance: appliedDistance,
    distantSurface: { isEnabled: () => true },
    setRenderDistance(distance: number) { appliedDistance = distance; },
    setDistantSurfaceEnabled: (enabled: boolean) => enabled,
    getDistantSurfaceSettings: () => appliedDistant,
    setDistantSurfaceSettings(value: Partial<DistantSurfaceSettings>) {
      return appliedDistant = normalizeDistantSurfaceSettings(value);
    },
  }));
  store.setSceneRenderer(uiStub('sceneRenderer', {
    setLightingQuality: quality => quality,
    setShadowsEnabled: enabled => enabled,
    setResolutionScale: scale => ({
      mode: 'fixed',
      scale: typeof scale === 'number' ? scale : 1,
      fixedScale: typeof scale === 'number' ? scale : 1,
      targetFps: 60,
      effectivePixelRatio: 2,
    }),
    getPerformanceBenchmarkContext: () => ({
      device: fastGpu.device,
      maxTextureSize: 8192,
    }),
  }));
  store.setParticleSystem({ setEnabled: (enabled: boolean) => enabled });

  const upgraded = await store.runGraphicsPerformanceBenchmark({
    force: false,
    overwriteExisting: false,
    notify: false,
    storage,
    benchmarkOptions: {
      environment: makeEnv({ viewportWidth: 1512, viewportHeight: 982, devicePixelRatio: 2, hardwareConcurrency: 10 }),
      isVisible: () => true,
      now: () => { fastGpu.clock.value += 0.2; return fastGpu.clock.value; },
      yieldToMain: async () => {},
    },
  });
  assert.ok(upgraded);
  assert.equal(upgraded.preset.tier, 'ultra');
  assert.equal(upgraded.preset.terrainTier, 'ultra');
  assert.equal(storage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.lightingQuality), 'ultra');
  assert.equal(storage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.shadowsEnabled), 'true');
  assert.equal(storage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.resolutionScale), '1');
  assert.equal(storage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.renderDistance), '12');
  assert.equal(storage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.particlesEnabled), 'true');
  assert.equal(appliedDistant.subdivisionSizePx2, 48);
  assert.equal(readStoredBenchmarkRecord(storage)?.version, GRAPHICS_BENCHMARK_VERSION);
  assert.equal(needsFirstEntryGraphicsBenchmark(storage), false);

  // If the user customized a setting after an older benchmark (e.g. turned shadows off on Ultra), preserve it.
  const customizedStorage = memoryStorage({
    [GRAPHICS_BENCHMARK_STORAGE_KEY]: JSON.stringify({
      version: 2,
      completedAt: 1700000000000,
      deviceClass: 'desktop',
      tier: 'ultra',
      terrainTier: 'high',
      score: 86,
      gpuPassMs: 0.7,
      cpuTaskMs: 2.4,
      gpuMeasured: true,
    }),
    [GRAPHICS_SETTING_STORAGE_KEYS.lightingQuality]: 'ultra',
    [GRAPHICS_SETTING_STORAGE_KEYS.shadowsEnabled]: 'false',
    [GRAPHICS_SETTING_STORAGE_KEYS.resolutionScale]: '1',
    [GRAPHICS_SETTING_STORAGE_KEYS.renderDistance]: '10',
    [GRAPHICS_SETTING_STORAGE_KEYS.particlesEnabled]: 'true',
    [GRAPHICS_SETTING_STORAGE_KEYS.distantSurfaceEnabled]: 'true',
    [GRAPHICS_SETTING_STORAGE_KEYS.distantSurfaceSettings]: JSON.stringify(normalizeDistantSurfaceSettings({
      subdivisionSizePx2: 64,
      renderDistanceChunks: 2048,
      dataBudgetMiB: 512,
      geometryBudgetMiB: 192,
      adaptiveLod: false,
    })),
  });
  await store.runGraphicsPerformanceBenchmark({
    force: false,
    overwriteExisting: false,
    storage: customizedStorage,
    benchmarkOptions: {
      environment: makeEnv({ viewportWidth: 1512, viewportHeight: 982, devicePixelRatio: 2, hardwareConcurrency: 10 }),
      isVisible: () => true,
      now: () => { fastGpu.clock.value += 0.2; return fastGpu.clock.value; },
      yieldToMain: async () => {},
    },
  });
  assert.equal(customizedStorage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.shadowsEnabled), 'false', 'manual shadow override must survive upgrade');
  assert.equal(customizedStorage.getItem(GRAPHICS_SETTING_STORAGE_KEYS.renderDistance), '12', 'old benchmark-owned terrain tier upgrades to Ultra');
});
