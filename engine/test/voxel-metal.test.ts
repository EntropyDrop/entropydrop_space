import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three/webgpu';
import { Chunk } from '../src/voxel/Chunk.ts';
import { LowPolyMesher } from '../src/mesher/LowPolyMesher.ts';
import { MicroVoxelLayer } from '../src/voxel/MicroVoxelLayer.ts';
import { createVoxelMesh } from '../src/contraption/EntityVoxelMeshes.ts';
import {
  createDecorationGroup,
  editDecorationGroup,
  DecorationBatchMesh,
} from '../src/contraption/DecorationMeshes.ts';
import { setTerrainKernelMode } from '../src/wasm/TerrainKernels.ts';
import { TerrainGenerator } from '../src/worldgen/TerrainGenerator.ts';
import { generateVoxelSurfaceZone } from '../src/worldgen/VoxelSurfaceGenerator.ts';
import {
  createVoxelMetalMaterial,
  createVoxelSolidMaterial,
  setVoxelMetalLighting,
  voxelMetalEnvIntensity,
  voxelMetalSunDirection,
  voxelMetalSurfaceEast,
  voxelMetalSurfaceNorth,
  voxelMetalSurfaceUp,
  voxelMetalTime,
} from '../src/render/VoxelMetal.ts';
import {
  VOXEL_METAL_COLOR_PRESETS,
  VoxelMaterialIds,
  isEmissiveVoxelMaterial,
  isMetalVoxelMaterial,
  isTranslucentVoxelMaterial,
  metalVoxelMaterialId,
  migrateLegacyVoxelMaterialId,
  parseVoxelMaterialId,
  voxelMaterialAlphaByte,
  voxelMaterialMetalPolish,
  voxelMaterialMetalRoughness,
  voxelMaterialMetalness,
  voxelMaterialOpacity,
  voxelMaterialRenderBucket,
} from '../src/voxel/VoxelMaterials.ts';
import { encodeInventoryResource, decodeInventoryResource } from '../src/storage/InventoryProtobuf.ts';

const metalIds = Array.from({ length: 11 }, (_, i) => VoxelMaterialIds.METAL_MIN + i);

test('11 metallic material IDs encode 0–100% polish in 10% steps inside bucket 0', () => {
  assert.equal(VoxelMaterialIds.METAL_MIN, 202);
  assert.equal(VoxelMaterialIds.METAL_MAX, 212);
  assert.equal(VoxelMaterialIds.METAL, 209);
  assert.equal(VOXEL_METAL_COLOR_PRESETS.length, 6);

  let previousRoughness = Infinity;
  let previousMetalness = -Infinity;
  for (const id of metalIds) {
    const polish = (id - 202) * 10;
    assert.equal(parseVoxelMaterialId(id), id);
    assert.equal(isMetalVoxelMaterial(id), true);
    assert.equal(isEmissiveVoxelMaterial(id), false);
    assert.equal(isTranslucentVoxelMaterial(id), false);
    assert.equal(voxelMaterialMetalPolish(id), polish);
    assert.equal(metalVoxelMaterialId(polish), id);
    assert.equal(migrateLegacyVoxelMaterialId(id), id);
    assert.equal(voxelMaterialRenderBucket(id), 0);
    assert.equal(voxelMaterialAlphaByte(id), id);
    assert.equal(voxelMaterialOpacity(id), 1);
    const roughness = voxelMaterialMetalRoughness(id);
    const metalness = voxelMaterialMetalness(id);
    assert.ok(roughness < previousRoughness, `roughness strictly decreases with polish at ${polish}%`);
    assert.ok(metalness > previousMetalness, `metalness strictly increases with polish at ${polish}%`);
    previousRoughness = roughness;
    previousMetalness = metalness;
  }

  assert.equal(metalVoxelMaterialId(-5), 202);
  assert.equal(metalVoxelMaterialId(74), 209);
  assert.equal(metalVoxelMaterialId(75), 210);
  assert.equal(metalVoxelMaterialId(120), 212);
  assert.equal(isMetalVoxelMaterial(0), false);
  assert.equal(isMetalVoxelMaterial(201), false);
  assert.equal(isMetalVoxelMaterial(213), false);
  for (const id of [-1, 213, 255, 2.5, NaN]) assert.throws(() => parseVoxelMaterialId(id), /materialId/);
});

