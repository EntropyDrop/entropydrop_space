import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as yieldTask, setTimeout as delay } from 'node:timers/promises';
import { preloadInitialDistantTerrain } from '../src/bootstrap/InitialDistantTerrain.ts';
import { installSkyweaveOverview } from '../src/bootstrap/SkyweaveSurfaceOverview.ts';
import { SurfaceSnapshotUnavailableError, type SpaceSurfaceSnapshotRemote, type SurfaceStreamProgress } from '../src/bootstrap/SpaceSurfaceSnapshot.ts';

type SurfaceLoadResult = Awaited<ReturnType<SpaceSurfaceSnapshotRemote['loadAll']>>;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

function fixture(t: any) {
  const frames: FrameRequestCallback[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true,
    value: (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'requestAnimationFrame', previous);
    else delete (globalThis as any).requestAnimationFrame;
  });
  const world: any = {
    distantSurface: {
      isEnabled: () => true,
      hasPendingWork: true, preparationError: null,
      getZoneDemand: () => ({ sampleSize: 2, priority: 0 }),
    },
    installSurfaceZone() {}, removeSurfaceZone() {},
    async finalizeSurfaceConnections() {},
  };
  return { world, async frame() {
    const callback = frames.shift();
    assert.ok(callback, 'preparation must keep scheduling loading frames');
    callback(performance.now());
    await yieldTask();
  } };
}

test('disabled distant terrain skips downloads and entry preparation', async t => {
  const { world } = fixture(t);
  world.distantSurface.isEnabled = () => false;
  await preloadInitialDistantTerrain({
    remote: { async loadAll() { assert.fail('disabled terrain must not download'); } }, world,
    drawFrame() { assert.fail('disabled terrain must not draw loading frames'); },
    async preparePipelines() { assert.fail('disabled terrain must not compile pipelines'); },
    async waitForGpu() { assert.fail('disabled terrain must not wait for the GPU'); },
  });
});

test('entry waits for overview publication and GPU work while refinement stays in the background', async t => {
  const { world, frame } = fixture(t);
  const downloads = deferred<SurfaceLoadResult>();
  const connections = deferred(), pipelines = deferred(), gpu = deferred();
  let calls = 0, drawings = 0, installed = 0, finalizing = false, gpuWaits = 0, entered = false;
  const progress: string[] = [];
  const remote: SpaceSurfaceSnapshotRemote = {
    async loadAll(onZone, _remove, options) {
      assert.ok(drawings > 0, 'the spawn camera must be ready before selecting detail');
      assert.equal(options!.overviewOnly, true);
      assert.equal(++calls, 1);
      const result = await downloads.promise;
      onZone({ zoneX: 0, zoneZ: 0 } as any);
      options!.onProgress!({ loadedZones: 128, totalZones: 128 });
      return result;
    },
  };
  world.installSurfaceZone = () => { installed++; };
  world.finalizeSurfaceConnections = () => { finalizing = true; return connections.promise; };
  const entering = preloadInitialDistantTerrain({ remote, world,
    drawFrame: () => { drawings++; },
    preparePipelines: () => pipelines.promise,
    waitForGpu: () => { gpuWaits++; return gpu.promise; },
    reportProgress: (_value, message) => progress.push(message),
  }).then(() => { entered = true; });
  await frame();
  assert.equal(entered, false);
  assert.equal(gpuWaits, 0);
  downloads.resolve({ loaded: 128, coverageComplete: true, complete: false });
  await frame();
  assert.equal(calls, 1, 'old but complete coverage does not wait for server rebuilds');
  assert.equal(installed, 1);
  assert.equal(finalizing, true);
  assert.equal(entered, false, 'download completion alone cannot open gameplay');
  connections.resolve();
  await frame();
  assert.equal(gpuWaits, 0, 'queued mesh publication must finish first');
  world.distantSurface.hasPendingWork = false;
  await frame(); await frame();
  assert.equal(gpuWaits, 0, 'pipeline compilation must complete before the final GPU fence');
  assert.equal(entered, false, 'hidden terrain shaders must be prepared before gameplay');
  pipelines.resolve(); await yieldTask();
  assert.equal(gpuWaits, 1);
  assert.equal(entered, false, 'a submitted frame is not completed GPU work');
  gpu.resolve(); await entering;
  assert.equal(entered, true);
  assert.ok(progress.some(message => message.includes('128/128')));
});

