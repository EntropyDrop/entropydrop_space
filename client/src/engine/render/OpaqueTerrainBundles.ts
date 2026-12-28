import { REVISION } from 'three/webgpu';
import type { TerrainPrefetch } from '@entropydrop/space-engine/render/NearTerrainBatches.ts';

/** A whole strip of prefetched chunks can enter together. Prepare one
 * material variant after normal submission, using the same lights and
 * render context as the next draw. No command or geometry is submitted. */
function prepareTerrainBinding(renderer: any, bundle: any, scene: any, lights: any, queue: TerrainPrefetch) {
  if (queue.cameraId !== bundle.camera.id || !bundle.camera.isPerspectiveCamera
    || typeof renderer._createObjectPipeline !== 'function') return;
  // The masked variant is needed first. Opaque follows after the handoff.
  const variant = queue.masked.size ? 'masked' : 'opaque';
  const pending = queue[variant];
  if (!pending.size) return;
  const [root, draw] = pending.entries().next().value!;
  pending.delete(root);
  const { mesh } = draw, material = draw[variant];
  if (root.parent !== bundle.bundleGroup || !mesh.userData.staticTerrainCaster
    || (root.visible && mesh.material === material)) return;
  const clipping = renderer._currentRenderContext.clippingContext;
  // r183 indexes the normal opaque pass by null. Using undefined here
  // would create an unrelated record that the gameplay draw never uses.
  if (Array.isArray(material)) {
    for (const part of mesh.geometry.groups) {
      const slot = material[part.materialIndex ?? 0];
      if (part.count && slot?.visible && !slot.transparent)
        renderer._createObjectPipeline(mesh, slot, scene, bundle.camera, lights, part, clipping, null);
    }
  } else if (material.visible && !material.transparent) {
    renderer._createObjectPipeline(mesh, material, scene, bundle.camera, lights, null, clipping, null);
  }
}

/** Small r183 adapter for opaque terrain command reuse. Three normally executes
 * bundles after transparent objects and does not count replayed draw commands.
 * Keep the terrain before transparency and report executed, not encoded, work. */
export function installOpaqueTerrainBundles(renderer: any) {
  const renderBundle = renderer._renderBundle, renderTransparents = renderer._renderTransparents;
  const renderScene = renderer._renderScene;
  if (REVISION !== '183' || typeof renderBundle !== 'function' || typeof renderTransparents !== 'function'
    || typeof renderer.backend?.addBundle !== 'function') return false;
  // Three's visible flag prunes the subtree in *every* pass. Cull a retained
  // terrain caster only while projecting the exact camera that rejected it.
  // Unsupported renderers still submit the complete local ring.
  const projectObject = renderer._projectObject;
  if (typeof projectObject === 'function') {
    renderer._projectObject = function(object: any, camera: any, groupOrder: number, list: any, clipping: any) {
      if (object.visible === false || (object.userData.shadowOnlyCamera !== undefined
        && object.userData.shadowOnlyCamera === camera.id)) return;
      return projectObject.call(this, object, camera, groupOrder, list, clipping);
    };
  }
  let activeRecord: { nestedCalls: number; nestedTriangles: number } | null = null;
  if (typeof renderScene === 'function') {
    renderer._renderScene = function(...args: any[]) {
      const parent = activeRecord;
      if (!parent) return renderScene.apply(this, args);
      // Shadow updates run recursively during the first bundle's updateBefore.
      // Keep them in this frame's totals without baking them into replay counts.
      const stats = this.info.render, calls = stats.drawCalls, triangles = stats.triangles;
      activeRecord = null;
      try { return renderScene.apply(this, args); }
      finally {
        parent.nestedCalls += stats.drawCalls - calls;
        parent.nestedTriangles += stats.triangles - triangles;
        activeRecord = parent;
      }
    };
  }
  renderer._renderBundle = function(bundle: any, scene: any, lights: any) {
    if (!bundle.bundleGroup.userData.spaceOpaqueTerrain) return renderBundle.call(this, bundle, scene, lights);
    const group = bundle.bundleGroup, context = this._currentRenderContext;
    // r183 stores one native bundle per group/camera, even with several render
    // contexts. Re-record when switching between the canvas and HDR targets.
    // Unsupported cameras and mixed/override lists use normal submission.
    // The group is an optimization, never a reason to drop geometry.
    const list = bundle.renderList;
    if (bundle.camera.isArrayCamera || scene.overrideMaterial || list.transparent.length) {
      if (this.opaque && list.opaque.length) this._renderObjects(list.opaque, bundle.camera, scene, lights);
      if (this.transparent && list.transparent.length) this._renderTransparents(list.transparent, list.transparentDoublePass, bundle.camera, scene, lights);
      // Invalidate only this camera. Shadow passes use an override material
      // every frame; invalidating the group would also discard the main cache.
      this.backend.get(this._bundles.get(group, bundle.camera)).version = undefined;
      return;
    }
    const data = this.backend.get(this._bundles.get(group, bundle.camera));
    const key = [context.id, context.sampleCount, context.width, context.height,
      this.toneMapping, this.outputColorSpace, this.opaque, this.shadowMap.enabled, this.shadowMap.type,
      lights.getCacheKey(), scene.environment?.id,
      ...(context.textures?.map((texture: any) => `${texture.id}:${texture.version}`) ?? []),
      ...lights.getLights().map((light: any) => {
        const map = light.shadow?.map;
        return map ? `${map.texture.id}:${map.depthTexture?.id}:${map.width}:${map.height}` : '';
      })].join('/');
    if (data.spaceContextKey !== key) { group.needsUpdate = true; data.spaceContextKey = key; }
    const record = data.version !== group.version || !data.renderContexts?.has(context);
    if (record) bundle.renderList.sort(this._opaqueSort, this._transparentSort);
    const stats = this.info.render, calls = stats.drawCalls, triangles = stats.triangles;
    const nested = record ? { nestedCalls: 0, nestedTriangles: 0 } : null;
    const previousRecord = activeRecord;
    if (nested) activeRecord = nested;
    try {
      renderBundle.call(this, bundle, scene, lights);
    } finally {
      if (nested) activeRecord = previousRecord;
    }
    if (nested) {
      data.spaceDraws = {
        calls: stats.drawCalls - calls - nested.nestedCalls,
        triangles: stats.triangles - triangles - nested.nestedTriangles,
      };
    } else if (data.spaceDraws) {
      stats.drawCalls += data.spaceDraws.calls; stats.triangles += data.spaceDraws.triangles;
    }
    const prefetch = group.userData.terrainPrefetch;
    if (prefetch && (prefetch.masked.size || prefetch.opaque.size)) prepareTerrainBinding(this, bundle, scene, lights, prefetch);
    group.userData.commandCacheStats ??= { recordings: 0, replays: 0 };
    group.userData.commandCacheStats[record ? 'recordings' : 'replays']++;
  };
  renderer._renderTransparents = function(...args: any[]) {
    const data = this.backend.get(this._currentRenderContext);
    if (this._currentRenderBundle === null && data.currentPass && data.renderBundles?.length) {
      data.currentPass.executeBundles(data.renderBundles);
      data.renderBundles.length = 0;
      // executeBundles resets bound pipeline/buffers/groups on the native pass.
      data.currentSets = { attributes: {}, bindingGroups: [], pipeline: null, index: null };
    }
    return renderTransparents.apply(this, args);
  };
  return true;
}
