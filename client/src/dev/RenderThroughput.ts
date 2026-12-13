import * as THREE from 'three/webgpu';
import { guardTimestampWrites, interceptMethod } from './FrameDiagnostics.ts';
import { GpuFrameTimeline } from './GpuFrameTimeline.ts';
import { assertGpuBenchmarkEnvironment, suppressGpuBenchmarkUi } from './GpuBenchmarkEnvironment.ts';
import { summarize } from './MaintenanceBenchmark.ts';
import { voxelTileTransfers } from '@entropydrop/space-engine/render/VoxelLodPlanner.ts';

const tick = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const batchSize = 8;
function counts(values: number[]) {
  const { mean, p50, p95, max } = summarize(values);
  return { mean, p50, p95, max };
}

export function throughputSummary(elapsedMs: number[], frames: number) {
  if (!elapsedMs.length || elapsedMs.some(v => !Number.isFinite(v) || v <= 0)
    || !Number.isInteger(frames) || frames < 1) throw Error('Invalid render batch');
  const perFrame = summarize(elapsedMs.map(ms => ms / frames));
  return { frames: elapsedMs.length * frames, completedPerSecond: 1000 / perFrame.mean, batchMsPerFrame: perFrame };
}

/** Run only in an isolated local fixture. No display callbacks, timer readback or
 * canvas presentation in the measured submission/completion loop. */
