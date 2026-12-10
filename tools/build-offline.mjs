#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const client = resolve(root, 'client');
const output = resolve(root, 'dist/offline');
const requireClient = createRequire(resolve(client, 'package.json'));
const { build } = await import(pathToFileURL(requireClient.resolve('vite')).href);

await build({ root: client, configFile: resolve(client, 'vite.config.js'), mode: 'offline' });

for (const [check, extra] of [
  ['check-no-dev-entry.mjs', ['--offline']],
  ['check-production-module-init.mjs', []],
  ['check-compiler-worker.mjs', []],
]) {
  const result = spawnSync(process.execPath, [resolve(client, 'tools', check), resolve(output, 'assets'), ...extra],
    { cwd: client, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${check} failed (exit ${result.status}).`);
}

let fileCount = 0;
let totalBytes = 0;
async function collect(directory) {
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) { await collect(path); continue; }
    if (!entry.isFile()) throw new Error(`Unexpected non-file in offline build: ${path}`);
    const { size } = await stat(path);
    fileCount += 1;
    totalBytes += size;
  }
}
await collect(output);

const html = await readFile(resolve(output, 'index.html'), 'utf8');
if (/(?:src|href)="\/(?!\/)/.test(html)) throw new Error('Offline HTML contains a root-absolute asset path.');
if (!html.includes("connect-src 'self' blob:") || html.includes('Verifying EntropyDrop account')) {
  throw new Error('Offline HTML must use the offline entry and self-contained resource policy.');
}

console.log(`\nOffline build: ${output}`);
console.log(`${fileCount} files, ${(totalBytes / 1048576).toFixed(1)} MiB total.`);
