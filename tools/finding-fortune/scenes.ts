import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Chunk } from '../../engine/src/voxel/Chunk.ts';
import { wrapChunkX, wrapChunkZ, TORUS_SPAWN_X, TORUS_SPAWN_Z, TORUS_SIZE_X, TORUS_SIZE_Z,
  bendTorusPoint } from '../../engine/src/torus/TorusWorld.ts';
import { TerrainGenerator } from '../../engine/src/worldgen/TerrainGenerator.ts';
import { getTerrainKernels } from '../../engine/src/wasm/TerrainKernels.ts';
import { skyweaveTerrainHeight, WEAVE_CONSTANTS, WEAVE_DEFAULTS } from '../../engine/src/worldgen/skyweave/SkyweaveInterchange.ts';

type Cluster = { first: number; count: number; flat: number[]; bent: number[] };
type Scene = { name: string; origin: number[]; faces: Uint8Array[]; clusters: Cluster[] };
const root = process.argv[2] ?? '.local/finding-fortune';
mkdirSync(root, { recursive: true });

function add(scene: Scene, bytes: Uint8Array) {
  if (!bytes.byteLength) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cluster = { first: scene.clusters.reduce((sum, c) => sum + c.count, 0), count: bytes.byteLength / 16,
    flat: [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity],
    bent: [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity] };
  const corner = [0, 0, 0], base = [0, 0, 0], [ox, , oz] = scene.origin;
  const bend = bendTorusPoint(0, 0, 0);
  for (let i = 0; i < bytes.byteLength; i += 16) {
    for (let j = 0; j < 3; j++) base[j] = view.getUint16(i + 2 * j, true) / 8;
    const axis = bytes[i + 10] >> 1, u = (axis + 1) % 3, v = (axis + 2) % 3;
    const w = view.getUint16(i + 6, true) / 8, h = view.getUint16(i + 8, true) / 8;
    for (let ci = 0; ci < 4; ci++) {
      corner[0] = base[0]; corner[1] = base[1]; corner[2] = base[2];
      corner[u] += (ci & 1) * w; corner[v] += (ci >> 1) * h;
      for (let j = 0; j < 3; j++) {
        cluster.flat[j] = Math.min(cluster.flat[j], corner[j]);
        cluster.flat[j + 3] = Math.max(cluster.flat[j + 3], corner[j]);
      }
      bendTorusPoint(corner[0] + ox, corner[1], corner[2] + oz, bend);
      for (const [j, value] of [bend.x, bend.y, bend.z].entries()) {
        cluster.bent[j] = Math.min(cluster.bent[j], value - .05);
        cluster.bent[j + 3] = Math.max(cluster.bent[j + 3], value + .05);
      }
    }
  }
  scene.clusters.push(cluster);
  scene.faces.push(bytes);
}

const skySeed = 42;
function makeScene(name: string, version: number, seed: number, x0: number, z0: number, width: number, level: number) {
  const start = performance.now();
  const scene: Scene = { name, origin: [x0, 0, z0], faces: [], clusters: [] };
  const landmarks: Scene[] = [4, 8].map(size => ({ name: 'sky-landmarks-' + size, origin: scene.origin, faces: [], clusters: [] }));
  const volume = getTerrainKernels()?.createVoxelSurfaceColumn();
  if (!volume) throw Error('Terrain WASM is required for the fixtures');
  const generator = new TerrainGenerator(seed, version), chunk = new Chunk(0, 0, null);
  const terrain = { ...WEAVE_DEFAULTS, seed, offsetX: 0, offsetZ: 0, sizeX: 512, sizeZ: 512, sizeY: 256, yCutoff: 256 };
  for (let x = 0; x < width; x += 64) for (let z = 0; z < width; z += 64) {
    volume.reset();
    for (let cx = 0; cx < 4; cx++) for (let cz = 0; cz < 4; cz++) {
      chunk.reuseAt(wrapChunkX((x0 + x) / 16 + cx), wrapChunkZ((z0 + z) / 16 + cz), null);
      generator.generateChunk(chunk, version !== 14);
      volume.addChunk(chunk, cx, cz);
    }
    for (let y = 0; y < 4; y++) {
      const levels = volume.meshBrick(y, x, z);
      if (!levels) continue;
      add(scene, levels[level]);
      if (version !== 14) continue;
      for (const [j, landmark] of landmarks.entries()) {
        const coarse = levels[j + 2], view = new DataView(coarse.buffer, coarse.byteOffset, coarse.byteLength);
        const selected = new Uint8Array(coarse.length);
        let count = 0;
        for (let i = 0; i < coarse.length; i += 16) {
          const px = x0 + view.getUint16(i, true) / 8, py = view.getUint16(i + 2, true) / 8, pz = z0 + view.getUint16(i + 4, true) / 8;
          const ground = Math.max(WEAVE_CONSTANTS.WATER, skyweaveTerrainHeight(px - TORUS_SPAWN_X, pz - TORUS_SPAWN_Z, terrain));
          const dir = coarse[i + 10] >> 1;
          const height = dir === 0 ? view.getUint16(i + 6, true) / 8 : dir === 2 ? view.getUint16(i + 8, true) / 8 : 0;
          if (py + height < ground + 16) continue;
          selected.set(coarse.subarray(i, i + 16), count);
          count += 16;
        }
        add(landmark, selected.subarray(0, count));
      }
    }
  }
  console.log(name, scene.clusters.length, scene.faces.reduce((sum, v) => sum + v.length / 16, 0),
    Math.round(performance.now() - start) + ' ms');
  return { scene, landmarks };
}

