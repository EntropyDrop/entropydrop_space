import test from 'node:test';
import assert from 'node:assert/strict';
import { BufferGeometry, Group, InstancedMesh, Mesh, MeshBasicMaterial, Texture } from 'three';
import Sampler from 'three/src/renderers/common/Sampler.js';
import { SampledTexture } from 'three/src/renderers/common/SampledTexture.js';
import { NearTerrainBatches } from '@entropydrop/space-engine/render/NearTerrainBatches.ts';
import { trackRenderObjectLifetime } from '../src/engine/render/RenderObjectLifetime.ts';

test('closing preview renderers detaches shared material listeners before clearing node state', () => {
  const material = new MeshBasicMaterial();
  const makeRenderer = () => {
    const states = new Map<object, number>();
    let retired = 0;
    const objects = { createRenderObject() {
      const object = {
        onDispose() {
          assert.ok(states.has(object), 'node state must still exist during object retirement');
          states.delete(object);
          retired++;
        },
        dispose() { material.removeEventListener('dispose', dispose); object.onDispose(); },
      };
      const dispose = () => object.dispose();
      material.addEventListener('dispose', dispose);
      states.set(object, 1);
      return object;
    } };
    const retire = trackRenderObjectLifetime(objects);
    objects.createRenderObject();
    return { states, retire, retired: () => retired };
  };
  const world = makeRenderer();
  for (let i = 0; i < 3; i++) {
    const preview = makeRenderer();
    preview.retire();
    preview.states.clear(); // Three.Renderer.dispose()
    preview.retire(); // repeated teardown must be harmless
    assert.equal(preview.retired(), 1);
  }
  assert.equal(world.retired(), 0, 'closing a preview does not dispose shared world materials');
  material.dispose(); // installation rebuilds the car after the editor was reopened
  assert.equal(world.retired(), 1);
  world.retire();
  assert.equal(world.retired(), 1);
});

function sharedPasses() {
  const material = new MeshBasicMaterial();
  const live = new Set<object>();
  const objects = { createRenderObject(object: Mesh) {
    const record = {
      object, geometry: object.geometry,
      onDispose: () => { assert.ok(live.delete(record), 'each pass retires exactly once'); },
      dispose: () => { material.removeEventListener('dispose', remove); record.onDispose(); },
    };
    const remove = () => record.dispose();
    material.addEventListener('dispose', remove);
    live.add(record);
    return record;
  } };
  const close = trackRenderObjectLifetime(objects);
  return { material, live, create: objects.createRenderObject, close };
}

test('streaming across a ring retires every near and micro pass after attribute disposal', async () => {
  const batches = new NearTerrainBatches(new Group());
  const { create, live, close, material } = sharedPasses();
  const neighbour = new Mesh(new BufferGeometry(), material);
  batches.add(neighbour);
  const kept = create(neighbour);
  for (let i = 0; i < 64; i++) {
    // A chunk can be a group. The leaves still have parents when the chunk
    // has been removed, and transparent leaves are never static casters.
    const chunk = new Group(), solid = new Mesh(new BufferGeometry(), material);
    const glass = new Mesh(new BufferGeometry(), new MeshBasicMaterial({ transparent: true }));
    chunk.add(solid, glass);
    batches.add(chunk);
    const passes = [create(solid), create(solid), create(glass)];
    const gpuCleanup = () => { for (const p of passes) assert.ok(live.has(p)); };
    for (const m of [solid, glass]) m.geometry.addEventListener('dispose', gpuCleanup);
    batches.remove(chunk);
    for (const m of [solid, glass]) m.geometry.dispose();
    await Promise.resolve();
    assert.deepEqual([...live], [kept]);
    glass.material.dispose();
  }
  close();
  assert.equal(live.size, 0);
  material.dispose();
});

