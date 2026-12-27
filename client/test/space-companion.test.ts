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

test('turning in place, zooming and changing perspective leave a grounded pet where it stood', () => {
  const player = { x: 24, y: 2, z: 24 };
  for (const first of [true, false]) {
    const motion = new CompanionMotion();
    assert.ok(motion.update(1 / 60, player, 0, false, first, ground, .65));
    const { x, z } = motion;
    for (let i = 1; i <= 120; i++) {
      assert.ok(motion.update(1 / 60, player, i * Math.PI / 30, false, i <= 60 ? first : !first,
        ground, .65, i <= 30 ? 1 : .4));
      assert.equal(motion.x, x);
      assert.equal(motion.z, z);
      assert.equal(motion.speed, 0);
    }
  }
});

test('turning during a walk or while the pet catches up does not steer it', () => {
  const player = { x: 24, y: 2, z: 24 };
  const straight = new CompanionMotion();
  const turning = new CompanionMotion();
  for (let i = 0; i <= 180; i++) {
    if (i > 0 && i <= 90) player.z -= 5 / 60;
    straight.update(1 / 60, player, 0, false, false, ground, .65);
    turning.update(1 / 60, player, i * Math.PI / 60, false, false, ground, .65);
    assert.equal(turning.x, straight.x);
    assert.equal(turning.z, straight.z);
    assert.equal(turning.speed, straight.speed);
    if (i === 90) assert.ok(turning.speed > 0);
  }
  assert.equal(turning.speed, 0);
  const gap = Math.hypot(turning.x - player.x, turning.z - player.z);
  assert.ok(gap > 1 && gap < 2);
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
  // Across the seam the owner is still close. Wait until they actually walk away.
  assert.equal(motion.speed, 0);
  player.x = 3;
  player.z = 3;
  assert.ok(tick());
  assert.ok(Math.abs(wrappedAxisDelta(x, motion.x, TORUS_SIZE_X)) < .21);
  assert.ok(Math.abs(wrappedAxisDelta(z, motion.z, TORUS_SIZE_Z)) < .21);
  assert.ok(motion.speed > 0 && motion.speed < 1, 'start gently instead of jumping to a run');
  for (let i = 0; i < 90; i++) tick();
  assert.equal(motion.speed, 0);
  assert.ok(motion.x > 1 && motion.x < player.x && motion.z > 1 && motion.z < player.z);
  player.x = 300;
  player.z = 100;
  tick(true);
  assert.ok(Math.hypot(motion.x - player.x, motion.z - player.z) < 1.5);
  assert.equal(motion.speed, 0);
  assert.equal(motion.y, 2);
});

test('sprint flight keeps the companion seated on the left, facing forward through turns', () => {
  const motion = new CompanionMotion();
  const player = { x: 24, y: 20, z: 120 };
  motion.update(1 / 60, player, 0, true, true, ground, .65);
  for (let i = 1; i <= 180; i++) {
    const { x, z } = motion;
    player.z -= 14 * 1.8 / 60;
    const yaw = i * Math.PI / 90;
    motion.update(1 / 60, player, yaw, true, true, ground, .65);
    assert.ok(Math.hypot(motion.x - x, motion.z - z) < 1);
    assert.ok(Math.abs(motion.x - player.x + .46 * Math.cos(yaw)) < 1e-6);
    assert.ok(Math.abs(motion.z - player.z - .46 * Math.sin(yaw)) < 1e-6);
    assert.equal(motion.y, player.y + 1.16);
    assert.equal(motion.yaw, yaw + Math.PI);
    assert.equal(motion.shoulderBlend, 1);
    assert.equal(motion.speed, 0);
  }
});

