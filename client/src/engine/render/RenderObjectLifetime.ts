import { InstancedMesh, type BufferGeometry, type EventDispatcher, type Object3D } from 'three';

type PassGroup = {
  bindings: readonly {
    groupNode?: { shared: boolean };
    isSampledTexture?: boolean;
    isSampler?: boolean;
    texture?: object | null;
  }[];
};

type TextureData = WeakMap<object, { bindGroups?: Set<object> }>;

type RenderRecord = {
  dispose(): void;
  onDispose: () => void;
  geometry?: BufferGeometry;
  object?: Object3D;
  _bindings?: readonly PassGroup[] | null;
};

// Three r183 records the groups sampling a texture in a strong Set for
// invalidation, but deleteForRender only releases the backend layout. An
// atlas or shadow map can then keep every previous chunk's uniforms alive.
// Follow NodeBuilderState.createBindings: only non-shared groups are cloned
// per render object. Read existing maps without allocating missing state.
function unlinkPassGroups(record: RenderRecord, data?: TextureData) {
  if (!record._bindings) return;
  for (const group of record._bindings) {
    if (group.bindings[0]?.groupNode?.shared !== false) continue;
    for (const binding of group.bindings) {
      if (!binding.texture) continue;
      if (binding.isSampledTexture) data?.get(binding.texture)?.bindGroups?.delete(group);
      // Both Sampler and SampledTexture register a dispose listener. Three's
      // setter removes it without invalidating the shared texture itself.
      if (binding.isSampler) binding.texture = null;
    }
  }
}

/** r183 clears attributes on geometry disposal but leaves the render object
 * attached to the shared material. A retired chunk can otherwise hold its
 * entire geometry through every colour and shadow pass until renderer exit. */
export function trackRenderObjectLifetime(objects: {
  createRenderObject: (...args: any[]) => RenderRecord;
  bindings?: { textures: { data: TextureData } };
}) {
  const live = new Set<RenderRecord>();
  const create = objects.createRenderObject;
  objects.createRenderObject = function(...args) {
    const record = create.apply(this, args);
    const { object, geometry, onDispose } = record;
    live.add(record);
    // Both opaque and transparent leaves have this flag while owned by
    // NearTerrainBatches. Removing a leaf clears it, even under a chunk group.
    const flags = object?.userData;
    const near = typeof flags?.staticTerrainCaster === 'boolean';
    const tracked = near || !!(flags?.terrainCoverage || flags?.voxelArena || flags?.authoredCoverage);
    // User builds share a box geometry. DistantChunkLayer disposes the
    // individual InstancedMesh when a replacement takes over.
    const owner: EventDispatcher<{ dispose: {} }> | undefined =
      flags?.authoredCoverage && object instanceof InstancedMesh ? object : geometry;
    const detached = () => near ? object?.userData.staticTerrainCaster === undefined : !object?.parent;
    const release = () => {
      if (!detached()) return;
      // Three's attribute cleanup runs later in this same dispose event.
      // Recheck ownership: a material change, arena upload or renderer teardown
      // can already have retired this pass before the end of the turn.
      queueMicrotask(() => {
        if (live.has(record) && record.geometry === geometry && detached()) record.dispose();
      });
    };
    if (tracked) owner?.addEventListener('dispose', release);
    record.onDispose = () => {
      if (tracked) owner?.removeEventListener('dispose', release);
      live.delete(record);
      onDispose();
      // deleteForRender may have just resolved the bindings for the first time.
      unlinkPassGroups(record, objects.bindings?.textures?.data);
    };
    return record;
  };
  // Release shared preview material listeners before Three clears node state.
  return () => {
    for (const record of [...live]) record.dispose();
    live.clear();
  };
}
