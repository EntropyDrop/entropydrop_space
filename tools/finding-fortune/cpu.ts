import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import asc from 'assemblyscript/asc';
import { Chunk } from '../../engine/src/voxel/Chunk.ts';
import { LowPolyMesher } from '../../engine/src/mesher/LowPolyMesher.ts';
import { TerrainGenerator } from '../../engine/src/worldgen/TerrainGenerator.ts';
import { aetherPlanBounds, aetherBridgeShore, generateAetherArchipelagoChunk, planAetherWorld,
  type AetherConfig } from '../../engine/src/worldgen/aether/AetherArchipelagoGenerator.ts';
import { testCaves } from './caves.ts';

const output = process.argv[2] ?? '.local/finding-fortune';
mkdirSync(output, { recursive: true });
interface Wasm {
  memory: WebAssembly.Memory;
  standardFaces(...args: number[]): number;
  maskFaces(...args: number[]): number;
  standardMesh(...args: number[]): void;
  paintBoxes(...args: number[]): void;
  fillBoxRows(...args: number[]): void;
  caveCA(...args: number[]): void;
}
export function stats(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  return { p50: sorted[Math.ceil(sorted.length * .5) - 1], p95: sorted[Math.ceil(sorted.length * .95) - 1], samples };
}
export function compare(reference: () => unknown, candidate: () => unknown, rounds = 24, warmup = 4) {
  const samples: [number[], number[]] = [[], []], variants = [reference, candidate];
  for (let round = -warmup; round < rounds; round++) for (const variant of round % 2 ? [1, 0] : [0, 1]) {
    const start = performance.now();
    variants[variant]();
    if (round >= 0) samples[variant].push(performance.now() - start);
  }
  return { reference: stats(samples[0]), candidate: stats(samples[1]) };
}
export function arena(wasm: Wasm) {
  let next = 65536;
  return (bytes: number) => {
    const start = next;
    next += Math.ceil(bytes / 8) * 8;
    assert.ok(next <= wasm.memory.buffer.byteLength);
    return start;
  };
}

function regionPlanner() {
  const tiles = new Map<string, { island: ReturnType<typeof planAetherWorld>[number]; x: number; z: number }[]>();
  let misses = 0;
  function plan(config: AetherConfig, margin: number) {
    const axis = 128;
    const tileX = Math.floor((config.offsetX - config.sizeX / 2) / axis);
    const tileZ = Math.floor((config.offsetZ - config.sizeZ / 2) / axis);
    const key = [config.seed, config.aetherScale, config.aetherDensity, config.aetherCastles, margin,
      config.sizeX, config.sizeZ, tileX, tileZ].join(':');
    let tile = tiles.get(key);
    if (!tile) {
      misses++;
      tile = planAetherWorld({ ...config, offsetX: tileX * axis + axis / 2, offsetZ: tileZ * axis + axis / 2,
        sizeX: axis + config.sizeX, sizeZ: axis + config.sizeZ }, margin).map(island => {
        const [, x, z] = island.id.split(':');
        return { island, x: Number(x), z: Number(z) };
      });
      if (tiles.size >= 32) tiles.delete(tiles.keys().next().value!);
      tiles.set(key, tile);
    }
    const major = aetherPlanBounds(config, margin, true), minor = aetherPlanBounds(config, margin, false);
    const result = [];
    for (const { island, x, z } of tile) {
      const b = island.major ? major : minor;
      if (x >= b.x0 && x <= b.x1 && z >= b.z0 && z <= b.z1) result.push(island);
    }
    return result;
  }
  return { plan, get misses() { return misses; } };
}