test('hop on and off the animated shoulder only for flight, staying seated until touchdown', () => {
  const motion = new CompanionMotion();
  const player = { x: 24, y: 2, z: 24 };
  const shoulder = { x: 23.5, y: 3.25, z: 23.875 };
  const tick = (flying: boolean, grounded: boolean, driving = false) =>
    motion.update(1 / 60, player, 0, flying, false, ground, .65, 1, { grounded, driving, shoulder });
  tick(false, true);
  tick(false, false);
  assert.equal(motion.shoulderBlend, 0);
  tick(true, false);
  assert.equal(motion.air?.phase, 'launch');
  for (let i = 0; i < 10; i++) tick(true, false);
  assert.ok(motion.shoulderBlend > 0 && motion.shoulderBlend < 1);
  assert.equal(motion.air?.phase, 'rise');
  for (let i = 0; i < 30; i++) tick(true, false);
  shoulder.z += .25;
  tick(false, false);
  assert.deepEqual([motion.x, motion.y, motion.z], [shoulder.x, shoulder.y, shoulder.z]);
  tick(false, true);
  for (let i = 0; i < 15; i++) tick(false, true);
  assert.equal(motion.air?.phase, 'fall');
  assert.ok(motion.shoulderBlend > 0 && motion.shoulderBlend < 1);
  for (let i = 0; i < 30; i++) tick(false, true);
  assert.equal(motion.shoulderBlend, 0);
  assert.equal(motion.y, 2);
  assert.equal(motion.air, undefined);
  assert.ok(motion.x < player.x);
  tick(true, false, true);
  assert.equal(motion.shoulderBlend, 0);
});

test('a pet detours around a tall wall without crossing solid cells or snapping to the owner', () => {
  const player = { x: 20, y: 2, z: 20 };
  const motion = new CompanionMotion();
  const wall = { ...slab(2, 5), minX: 24, maxX: 25, minZ: 19, maxZ: 22 };
  const world = { ...ground, getTerrainDecorationCollisionBoxesInAABB: (b: typeof wall) =>
    b.maxX > wall.minX && b.minX < wall.maxX && b.maxZ > wall.minZ && b.minZ < wall.maxZ ? [wall] : [] };
  const tick = () => motion.update(.05, player, 0, false, false, world, .65);
  tick();
  player.x = 28;
  let passed = false;
  for (let i = 0; i < 100; i++) {
    const { x, z } = motion;
    assert.ok(tick());
    assert.ok(Math.hypot(motion.x - x, motion.z - z) <= .60001);
    if (motion.x > 23.8 && motion.x < 25.2) {
      assert.ok(motion.z < 18.8 || motion.z > 22.2);
      passed = true;
    }
  }
  assert.ok(passed && motion.x > 26 && motion.speed === 0);
});

test('a blocked pet waits at a gap and resumes on a new bridge, even over ten metres behind', () => {
  const player = { x: 20, y: 2, z: 20 };
  const motion = new CompanionMotion();
  let bridge = false;
  const world = { ...ground, getStandardCollisionBoxesInAABB: (b: { minX: number; maxX: number }) =>
    !bridge && b.minX >= 23 && b.maxX <= 26 ? [] : ground.getStandardCollisionBoxesInAABB() };
  const tick = () => motion.update(1 / 30, player, 0, false, false, world, .65);
  tick();
  player.x = 37;
  for (let i = 0; i < 90; i++) {
    assert.ok(tick());
    assert.ok(motion.x < 23.21);
  }
  assert.equal(motion.speed, 0);
  bridge = true;
  for (let i = 0; i < 120; i++) {
    const x = motion.x;
    assert.ok(tick());
    assert.ok(motion.x - x < .401);
  }
  assert.ok(motion.x > 35 && motion.speed === 0);
});

test('a long blockage recalls the pet after four seconds, clearing the old route and retry timer', () => {
  const player = { x: 20, y: 2, z: 20 };
  const motion = new CompanionMotion();
  const blocked = { ...ground, getStandardCollisionBoxesInAABB: (b: { minX: number; maxX: number }) =>
    b.minX < 25 && b.maxX > 24 ? [slab(1, 5)] : [slab(1, 2)] };
  const tick = () => motion.update(.05, player, 0, false, false, blocked, .65);
  tick();
  player.x = 28;
  for (let i = 0; i < 80; i++) {
    assert.ok(tick());
    assert.ok(motion.x < 24);
  }
  for (let i = 0; i < 25; i++) tick();
  assert.ok(motion.x > 26 && motion.x < 28);
  assert.equal(motion.speed, 0);
  assert.equal(motion.air, undefined);
  player.x += 4;
  tick();
  assert.ok(motion.speed > 0);
});

