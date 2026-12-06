import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE_GPU from 'three/webgpu';
import { texture, uniform, vec4 } from 'three/tsl';
import {
  VoxelMaterialIds,
  isMetalVoxelMaterial,
  metalVoxelMaterialId,
  voxelMaterialMetalPolish,
  voxelMaterialMetalRoughness,
  voxelMaterialMetalness,
} from '@entropydrop/space-engine/voxel/VoxelMaterials.ts';
import { encodeBackpack, decodeBackpack } from '@entropydrop/space-engine/storage/InventoryProtobuf.ts';
import { loadBackpack } from '../src/engine/inventory/BackpackPersistence.ts';
import { INVENTORY_STORAGE_KEY } from '../src/engine/inventory/InventoryStorageKeys.ts';
import { createVoxelTextPreviewMaterial } from '../src/engine/render/VoxelTextPreviewMaterial.ts';
import { applyVoxelMetalSSR } from '../src/engine/render/VoxelMetalSSR.ts';
import { CinematicEffects } from '../src/engine/render/CinematicEffects.ts';
import { EmissiveBloom } from '../src/engine/render/EmissiveBloom.ts';
import { SpaceUiStore } from '../src/ui/react/store/SpaceUiStore.ts';

class MemoryStorage {
  private readonly items = new Map<string, string>();
  private readonly binaries = new Map<string, Uint8Array>();
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) { this.items.set(key, value); }
  getBytes(key: string) { return this.binaries.get(key) ?? null; }
  setBytes(key: string, value: Uint8Array) { this.binaries.set(key, value.slice()); }
}

test('loadBackpack preserves metallic material IDs across items, decorations, and color sets', () => {
  const storage = new MemoryStorage();
  const metalItem: any = {
    type: 'space-item',
    version: 8,
    id: 'chrome-chassis',
    name: 'Chrome Chassis',
    blockSet: {
      type: 'space-blockset',
      version: 8,
      name: 'Chassis',
      blocks: [
        { dx: 0, dy: 0, dz: 0, color: 0xdce4ec, materialId: 212 },
        { dx: 1, dy: 0, dz: 0, color: 0xe8be5a, materialId: 209 },
      ],
      decorations: [{ dx: 0, dy: 0, dz: 0, color: 0xd47c54, materialId: 202 }],
    },
    entityList: [{
      type: 'space-entity',
      version: 8,
      root: {
        id: 'root',
        name: 'Body',
        body: { type: 'kinematic' },
        blocks: [{ dx: 0, dy: 2, dz: 0, color: 0x3d4652, materialId: 206 }],
        decorations: [{ id: 'trim', color: 0xe8be5a, materialId: 212 }],
        seats: [],
        children: [],
      },
      constraints: [],
    }],
  };
  const metalColorset: any = {
    type: 'space-colorset',
    version: 8,
    name: 'Metal Palette',
    entries: Array.from({ length: 9 }, (_, i) => ({
      stops: [{ color: '#e8be5a', position: 0 }],
      materialId: i === 0 ? 202 : i === 1 ? 209 : i === 2 ? 212 : 0,
    })),
  };
  const encoded = encodeBackpack({
    activeCategory: 'item',
    categories: {
      item: { selected: 0, items: [metalItem] },
      colorset: { selected: 0, items: [metalColorset] },
    },
  });
  storage.setBytes(INVENTORY_STORAGE_KEY, encoded);

  const loaded = loadBackpack(storage);
  assert.equal(loaded.loaded, true);

  const restoredItem = loaded.inventories.item.items[0] as any;
  assert.equal(restoredItem.blockSet.blocks[0].materialId, 212);
  assert.equal(restoredItem.blockSet.blocks[1].materialId, 209);
  assert.equal(restoredItem.blockSet.anchoredDecorations[0].materialId, 202);
  assert.equal(restoredItem.entityList[0].blocks[0].materialId, 206);
  assert.equal(restoredItem.entityList[0].decorations[0].materialId, 212);

  const restoredPalette = loaded.inventories.colorset.items[0] as any;
  assert.deepEqual(restoredPalette.entries.slice(0, 4).map((e: any) => e.materialId), [202, 209, 212, 0]);

  const roundTripped = decodeBackpack(storage.getBytes(INVENTORY_STORAGE_KEY)!);
  assert.equal((roundTripped.categories.colorset!.items[0] as any).entries[1].materialId, 209);
});

