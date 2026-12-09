import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import type { arena, compare } from './cpu.ts';

type Wasm = Parameters<typeof arena>[0];
const { createNoise3D }: { createNoise3D(random: () => number): (x: number, y: number, z: number) => number } =
  createRequire(import.meta.resolve('../../engine/package.json'))('simplex-noise');
const PERIOD_X = 16384, PERIOD_Z = 2048, STEP = 4;
const RING = PERIOD_X / (2 * Math.PI), TUBE = PERIOD_Z / (2 * Math.PI);
const trigonometry = (period: number) => Array.from({ length: period }, (_, i) =>
  [Math.cos(i * 2 * Math.PI / period), Math.sin(i * 2 * Math.PI / period)]);
const xs = trigonometry(PERIOD_X), zs = trigonometry(PERIOD_Z);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

// An anchor is traversable if a 2x2x2 volume at that position is all air.
function clearance(data: Uint8Array, width: number, height: number, depth: number) {
  const out = new Uint8Array((width - 1) * (height - 1) * (depth - 1));
  const layer = width * height;
  let i = 0;
  for (let z = 0; z < depth - 1; z++) for (let y = 0; y < height - 1; y++) for (let x = 0; x < width - 1; x++) {
    const a = (z * height + y) * width + x, b = a + layer;
    out[i++] = data[a] & data[a + 1] & data[a + width] & data[a + width + 1]
      & data[b] & data[b + 1] & data[b + width] & data[b + width + 1];
  }
  return out;
}

function connectivity(data: Uint8Array, width: number, height: number, depth: number) {
  const visited = new Uint8Array(data.length), pending = new Int32Array(data.length);
  const plane = width * height;
  let count = 0, largest = 0, components = 0, crossX = 0, crossZ = 0;
  for (let i = 0; i < data.length; i++) {
    if (!data[i] || visited[i]) continue;
    components++;
    pending[0] = i; visited[i] = 1;
    let end = 1, sides = 0;
    for (let read = 0; read < end; read++) {
      const at = pending[read], x = at % width, y = Math.floor(at / width) % height, z = Math.floor(at / plane);
      if (x === 0) sides |= 1;
      if (x === width - 1) sides |= 2;
      if (z === 0) sides |= 4;
      if (z === depth - 1) sides |= 8;
      const take = (next: number) => {
        if (data[next] && !visited[next]) { visited[next] = 1; pending[end++] = next; }
      };
      if (x > 0) take(at - 1);
      if (x + 1 < width) take(at + 1);
      if (y > 0) take(at - width);
      if (y + 1 < height) take(at + width);
      if (z > 0) take(at - plane);
      if (z + 1 < depth) take(at + plane);
    }
    if ((sides & 3) === 3) crossX++;
    if ((sides & 12) === 12) crossZ++;
    count += end;
    largest = Math.max(largest, end);
  }
  return { airFraction: count / data.length, components, largestComponentFraction: count ? largest / count : 0, crossX, crossZ };
}