test('Skyweave fills missing distant zones before entry, leaving downloaded zones in place', async t => {
  const { world, frame } = fixture(t);
  let calls = 0, finalized = false;
  const remote: SpaceSurfaceSnapshotRemote = {
    async loadAll() {
      calls++;
      return { loaded: 0, coverageComplete: false, complete: false };
    },
  };
  world.distantSurface.hasPendingWork = false;
  world.finalizeSurfaceConnections = async () => { finalized = true; };
  const resident = new Set(['16,2']);
  const entering = preloadInitialDistantTerrain({
    remote, world,
    installMissingOverview() {
      installSkyweaveOverview(42, resident, zone => {
        const key = `${zone.zoneX},${zone.zoneZ}`;
        assert.ok(!resident.has(key));
        assert.equal(zone.heightsMicro.length, 256);
        assert.ok(zone.heightsMicro.every(height => height > 0));
        resident.add(key);
      });
    },
    drawFrame() {}, async preparePipelines() {}, async waitForGpu() {},
  });
  await frame();
  await frame();
  await entering;
  assert.equal(calls, 1);
  assert.equal(finalized, true);
  assert.equal(resident.size, 128);
  assert.ok(resident.has('0,0') && resident.has('31,3'));
});

test('partial non-Skyweave coverage can enter after the near terrain is ready', async t => {
  const { world, frame } = fixture(t);
  let calls = 0, finalized = false, entered = false;
  const remote: SpaceSurfaceSnapshotRemote = { async loadAll(_install, _remove, options) {
    calls++;
    options!.onProgress!({ loadedZones: 127, totalZones: 128 });
    return { loaded: 127, coverageComplete: false, complete: false };
  } };
  world.distantSurface.hasPendingWork = false;
  world.finalizeSurfaceConnections = async () => { finalized = true; };
  const near = deferred();
  const entering = preloadInitialDistantTerrain({
    remote, world, drawFrame() {}, async preparePipelines() {}, async waitForGpu() {}, framesAfter: near.promise,
  })
    .then(() => { entered = true; });
  await yieldTask();
  assert.equal(entered, false);
  near.resolve();
  await yieldTask();
  await frame(); await frame();
  await entering;
  assert.equal(calls, 1);
  assert.equal(finalized, true);
});

test('complete cached coverage enters without waiting for version checks or another refinement pass', { timeout: 5000 }, async t => {
  const { world, frame } = fixture(t);
  world.distantSurface.hasPendingWork = false;
  const gpu = deferred();
  let calls = 0, finalized = false, entered = false;
  world.finalizeSurfaceConnections = async () => { finalized = true; };
  const remote: SpaceSurfaceSnapshotRemote = { async loadAll() {
    assert.equal(++calls, 1, 'revalidation belongs to the background streaming poll');
    return { loaded: 128, coverageComplete: true, complete: true, revalidating: true };
  } };
  const entering = preloadInitialDistantTerrain({ remote, world, drawFrame() {}, async preparePipelines() {},
    waitForGpu: () => gpu.promise }).then(() => { entered = true; });
  await frame(); await frame(); await frame();
  assert.equal(finalized, true);
  assert.equal(entered, false, 'cached terrain still needs completed GPU preparation');
  gpu.resolve();
  await entering;
  assert.equal(entered, true);
});

