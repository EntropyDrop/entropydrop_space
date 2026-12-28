import type * as THREE from 'three/webgpu';
import type { SpaceRenderer } from './SpaceRenderer.ts';

type Compiler = Pick<SpaceRenderer, 'compileAsync' | 'getRenderTarget' | 'setRenderTarget'>;
type TerrainObject = THREE.Object3D & { isBundleGroup?: boolean; needsUpdate?: boolean };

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