function fixture(wasm: Wasm, allocate: typeof arena, measure: typeof compare, seed: number) {
  let state = seed;
  const noise = createNoise3D(() => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  });
  const alloc = allocate(wasm), scratch = alloc((96 + 4) ** 2 * 64), out = alloc(96 ** 2 * 64);
  const [ox, oy, oz] = [16343, 29, 2007];
  const width = 96, height = 64, depth = 96;
  const grid = new Float64Array(26 * 18 * 26), values = new Uint8Array(width * height * depth);
  const sample = (x: number, y: number, z: number) => {
    const [xc, xsine] = xs[x & (PERIOD_X - 1)];
    const [zc, zsine] = zs[z & (PERIOD_Z - 1)];
    const ring = RING + (TUBE + y) * zc;
    return noise(ring * xc / 11, (TUBE + y) * zsine / 11, ring * xsine / 11);
  };
  function simplex(x0: number, y0: number, z0: number, w: number, h: number, d: number, interpolated: boolean) {
    const baseX = Math.floor(x0 / STEP), baseY = Math.floor(y0 / STEP), baseZ = Math.floor(z0 / STEP);
    const nx = Math.floor((x0 + w - 1) / STEP) - baseX + 2;
    const ny = Math.floor((y0 + h - 1) / STEP) - baseY + 2;
    const nz = Math.floor((z0 + d - 1) / STEP) - baseZ + 2;
    if (interpolated) for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
      grid[(z * ny + y) * nx + x] = sample((baseX + x) * STEP, (baseY + y) * STEP, (baseZ + z) * STEP);
    }
    let i = 0;
    for (let z = z0; z < z0 + d; z++) for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
      if (!interpolated) { values[i++] = +(sample(x, y, z) > 0); continue; }
      const tx = x / STEP, ty = y / STEP, tz = z / STEP;
      const gx = Math.floor(tx), gy = Math.floor(ty), gz = Math.floor(tz);
      const at = ((gz - baseZ) * ny + gy - baseY) * nx + gx - baseX;
      const blend = (p: number) => lerp(lerp(grid[p], grid[p + 1], tx - gx),
        lerp(grid[p + nx], grid[p + nx + 1], tx - gx), ty - gy);
      values[i++] = +(lerp(blend(at), blend(at + nx * ny), tz - gz) > 0);
    }
    return values.subarray(0, i);
  }
  function ca(x: number, y: number, z: number, w: number, h: number, d: number) {
    wasm.caveCA(x, y, z, w, h, d, seed, scratch, out);
    return new Uint8Array(wasm.memory.buffer, out, w * h * d);
  }
  const dense = () => simplex(ox, oy, oz, width, height, depth, false);
  const interpolated = () => simplex(ox, oy, oz, width, height, depth, true);
  const binary = () => ca(ox, oy, oz, width, height, depth);
  const volumes = { dense: dense().slice(), interpolated: interpolated().slice(), ca: binary().slice() };
  for (const [name, full] of Object.entries(volumes)) {
    const generate = name === 'ca' ? ca : (x: number, y: number, z: number, w: number, h: number, d: number) =>
      simplex(x, y, z, w, h, d, name === 'interpolated');
    // Both torus seams and a vertical 64-bit word boundary cross this overlap.
    const cut = generate(ox + 19, oy + 14, oz + 13, 37, 43, 42);
    for (let z = 0; z < 42; z++) for (let y = 0; y < 43; y++) for (let x = 0; x < 37; x++) {
      assert.equal(cut[(z * 43 + y) * 37 + x], full[((z + 13) * height + y + 14) * width + x + 19], name);
    }
    assert.deepEqual(generate(ox + PERIOD_X, oy, oz + PERIOD_Z, width, height, depth), full, name);
  }
  const denseVsInterpolated = measure(dense, interpolated, 20, 5);
  const interpolatedVsCA = measure(interpolated, binary, 30, 6);
  const metrics = Object.fromEntries(Object.entries(volumes).map(([name, volume]) => [name, {
    air: connectivity(volume, width, height, depth),
    clearance2m: connectivity(clearance(volume, width, height, depth), width - 1, height - 1, depth - 1),
  }]));
  return { volumes, metrics, denseVsInterpolated, interpolatedVsCA, width, height, depth, seed, origin: [ox, oy, oz] };
}

function checkCAOracle(wasm: Wasm, allocate: typeof arena) {
  const u64 = (x: bigint) => BigInt.asUintN(64, x), seed = 1847;
  function initial(x: number, y: number, z: number) {
    let u = u64(BigInt(x & 16383) * 0xd6e8feb86659fd93n ^ BigInt(z & 2047) * 0xa0761d6478bd642fn
      ^ BigInt(y >> 6) * 0xe7037ed1a0b428dbn ^ BigInt(seed));
    u = u64((u ^ (u >> 30n)) * 0xbf58476d1ce4e5b9n);
    u = u64((u ^ (u >> 27n)) * 0x94d049bb133111ebn);
    return Number(((u ^ (u >> 31n)) >> BigInt(y & 63)) & 1n);
  }
  function scalar(x: number, y: number, z: number, round: number): number {
    if (round === 0) return initial(x, y, z);
    const depth = round - 1;
    return +(scalar(x, y, z, depth) + scalar(x - 1, y, z, depth) + scalar(x + 1, y, z, depth)
      + scalar(x, y - 1, z, depth) + scalar(x, y + 1, z, depth)
      + scalar(x, y, z - 1, depth) + scalar(x, y, z + 1, depth) >= 4);
  }
  const alloc = allocate(wasm), s = alloc(16 * 16 * 64), r = alloc(12 * 12 * 32);
  wasm.caveCA(16380, 56, 2045, 12, 32, 12, seed, s, r);
  const result = new Uint8Array(wasm.memory.buffer, r, 12 * 12 * 32);
  for (let z = 0; z < 12; z++) for (let y = 0; y < 32; y++) for (let x = 0; x < 12; x++) {
    assert.equal(result[(z * 32 + y) * 12 + x], scalar(x + 16380, y + 56, z + 2045, 2));
  }
  return result.length;
}

export function testCaves(wasm: Wasm, allocate: typeof arena, measure: typeof compare, output: string) {
  const oracleCells = checkCAOracle(wasm, allocate);
  const seeds = [42, 1847, 20260922].map(seed => {
    const { volumes, ...record } = fixture(wasm, allocate, measure, seed);
    if (seed === 42) for (const [key, volume] of Object.entries(volumes)) writeFileSync(join(output, 'cave-' + key + '.bin'), volume);
    return record;
  });
  return { oracleCells, seeds };
}
