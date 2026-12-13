import { chromium } from 'playwright';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';

const { values: options } = parseArgs({ options: {
  help: { type: 'boolean', short: 'h' },
  world: { type: 'string', default: 'aether-archipelago' }, out: { type: 'string' },
  batches: { type: 'string', default: '120' }, steps: { type: 'string', default: '24' },
  dpr: { type: 'string', default: '2' }, channel: { type: 'string', default: 'chrome' },
} });
if (options.help) {
  console.log(`Usage: npm run bench:render -- [options]
  --world aether-archipelago | nature | copper-metropolis
  --channel chrome | chromium     Default chrome
  --dpr 1 | 2                     Default 2 (2560 x 1440)
  --batches N                     4-512 batches of eight frames, default 120
  --steps N                       1-64 moves of 16 m, default 24
  --out FILE                      Save JSON samples and two PNGs to new files`);
  process.exit(0);
}
if (!['nature', 'aether-archipelago', 'copper-metropolis'].includes(options.world)
  || !['1', '2'].includes(options.dpr)) throw Error('Choose Aether, Nature or Copper and DPR 1 or 2.');
for (const [key, min, max] of [['batches', 4, 512], ['steps', 1, 64]]) {
  const value = Number(options[key]);
  if (!Number.isInteger(value) || value < min || value > max) throw Error(`Use --${key} between ${min} and ${max}.`);
}
const root = fileURLToPath(new URL('../', import.meta.url));
const server = await createServer({ root, base: '/space/app/', logLevel: 'error',
  server: { host: '127.0.0.1', port: 4182, hmr: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: options.channel, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: Number(options.dpr) });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') console.error(m.text().slice(0, 400)); });
  const url = new URL(server.resolvedUrls.local[0]);
  url.search = new URLSearchParams({ dev_offline: '1', dev_lod: 'world', dev_dpr: options.dpr,
    world: options.world, dev_yaw: String(Math.PI / 2), dev_pitch: '0.2' });
  await page.goto(url.href);
  await page.locator('#space-entry-gate').waitFor({ state: 'hidden', timeout: 90000 });
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await page.waitForFunction(() => window.offlineSurfaceStatus?.complete || window.offlineSurfaceStatus?.error,
    undefined, { timeout: 180000 });
  const result = await page.evaluate(async options => {
    const { measureRenderThroughput } = await import('/space/app/src/dev/RenderThroughput.ts');
    const info = game.sceneRenderer.renderer.backend.device.adapterInfo;
    if (info?.isFallbackAdapter) throw Error('Hardware WebGPU required.');
    return { world: options.world, userAgent: navigator.userAgent, vendor: info?.vendor, architecture: info?.architecture,
      ...await measureRenderThroughput(game, offlineSurfaceStatus, Number(options.batches), Number(options.steps)) };
  }, options);
  if (errors.length) throw Error(errors.join('\n'));
  const { images, ...data } = result;
  if (options.out) {
    await mkdir(dirname(options.out), { recursive: true });
    await writeFile(options.out, JSON.stringify(data) + '\n', { flag: 'wx' });
    for (const [index, image] of images.entries()) {
      await writeFile(options.out + '.' + index + '.png', Buffer.from(image.split(',')[1], 'base64'), { flag: 'wx' });
    }
  }
  console.log(JSON.stringify({ world: result.world, gpu: [result.vendor, result.architecture], workload: result.workload,
    runs: result.runs.map(({ frames, elapsedMs, gpuMs, ...summary }) => ({ ...summary, frames: frames.length })),
    updates: result.updates }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