function testAether() {
  const layouts = [
    { name: 'spawn sweep', x: 509, z: 61, seed: 42 },
    { name: 'double wrap seam', x: 1020, z: 124, seed: 42 },
    { name: 'second seed crossing tiles', x: 501, z: 59, seed: 1847 },
  ];
  return layouts.map(({ name, x, z, seed }) => {
    const cells = Array.from({ length: 64 }, (_, i) => [(x + i % 8) % 1024, (z + (i >> 3)) % 128]);
    const chunk = new Chunk(0, 0, null);
    const mesher = new LowPolyMesher();
    function run(cached: boolean, digest = false, mesh = false) {
      const planner = regionPlanner(), hash = digest ? createHash('sha256') : null;
      const endpoints = new Map<string, ReturnType<typeof aetherBridgeShore>>();
      let islandMs = 0, endpointMs = 0, endpointCalls = 0;
      const selectPlan = (config: AetherConfig, margin: number) => {
        const start = performance.now();
        const result = cached ? planner.plan(config, margin) : planAetherWorld(config, margin);
        islandMs += performance.now() - start;
        return result;
      };
      const selectShore: typeof aetherBridgeShore = (a, b, seed) => {
        const start = performance.now();
        endpointCalls++;
        let point: ReturnType<typeof aetherBridgeShore>;
        if (cached) {
          // One sweep uses one immutable generator configuration.
          const key = a.id + '/' + b.id;
          const prior = endpoints.get(key);
          if (prior) point = prior;
          else {
            point = aetherBridgeShore(a, b, seed);
            endpoints.set(key, point);
          }
        } else point = aetherBridgeShore(a, b, seed);
        endpointMs += performance.now() - start;
        return point;
      };
      for (const [cx, cz] of cells) {
        chunk.reuseAt(cx, cz, null);
        chunk.resetForTerrainGeneration();
        generateAetherArchipelagoChunk(chunk, seed, true, { islands: selectPlan, shore: selectShore });
        if (hash) for (const v of [chunk.blocks, chunk.colors, chunk.materials, chunk.terrainDetails]) {
          hash.update(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
        }
        if (mesh) {
          const result = mesher.buildChunkMeshData(chunk);
          if (hash) for (const v of [result.positions, result.normals, result.colors, result.indices]) {
            if (v) hash.update(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
          }
        }
      }
      return { islandMs, endpointMs, endpointCalls, endpointPlans: cached ? endpoints.size : endpointCalls,
        tilePlans: planner.misses, hash: hash?.digest('hex') };
    }
    const a = run(false, true, true), b = run(true, true, true);
    assert.equal(a.hash, b.hash, name);
    const planning = { reference: [] as ReturnType<typeof run>[], candidate: [] as ReturnType<typeof run>[] };
    const result = compare(() => planning.reference.push(run(false)), () => planning.candidate.push(run(true)), 12, 3);
    const stage = (key: 'islandMs' | 'endpointMs') => ({
      reference: stats(planning.reference.slice(3).map(r => r[key])),
      candidate: stats(planning.candidate.slice(3).map(r => r[key])),
    });
    return { name, seed, chunks: cells.length, hash: a.hash, tilePlans: b.tilePlans, endpointCalls: a.endpointCalls,
      endpointPlans: b.endpointPlans, generation: result, generationAndMesh: compare(() => run(false, false, true),
        () => run(true, false, true), 12, 3), islands: stage('islandMs'), endpoints: stage('endpointMs') };
  });
}

async function loadKernels() {
  let binary: Uint8Array<ArrayBuffer> | undefined;
  const { error, stderr } = await asc.main([
    'tools/finding-fortune/kernels.as.ts', '--outFile', 'finding-fortune.wasm', '--optimizeLevel', '3',
    '--runtime', 'stub', '--initialMemory', '1', '--maximumMemory', '1024', '--noAssert',
  ], { writeFile: (_path, contents) => {
    if (contents instanceof Uint8Array) binary = new Uint8Array(contents);
  } });
  if (error || !binary) throw Error(stderr.toString());
  const { instance } = await WebAssembly.instantiate(binary);
  const wasm = instance.exports as unknown as Wasm;
  wasm.memory.grow(720);
  return wasm;
}

function testFaces(wasm: Wasm) {
  const alloc = arena(wasm), volume = 65536, maxFaces = 6 * volume, mem = wasm.memory.buffer;
  const blocks = alloc(volume), colors = alloc(volume * 4), materials = alloc(volume), halo = alloc(4 * 256 * 16 * 2);
  const faces = alloc(maxFaces * 32), table = alloc(32768 * 16), counts = alloc(12);
  const rows = alloc(256 * 16 * 4), masks = alloc(24), linear = alloc(256 * 8);
  const positions = alloc(maxFaces * 24), normals = alloc(maxFaces * 12);
  const rgba = alloc(maxFaces * 16), indices = alloc(maxFaces * 24);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    new Float64Array(mem, linear, 256)[i] = c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
  }
  const layouts = [
    { name: 'Nature', seed: 42, version: 1, coords: [[512, 64], [330, 65], [333, 66]] },
    { name: 'Copper', seed: 20260922, version: 2, coords: [[512, 64], [513, 65], [516, 63]] },
    { name: 'Aether', seed: 42, version: 3, coords: [[512, 64], [513, 63], [514, 64]] },
    { name: 'Skyweave', seed: 42, version: 14, coords: [[512, 64], [516, 65], [519, 60]] },
    { name: 'transparent edit and halo', seed: 42, version: 2, coords: [[512, 64]] },
  ];
  return layouts.map(({ name, seed, version, coords }, world) => {
    const generator = new TerrainGenerator(seed, version);
    const fixtures = coords.map(([cx, cz]) => {
      const chunk = new Chunk(cx, cz, null);
      generator.generateChunk(chunk);
      const neighbors = [[cx, cz - 1], [cx, cz + 1], [cx - 1, cz], [cx + 1, cz]].map(([x, z]) => {
        const c = new Chunk(x, z, null);
        generator.generateChunk(c);
        return c;
      });
      if (world === 4) {
        for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
          const i = Chunk.getIndex(x, 140 + x % 3, z);
          chunk.blocks[i] = 1; chunk.materials[i] = x % 3 === 0 ? 2 : z % 2 ? 151 : 0; chunk.colors[i] = 0x3399dd;
        }
        chunk.setGeneratedOccupiedYRange(0, 142);
        for (const c of neighbors) { c.blocks.fill(1, 140 * 256, 143 * 256); c.materials.fill(70, 140 * 256, 143 * 256); }
      }
      const occupied = chunk.getOccupiedYRange();
      if (!occupied) return null;
      const height = occupied.max - occupied.min + 1;
      const edges = new Uint16Array(4 * height * 16);
      for (let side = 0; side < 4; side++) for (let y = occupied.min; y <= occupied.max; y++) for (let i = 0; i < 16; i++) {
        const idx = side < 2 ? Chunk.getIndex(i, y, side === 0 ? 15 : 0) : Chunk.getIndex(side === 2 ? 15 : 0, y, i);
        const n = neighbors[side], material = n.materials[idx];
        edges[(side * height + y - occupied.min) * 16 + i] = side === 1 ? 256
          : n.blocks[idx] | (material >= 2 && material <= 101 ? 512 : 0);
      }
      return { chunk, edges, ...occupied };
    }).filter(fixture => fixture !== null);
    assert.ok(fixtures.length > 0, name);
    function run(candidate: boolean, hashOutput = false, emit = true) {
      let total = 0;
      const hash = hashOutput ? createHash('sha256') : null;
      for (const { chunk, edges, min, max } of fixtures) {
        new Uint8Array(mem, blocks, volume).set(chunk.blocks);
        new Uint32Array(mem, colors, volume).set(chunk.colors);
        new Uint8Array(mem, materials, volume).set(chunk.materials);
        new Uint16Array(mem, halo, edges.length).set(edges);
        const args = [blocks, colors, materials, halo, min, max, faces, table, counts];
        const count = candidate ? wasm.maskFaces(...args, rows, masks) : wasm.standardFaces(...args);
        total += count;
        if (!emit) continue;
        wasm.standardMesh(faces, count, count * 4, positions, normals, rgba, indices, linear);
        for (const [at, length] of [[counts, 12], [positions, count * 24], [normals, count * 12],
          [rgba, count * 16], [indices, count * 6 * (count * 4 <= 65535 ? 2 : 4)]]) {
          const bytes = new Uint8Array(mem, at, length).slice();
          hash?.update(bytes);
        }
        if (hash) hash.update(new Uint8Array(mem, faces, count * 32));
      }
      return { faces: total, hash: hash?.digest('hex') };
    }
    const a = run(false, true), b = run(true, true);
    assert.deepEqual(a, b, name);
    return { name, chunks: fixtures.length, ...a, fullMesh: compare(() => run(false), () => run(true), 64, 12),
      scanAndInputCopy: compare(() => run(false, false, false), () => run(true, false, false), 64, 12) };
  });
}