test('the entry gate shows cache and byte progress through shader and GPU preparation', async t => {
  const { world, frame } = fixture(t);
  world.distantSurface.hasPendingWork = false;
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  let tick!: () => void, cleared = false;
  t.mock.method(globalThis, 'setInterval', (callback: () => void) => { tick = callback; return 123 as any; });
  t.mock.method(globalThis, 'clearInterval', (timer: unknown) => { assert.equal(timer, 123); cleared = true; });
  const downloads = deferred<SurfaceLoadResult>();
  const pipelines = deferred(), gpu = deferred();
  const updates: { value: number; message: string }[] = [];
  let emit!: (progress: SurfaceStreamProgress) => void, entered = false;
  const remote: SpaceSurfaceSnapshotRemote = { async loadAll(_install, _remove, options) {
    emit = options!.onProgress!;
    return downloads.promise;
  } };
  const details: NonNullable<SurfaceStreamProgress['details']> = {
    phase: 'overview', availableZones: 128, completedFiles: 2, totalFiles: 4,
    processedBytes: 3 * 1024 * 1024, totalBytes: 8 * 1024 * 1024,
    cacheHits: 2, cacheBytes: 2 * 1024 * 1024, downloadedFiles: 0, downloadedBytes: 1024 * 1024,
    reading: 1, downloading: 1, verifying: 0, preparing: 0,
  };
  const entering = preloadInitialDistantTerrain({ remote, world, drawFrame() {},
    preparePipelines: () => pipelines.promise, waitForGpu: () => gpu.promise,
    reportProgress: (value, message) => updates.push({ value, message }),
  }).then(() => { entered = true; });
  emit({ loadedZones: 128, totalZones: 128, details });
  assert.match(updates.at(-1)!.message, /2\/4 files · 50%/);
  assert.match(updates.at(-1)!.message, /Data \(uncompressed\): 3.0 MiB \/ 8.0 MiB/);
  assert.match(updates.at(-1)!.message, /Cache: 2 files \(2.0 MiB\).*Fetched: 0 files \(1.0 MiB uncompressed\)/);
  assert.match(updates.at(-1)!.message, /Reading cache: 1 · Downloading: 1/);
  assert.equal(entered, false, 'full overview coverage is not complete entry');
  now += 2500;
  tick();
  assert.match(updates.at(-1)!.message, /Elapsed: 2s/);
  downloads.resolve({ loaded: 4, coverageComplete: true, complete: true });
  await frame(); await frame(); await frame();
  assert.match(updates.at(-1)!.message, /Preparing terrain shaders/);
  assert.match(updates.at(-1)!.message, /Cache: 2 files/);
  assert.equal(entered, false);
  pipelines.resolve(); await yieldTask();
  assert.match(updates.at(-1)!.message, /Finishing terrain rendering/);
  assert.equal(entered, false);
  gpu.resolve(); await entering;
  assert.equal(cleared, true, 'entry must stop its progress timer');
  assert.ok(updates.every((update, i) => i === 0 || update.value >= updates[i - 1].value));
  assert.ok(updates.every(update => update.value < 100), 'only the entry owner may report world ready');
  const count = updates.length;
  now += 1000; tick();
  assert.equal(updates.length, count, 'late progress must not overwrite the next entry state');
});

for (const failure of ['unavailable', 'timed out'] as const) {
  test(`Skyweave uses its local overview when the remote request is ${failure}`, async t => {
    const { world, frame } = fixture(t);
    world.distantSurface.hasPendingWork = false;
    const deadline = new AbortController();
    t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    let filled = 0;
    const remote: SpaceSurfaceSnapshotRemote = { async loadAll(_install, _remove, options) {
      if (failure === 'unavailable') throw new SurfaceSnapshotUnavailableError(new Error('HTTP 503'));
      return new Promise((_resolve, reject) => options!.signal!.addEventListener('abort',
        () => reject(options!.signal!.reason), { once: true }));
    } };
    const entering = preloadInitialDistantTerrain({
      remote, world, drawFrame() {}, async preparePipelines() {}, async waitForGpu() {},
      installMissingOverview() { filled++; },
    });
    if (failure === 'timed out') deadline.abort(new DOMException('Fixture deadline', 'TimeoutError'));
    await frame(); await frame();
    await entering;
    assert.equal(filled, 1);
  });
}