test('all 11 metal polish levels share bucket 0 and match between JS and WASM standard/micro meshers', () => {
  const previous = setTerrainKernelMode('js');
  const chunk = new Chunk(0, 0, null);
  const mesher = new LowPolyMesher();
  chunk.setLocalBlock(0, 5, 0, 1, 0x8899aa, 0);
  for (const [i, id] of metalIds.entries()) {
    chunk.setLocalBlock(i + 2, 5, 2, 1, 0xe8be5a, id);
  }

  const buildMicro = () => {
    const micro = new MicroVoxelLayer();
    micro.set(0, 5, 0, 0x8899aa, null, 0);
    for (const [i, id] of metalIds.entries()) {
      micro.set((i + 2) * 2, 5, 4, 0xe8be5a, null, id);
    }
    micro.updateMesh();
    const geometry = [...micro.renderMeshes.values()][0].geometry;
    assert.deepEqual(geometry.groups.map(g => g.materialIndex), [0]);
    return { colors: geometry.attributes.color.array, indices: geometry.index!.array };
  };

  const checkBytes = (colors: ArrayLike<number>) => {
    const alphas = new Set<number>();
    for (let i = 3; i < colors.length; i += 4) alphas.add(colors[i]);
    assert.deepEqual([...alphas].sort((a, b) => a - b), [...metalIds, 255]);
  };

  try {
    const expected = mesher.buildChunkMeshData(chunk);
    const expectedMicro = buildMicro();
    assert.ok(expected.materialIndexCounts[0] > 0);
    assert.equal(expected.materialIndexCounts[1], 0);
    assert.equal(expected.materialIndexCounts[2], 0);
    checkBytes(expected.colors!);
    checkBytes(expectedMicro.colors);

    setTerrainKernelMode('wasm');
    assert.deepEqual(mesher.buildChunkMeshData(chunk), expected);
    assert.deepEqual(buildMicro(), expectedMicro);
  } finally {
    setTerrainKernelMode(previous);
  }
});

for (const mode of ['js', 'wasm'] as const) {
  test(`${mode}: metallic voxels cull opaque neighbors, remain unshaded across faces, and stay visible behind glass`, () => {
    const previous = setTerrainKernelMode(mode);
    try {
      const chunk = new Chunk(0, 0, null);
      const micro = new MicroVoxelLayer();
      const mesher = new LowPolyMesher();
      for (const [x, material] of [[2, 0], [3, 209], [4, 61]]) {
        chunk.setLocalBlock(x, 5, 2, 1, 0xe8be5a, material);
        micro.set(x, 5, 2, 0xe8be5a, null, material);
      }
      const data = mesher.buildChunkMeshData(chunk);
      // Default (5 faces) + Metal (5 faces) share bucket 0; glass (5 faces) in bucket 2.
      assert.deepEqual(data.materialIndexCounts, [60, 0, 30]);
      micro.updateMesh();
      const groups = micro.mesh!.geometry.groups;
      assert.equal(groups.find(g => g.materialIndex === 0)?.count, 60);
      assert.equal(groups.find(g => g.materialIndex === 2)?.count, 30);

      // Verify bottom face of isolated metal voxel keeps un-darkened linear RGB (shade = 1).
      const isolated = new Chunk(0, 0, null);
      isolated.setLocalBlock(4, 5, 4, 1, 0xe8be5a, VoxelMaterialIds.METAL);
      const iso = mesher.buildChunkMeshData(isolated);
      const expectedLinear = new THREE.Color(0xe8be5a);
      const expectedRgb = [expectedLinear.r, expectedLinear.g, expectedLinear.b].map(v => Math.round(v * 255));
      for (let v = 0; v < iso.colors!.length; v += 4) {
        assert.deepEqual([iso.colors![v], iso.colors![v + 1], iso.colors![v + 2]], expectedRgb);
        assert.equal(iso.colors![v + 3], VoxelMaterialIds.METAL);
      }
    } finally {
      setTerrainKernelMode(previous);
    }
  });
}