function testFills(wasm: Wasm) {
  const alloc = arena(wasm), blocks = alloc(65536), colors = alloc(65536 * 4), mem = wasm.memory.buffer;
  return [2, 8, 16].map(width => {
    const count = 120, ops = alloc(count * 28), commands = new Int32Array(mem, ops, count * 7);
    for (let i = 0; i < count; i++) {
      const x = i * 13 % (17 - width), y = i * 7 % 232, z = i * 5 % 12;
      commands.set([x, y, z, x + width, y + 24, z + 5, i % 7 === 0 ? 0 : 0x99aa11 ^ (i * 599)], i * 7);
    }
    function paint(candidate: boolean, hash = false) {
      new Uint8Array(mem, blocks, 65536 * 5).fill(0);
      if (candidate) wasm.fillBoxRows(ops, count, blocks, colors);
      else wasm.paintBoxes(ops, count, blocks, colors);
      if (hash) return createHash('sha256').update(new Uint8Array(mem, blocks, 65536 * 5)).digest('hex');
    }
    const hash = paint(false, true);
    assert.equal(hash, paint(true, true));
    return { rowWidth: width, commands: count, hash, ...compare(() => paint(false), () => paint(true), 100, 20) };
  });
}

const kernels = await loadKernels();
const standardMesh = testFaces(kernels);
console.log('Standard meshes verified');
const fills = testFills(kernels);
const aether = testAether();
console.log('Aether chunk hashes verified');
const caves = testCaves(kernels, arena, compare, output);
writeFileSync(join(output, 'cpu.json'), JSON.stringify({ standardMesh, fills, aether, caves }, null, 2));
console.log('Cave scalar oracle, overlap and periodic coordinates verified');
