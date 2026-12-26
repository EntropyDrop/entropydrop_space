import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three/webgpu';
import {
  applyCameraBend,
  getWorldProjection,
  setTorusViewCorrection,
  setWorldProjection,
  TORUS_GREF,
} from '@entropydrop/space-engine/torus/TorusWorld.ts';
import {
  TERRAIN_GENERATOR_AETHER_ARCHIPELAGO, TERRAIN_GENERATOR_AETHER_CITADELS,
  TERRAIN_GENERATOR_ATOMS,
  TERRAIN_GENERATOR_COPPER_METROPOLIS,
  TERRAIN_GENERATOR_NATURE,
} from '@entropydrop/space-engine/worldgen/TerrainGenerator.ts';
import { DistantSurfaceLayer } from '@entropydrop/space-engine/render/DistantSurfaceLayer.ts';
import {
  placeholderElevationForWorld,
  UnloadedChunkPlaceholderLayer,
  type PlaceholderWorldView,
} from '../src/engine/render/UnloadedChunkPlaceholderLayer.ts';

function createLookingCamera(
  pos: [number, number, number],
  target: [number, number, number],
  bent = false,
): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 10000);
  camera.position.set(pos[0], pos[1], pos[2]);
  camera.lookAt(target[0], target[1], target[2]);
  camera.updateMatrixWorld(true);
  if (bent) {
    setTorusViewCorrection(camera.position);
    applyCameraBend(camera);
  }
  return camera;
}

test('placeholderElevationForWorld matches each world reference altitude', () => {
  assert.equal(placeholderElevationForWorld(TERRAIN_GENERATOR_AETHER_ARCHIPELAGO), 64.08);
  assert.equal(placeholderElevationForWorld(TERRAIN_GENERATOR_AETHER_CITADELS), 64.08);
  assert.equal(placeholderElevationForWorld(TERRAIN_GENERATOR_COPPER_METROPOLIS), 2.08);
  assert.equal(placeholderElevationForWorld(TERRAIN_GENERATOR_ATOMS), 12.08);
  assert.equal(placeholderElevationForWorld(TERRAIN_GENERATOR_NATURE), TORUS_GREF + 0.08);
  assert.equal(placeholderElevationForWorld(undefined), TORUS_GREF + 0.08);
});

test('UnloadedChunkPlaceholderLayer renders near 16m pads only when neither near nor distant terrain is loaded', t => {
  const prevProjection = getWorldProjection();
  setWorldProjection('flat');
  const layer = new UnloadedChunkPlaceholderLayer();
  t.after(() => {
    layer.dispose();
    setWorldProjection(prevProjection);
  });

  // Verify material and shadow-safety invariants.
  for (const mesh of [layer.nearMesh, layer.distantMesh]) {
    assert.equal(mesh.material.transparent, true);
    assert.equal(mesh.material.depthTest, true);
    assert.equal(mesh.material.depthWrite, false);
    assert.equal(mesh.material.side, THREE.DoubleSide);
    assert.equal(mesh.material.userData.torusNode, true);
    assert.equal(mesh.material.userData.retainProgram, true);
    assert.equal(mesh.castShadow, false);
    assert.equal(mesh.receiveShadow, false);
    assert.equal(mesh.userData.skipShadowTraversal, true);
    assert.ok(mesh.renderOrder < 0 && mesh.renderOrder > -1000);
  }
  assert.equal(layer.group.userData.skipShadowTraversal, true);

  const camera = createLookingCamera([8200, 90, 1024], [8260, 64, 1024]);
  const coveredDistant = new Set<string>();
  const chunks = new Map<string, { mesh: THREE.Object3D | null }>([
    ['514,64', { mesh: new THREE.Group() }], // Already loaded near chunk.
    ['515,64', { mesh: null }],              // Exists in map but not meshed yet.
  ]);
  const activeChunkKeys = new Set(['514,64', '515,64', '516,64']);

  const world: PlaceholderWorldView = {
    terrainGen: { version: TERRAIN_GENERATOR_AETHER_ARCHIPELAGO },
    chunks,
    activeChunkKeys,
    distantSurface: {
      isEnabled: () => false,
      isChunkCoveredByDistant: (cx, cz) => coveredDistant.has(`${cx},${cz}`),
    },
  };

  // Distant disabled -> no distant tiles; near chunks 515,64 and 516,64 are unloaded.
  layer.sync(world, camera, 1.25);
  assert.deepEqual(layer.getStats(), { nearCount: 2, distantCount: 0, elevation: 64.08 });
  assert.equal(layer.nearMesh.visible, true);
  assert.equal(layer.distantMesh.visible, false);
  assert.equal(layer.group.visible, true);

  // Once 515,64 receives its mesh, only 516,64 remains.
  chunks.set('515,64', { mesh: new THREE.Group() });
  layer.sync(world, camera, 2.0);
  assert.equal(layer.getStats().nearCount, 1);

  // If distant terrain covers 516,64, its near placeholder disappears too.
  coveredDistant.add('516,64');
  layer.sync(world, camera, 2.5);
  assert.deepEqual(layer.getStats(), { nearCount: 0, distantCount: 0, elevation: 64.08 });
  assert.equal(layer.nearMesh.visible, false);
  assert.equal(layer.group.visible, false);
});