function makeFallback(origin: number[], width: number) {
  const scene: Scene = { name: 'sky-ground', origin, faces: [], clusters: [] };
  const start = performance.now();
  // Reproduce SkyweaveSurfaceOverview's 32 m ground and water samples. Keep the
  // lab independent of the client bootstrap and its network/presentation state.
  const config = { ...WEAVE_DEFAULTS, seed: skySeed, offsetX: 0, offsetZ: 0,
    sizeX: 512, sizeZ: 512, sizeY: 256, yCutoff: 256 };
  const zones = new Map<string, { heightsMicro: Uint16Array; colors: Uint8Array }>();
  for (let zx = 0; zx < TORUS_SIZE_X / 512; zx++) for (let zz = 0; zz < TORUS_SIZE_Z / 512; zz++) {
    const heightsMicro = new Uint16Array(256), colors = new Uint8Array(768);
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) {
      const y = Math.round(skyweaveTerrainHeight(zx * 512 + (x + .5) * 32 - TORUS_SPAWN_X,
        zz * 512 + (z + .5) * 32 - TORUS_SPAWN_Z, config));
      const at = x * 16 + z;
      heightsMicro[at] = (Math.max(WEAVE_CONSTANTS.WATER, y) + 1) * 8;
      colors.set(y < WEAVE_CONSTANTS.WATER ? [47, 143, 176] : [74, 130, 51], at * 3);
    }
    zones.set(zx + ',' + zz, { heightsMicro, colors });
  }
  const sample = (x: number, z: number) => {
    const wx = (x + origin[0] + TORUS_SIZE_X) % TORUS_SIZE_X;
    const wz = (z + origin[2] + TORUS_SIZE_Z) % TORUS_SIZE_Z;
    const zone = zones.get(Math.floor(wx / 512) + ',' + Math.floor(wz / 512))!;
    const index = Math.floor((wx % 512) / 32) * 16 + Math.floor((wz % 512) / 32);
    return { y: zone.heightsMicro[index] / 8, rgb: zone.colors.subarray(index * 3, index * 3 + 3) };
  };
  const records: number[][] = [];
  for (let z = 0; z < width; z += 32) for (let x = 0; x < width; x += 32) {
    const { y, rgb } = sample(x, z);
    records.push([x, y, z, 32, 32, 3, ...rgb]);
    for (const [dx, dz, dir] of [[-32, 0, 0], [32, 0, 1], [0, -32, 4], [0, 32, 5]]) {
      const neighbor = sample(x + dx, z + dz).y, span = y - neighbor;
      if (span <= 0) continue;
      if (dir < 2) records.push([x + Math.max(0, dx), neighbor, z, span, 32, dir, ...rgb]);
      else records.push([x, neighbor, z + Math.max(0, dz), 32, span, dir, ...rgb]);
    }
  }
  const bytes = new Uint8Array(records.length * 16), view = new DataView(bytes.buffer);
  for (const [i, [x, y, z, w, h, dir, red, green, blue]] of records.entries()) {
    for (const [j, n] of [x, y, z, w, h].entries()) view.setUint16(i * 16 + j * 2, n * 8, true);
    bytes.set([dir, 0, red, green, blue, 0], i * 16 + 10);
  }
  add(scene, bytes);
  return { scene, cpuMs: performance.now() - start, wholeWorldZones: zones.size };
}

function save(scene: Scene) {
  const bytes = Buffer.concat(scene.faces);
  writeFileSync(join(root, scene.name + '.bin'), bytes);
  const { name, origin, clusters } = scene;
  return { name, origin, clusters, count: bytes.length / 16, bytes: bytes.length, gzip: gzipSync(bytes).length };
}

const skySize = 512, skyX = TORUS_SPAWN_X - 128, skyZ = TORUS_SPAWN_Z - 128;
const { scene: sky, landmarks } = makeScene('sky-reference', 14, skySeed, skyX, skyZ, skySize, 1);
const fallback = makeFallback(sky.origin, skySize);
const { scene: copper } = makeScene('copper', 2, 20260922, 7936, 768, 512, 1);
const { scene: aether } = makeScene('aether-seam', 3, 42, 16256, 1920, 256, 1);
const result = { sky: { reference: save(sky), ground: save(fallback.scene), landmark4: save(landmarks[0]), landmark8: save(landmarks[1]),
  cpuMs: fallback.cpuMs, wholeWorldZones: fallback.wholeWorldZones },
copper: save(copper), aether: save(aether) };
writeFileSync(join(root, 'scenes.json'), JSON.stringify(result, null, 2));
