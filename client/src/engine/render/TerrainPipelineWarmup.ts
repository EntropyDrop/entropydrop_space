import * as THREE from 'three/webgpu';
import type { SpaceRenderer } from './SpaceRenderer.ts';

type Compiler = Pick<SpaceRenderer, 'compileAsync' | 'getRenderTarget' | 'setRenderTarget'>;
type TerrainObject = THREE.Object3D & { isBundleGroup?: boolean; needsUpdate?: boolean };

/** A high spawn can cull every micro batch during the masked warm-up.
 * Match the packed batch layout with one zero-area triangle so the first
 * incoming strip reuses the solid detail program at any viewing angle. */
export function createDetailWarmupDraw(material: THREE.Material) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3), 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(new Int8Array([0, 127, 0, 0]), 4, true));
  geometry.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(4), 4, true));
  geometry.setIndex([0, 0, 0]);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'MicroTerrainWarmup';
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  return mesh;
}

/** Compile the resident terrain in every direction before releasing the entry
 * gate. Three r183's compileAsync skips BundleGroup render lists, and normal
 * culling hides the very pipelines that cause Firefox's first-turn stalls. */
export async function warmTerrainPipelines(renderer: Compiler, scene: THREE.Scene, camera: THREE.Camera,
  roots: Iterable<THREE.Object3D>, target: THREE.RenderTarget | null, drawWarmFrame?: () => void) {
  const saved = new Map<TerrainObject, {
    visible: boolean; frustumCulled: boolean; bundle?: boolean; shadowOnlyCamera?: number;
  }>();
  const previousTarget = renderer.getRenderTarget();
  try {
    const prepare = (object: TerrainObject) => {
      if (saved.has(object)) return;
      const shadowOnlyCamera = object.userData.shadowOnlyCamera;
      saved.set(object, { visible: object.visible, frustumCulled: object.frustumCulled, bundle: object.isBundleGroup, shadowOnlyCamera });
      if (shadowOnlyCamera === camera.id) object.userData.shadowOnlyCamera = undefined;
      // Migrated source meshes have no instance attributes. Their arena page
      // owns the draw; compiling the retired source would recreate bad buffers.
      const mesh = object as THREE.Mesh;
      object.visible = !(object.userData.voxelArenaCompatible && !mesh.geometry.getAttribute('voxelOffset'));
      object.frustumCulled = false;
      if (object.isBundleGroup) object.isBundleGroup = false;
    };
    for (const root of roots) {
      // Standard and micro terrain supply individual chunk roots. Their
      // shared parent would otherwise divert them into an uncompiled list.
      if (root.parent?.userData.spaceOpaqueTerrain) prepare(root.parent);
      root.traverse(prepare);
    }
    renderer.setRenderTarget(target);
    await renderer.compileAsync(scene, camera);
    // Character view changes also need first-draw bindings/upload work. Keep
    // the hidden variants visible and restore the output before post-processing.
    if (drawWarmFrame) {
      renderer.setRenderTarget(previousTarget);
      drawWarmFrame();
    }
  } finally {
    renderer.setRenderTarget(previousTarget);
    for (const [object, state] of saved) {
      object.visible = state.visible; object.frustumCulled = state.frustumCulled;
      if (state.shadowOnlyCamera === camera.id) object.userData.shadowOnlyCamera = state.shadowOnlyCamera;
      if (state.bundle !== undefined) {
        object.isBundleGroup = state.bundle;
        if (state.bundle) object.needsUpdate = true;
      }
    }
  }
}