test('entity voxels and decorations batch metallic IDs inside bucket 0 and support live polish edits', () => {
  const blocks = [
    { localX: 0, localY: 0, localZ: 0, block: 1, color: 0xffffff, materialId: 0 },
    ...metalIds.map((materialId, i) => ({
      localX: (i + 1) * 2, localY: 0, localZ: 0, block: 1, color: 0xd47c54, materialId,
    })),
  ];
  const mesh = createVoxelMesh(blocks, new THREE.Vector3(), new THREE.Group())!;
  assert.deepEqual(mesh.geometry.groups.map(g => g.materialIndex), [0]);
  const color = mesh.geometry.attributes.color;
  assert.equal(color.itemSize, 4);
  assert.equal(Math.round(color.getW(0) * 255), 255);
  for (const [i, id] of metalIds.entries()) {
    assert.equal(Math.round(color.getW((i + 1) * 36) * 255), id);
  }
  const solidMat = (mesh.material as THREE.MeshStandardNodeMaterial[])[0];
  assert.ok(solidMat.roughnessNode?.isNode);
  assert.ok(solidMat.metalnessNode?.isNode);
  assert.ok(solidMat.emissiveNode?.isNode);

  // Batched decorations (>= 8) put default + all metal levels in one bucket-0 batch.
  const values = [
    { id: 'plain', color: 0xffffff, materialId: 0, position: [0, 0, 0] as [number, number, number] },
    ...metalIds.map((materialId, i) => ({
      id: `metal_${i}`, color: 0xe8be5a, materialId, position: [i + 1, 0, 0] as [number, number, number],
    })),
  ];
  const group = createDecorationGroup(values, new THREE.Vector3());
  const batch = group.children.find(c => c instanceof DecorationBatchMesh) as DecorationBatchMesh;
  assert.equal(group.children.filter(c => c instanceof DecorationBatchMesh).length, 1);
  assert.equal(batch.instanceCount, 12);
  assert.equal(batch.tintAttribute.getW(0), 0);
  for (const [i, id] of metalIds.entries()) {
    assert.equal(batch.tintAttribute.getW(i + 1), id);
  }
  editDecorationGroup(group, 'metal_0', { ...values[1], materialId: 212 }, new THREE.Vector3());
  assert.equal(batch.tintAttribute.getW(1), 212);

  // Unbatched decoration supports polish-only uniform update and default <-> metal transitions.
  const single = createDecorationGroup([values[1]], new THREE.Vector3());
  const singleMesh = single.children[0] as THREE.Mesh;
  const metalUniform = (singleMesh.material as THREE.Material).userData.voxelMetalMaterialId;
  assert.equal(metalUniform.value, 202);
  editDecorationGroup(single, values[1].id, { ...values[1], materialId: 212 }, new THREE.Vector3());
  assert.equal(single.children[0], singleMesh);
  assert.equal(metalUniform.value, 212);
  editDecorationGroup(single, values[1].id, { ...values[1], materialId: 0 }, new THREE.Vector3());
  assert.notEqual(single.children[0], singleMesh);
});

test('distant volumetric surface generation preserves metallic faces across JS and WASM mip ladders', () => {
  class MetalFixtureGenerator extends TerrainGenerator {
    generateChunk(chunk: Chunk) {
      chunk.resetForTerrainGeneration();
      if (chunk.cx === 0 && chunk.cz === 0) {
        for (let x = 0; x < 4; x++) for (let z = 0; z < 4; z++) for (let y = 0; y < 4; y++) {
          chunk.setLocalBlock(x, y, z, 1, 0xe8be5a, VoxelMaterialIds.METAL);
        }
        chunk.setLocalBlock(8, 0, 8, 1, 0xffaa00, 151);
        chunk.setLocalBlock(10, 0, 10, 1, 0x8899aa, 0);
      }
      chunk.hasGenerated = true;
      return chunk.terrainDetails;
    }
  }

  const previous = setTerrainKernelMode('js');
  try {
    const jsZone = generateVoxelSurfaceZone(new MetalFixtureGenerator(), 0, 0);
    const level0Materials = new Set<number>();
    for (let at = 11; at < jsZone.levels[0].faces.length; at += 16) {
      level0Materials.add(jsZone.levels[0].faces[at]);
    }
    assert.ok(level0Materials.has(VoxelMaterialIds.METAL), '1 m distant LOD preserves metal material ID');
    assert.ok(level0Materials.has(151), '1 m distant LOD preserves emissive ID');
    assert.ok(level0Materials.has(0), '1 m distant LOD preserves default ID');

    const level2Materials = new Set<number>();
    for (let at = 11; at < jsZone.levels[2].faces.length; at += 16) {
      level2Materials.add(jsZone.levels[2].faces[at]);
    }
    assert.ok(level2Materials.has(VoxelMaterialIds.METAL), 'coarsened 4 m mip preserves solid metal cluster');

    setTerrainKernelMode('wasm');
    const wasmZone = generateVoxelSurfaceZone(new MetalFixtureGenerator(), 0, 0);
    assert.deepEqual(wasmZone, jsZone);
  } finally {
    setTerrainKernelMode(previous);
  }
});

