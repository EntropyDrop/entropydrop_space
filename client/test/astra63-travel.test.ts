import assert from 'node:assert/strict';
import test from 'node:test';
import { Scene } from 'three';
import { PlayerPhysics } from '@entropydrop/space-engine/physics/PlayerPhysics.ts';
import { preloadRapierPhysics } from '@entropydrop/space-engine/rapier/loadRapierPhysics.ts';
import { RapierPlayerPhysics } from '@entropydrop/space-engine/rapier/RapierPlayerPhysics.ts';
import { BlockTypes } from '@entropydrop/space-engine/voxel/BlockTypes.ts';
import { World } from '@entropydrop/space-engine/voxel/World.ts';
import { TERRAIN_GENERATOR_ASTRA } from '@entropydrop/space-engine/worldgen/TerrainGenerator.ts';
import { TORUS_SIZE_X as W, TORUS_SIZE_Z as D, wrapX, wrapZ } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { along, astraPlan, directions, type Street } from '@entropydrop/space-engine/worldgen/astra63/AstraPlan.ts';
import { mosaicRadius } from '@entropydrop/space-engine/worldgen/astra63/AstraMosaic.ts';
import { astraAddress, astraCrossings, astraArrival } from '@entropydrop/space-engine/worldgen/astra63/AstraVisits.ts';

const seed = 42;
const solvers = async (world: World) => {
  const rapier = await preloadRapierPhysics();
  return [() => new PlayerPhysics(world), () => new RapierPlayerPhysics(rapier, world, null)];
};

test('Only Astra walkers step over one or two microcells with clear headroom', async () => {
  for (const version of [TERRAIN_GENERATOR_ASTRA, 1]) {
    const world = new World(new Scene(), seed, null, version);
    world.useLiveMicroCollision();
    const players = await solvers(world);
    const floor = 230, z = 1200;
    // Keep the fixtures in the air above all generated terrain.
    for (const [index, height] of [1, 2, 3, 2].entries()) {
      const wall = 6000 + index * 8, ceiling = index === 3;
      for (let x = wall - 3; x < wall + 4; x++) {
        world.setBlock(x, floor - 1, z, BlockTypes.COLOR_BLOCK, false);
        if (ceiling) world.setBlock(x, floor + 2, z, BlockTypes.COLOR_BLOCK, false);
        if (x < wall) continue;
        for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) for (let k = 0; k < height; k++) {
          assert.ok(world.setMicroBlock(x * 8 + i, floor * 8 + k, z * 8 + j));
        }
      }
      for (const make of players) {
        const p = make();
        p.setInitialPosition(wall - 1, floor, z + .5);
        for (let i = 0; i < 36; i++) p.update(1 / 60, {forward: true}, -Math.PI / 2);
        const climbs = version === TERRAIN_GENERATOR_ASTRA && height <= 2 && !ceiling;
        assert.equal(p.position.x > wall + .5, climbs, `${version}, height ${height}, ceiling ${ceiling}`);
        if (!climbs) assert.ok(p.position.x + p.width / 2 <= wall + .001);
        assert.ok(Math.abs(p.position.y - floor - (climbs ? height / 8 : 0)) < .001);

        if (version !== TERRAIN_GENERATOR_ASTRA || ceiling) continue;
        p.setInitialPosition(wall + 1, floor + height / 8, z + .5);
        let airborne = false;
        for (let i = 0; i < 36; i++) {
          p.update(1 / 60, {forward: true}, Math.PI / 2);
          if (!p.isOnGround) airborne = true;
        }
        assert.equal(airborne, height > 2, 'Only small drops should follow the tread');
        assert.ok(p.position.x < wall - .5);
        assert.ok(Math.abs(p.position.y - floor) < .001);
        p.update(1 / 60, {jump: true}, 0);
        assert.ok(!p.isOnGround && p.position.y > floor + .1, 'Jumping must leave the ground');
      }
    }
  }
});

type Crossing = {road: Street; axis: 'x' | 'z'; at: number; next?: number; key?: string};