test('a distant pet waits for touchdown and solid footing, then uses the clear flank', () => {
  const player = { x: 20, y: 2, z: 20 };
  const motion = new CompanionMotion();
  let open = false;
  const world = { ...ground, getStandardCollisionBoxesInAABB: (b: { minX: number; maxX: number }) =>
    b.minX < 24 || (open && b.minX >= 44) ? [slab(1, 2)] : [] };
  const tick = (grounded = true) => motion.update(.05, player, 0, false, false, world, .65, 1, { grounded });
  tick();
  player.x = 45;
  for (let i = 0; i < 20; i++) tick();
  assert.ok(motion.x < 24.21);
  open = true;
  for (let i = 0; i < 10; i++) tick(false);
  assert.ok(motion.x < 24.21);
  tick();
  assert.ok(motion.x > player.x && motion.x < player.x + 1.5);
  assert.equal(motion.speed, 0);
});

test('a lost support surface can recover even if the pet is inside the normal wait radius', () => {
  const player = { x: 24, y: 2, z: 24 };
  const motion = new CompanionMotion();
  motion.update(.05, player, 0, false, false, ground, .65);
  const broken = { ...ground, getStandardCollisionBoxesInAABB: (b: { minX: number }) =>
    b.minX > player.x + .5 ? [] : [slab(1, 2)] };
  const tick = () => motion.update(.05, player, 0, false, false, broken, .65);
  assert.equal(tick(), false);
  for (let i = 0; i < 85; i++) tick();
  assert.ok(tick() && motion.x < player.x);
});

test('a raised block gets a jumping arc, gravity on the way down and a landing on both surfaces', () => {
  for (const fps of [30, 60, 120]) {
    const player = { x: 20, y: 2, z: 20 };
    const motion = new CompanionMotion();
    const shelf = { ...ground, getStandardCollisionBoxesInAABB: (b: { minX: number; maxX: number }) =>
      b.maxX > 24 && b.minX < 26 ? [slab(1, 3)] : [slab(1, 2)] };
    const tick = () => motion.update(1 / fps, player, 0, false, false, shelf, .65);
    tick();
    player.x = 30;
    let peak = 2;
    const phases: string[] = [];
    const fall: number[] = [];
    for (let i = 0; i < fps * 4; i++) {
      assert.ok(tick());
      const phase = motion.air?.phase;
      if (phase && phase !== phases.at(-1)) phases.push(phase);
      peak = Math.max(peak, motion.y);
      if (motion.x > 23.8 && motion.x < 26.2) assert.ok(motion.y >= 3 - .001);
      if (motion.x > 26 && phase === 'fall') fall.push(motion.y);
      assert.ok(motion.y >= 2);
    }
    assert.deepEqual(phases, ['launch', 'rise', 'fall', 'land', 'fall', 'land']);
    assert.ok(peak > 3.1 && peak < 3.2);
    assert.ok(fall.length > 5 && fall[0] - fall[1] < fall.at(-2)! - fall.at(-1)!);
    assert.equal(motion.y, 2);
    assert.equal(motion.air, undefined);
    assert.ok(motion.x > 28 && motion.speed === 0);
  }
});

test('a single eighth-metre step keeps the normal walking gait', () => {
  const player = { x: 20, y: 2, z: 20 };
  const motion = new CompanionMotion();
  const world = { ...ground, getMicroCollisionBoxesInAABB: (b: { maxX: number }) =>
    b.maxX > 24 ? [slab(2, 2.125)] : [] };
  motion.update(.05, player, 0, false, false, world, .65);
  player.x = 28;
  for (let i = 0; i < 40; i++) {
    motion.update(.05, player, 0, false, false, world, .65);
    assert.equal(motion.air, undefined);
  }
  assert.equal(motion.y, 2.125);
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