test('metal material helpers, lighting uniforms, and inventory protobuf round-trip cleanly', () => {
  setVoxelMetalLighting({ x: 0, y: 2, z: 0 }, { x: 1, y: 1, z: 0 }, 1.15);
  assert.ok(Math.abs(voxelMetalSurfaceUp.value.y - 1) < 1e-6);
  assert.ok(Math.abs(voxelMetalSunDirection.value.length() - 1) < 1e-6);
  assert.ok(Math.abs(voxelMetalSurfaceUp.value.dot(voxelMetalSurfaceEast.value)) < 1e-6);
  assert.ok(Math.abs(voxelMetalSurfaceUp.value.dot(voxelMetalSurfaceNorth.value)) < 1e-6);
  assert.equal(voxelMetalEnvIntensity.value, 1.15);
  setVoxelMetalLighting({ x: 0, y: 1, z: 0 }, { x: 1, y: 1, z: 0 }, 1.05, { x: 0, y: 0, z: 1 }, { x: -1, y: 0, z: 0 }, 42.5);
  assert.ok(Math.abs(voxelMetalSurfaceEast.value.z - 1) < 1e-6);
  assert.ok(Math.abs(voxelMetalSurfaceNorth.value.x + 1) < 1e-6);
  assert.equal(voxelMetalTime.value, 42.5);

  const solid = createVoxelSolidMaterial();
  const metal = createVoxelMetalMaterial(VoxelMaterialIds.METAL);
  try {
    assert.ok(solid.roughnessNode?.isNode);
    assert.ok(solid.metalnessNode?.isNode);
    assert.ok(solid.emissiveNode?.isNode);
    assert.ok(metal.roughnessNode?.isNode);
    assert.ok(metal.metalnessNode?.isNode);
    assert.ok(metal.emissiveNode?.isNode);
  } finally {
    solid.dispose();
    metal.dispose();
  }

  const palette = {
    type: 'space-colorset' as const,
    version: 8 as const,
    name: 'Metals',
    entries: Array.from({ length: 9 }, (_, i) => ({
      stops: [{ color: '#e8be5a', position: 0 }],
      materialId: i < 3 ? [202, 209, 212][i] : 0,
    })),
  };
  const encoded = encodeInventoryResource('colorset', palette);
  const decoded = decodeInventoryResource(encoded, 'colorset');
  assert.deepEqual((decoded.portable as any).entries.slice(0, 4).map((e: any) => e.materialId), [202, 209, 212, 0]);
});

test('generated WGSL initializes normalView and positionViewDirection unconditionally at top-level scope', async () => {
  const THREE_GPU = await import('three/webgpu');
  const { hookSceneMaterials } = await import('../src/torus/TorusWorld.ts');
  const mat = createVoxelSolidMaterial({ shadowSide: THREE_GPU.DoubleSide });
  const geo = new THREE_GPU.BoxGeometry(1, 1, 1);
  geo.setAttribute('color', new THREE_GPU.BufferAttribute(new Uint8Array(geo.attributes.position.count * 4).fill(255), 4, true));
  const mesh = new THREE_GPU.Mesh(geo, mat);
  hookSceneMaterials(mesh);
  const scene = new THREE_GPU.Scene();
  scene.add(new THREE_GPU.DirectionalLight(0xffffff, 1));
  scene.add(new THREE_GPU.HemisphereLight(0xffffff, 0x556644, 1));
  scene.add(mesh);
  const camera = new THREE_GPU.PerspectiveCamera();
  const renderer = new THREE_GPU.WebGPURenderer({
    canvas: { style: {}, width: 64, height: 64, getContext: () => ({}) } as any,
  });
  (renderer as any).hasFeature = () => false;
  const builder = (renderer as any).backend.createNodeBuilder(mesh, renderer);
  builder.lightsNode = new THREE_GPU.LightsNode().setLights(scene.children.filter(c => (c as any).isLight) as any);
  builder.camera = camera;
  builder.scene = scene;
  builder.build();
  const wgsl: string = builder.fragmentShader;
  assert.match(wgsl, /^\tnormalView = /m, 'normalView must be assigned at top-level scope (not trapped in an if branch)');
  assert.match(wgsl, /^\tpositionViewDirection = /m, 'positionViewDirection must be assigned at top-level scope');
  assert.doesNotMatch(wgsl, /pow\(\s*\(\s*1\.0\s*-\s*nodeVar/, 'pow() bases must be clamped above zero');
  mat.dispose();
  geo.dispose();
});