// Enumerate independent of the four suggested visits. Group close intersections
// so the test must follow the actual bend and cross the same plane twice.
function everyCrossing() {
  const sections: Crossing[] = [];
  for (const road of astraPlan(seed).streets) {
    for (let i = 1; i < road.points.length; i++) {
      const a = road.points[i - 1], b = road.points[i];
      for (const axis of ['x', 'z'] as const) {
        const size = axis === 'x' ? W : D;
        const first = Math.floor(a[axis] / size + .5), last = Math.floor(b[axis] / size + .5);
        if (first === last) continue;
        const at = a.s + (b.s - a.s) * ((Math.max(first, last) - .5) * size - a[axis]) / (b[axis] - a[axis]);
        const prev = sections.at(-1);
        if (prev && prev.road === road && prev.axis === axis && at - prev.at < 34) prev.next = at;
        else sections.push({road, at, axis});
      }
    }
  }
  assert.equal(sections.filter(s => s.road.owner >= 0).length, 14);
  assert.equal(sections.reduce((n, s) => n + (s.next ? 2 : 1), 0), 28);
  return sections;
}

function traverse(p: PlayerPhysics, section: Crossing, dir: number, hz: number, sprint: boolean) {
  const {road, at, next, axis, key} = section;
  const visit = dir === 1 && key ? astraArrival(seed, key) : undefined;
  const target = next ?? at, period = axis === 'x' ? W : D;
  // The promenade closes exactly on Z=0. Let a walker continue through
  // the end of a loop. On a branch, leave room for the 1.6 m sight line.
  const first = road.points[0], last = road.points.at(-1)!;
  const closed = Math.hypot(first.x - last.x, first.z - last.z) < .01;
  const point = (s: number) => along(road, closed ? (s % road.length + road.length) % road.length : s);
  const reach = closed ? 17 : Math.min(17, at - 2, road.length - target - 2);
  assert.ok(reach > 4);
  let arc = dir === 1 ? at - (visit ? 12 : reach) : target + reach;
  const end = dir === 1 ? target + reach : at - reach;
  const start = point(arc);
  p.isSprinting = sprint;
  p.setInitialPosition(visit?.x ?? wrapX(start.x + W/2), visit?.y ?? Math.ceil(start.y * 8)/8 + .125,
    visit?.z ?? wrapZ(start.z + D/2));
  const label = `${p.constructor.name} road ${road.id} direction ${dir} ${hz}Hz sprint ${sprint}`;
  let cell = Math.floor(p.position[axis] / period), crossings = 0;
  let count = 0;
  while (dir * (end - arc) > 0 && count++ < hz * 22) {
    const q = point(arc + dir * 1.6);
    const {x, y, z} = p.position;
    let dx = q.x + W/2 - x, dz = q.z + D/2 - z;
    dx -= Math.round(dx / W) * W;
    dz -= Math.round(dz / D) * D;
    assert.ok(Math.abs(Math.hypot(dx, dz) - 1.6) < .5, 'Off course ' + label);
    p.update(1/hz, {forward: true}, Math.atan2(-dx, -dz));
    const distance = Math.hypot(p.position.x - x, p.position.z - z);
    assert.ok(distance > .0001, 'Stopped ' + label + ' at ' + arc);
    assert.ok(Math.abs(y - p.position.y) <= .251, 'Vertical discontinuity ' + label);
    arc += dir * distance;
    assert.ok(Math.abs(point(arc).y - p.position.y) < .5, 'Missing pavement ' + label);
    const now = Math.floor(p.position[axis] / period);
    if (now !== cell) crossings++;
    cell = now;
  }
  assert.ok(dir * (end - arc) <= 0, label);
  assert.equal(crossings, next ? 2 : 1, label);
}

