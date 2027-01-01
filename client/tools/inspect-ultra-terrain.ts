/**
 * Deterministic WebGPU terrain work counts. No frame timings or GPU required.
 * npm run inspect:ultra -- [--1m] [--ring] [--tier medium] [--mobile] [--record DIR | --replay DIR]
 * Default: one generated district repeated at all positions per generator.
 * --ring: 128 distinct districts with actual client source selection.
 * Add --world copper-metropolis or --world nature to change the default Aether ring.
 */
import assert from 'node:assert/strict';
import { createHash, type Hash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { deserialize, serialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import * as THREE from 'three/webgpu';
import { DistantVoxelLayer, voxelFaceBudget } from '@entropydrop/space-engine/render/DistantVoxelLayer.ts';
import { TerrainHandoff } from '@entropydrop/space-engine/render/TerrainHandoff.ts';
import { summarizeVoxelZone } from '@entropydrop/space-engine/render/VoxelBrickBounds.ts';
import { VoxelLodPlanner, voxelTileBytes, type VoxelLodView } from '@entropydrop/space-engine/render/VoxelLodPlanner.ts';
import { applyCameraBend, setTorusViewCorrection } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { TerrainGenerator, TERRAIN_GENERATOR_ATOMIC, TERRAIN_GENERATOR_ATOMIC_TRANSIT } from '@entropydrop/space-engine/worldgen/TerrainGenerator.ts';
import { generateVoxelSurfaceZone } from '@entropydrop/space-engine/worldgen/VoxelSurfaceGenerator.ts';
import { getTerrainKernels } from '@entropydrop/space-engine/wasm/TerrainKernels.ts';
import { DistantSurfaceLayer, type SurfaceZoneDemand } from '@entropydrop/space-engine/render/DistantSurfaceLayer.ts';
import type { VoxelSurfaceMip } from '@entropydrop/space-engine/voxel/SurfaceZoneSnapshot.ts';
import { selectSurfaceLevels } from '../src/bootstrap/SurfaceRefinement.ts';
import { isCinematicQuality } from '../src/engine/render/LightingQuality.ts';
import { lightingQualityForTier, terrainRadiusForTier, terrainSettingsForTier } from '../src/engine/render/PerformanceBenchmark.ts';

const { values: options } = parseArgs({ options: {
  '1m': { type: 'boolean' }, ring: { type: 'boolean' }, record: { type: 'string' }, replay: { type: 'string' },
  world: { type: 'string' }, tier: { type: 'string', default: 'ultra' }, mobile: { type: 'boolean' },
} });
const ringWorlds = new Map([['aether-archipelago', 3], ['copper-metropolis', 2], ['nature', 1]]);
if (options.world !== undefined) assert.ok(options.ring && ringWorlds.has(options.world),
  'Use --ring with --world aether-archipelago, copper-metropolis or nature');
assert.ok(!options.record || !options.replay, 'Choose either --record or --replay');
if (options.record) assert.ok(mkdirSync(options.record, { recursive: true }), 'Record into a new directory');
const minimum = options['1m'] ? 1 : 2;
const tier = options.tier;
assert.ok(tier === 'ultra' || tier === 'high' || tier === 'medium' || tier === 'low', 'Unknown terrain tier');
const deviceClass = options.mobile ? 'mobile' : 'desktop';
const settings = terrainSettingsForTier(tier, { deviceClass, deviceMemoryGiB: null });
const { subdivisionSizePx2: area, dataBudgetMiB: sourceMiB, geometryBudgetMiB: geometryMiB } = settings;
const radius = terrainRadiusForTier(tier, deviceClass);
const lightingQuality = lightingQualityForTier(tier, deviceClass);
const farDetail = isCinematicQuality(lightingQuality);
type Pose = [x: number, y: number, z: number, pitch: number, yaw: number];
type Level = { sample_size: number; byte_length: number; brickBounds?: Uint16Array };
type District = { mips: VoxelSurfaceMip[]; available: Level[] };
type Request = { key: string; available: Level[]; demand: SurfaceZoneDemand };

function cameraFor(pose: Pose) {
  const camera = new THREE.PerspectiveCamera(75, 16 / 9, .1, 10000);
  camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  const frustum = new THREE.Frustum(), matrix = new THREE.Matrix4();
  const aim = (yaw: number, dx: number) => {
    camera.position.set(pose[0] + dx, pose[1], pose[2]);
    camera.rotation.set(pose[3], pose[4] + yaw, 0, 'YXZ');
    setTorusViewCorrection(camera.position);
    applyCameraBend(camera);
    frustum.setFromProjectionMatrix(matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), camera.coordinateSystem);
  };
  aim(0, 0);
  return { camera, aim, frustum };
}

// Freeze only generator output. Bounds, source choice, LOD, face packing and
// visibility always run from the current checkout. Replay never fills gaps.
function fixture(generator: TerrainGenerator, x: number, z: number) {
  const name = [generator.version, generator.seed, x, z, minimum].join('-') + '.deflate';
  if (options.replay) {
    const bytes = inflateRawSync(readFileSync(join(options.replay, name)));
    const data = deserialize(bytes) as { name: string; volume: ReturnType<typeof generateVoxelSurfaceZone> };
    assert.equal(data.name, name);
    // Deserialized views can share one backing store. Let the ring release
    // fine levels and the height lattice after source demand is known.
    for (const level of data.volume.levels) level.faces = new Uint8Array(level.faces);
    return data.volume;
  }
  const volume = generateVoxelSurfaceZone(generator, x, z, undefined, minimum);
  if (options.record) writeFileSync(join(options.record, name),
    deflateRawSync(serialize({ name, volume }), { level: 1 }), { flag: 'wx' });
  return volume;
}

function district(generator: TerrainGenerator, zoneX: number, zoneZ: number, input: Hash) {
  const { levels, records } = fixture(generator, zoneX, zoneZ);
  const mips = levels.filter(m => m.cellSize >= minimum);
  // Fingerprint the terrain before camera selection. Independent runs can
  // then distinguish changes in generated input from changes in rendering.
  input.update(JSON.stringify([generator.version, generator.seed, zoneX, zoneZ, minimum]));
  input.update(records);
  for (const mip of mips) input.update(`${mip.cellSize}/${mip.faces.length}:`).update(mip.faces);
  const available: Level[] = [];
  const kernels = getTerrainKernels();
  assert.ok(kernels, 'Surface record reduction needs the terrain WASM kernels');
  let grid: Uint8Array = records;
  for (let size = 1; size <= 64; size *= 2) {
    if (size > 1) grid = kernels.reduceSurfaceRecords(grid, 1024 / size);
    if (size < minimum) continue;
    const view = new DataView(grid.buffer, grid.byteOffset, grid.byteLength);
    const heightsMicro = new Uint16Array(grid.length / 8), minHeightsMicro = new Uint16Array(heightsMicro.length);
    for (let i = 0; i < heightsMicro.length; i++) {
      heightsMicro[i] = view.getUint16(i * 8, true);
      minHeightsMicro[i] = view.getUint16(i * 8 + 2, true);
    }
    const lattice = { heightsMicro, minHeightsMicro, sampleSize: size, terrainGeneratorVersion: generator.version };
    // EDSZ header, zero authored chunks, VXL7 header, grid and mip ladder.
    const bytes = 44 + grid.byteLength + mips.reduce((n, m) => n + (m.cellSize >= size ? 8 + m.faces.length : 0), 0);
    available.unshift({ sample_size: size, byte_length: bytes, brickBounds: summarizeVoxelZone(lattice).bounds });
    if (size === 64) return { mips, available, overview: { ...lattice, zoneX, zoneZ, colors: new Uint8Array(64 * 3),
      zoneSizeChunks: 32, samplesPerChunkAxis: .25, seed: generator.seed, sourceTerrainRevision: 1, voxelMips: mips.slice(-1) } };
  }
  throw Error('Missing 64 m overview');
}

function inspect(generator: TerrainGenerator, pose: Pose, districts: District[], selection?: Map<string, Level>) {
  const { seed, version } = generator;
  const { camera, aim, frustum } = cameraFor(pose);
  const view: VoxelLodView = { camera: camera.position.toArray(), focal: 360 * camera.projectionMatrix.elements[5],
    area, faceBudget: voxelFaceBudget(geometryMiB), distance: settings.renderDistanceChunks * 16, projection: 'torus',
    hasView: true, farDetail, screenError: settings.adaptiveLod };
  const handoff = new TerrainHandoff();
  for (let x = -radius; x <= radius; x++) for (let z = -radius; z <= radius; z++) {
    if (x*x + z*z <= radius * radius) handoff.setReady(Math.floor(pose[0] / 16) + x, Math.floor(pose[2] / 16) + z, true, false);
  }
  // Feed the real worker planner's deltas directly into the renderer. This
  // deliberately bypasses wall-clock packet slicing, fades and network I/O.
  const planner = new VoxelLodPlanner();
  const layer = new DistantVoxelLayer(handoff.texture, {
    workerFactory: () => ({ onmessage: null, onerror: null, terminate() {}, postMessage() {} }),
  });
  layer.setTextureBatching(settings.textureProxyBatching);
  layer.setMergedBuffersEnabled(true);
  const arena = layer['arena']!;
  try {
    for (let x = 0; x < 32; x++) for (let z = 0; z < 4; z++) {
      const key = `${x},${z}`;
      const { mips: levels, available } = districts[x * 4 + z];
      const { sample_size: size, brickBounds } = selection?.get(key) ?? available.at(-1)!;
      const mips = size === minimum ? levels : levels.filter(l => l.cellSize >= size);
      layer.install({ zoneX: x, zoneZ: z, seed, terrainGeneratorVersion: version, sourceTerrainRevision: 1,
        zoneSizeChunks: 32, samplesPerChunkAxis: 16 / size, sampleSize: size,
        heightsMicro: new Uint16Array(), colors: new Uint8Array(), voxelMips: mips }, brickBounds);
      for (const _ of planner.install({ key, x, z, token: layer['zones'].get(key)!.token, mips, brickBounds })) { /* drain */ }
    }
    const build = planner.build(view, true);
    let step = build.next();
    while (!step.done) {
      if (step.value) assert.ok(layer['publish'](step.value));
      step = build.next();
    }
    const bricks = [0, 0, 0, 0, 0, 0, 0];
    const sources = new Set<object>();
    let unmergedFaces = 0, facePlanBytes = 0;
    for (const zone of planner['zones'].values()) {
      for (const brick of zone.bricks.values()) {
        const range = zone.mips.get(brick.size)!.ranges[brick.id];
        if (!range) continue;
        bricks[Math.log2(brick.size)]++;
        unmergedFaces += (range.end - range.start) / 16;
      }
      // The repeated fixture shares plans across districts. Count their
      // typed array payload once, including levels visited by budget probes.
      if (sources.has(zone.mips)) continue;
      sources.add(zone.mips);
      for (const mip of zone.mips.values()) for (const range of mip.ranges) {
        if (range) facePlanBytes += (range.runs?.spans.byteLength ?? 0) + (range.colors?.byteLength ?? 0);
      }
    }
    const tick = (initial = false) => {
      if (arena.setView(camera.position, frustum, handoff.texture, true) || initial) {
        if (initial) arena.restoreSources();
        arena.sync(Infinity, Infinity, !initial, !initial, 8, !initial);
      } else arena.idle();
      for (const page of arena.pages) {
        page.map.clearUpdateRanges(); page.data.clearUpdateRanges();
      }
    };
    for (let i = 0; i < 12; i++) tick(!i);
    assert.equal(arena.stats.residentFaces, step.value.faces);
    const still = arena.stats.drawnFaces, arenaBytes = arena.stats.bytes;
    // Freeze the initial mesh and mask during the visibility traces.
    const sweep = (speed: number) => {
      let faces = 0, upload = 0;
      for (let i = 1; i <= 96; i++) {
        aim(.9 * Math.sin(2 * Math.PI * i / 96), speed * i);
        tick();
        faces += arena.stats.drawnFaces;
        upload += arena.stats.mapUploadBytes;
      }
      return { drawnFacesPerFrame: Math.round(faces / 96), mapBytesPerFrame: Math.round(upload / 96) };
    };
    const turn = sweep(0), motion = sweep(.6);
    // Measure worker churn separately on a 192 m walk.
    let repacked = 0, transferBytes = 0;
    for (let dx = 16; dx <= 192; dx += 16) {
      aim(0, dx);
      view.camera = camera.position.toArray();
      for (const delta of planner.build(view, true)) if (delta) {
        repacked += delta.count;
        transferBytes += voxelTileBytes(delta);
      }
    }
    return { version, minimum, tier, deviceClass, lightingQuality, farDetail, radius, area,
      sourceBudgetMiB: sourceMiB, geometryBudgetMiB: geometryMiB,
      bricks, unmergedFaces, facePlanBytes, arenaBytes,
      resident: step.value.faces, still, turn, motion, repacked, transferBytes };
  } finally {
    layer.dispose(); handoff.texture.dispose(); setTorusViewCorrection(null);
  }
}

function inspectRing() {
  const version = ringWorlds.get(options.world ?? 'aether-archipelago')!;
  const generator = new TerrainGenerator(version === 2 ? 20260922 : 42, version);
  const input = createHash('sha256');
  const start: Pose = version === 2 ? [8200, 129.62, 1032, -.45, Math.PI / 2]
    : version === 1 ? [5377.6, 19.62, 821.3, .2, Math.PI / 2] : [8192.5, 181.62, 1024.5, .2, Math.PI / 2];
  const poses: Pose[] = [start, [16380, 248, 2044, -.3, 1.9], [7369, 196, 788, .08, 2.9]];
  const eyes = poses.map(pose => {
    const surface = new DistantSurfaceLayer();
    surface.setSettings(settings);
    // This pass only measures source demand. In Node, install would also
    // synchronously remesh every overview received so far on each insertion.
    surface.voxels.install = () => {};
    surface.updateView(cameraFor(pose).camera, 720, farDetail);
    return { pose, surface, requests: [] as Request[] };
  });
  const districts: District[] = [];
  for (let x = 0; x < 32; x++) for (let z = 0; z < 4; z++) {
    const { overview, mips, available } = district(generator, x, z, input);
    let finest = 64;
    for (const { surface, requests } of eyes) {
      surface.installZone(overview);
      const demand = surface.getZoneDemand(x, z);
      requests.push({ key: `${x},${z}`, available, demand });
      finest = Math.min(finest, demand.sampleSize);
    }
    // Release fine buffers that none of the cameras can request.
    districts.push({ mips: mips.filter(m => m.cellSize >= finest), available });
  }
  const inputHash = input.digest('hex');
  // Every district retains its overview. The streaming budget pays only
  // the additional bytes to replace that level with a finer snapshot.
  const overviewBytes = districts.reduce((n, district) => n + district.available[0].byte_length, 0);
  for (const { pose, surface, requests } of eyes) {
    surface.voxels.dispose();
    const selection = selectSurfaceLevels(requests, sourceMiB * 1024 ** 2, generator.version);
    const sourceBytes = [...selection.values()].reduce((n, level) => n + level.byte_length, 0);
    const refinementBytes = sourceBytes - overviewBytes;
    assert.ok(refinementBytes >= 0 && refinementBytes <= sourceMiB * 1024 ** 2);
    console.log(JSON.stringify({ pose, inputHash, sourceBytes, overviewBytes, refinementBytes,
      ...inspect(generator, pose, districts, selection) }));
  }
}

if (options.ring) inspectRing();
else for (const version of [3, 2, 1, 18, TERRAIN_GENERATOR_ATOMIC, TERRAIN_GENERATOR_ATOMIC_TRANSIT]) {
  const generator = new TerrainGenerator(version === 2 ? 20260922 : 42, version);
  const atomic = version === TERRAIN_GENERATOR_ATOMIC || version === TERRAIN_GENERATOR_ATOMIC_TRANSIT;
  const start: Pose = version === 2 ? [8200, 129.62, 1032, -.65, Math.PI / 2]
    : version === 1 ? [5377.6, 19.62, 821.3, .2, Math.PI / 2] : [8192.5, atomic ? 43.62 : 181.62, 1024.5, .2, Math.PI / 2];
  const input = createHash('sha256');
  const source = district(generator, 16, 2, input);
  console.log(JSON.stringify({ pose: start, inputHash: input.digest('hex'),
    ...inspect(generator, start, Array(128).fill(source)) }));
}