test('terrain pool reuse, fades and unrelated scene meshes keep their passes until removal', async () => {
  const { create, live, close, material } = sharedPasses();
  const near = new NearTerrainBatches(new Group()), layer = new Group();
  const chunk = new Mesh(), slot = new Mesh(), unrelated = new Mesh();
  slot.userData.terrainCoverage = {};
  near.add(chunk);
  layer.add(slot);
  const passes = [create(chunk), create(slot), create(unrelated)];
  for (const m of [chunk, slot, unrelated]) m.geometry.dispose();
  await Promise.resolve();
  assert.deepEqual([...live], passes);
  near.remove(chunk);
  layer.remove(slot);
  chunk.geometry.dispose();
  slot.geometry.dispose();
  // A return visit before the queued cleanup must preserve the reattached slot.
  layer.add(slot);
  await Promise.resolve();
  assert.deepEqual([...live], passes.slice(1));
  layer.remove(slot);
  slot.geometry.dispose();
  slot.geometry.dispose();
  await Promise.resolve();
  assert.deepEqual([...live], [passes[2]]);
  // Reusing the geometry creates a fresh pass. A synchronous material
  // disposal during teardown must not be repeated by the queued cleanup.
  layer.add(slot);
  create(slot);
  layer.remove(slot);
  slot.geometry.dispose();
  material.dispose();
  await Promise.resolve();
  assert.equal(live.size, 0);
  close();
});

test('replacing distant builds retires only the removed instance sharing the box geometry', async () => {
  const { create, live, material, close } = sharedPasses();
  const geometry = new BufferGeometry(), group = new Group();
  const make = () => {
    const m = new InstancedMesh(geometry, material, 2);
    m.userData.authoredCoverage = {};
    group.add(m);
    return m;
  };
  const old = make(), next = make();
  create(old);
  const kept = create(next);
  old.removeFromParent();
  old.dispose();
  await Promise.resolve();
  assert.deepEqual([...live], [kept]);
  next.removeFromParent();
  next.dispose();
  await Promise.resolve();
  assert.equal(live.size, 0);
  close();
  geometry.dispose();
  material.dispose();
});

test('old terrain passes leave no private bind groups on shared textures', async () => {
  const batches = new NearTerrainBatches(new Group());
  const shadow = {}, surface = {}, gone = {};
  const data = new WeakMap<object, { bindGroups: Set<object> }>();
  for (const texture of [shadow, surface]) data.set(texture, { bindGroups: new Set() });
  const group = (shared: boolean) => {
    const groupNode = { shared };
    const bindings = [
      { groupNode },
      ...[shadow, surface, shadow, gone].map(texture => ({ groupNode, isSampledTexture: true, texture })),
    ];
    const g = { bindings };
    for (const texture of [shadow, surface]) data.get(texture)!.bindGroups.add(g);
    return g;
  };
  const frame = group(true);
  const objects = {
    bindings: { textures: { data } },
    createRenderObject(object: Mesh) {
      return {
        object, geometry: object.geometry, _bindings: [frame, group(false)],
        dispose() { this.onDispose(); },
        onDispose() {},
      };
    },
  };
  const close = trackRenderObjectLifetime(objects);
  const retained = new Mesh(), old = new Mesh();
  batches.add(retained);
  batches.add(old);
  const keep = objects.createRenderObject(retained);
  for (let i = 0; i < 256; i++) objects.createRenderObject(old);
  batches.remove(old);
  old.geometry.dispose();
  await Promise.resolve();
  for (const texture of [shadow, surface]) {
    const remaining = data.get(texture)!.bindGroups;
    assert.equal(remaining.size, 2);
    assert.ok(remaining.has(frame) && remaining.has(keep._bindings[1]));
  }
  close();
  for (const texture of [shadow, surface]) {
    assert.deepEqual([...data.get(texture)!.bindGroups], [frame]);
  }
  assert.ok(!data.has(gone), 'retiring a pass must not resurrect disposed texture state');
});

test('retired Three samplers stop listening to the texture, including lazy pass bindings', () => {
  const atlas = new Texture();
  const group = (shared: boolean) => ({
    bindings: [new Sampler('sampler', atlas), new SampledTexture('map', atlas)]
      .map(b => Object.assign(b, { groupNode: { shared } })),
  });
  const frame = group(true), pass = group(false);
  const objects = {
    createRenderObject() {
      const record = {
        _bindings: null as (typeof pass)[] | null,
        dispose() { record.onDispose(); },
        // Three may call getBindings() for the first time in deleteForRender.
        onDispose() { record._bindings = [frame, pass]; },
      };
      return record;
    },
  };
  const close = trackRenderObjectLifetime(objects);
  objects.createRenderObject();
  close();
  for (const b of pass.bindings) {
    assert.equal(b.texture, null);
    b.version = 7;
  }
  for (const b of frame.bindings) {
    assert.equal(b.texture, atlas);
    b.version = 7;
  }
  atlas.dispose();
  for (const b of pass.bindings) assert.equal(b.version, 7);
  for (const b of frame.bindings) assert.equal(b.version, -1);
});