test('Walk and sprint across published ring chunks in both directions without stopping', async () => {
  const full = process.env.ASTRA_WALK_ALL === '1';
  const sections = full ? everyCrossing() : astraCrossings(seed);
  assert.equal(sections.length, full ? 27 : 4);
  const world = new World(new Scene(), seed, null, TERRAIN_GENERATOR_ASTRA);
  world.setRenderDistance(3, 3);
  world.setDistantSurfaceEnabled(false);
  const players = await solvers(world);
  const rates: [number, boolean][] = full ? [
    [60, false], [20, true], [100, true], [10, false], [10, true], [120, false],
    [60, true], [30, true], [120, true], [40, false], [24, false], [90, true],
  ] : [[60, false], [100, true]];
  for (const section of sections) {
    const mid = along(section.road, (section.at + (section.next ?? section.at)) / 2);
    // Use the rendered collision partitions a player actually walks on.
    assert.ok((await world.preloadTerrainAoi(mid.x + W/2, mid.z + D/2)).ready);
    for (const make of players) for (const dir of [1, -1]) for (const [hz, sprint] of rates) {
      traverse(make(), section, dir, hz, sprint);
    }
  }
});

type CourtRun = {
  key: string; x: number; y: number; z: number;
  radius: number; dir: number; hz: number; sprint: boolean;
  lateral: number; passage: boolean;
};

function crossCourt(p: PlayerPhysics, run: CourtRun) {
  const {key, x, y, z, dir, hz, sprint, lateral, passage} = run;
  const radius = run.radius + lateral;
  const label = [key, passage ? 'gate' : 'ring', lateral, dir, hz, p.constructor.name].join(' ');
  const start = .37;
  const local = (position: number, length: number) => position - Math.round(position / length) * length;
  const point = (s: number) => {
    if (passage) return {x: lateral, z: (s - 15) * dir};
    const a = start + s / radius * dir;
    return {x: radius * Math.cos(a), z: radius * Math.sin(a)};
  };
  const from = point(0);
  p.isSprinting = sprint;
  p.setInitialPosition(wrapX(x + W/2 + from.x), y, wrapZ(z + D/2 + from.z));
  const length = passage ? 30 : Math.PI * 2 * radius;
  let arc = 0, metres = 0, lateralMax = 0, riseMax = 0, steps = 0;
  while (arc < length && steps++ < hz * 45) {
    const u = local(p.position.x - W/2 - x, W), v = local(p.position.z - D/2 - z, D);
    const target = point(arc + 1.35);
    p.update(1 / hz, {forward: true}, Math.atan2(u - target.x, v - target.z));
    const a = local(p.position.x - W/2 - x, W), b = local(p.position.z - D/2 - z, D);
    // Signed component along the route. A push sideways alone fails the test.
    const progress = dir * (passage ? b - v : radius * Math.atan2(u*b - v*a, u*a + v*b));
    assert.ok(progress > .0001, 'Blocked ' + label + ' at ' + arc);
    const offset = passage ? a - lateral : Math.hypot(a, b) - radius;
    metres += Math.hypot(a - u, b - v);
    arc += progress;
    lateralMax = Math.max(lateralMax, Math.abs(offset));
    riseMax = Math.max(riseMax, Math.abs(p.position.y - y));
    assert.ok(lateralMax < .3 && riseMax < .01, 'Uneven paving ' + label + ' at ' + arc);
  }
  assert.ok(arc >= length, 'Cannot finish ' + label);
  return {label, steps, metres, lateralMax, riseMax};
}

test('Walk the exposed mosaic bands and pass under the three arch ribs', async () => {
  const full = process.env.ASTRA_WALK_ALL === '1';
  const world = new World(new Scene(), seed, null, TERRAIN_GENERATOR_ASTRA);
  world.setRenderDistance(3, 3);
  world.setDistantSurfaceEnabled(false);
  const players = await solvers(world);
  const rates: [number, boolean][] = full ? [[60, false], [10, true], [120, true]] : [[60, false]];
  for (const town of astraPlan(seed).towns) {
    if (!full && !['arches', 'wave', 'globe'].includes(town.art)) continue;
    const {x, y, z, key} = town;
    assert.ok((await world.preloadTerrainAoi(x + W/2, z + D/2)).ready);
    const radius = mosaicRadius(town);
    for (const make of players) for (const dir of [1, -1]) for (const [hz, sprint] of rates) {
      for (const passage of (town.art === 'arches' ? [false, true] : [false])) {
        const dx = passage ? 2 : .75;
        for (const lateral of (full ? [-dx, 0, dx] : [0])) {
          crossCourt(make(), {key, x, y, z, radius, dir, hz, sprint, lateral, passage});
        }
      }
    }
  }
});