export async function measureRenderThroughput(game: any, surface: any, batches = 120, steps = 24) {
  if (!import.meta.env.DEV || !game?.offline || !surface?.complete || surface.paused) throw Error('Use the offline LOD fixture.');
  if (!Number.isInteger(batches) || batches < 4 || batches > 512 || !Number.isInteger(steps) || steps < 1 || steps > 64)
    throw Error('Use 4-512 batches and 1-64 movement steps.');
  assertGpuBenchmarkEnvironment();
  const scene = game.sceneRenderer, renderer = scene.renderer, backend = renderer.backend, device = backend.device;
  const layer = game.world.distantSurface.voxels, arena = layer.arena;
  const { width, height } = renderer.domElement;
  const output = new THREE.RenderTarget(width, height, { depthBuffer: false, stencilBuffer: false });
  const previous = renderer.getOutputRenderTarget(), tracking = backend.trackTimestamp, autoReset = renderer.info.autoReset;
  const { yaw, pitch } = game.controller;
  const skyTime = scene.skyDomeUniforms.uTime;
  const savedTime = skyTime.value;
  const undo: (() => void)[] = [];
  let suspended = false, scoped = false;
  const started = performance.now();
  const check = () => {
    if (performance.now() - started > 180000 || document.visibilityState !== 'visible'
      || renderer.domElement.width !== width || renderer.domElement.height !== height
      || layer.preparationError || surface.error || layer.group.userData.voxelLodWorkStats.backend !== 'worker')
      throw Error(layer.preparationError || surface.error || 'Benchmark timed out, lost its worker or changed viewport.');
  };
  try {
    surface.paused = true;
    let stable = 0;
    while (stable < 30) {
      await tick(); check();
      stable = !surface.polling && !layer.hasPendingWork && !layer.hasPendingTransitions
        && game.world.getTerrainAoiLoadProgress().ready && !game.world.distantSurface.handoff.changes.size ? stable + 1 : 0;
    }
    const workload = { width, height, batches, batchSize, steps, quality: scene.getLightingQuality(),
      shadows: scene.getShadowsEnabled(), scale: scene.getResolutionScaleState().scale, mode: surface.mode,
      zones: surface.installed, fineZones: surface.fineZones, settings: game.world.getDistantSurfaceSettings(),
      faces: arena.stats.residentFaces, timestampQuery: renderer.hasFeature('timestamp-query') };
    const validateResidency = () => {
      const planned = layer.group.userData.voxelLodStats?.faces;
      if (!planned || planned !== arena.stats.residentFaces)
        throw Error(`Incomplete terrain: ${arena.stats.residentFaces} resident vs ${planned} planned faces.`);
    };
    if (!game.world.distantSurface.isEnabled()) throw Error('Missing distant terrain.');
    validateResidency();
    undo.push(interceptMethod(game, 'animate', () => { suspended = true; }));
    while (!suspended) { await tick(); check(); }
    undo.push(suppressGpuBenchmarkUi(), guardTimestampWrites(backend));
    renderer.info.autoReset = false;
    skyTime.value = 0;
    scene.update(0, game.playerPhysics.position, yaw);
    backend.trackTimestamp = false;
    renderer.setOutputRenderTarget(output);
    undo.push(interceptMethod(backend.context, 'getCurrentTexture', () => {
      throw Error('Unexpected presentation during offscreen measurement.');
    }));
    device.pushErrorScope('validation'); scoped = true;
    let lodMs = 0, packetBytes = 0, packets = 0, faces = 0;
    undo.push(interceptMethod(game.world.distantSurface, 'updateView', (original, args) => {
      const start = performance.now();
      try { return original(...args); } finally { lodMs = performance.now() - start; }
    }));
    undo.push(interceptMethod(layer, 'receive', (original, args) => {
      if (args[0].type === 'tiles') {
        packets++;
        for (const tile of args[0].tiles) {
          faces += tile.count;
          for (const buffer of voxelTileTransfers(tile)) packetBytes += buffer.byteLength;
        }
      }
      return original(...args);
    }));
    const render = (frame: number, x = 0) => {
      game.controller.yaw = Math.PI / 2 + .65 * Math.sin(frame * Math.PI / 60);
      game.controller.pitch = .2;
      game.controller.updateRender(0);
      scene.camera.position.x += x;
      renderer.info.reset();
      scene.render(true, true);
    };
    const drain = () => device.queue.onSubmittedWorkDone();
    const capture = async () => {
      // The two supported widths give a multiple of WebGPU's 256-byte row pitch.
      const pixels = await renderer.readRenderTargetPixelsAsync(output, 0, 0, width, height);
      if (!pixels.some((v: number, i: number) => i % 4 !== 3 && v > 0)) throw Error('Empty offscreen output.');
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      const image = new ImageData(new Uint8ClampedArray(pixels), width, height);
      canvas.getContext('2d')!.putImageData(image, 0, 0);
      return canvas.toDataURL();
    };
    const steady = () => {
      check();
      if (layer.hasPendingWork || layer.hasPendingTransitions || arena.stats.residentFaces !== workload.faces
        || scene.getResolutionScaleState().scale !== workload.scale || scene.getLightingQuality() !== workload.quality
        || scene.getShadowsEnabled() !== workload.shadows) throw Error('Steady render workload changed.');
    };
    const runs = [];
    for (const turning of [false, true]) {
      const frames: { cpuMs: number; lodMs: number; draws: number; triangles: number; farFaces: number }[] = [];
      const elapsedMs: number[] = [], gpuMs: number[] = [];
      await drain();
      for (let b = -16; b < batches; b++) {
        steady();
        const start = performance.now();
        for (let i = 0; i < batchSize; i++) {
          const at = performance.now();
          render(turning ? b * batchSize + i : 0);
          const cpuMs = performance.now() - at;
          if (b >= 0) frames.push({ cpuMs, lodMs, draws: renderer.info.render.drawCalls,
            triangles: renderer.info.render.triangles, farFaces: arena.stats.drawnFaces });
        }
        await drain();
        if (b >= 0) elapsedMs.push(performance.now() - start);
      }
      steady();
      // Timestamp recording wraps WebGPU methods. Keep it out of both timed CPU loops.
      if (workload.timestampQuery) {
        const timeline = new GpuFrameTimeline(device);
        try {
          for (let i = -16; i < 120; i++) {
            timeline.begin();
            render(turning ? i : 0);
            const row = await timeline.end();
            if (!row || !Number.isFinite(row.spanMs) || row.spanMs <= 0) throw Error('Invalid GPU timestamps.');
            if (i >= 0) gpuMs.push(row.spanMs);
          }
        } finally { timeline.dispose(); }
      }
      steady();
      runs.push({ motion: turning ? 'turn' : 'still', ...throughputSummary(elapsedMs, batchSize),
        draws: counts(frames.map(f => f.draws)), farFaces: counts(frames.map(f => f.farFaces)),
        cpu: summarize(frames.map(f => f.cpuMs)), lod: summarize(frames.map(f => f.lodMs)),
        gpuSpan: gpuMs.length ? summarize(gpuMs) : null, elapsedMs, gpuMs, frames });
    }

    // Worker updates are asynchronous. Measure both availability and the end
    // of fades, allowing the event loop to progress after each submitted frame.
    if (!workload.timestampQuery) render(119);
    const images = [await capture()];
    const movement: { step: number; firstMs: number; readyMs: number; settledMs: number; faces: number; packetBytes: number;
      packets: number; resident: number; cpuMs: number[]; lod: number[]; publicationMs: number[] }[] = [];
    const stats = layer.group.userData.voxelLodWorkStats;
    for (let step = 1; step <= steps; step++) {
      const start = performance.now(), cpuMs = [], lod = [], publicationMs = [];
      let readyMs: number | null = null, firstMs: number | null = null;
      packetBytes = packets = faces = 0;
      do {
        check();
        const published = stats.publications;
        const at = performance.now();
        render(0, step * 16);
        cpuMs.push(performance.now() - at); lod.push(lodMs);
        if (stats.publications > published) publicationMs.push(stats.workMs);
        await drain();
        if (publicationMs.length) firstMs ??= performance.now() - start;
        if (!layer.hasPendingWork) readyMs ??= performance.now() - start;
      } while (layer.hasPendingWork || layer.hasPendingTransitions);
      if (!packets || !faces || firstMs === null || readyMs === null) throw Error('Movement did not exercise LOD publication.');
      validateResidency();
      movement.push({ step, firstMs, readyMs, settledMs: performance.now() - start, faces, packetBytes, packets,
        resident: arena.stats.residentFaces, cpuMs, lod, publicationMs });
    }
    for (let i = 0; i < 8; i++) render(0, steps * 16);
    images.push(await capture());
    const validation = await device.popErrorScope(); scoped = false;
    if (validation) throw Error(validation.message);
    const total = (key: 'packetBytes' | 'faces' | 'packets') => movement.reduce((n, step) => n + step[key], 0);
    return { workload, runs, movement, images, updates: { first: summarize(movement.map(s => s.firstMs)),
      publication: summarize(movement.flatMap(s => s.publicationMs)), ready: summarize(movement.map(s => s.readyMs)),
      settled: summarize(movement.map(s => s.settledMs)), cpu: summarize(movement.flatMap(s => s.cpuMs)),
      lod: summarize(movement.flatMap(s => s.lod)), faces: total('faces'), bytes: total('packetBytes'), packets: total('packets') } };
  } finally {
    if (scoped) await device.popErrorScope().catch(() => {});
    renderer.setOutputRenderTarget(previous);
    output.dispose();
    renderer.info.autoReset = autoReset; backend.trackTimestamp = tracking;
    skyTime.value = savedTime;
    surface.paused = false;
    undo.reverse().forEach(restore => restore());
    game.controller.yaw = yaw; game.controller.pitch = pitch; game.controller.updateRender(0);
    if (suspended) requestAnimationFrame(game.animate);
  }
}
