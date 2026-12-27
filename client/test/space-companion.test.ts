import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TORUS_SIZE_X, TORUS_SIZE_Z } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { CompanionView } from '../src/bootstrap/CompanionView.ts';
import { fetchCompanion, SpaceCompanion } from '../src/bootstrap/SpaceCompanion.ts';
import { companionFloor, CompanionMotion } from '../src/engine/render/CompanionMotion.ts';
import { wrappedAxisDelta } from '../src/engine/render/RemotePlayerMotion.ts';

const slab = (minY: number, maxY: number) => ({ minY, maxY, minX: 0, maxX: 1, minZ: 0, maxZ: 1 });
const ground = {
  getStandardCollisionBoxesInAABB: () => [slab(1, 2)],
  getMicroCollisionBoxesInAABB: () => [],
  getTerrainDecorationCollisionBoxesInAABB: () => [],
};

const pet = { id: 'p', revision: 2, is_public: true, schema_version: 1, species: 'dog', name: 'Bean', config: { preset: 'corgi' } };

test('a saved companion requires explicit publication, a matching account and a bounded v1 response', async () => {
  const signal = new AbortController().signal;
  const read = (value: unknown, owner_id = 'owner') =>
    fetchCompanion('https://example.invalid/', 'owner', signal, async (url, init) => {
      assert.equal(String(url), 'https://example.invalid/api/pets/primary');
      assert.equal(init?.signal, signal);
      assert.equal(init?.cache, 'no-store');
      return Response.json({ owner_id, pet: value });
    });
  assert.equal(await read(null), null);
  for (const is_public of [false, undefined, null, 1, 'true']) {
    assert.equal(await read({ ...pet, is_public }), null);
  }
  assert.deepEqual(await read(pet), pet);
  await assert.rejects(read(pet, 'another-account'));
  await assert.rejects(read({ ...pet, schema_version: 2 }));
  await assert.rejects(read({ ...pet, config: { data: 'x'.repeat(32768) } }));
});

test('a focus refresh removes a companion that became private even without a revision change', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  let is_public = true;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ owner_id: 'owner', pet: { ...pet, is_public } }));
  const dispose = t.mock.fn();
  const create = t.mock.method(CompanionView, 'create', async () => ({ dispose }));
  const changes: [string | null, boolean][] = [];
  const companion = new SpaceCompanion({} as never, {} as never, 'https://example.invalid', 'owner',
    (name, failed) => changes.push([name, failed]));
  t.after(() => companion.dispose());
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(changes, [['Bean', false]]);
  is_public = false;
  window.dispatchEvent(new Event('focus'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(changes, [['Bean', false], [null, false]]);
  assert.equal(dispose.mock.callCount(), 1);
  assert.equal(create.mock.callCount(), 1);
});

test('footing respects terrain, microsteps, decoration footprints, headroom and unloaded cells', () => {
  const sample = (a: number, b: number) => companionFloor({ ...ground,
    getMicroCollisionBoxesInAABB: () => [slab(2, 2.125)],
    getTerrainDecorationCollisionBoxesInAABB: () => [slab(a, b)],
  }, .5, 2, .5, .65);
  assert.equal(sample(1.5, 2), 2.125);
  assert.equal(sample(2.125, 2.375), 2.375);
  assert.equal(sample(2.5, 4), null);
  assert.equal(companionFloor({ ...ground, getStandardCollisionBoxesInAABB: () => [] }, .5, 2, .5, .65), null);
});

test('shortest path across both seams, catch-up, grounding, rest and first person', () => {
  const motion = new CompanionMotion();
  const player = { x: TORUS_SIZE_X - 1.3, y: 2, z: TORUS_SIZE_Z - .6 };
  const tick = (first = false) => motion.update(1 / 60, player, 0, false, first, ground, .65);
  assert.ok(tick());
  const x = motion.x, z = motion.z;
  player.x = 1;
  player.z = 1;
  assert.ok(tick());
  assert.ok(Math.abs(wrappedAxisDelta(x, motion.x, TORUS_SIZE_X)) < .21);
  assert.ok(Math.abs(wrappedAxisDelta(z, motion.z, TORUS_SIZE_Z)) < .21);
  assert.ok(motion.speed > 0);
  for (let i = 0; i < 90; i++) tick();
  assert.equal(motion.speed, 0);
  player.x = 300;
  player.z = 100;
  tick(true);
  assert.ok(Math.abs(motion.x - 298.53) < 1e-6);
  assert.ok(motion.z < player.z);
  assert.equal(motion.y, 2);
  player.y = 20;
  assert.ok(motion.update(.05, player, 0, true, false, ground, .65));
  assert.ok(motion.y > 20 && motion.y < 21);
});

test('an airborne spawn keeps the preferred flank and a narrow view keeps the pet on screen', () => {
  const player = { x: 24, y: 2, z: 24 };
  const motion = new CompanionMotion();
  const empty = { ...ground, getStandardCollisionBoxesInAABB: () => [] };
  for (let i = 0; i < 11; i++) assert.equal(motion.update(.016, player, 0, false, true, empty, .6), false);
  assert.ok(motion.update(.016, player, 0, false, true, ground, .6, .4));
  assert.ok(motion.x < player.x && player.x - motion.x < .4 * (player.z - motion.z));
  const other = new CompanionMotion();
  const wall = { ...ground, getStandardCollisionBoxesInAABB: ({ minX }: { minX: number }) =>
    minX < player.x ? [slab(2, 4)] : [slab(1, 2)] };
  assert.ok(other.update(.016, player, 0, false, true, wall, .6));
  assert.ok(other.x > player.x);
});

test('offline launch requires a fresh public appearance and discards identifying metadata', async () => {
  const { parseOfflinePet } = await import('../src/bootstrap/OfflinePet.ts');
  const appearance = { species: 'cat', config: { preset: 'calico' } };
  const payload = { ...appearance, schema_version: 1, nonce: 'a', expires: 1050, owner: 'ignored', name: 'ignored' };
  const raw = JSON.stringify({ ...payload, is_public: true });
  assert.deepEqual(parseOfflinePet(raw, 'a', 1000), appearance);
  for (const is_public of [false, undefined, null, 1, 'true']) {
    assert.equal(parseOfflinePet(JSON.stringify({ ...payload, is_public }), 'a', 1000), null);
  }
  assert.equal(parseOfflinePet(raw, 'b', 1000), null);
  assert.equal(parseOfflinePet(raw, 'a', 1050), null);
  assert.equal(parseOfflinePet('invalid', 'a', 10), null);
  assert.equal(parseOfflinePet(null, 'a', 10), null);
});
