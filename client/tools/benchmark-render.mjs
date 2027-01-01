import { chromium } from 'playwright';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { startGCTrace, summarizeCadence } from './benchmark-gc.ts';

const { values: options } = parseArgs({ options: {
  help: { type: 'boolean', short: 'h' },
  mobile: { type: 'boolean', default: false },
  'reference-maps': { type: 'boolean' }, 'screen-error': { type: 'boolean' },
  'gpu-auto': { type: 'boolean' }, hiz: { type: 'boolean' }, shadows: { type: 'string', default: 'off' },
  world: { type: 'string', default: 'aether-archipelago' }, out: { type: 'string' },
  batches: { type: 'string', default: '120' }, steps: { type: 'string', default: '24' },
  profile: { type: 'string' },
  motion: { type: 'string' }, frames: { type: 'string' }, 'cpu-rate': { type: 'string' },
  gc: { type: 'boolean' }, tasks: { type: 'boolean' }, completion: { type: 'boolean' },
  pitch: { type: 'string', default: '0.2' },
  dpr: { type: 'string', default: '2' }, channel: { type: 'string', default: 'chrome' },
} });
if (options.help) {
  console.log(`Usage: npm run bench:render -- [options]
  --world aether-archipelago | nature | copper-metropolis
  --channel chrome | chromium     Default chrome
  --dpr 1 | 2                     Default 2 (2560 x 1440 on desktop at full resolution)
  --mobile                        Emulate a touch viewport (844 x 390 CSS px) on this GPU
  --batches N                     4-512 batches of eight frames, default 120
  --steps N                       1-64 moves of 16 m, default 24
  --pitch=RADIANS                 View angle from -1.5 to 1.5, default 0.2
  --profile auto | low | medium | high | ultra | ultra-rt
                                  Test first entry or a fixed quality preset
  --motion cruise | flight | turns | crossings
                                  Live loop, 120 m, 384 m, turns or 12 diagonal crossings
  --frames N                      240-3600 live frames, default 720
  --cpu-rate N                    Chrome CPU slowdown for live motion, 1-6, default 1
  --gc                            Trace main-thread GC during motion (adds profiling overhead)
  --tasks                         Include GC, incremental work and browser tasks for hitch diagnosis
  --completion                    Observe WebGPU queue completion after each motion callback
  --reference-maps                Compare the previous single upload span
  --screen-error                  Use complexity-aware screen error
  --gpu-auto                      Check automatic GPU timing before fixed-scale runs
  --hiz                           Test stationary near-terrain occlusion
  --shadows off | full | split    Animate a caster for full or split shadow maps
  --out FILE                      Save JSON samples, plus three PNGs for offscreen runs`);
  process.exit(0);
}
if (!['nature', 'aether-archipelago', 'copper-metropolis'].includes(options.world)
  || !['1', '2'].includes(options.dpr)) throw Error('Choose Aether, Nature or Copper and DPR 1 or 2.');
for (const [key, min, max] of [['batches', 4, 512], ['steps', 1, 64]]) {
  const value = Number(options[key]);
  if (!Number.isInteger(value) || value < min || value > max) throw Error(`Use --${key} between ${min} and ${max}.`);
}
if (!options.pitch.trim() || !Number.isFinite(Number(options.pitch)) || Math.abs(Number(options.pitch)) > 1.5)
  throw Error('Use --pitch=RADIANS between -1.5 and 1.5.');
if (!['off', 'full', 'split'].includes(options.shadows)) throw Error('Choose shadows off, full or split.');
const rate = Number(options['cpu-rate'] ?? 1), frames = Number(options.frames ?? 720);
if (options.motion !== undefined) {
  if (!['cruise', 'flight', 'turns', 'crossings'].includes(options.motion) || !Number.isInteger(frames) || frames < 240 || frames > 3600
    || !Number.isFinite(rate) || rate < 1 || rate > 6 || options['gpu-auto'] || options.hiz || options.shadows !== 'off')
    throw Error('Use --motion cruise, flight, turns or crossings with 240-3600 frames, --cpu-rate 1-6 and no manual GPU overrides.');
} else if (options.frames !== undefined || options['cpu-rate'] !== undefined || options.gc || options.tasks || options.completion) {
  throw Error('Use --frames, --cpu-rate, --gc, --tasks and --completion with --motion.');
}
if (options.profile !== undefined && (!['auto', 'low', 'medium', 'high', 'ultra', 'ultra-rt'].includes(options.profile)
  || options['screen-error'] || options.shadows !== 'off' || options['gpu-auto'] || options.hiz))
  throw Error('Use --profile auto, low, medium, high, ultra or ultra-rt without manual quality overrides.');