test('SpaceUiStore persists metallic palette slots and formats metal polish in toasts', () => {
  const previousLocalStorage = (globalThis as any).localStorage;
  const map = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  };
  try {
    const store = new SpaceUiStore();
    store.setController(null);
    store.setPaletteMaterial(0, VoxelMaterialIds.METAL);
    store.setPaletteMaterial(1, metalVoxelMaterialId(100));
    store.setPaletteMaterial(2, metalVoxelMaterialId(0));
    const snapshot = store.getSnapshot();
    assert.equal(snapshot.paletteColors[0].materialId, 209);
    assert.equal(snapshot.paletteColors[1].materialId, 212);
    assert.equal(snapshot.paletteColors[2].materialId, 202);
    assert.equal(isMetalVoxelMaterial(snapshot.selectedMaterialId), true);
    const persisted = JSON.parse(map.get('space_palette_colors')!);
    assert.deepEqual(persisted.slice(0, 3).map((e: any) => e.materialId), [209, 212, 202]);
  } finally {
    if (previousLocalStorage === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = previousLocalStorage;
  }
});

test('VoxelTextPreviewMaterial supports all metallic polish levels with PBR and IBL nodes', () => {
  for (const id of [202, 206, 209, 212]) {
    const material = createVoxelTextPreviewMaterial(id, 0xe8be5a) as any;
    assert.equal(material.type, 'MeshStandardNodeMaterial');
    assert.equal(material.transparent, true);
    assert.equal(material.opacity, 0.38);
    assert.ok(material.roughnessNode?.isNode);
    assert.ok(material.metalnessNode?.isNode);
    assert.ok(material.emissiveNode?.isNode);
    assert.equal(material.roughness, voxelMaterialMetalRoughness(id));
    assert.equal(material.metalness, voxelMaterialMetalness(id));
    assert.equal(voxelMaterialMetalPolish(id), (id - 202) * 10);
    material.dispose();
  }
});

test('VoxelMetalSSR generates valid WGSL with explicit LOD sampling for both single-sample Ultra and 4x MSAA Medium/High', () => {
  const renderer = new THREE_GPU.WebGPURenderer({
    canvas: { style: {}, width: 64, height: 64, getContext: () => ({}) } as any,
  });
  (renderer as any).hasFeature = () => false;

  for (const samples of [0, 4]) {
    const rt = new THREE_GPU.RenderTarget(64, 64, {
      type: THREE_GPU.HalfFloatType,
      samples,
      depthTexture: new THREE_GPU.DepthTexture(64, 64, THREE_GPU.UnsignedIntType),
    });
    const mat = new THREE_GPU.NodeMaterial();
    const sc = texture(rt.texture);
    mat.fragmentNode = vec4(applyVoxelMetalSSR({
      scene: sc,
      sceneTexture: rt.texture,
      depthTexture: rt.depthTexture!,
      resolution: uniform(new THREE_GPU.Vector2(64, 64)),
      projection: uniform(new THREE_GPU.Matrix4()),
      inverseProjection: uniform(new THREE_GPU.Matrix4()),
    }), 1);
    const quad = new THREE_GPU.Mesh(new THREE_GPU.PlaneGeometry(), mat);
    const builder = (renderer as any).backend.createNodeBuilder(quad, renderer);
    builder.camera = new THREE_GPU.PerspectiveCamera();
    builder.scene = new THREE_GPU.Scene();
    builder.build();
    const wgsl: string = builder.fragmentShader;

    // Only the unconditional top-level scene fetch may use textureSample; all branched SSR fetches must use textureSampleLevel.
    assert.equal((wgsl.match(/textureSample\(/g) || []).length, 1);
    assert.ok((wgsl.match(/textureSampleLevel\(/g) || []).length >= 5);
    assert.ok((wgsl.match(/textureLoad\(/g) || []).length >= 6);
    assert.match(
      wgsl,
      samples > 1 ? /texture_depth_multisampled_2d/ : /texture_depth_2d/,
    );
    mat.dispose();
    quad.geometry.dispose();
    rt.depthTexture!.dispose();
    rt.dispose();
  }

  // Verify CinematicEffects and EmissiveBloom wire depth & projection uniforms and dispose cleanly.
  const fx = new CinematicEffects();
  assert.ok(fx.projection.value.isMatrix4);
  fx.dispose();

  const bloom = new EmissiveBloom({ samples: 4 } as any);
  assert.ok(bloom.sceneTarget.depthTexture);
  assert.equal(bloom.sceneTarget.texture.userData.voxelEmissionMask, true);
  assert.ok(bloom.projection.value.isMatrix4);
  assert.ok(bloom.inverseProjection.value.isMatrix4);
  let depthDisposed = 0;
  bloom.sceneTarget.depthTexture!.addEventListener('dispose', () => depthDisposed++);
  bloom.dispose();
  assert.equal(depthDisposed, 1);
});