test('Walk from the street to the top floor, out onto balconies and back to the street', async () => {
  const full = process.env.ASTRA_WALK_ALL === '1';
  const map = astraPlan(seed);
  const world = new World(new Scene(), seed, null, TERRAIN_GENERATOR_ASTRA);
  world.setRenderDistance(3, 3);
  world.setDistantSurfaceEnabled(false);
  const players = await solvers(world);
  const sites = ['meridian-01-03', 'aerostat-09-05'];
  if (full) sites.push(
    'aerostat-06-01', 'cedar-05-01', 'corona-02-07', 'folio-03-02', 'lotus-01-03',
    'overture-10-01', 'archway-03-10', 'albatross-02-06', 'ibex-10-02', 'needle-08-02',
    'regatta-14-06', 'parallax-01-03', 'silk-12-04', 'surf-02-07', 'spark-01-01',
  );
  for (const key of sites) {
    const lot = map.lots.find(l => astraAddress(l) === key)!;
    assert.ok(lot.floors > 1);
    const arrival = astraArrival(seed, key)!;
    assert.ok((await world.preloadTerrainAoi(arrival.x, arrival.z)).ready);
    const {x: nx, z: nz} = directions[lot.facing];
    const u = -lot.facade/2 + (lot.kind === 'tower' ? 2 : 1);
    const v = lot.depth - (lot.kind === 'tower' ? 7 : 6);
    const path: [number, number, number][] = [[0, v-.625, 0]];
    for (let k = 0; k < lot.floors-1; k++) {
      const h = k*4;
      path.push([u+.625, v-.625, h], [u+.625, v+3.75, h+2], [u+2.25, v+3.75, h+2],
        [u+2.25, v-.625, h+4], [0, v-.625, h+4]);
      if (['villa', 'inn', 'arcade'].includes(lot.kind)) {
        path.push([0, -.625, h+4], [0, v-.625, h+4]);
        if (lot.tint & 1) path.push([0, lot.depth+.625, h+4], [0, v-.625, h+4]);
      }
    }
    path.push(...path.slice(0, -1).reverse(), [0, -3, 0]);
    for (const make of players) for (const hz of full ? [20, 30, 60] : [60]) {
      const p = make();
      p.setInitialPosition(arrival.x, arrival.y, arrival.z);
      const delta = (v: number, size: number) => v - Math.round(v / size) * size;
      for (const [a, b, height] of path) {
        const x = W/2 + lot.x + nz*a + nx*(lot.depth/2-b);
        const z = D/2 + lot.z - nx*a + nz*(lot.depth/2-b);
        // Release forward before each turn, allowing for the controller's
        // braking distance. Never move the player directly after arrival.
        for (let k = 0; k < hz*6; k++) {
          const dx = delta(x-p.position.x, W), dz = delta(z-p.position.z, D);
          if (Math.hypot(dx, dz) < Math.max(.11, .34-4.625/hz)) break;
          p.update(1/hz, {forward: true}, Math.atan2(-dx, -dz));
        }
        for (let j = 0; j < Math.floor(.36*hz); j++) p.update(1/hz, {}, 0);
        const label = [key, p.constructor.name, hz, a, b, height].join(' ');
        assert.ok(Math.hypot(delta(x-p.position.x, W), delta(z-p.position.z, D)) < .225, label);
        assert.ok(Math.abs(p.position.y-lot.town.y-height) < .13, label);
      }
    }
  }
});
