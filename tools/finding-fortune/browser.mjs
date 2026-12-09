import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const directory = fileURLToPath(new URL('.', import.meta.url));
const output = resolve(process.argv[2] ?? '.local/finding-fortune');
const allowed = new Set(['/gpu.mjs', '/shaders.mjs']);
const html = '<!doctype html><html lang="en"><meta charset="utf-8"><title>Voxel rendering experiments</title><body>Voxel rendering experiments</body></html>';
const server = createServer((req, res) => {
  const path = req.url ?? '/';
  if (path === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); return; }
  if (path === '/favicon.ico') { res.writeHead(204).end(); return; }
  const data = /^\/data\/([a-z0-9-]+\.(?:json|bin))$/.exec(path);
  if (!allowed.has(path) && !data) { res.writeHead(404).end(); return; }
  const file = data ? join(output, data[1]) : join(directory, path.slice(1));
  const format = path.endsWith('.mjs') ? 'text/javascript' : path.endsWith('.json') ? 'application/json' : 'application/octet-stream';
  const stream = createReadStream(file);
  stream.once('open', () => { res.writeHead(200, { 'content-type': format }); stream.pipe(res); });
  stream.once('error', () => { res.writeHead(404).end(); });
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu'] });
  const page = await browser.newPage();
  page.on('console', message => { if (message.type() === 'error' || message.type() === 'warning') console.error(message.text()); });
  await page.exposeFunction('reportExperiment', name => console.log('Measured', name));
  await page.goto('http://127.0.0.1:' + server.address().port);
  const data = await page.evaluate(async () => {
    const { run } = await import('/gpu.mjs');
    return run(window.reportExperiment);
  });
  const { images, ...results } = data;
  results.browser = browser.version();
  for (const [name, image] of Object.entries(images)) await writeFile(join(output, name + '.png'), Buffer.from(image, 'base64'));
  await writeFile(join(output, 'gpu.json'), JSON.stringify(results, null, 2));
  console.log('Completed', results.adapter, results.clock);
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