test('UnloadedChunkPlaceholderLayer tracks distant 128m tiles across torus view, excludes active AOI tiles, and clears as tiles publish', t => {
  const prevProjection = getWorldProjection();
  setWorldProjection('torus');
  const layer = new UnloadedChunkPlaceholderLayer();
  t.after(() => {
    layer.dispose();
    setWorldProjection(prevProjection);
  });

  const camera = createLookingCamera([8192, 95, 1024], [8600, 64, 1024], true);
  const readyMasks = new Map<string, number>();
  const detailMaskData = new Uint8Array(1024 * 128);
  const detailMaskTexture = { version: 1 };

  // Fill one entire 128m tile (8x8 chunks at zx=16, zz=2, tx=0, tz=0 -> cx=512..519, cz=64..71) as active/loaded.
  const activeChunkKeys = new Set<string>();
  const chunks = new Map<string, { mesh: THREE.Object3D | null }>();
  for (let cx = 512; cx < 520; cx++) {
    for (let cz = 64; cz < 72; cz++) {
      const key = `${cx},${cz}`;
      activeChunkKeys.add(key);
      chunks.set(key, { mesh: new THREE.Group() });
      detailMaskData[cz * 1024 + cx] = 255;
    }
  }

  const world: PlaceholderWorldView = {
    terrainGen: { version: TERRAIN_GENERATOR_AETHER_ARCHIPELAGO },
    chunks,
    activeChunkKeys,
    distantSurface: {
      isEnabled: () => true,
      getSettings: () => ({ renderDistanceChunks: 2048 }),
      getZoneReadyTileMask: (zx, zz) => readyMasks.get(`${zx},${zz}`) ?? 0,
      isChunkCoveredByDistant: (cx, cz) => {
        const mask = readyMasks.get(`${cx >> 5},${cz >> 5}`) ?? 0;
        const tile = (((cx >> 3) & 3) << 2) | ((cz >> 3) & 3);
        return ((mask >>> tile) & 1) !== 0;
      },
      getDetailMaskData: () => detailMaskData,
      detailMaskTexture,
    },
  };

  layer.sync(world, camera, 0.5);
  const initialCount = layer.getStats().distantCount;
  assert.equal(layer.getStats().nearCount, 0);
  assert.ok(initialCount > 0, 'expected visible unloaded distant tiles on the torus');
  assert.equal(layer.distantMesh.visible, true);

  // Confirm the completely-excluded 128m tile at (8192, 1024) was not emitted.
  const arr = layer.distantMesh.geometry.getAttribute('placeholderBounds').array as Float32Array;
  for (let i = 0; i < initialCount; i++) {
    assert.ok(
      !(arr[i * 4] === 8192 && arr[i * 4 + 2] === 1024),
      'tile fully covered by activeChunkKeys must be excluded from distant placeholders',
    );
  }

  // Publish one visible tile directly ahead (zx=16, zz=2, tx=1, tz=0 -> tile=4 -> x=8320, z=1024) and verify count drops.
  readyMasks.set('16,2', 1 << 4);
  layer.sync(world, camera, 1.0);
  assert.equal(layer.getStats().distantCount, initialCount - 1);

  // Mark every zone completely loaded -> zero placeholders, zero draws.
  for (let zx = 0; zx < 32; zx++) {
    for (let zz = 0; zz < 4; zz++) {
      readyMasks.set(`${zx},${zz}`, 0xffff);
    }
  }
  layer.sync(world, camera, 1.5);
  assert.deepEqual(layer.getStats(), { nearCount: 0, distantCount: 0, elevation: 64.08 });
  assert.equal(layer.distantMesh.visible, false);
  assert.equal(layer.group.visible, false);

  // Clearing world hides everything safely.
  layer.sync(null, camera, 2.0);
  assert.equal(layer.group.visible, false);
});

test('DistantSurfaceLayer coverage helpers report disabled, unloaded, authored, and published zone states accurately', () => {
  const distant = new DistantSurfaceLayer();
  try {
    assert.equal(distant.getZoneReadyTileMask(16, 2), 0);
    assert.equal(distant.isChunkCoveredByDistant(512, 64), false);
    assert.equal(distant.getDetailMaskData().length, 1024 * 128);

    // Install a minimal legacy heightfield zone (64m coarse samples: 8x8 = 64 cells).
    const cells = 8 * 8;
    distant.installZone({
      seed: 42,
      terrainGeneratorVersion: 1,
      zoneX: 16,
      zoneZ: 2,
      zoneSizeChunks: 32,
      sampleSize: 64,
      samplesPerChunkAxis: 16 / 64,
      sourceTerrainRevision: 1,
      heightsMicro: new Uint16Array(cells).fill(128),
      colors: new Uint8Array(cells * 3).fill(120),
    });

    assert.equal(distant.getZoneReadyTileMask(16, 2), 0xffff);
    assert.equal(distant.isChunkCoveredByDistant(512, 64), true);
    assert.equal(distant.isChunkCoveredByDistant(512 + 31, 64 + 31), true);
    assert.equal(distant.isChunkCoveredByDistant(512 + 32, 64), false);

    // Disabling distant surface reports no distant coverage.
    distant.setEnabled(false);
    assert.equal(distant.getZoneReadyTileMask(16, 2), 0);
    assert.equal(distant.isChunkCoveredByDistant(512, 64), false);
  } finally {
    distant.removeZone(16, 2);
    distant.detailMaskTexture.dispose();
    distant.handoff.texture.dispose();
  }
});