for (const stage of ['download', 'connections', 'worker', 'pipelines', 'gpu'] as const) {
  test(`a distant ${stage} failure keeps entry blocked and reaches the entry error handler`, async t => {
    const { world, frame } = fixture(t);
    world.distantSurface.hasPendingWork = false;
    const remote: SpaceSurfaceSnapshotRemote = { async loadAll() {
      if (stage === 'download') throw new Error('download failed');
      return { loaded: 0, coverageComplete: true, complete: true };
    } };
    world.finalizeSurfaceConnections = async () => {
      if (stage === 'connections') throw new Error('connections failed');
    };
    if (stage === 'worker') world.distantSurface.preparationError = 'worker failed';
    const entering = preloadInitialDistantTerrain({ remote, world, drawFrame() {}, async preparePipelines() {
      if (stage === 'pipelines') throw new Error('pipelines failed');
    }, async waitForGpu() {
      if (stage === 'gpu') throw new Error('gpu failed');
    } });
    let finished = false;
    const rejected = assert.rejects(entering, new RegExp(`${stage} failed`))
      .finally(() => { finished = true; });
    for (let i = 0; i < 6 && !finished; i++) await frame();
    assert.equal(finished, true, 'failed preparation must stop its frame loop');
    await rejected;
  });
}

test('hidden tabs continue preparing distant terrain without animation callbacks', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { visibilityState: 'hidden' } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else delete (globalThis as any).document;
  });
  const { world } = fixture(t);
  world.distantSurface.hasPendingWork = false;
  let frames = 0, gpuWaits = 0;
  await preloadInitialDistantTerrain({
    remote: { async loadAll() { return { loaded: 0, coverageComplete: true, complete: true }; } }, world,
    drawFrame() { frames++; }, async preparePipelines() {}, async waitForGpu() { gpuWaits++; },
  });
  assert.ok(frames >= 3);
  assert.equal(gpuWaits, 1);
});

test('an overlapped preload downloads at once but leaves frames, shaders and progress to the near AOI', async t => {
  const { world, frame } = fixture(t);
  world.distantSurface.hasPendingWork = false;
  const near = deferred();
  let downloads = 0, drawings = 0, pipelines = 0, entered = false;
  const messages: string[] = [];
  const remote: SpaceSurfaceSnapshotRemote = { async loadAll(onZone, _remove, options) {
    downloads++;
    onZone({ zoneX: 0, zoneZ: 0 } as any);
    options!.onProgress!({ loadedZones: 128, totalZones: 128 });
    return { loaded: 0, coverageComplete: true, complete: true };
  } };
  const entering = preloadInitialDistantTerrain({ remote, world, drawFrame: () => { drawings++; },
    preparePipelines: async () => { pipelines++; }, async waitForGpu() {},
    reportProgress: (_value, message) => messages.push(message), framesAfter: near.promise })
    .then(() => { entered = true; });
  await delay(20);
  assert.equal(downloads, 1, 'manifests and downloads start immediately');
  assert.equal(drawings, 1, 'only the camera-demand frame runs before the near AOI');
  assert.equal(pipelines, 0);
  assert.deepEqual(messages, [], 'the near AOI owns the progress line');
  near.resolve();
  await yieldTask();
  assert.ok(messages.length > 0);
  for (let i = 0; i < 4 && !entered; i++) await frame();
  await entering;
  assert.equal(pipelines, 1);
});

test('a failed overlapped stage cancels the distant preload', async t => {
  const { world } = fixture(t);
  const near = deferred();
  let signal: AbortSignal | undefined;
  const remote: SpaceSurfaceSnapshotRemote = { async loadAll(_install, _remove, options) {
    signal = options!.signal;
    return { loaded: 0, coverageComplete: true, complete: true };
  } };
  const entering = preloadInitialDistantTerrain({ remote, world, drawFrame() {}, async preparePipelines() {},
    async waitForGpu() {}, framesAfter: near.promise });
  near.reject(new Error('near terrain failed'));
  await assert.rejects(entering, /near terrain failed/);
  assert.equal(signal?.aborted, true);
});