const root = fileURLToPath(new URL('../', import.meta.url));
const server = await createServer({ root, base: '/space/app/', logLevel: 'error',
  server: { host: '127.0.0.1', port: 4182, hmr: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: options.channel, headless: true });
  const viewport = options.mobile ? { width: 844, height: 390 } : { width: 1280, height: 720 };
  const page = await browser.newPage({ viewport, deviceScaleFactor: Number(options.dpr),
    ...(options.mobile && { isMobile: true, hasTouch: true, screen: viewport }) });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') console.error(m.text().slice(0, 400)); });
  const url = new URL(server.resolvedUrls.local[0]);
  url.search = new URLSearchParams({ dev_offline: '1', dev_lod: 'world', dev_dpr: options.dpr,
    world: options.world, dev_yaw: String(Math.PI / 2), dev_pitch: options.pitch });
  if (options.motion === 'crossings') {
    url.searchParams.set('dev_spawn', '8200,185,1032');
    url.searchParams.set('dev_yaw', String(-Math.PI / 4));
  }
  if (options.profile) url.searchParams.set('dev_graphics_profile', options.profile);
  if (options['screen-error']) url.searchParams.set('dev_screen_error', '1');
  await page.goto(url.href);
  await page.locator('#space-entry-gate').waitFor({ state: 'hidden', timeout: 90000 });
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await page.waitForFunction(() => window.offlineSurfaceStatus?.complete || window.offlineSurfaceStatus?.error,
    undefined, { timeout: 180000 });
  let finishGC;
  if (rate > 1 || options.gc || options.tasks) {
    const cdp = await page.context().newCDPSession(page);
    if (rate > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    if (options.gc || options.tasks) finishGC = await startGCTrace(cdp, options.tasks);
  }
  const result = await page.evaluate(async options => {
    const { measureRenderThroughput } = await import('/space/app/src/dev/RenderThroughput.ts');
    const info = game.sceneRenderer.renderer.backend.device.adapterInfo;
    if (info?.isFallbackAdapter) throw Error('Hardware WebGPU required.');
    const scene = game.sceneRenderer, layer = game.world.distantSurface.voxels;
    layer.arena.localMapUpdates = !options['reference-maps'];
    const calibration = window.offlineGraphicsProfile ?? null;
    const preset = calibration?.preset;
    if (options.mobile && (!navigator.maxTouchPoints || !matchMedia('(pointer: coarse)').matches
      || (preset && preset.deviceClass !== 'mobile'))) throw Error('The mobile touch profile was not applied.');
    if (options.profile && (calibration?.profile !== options.profile || !preset
      || scene.getLightingQuality() !== preset.lightingQuality
      || scene.getShadowsEnabled() !== preset.shadowsEnabled
      || scene.getResolutionScaleState().scale !== Number(preset.resolutionScale)
      || game.world.renderDistance !== preset.renderDistance
      || Object.entries(preset.distantSurfaceSettings).some(([k,v]) => game.world.getDistantSurfaceSettings()[k] !== v)))
      throw Error('The first-entry preset did not reach the renderer and world.');
    if (layer.getScreenErrorEnabled() !== (preset?.distantSurfaceSettings.adaptiveLod ?? !!options['screen-error']))
      throw Error('Incorrect LOD configuration');
    if (options.hiz) scene.setTerrainOcclusionEnabled(true);
    if (options.shadows !== 'off') {
      scene.setSplitShadowsEnabled(options.shadows === 'split');
      scene.setShadowsEnabled(true);
    }
    let auto = null;
    if (options['gpu-auto']) {
      const timer = scene.renderer.gpuFrameSampler, initial = timer.samples;
      scene.setResolutionScale('auto');
      for (let i = 0; i < 100; i++) await new Promise(resolve => requestAnimationFrame(resolve));
      auto = { samples: timer.samples - initial, ...scene.getResolutionScaleState() };
      scene.setResolutionScale(1);
      if (scene.renderer.hasFeature('timestamp-query') && !auto.samples) throw Error('No automatic GPU samples');
    }
    const config = { auto, calibration, world: options.world, userAgent: navigator.userAgent,
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, mobileEmulation: options.mobile },
      vendor: info?.vendor, architecture: info?.architecture };
    if (options.motion) {
      const { sampleTurn } = await import('/space/app/src/dev/TurnPerformanceBenchmark.ts');
      const route = { kind: options.motion, frames: Number(options.frames ?? 720) };
      const run = await sampleTurn(game, options.world, { route, traceGC: options.gc || options.tasks, completion: options.completion,
        scale: scene.getResolutionScaleState().scale });
      return { ...config, run, cpuRate: Number(options['cpu-rate'] ?? 1), pitch: Number(options.pitch),
        settings: game.world.getDistantSurfaceSettings(), zones: offlineSurfaceStatus.installed };
    }
    return { ...config, ...await measureRenderThroughput(game, offlineSurfaceStatus,
      Number(options.batches), Number(options.steps), Number(options.pitch)) };
  }, options);
  if (finishGC) result.run.gc = await finishGC(result.run.samples);
  if (result.run) result.run.cadence = summarizeCadence(result.run.samples);
  if (errors.length) throw Error(errors.join('\n'));
  const { images = [], ...data } = result;
  if (data.viewport.width !== viewport.width || data.viewport.height !== viewport.height
    || data.viewport.dpr !== Number(options.dpr)) throw Error('Unexpected benchmark viewport or device pixel ratio.');
  if (options.out) {
    await mkdir(dirname(options.out), { recursive: true });
    await writeFile(options.out, JSON.stringify(data) + '\n', { flag: 'wx' });
    for (const [index, image] of images.entries()) {
      await writeFile(options.out + '.' + index + '.png', Buffer.from(image.split(',')[1], 'base64'), { flag: 'wx' });
    }
  }
  if (result.run) {
    const { samples, counters, slowFrames, metrics, ...summary } = result.run;
    console.log(JSON.stringify({ world: result.world, viewport: result.viewport, cpuRate: result.cpuRate, ...summary,
      cpu: metrics.cpu, lod: metrics.lod, arena: metrics.arena }, null, 2));
  } else console.log(JSON.stringify({ auto: result.auto, calibration: result.calibration, diagnostics: result.diagnostics,
    world: result.world, viewport: result.viewport, gpu: [result.vendor, result.architecture], workload: result.workload,
    runs: result.runs.map(({ frames, elapsedMs, gpuMs, ...summary }) => ({ ...summary, frames: frames.length })),
    updates: result.updates }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
