// Run from the workspace root with Node and the engine TypeScript test loader.
// This intentionally exercises the generated volumes, including the micro cells.
import assert from 'node:assert/strict';
import { TORUS_SIZE_X as W, TORUS_SIZE_Z as D } from '../../engine/src/torus/TorusWorld.ts';
import { buildAtomicConfig } from '../../engine/src/worldgen/atomic/AtomicGenerator.ts';
import { mosaicPeriods, mosaicRadius, mosaicTile } from '../../engine/src/worldgen/astra63/AstraMosaic.ts';
import { brass, livery, tone } from '../../engine/src/worldgen/astra63/AstraKit.ts';
import { castSculpture } from '../../engine/src/worldgen/astra63/AstraModels.ts';
import { astraPlan, along, directions } from '../../engine/src/worldgen/astra63/AstraPlan.ts';
import { rasterizeAstra } from '../../engine/src/worldgen/astra63/AstraRaster.ts';
import { astraAddress, astraArrival, astraCrossings } from '../../engine/src/worldgen/astra63/AstraVisits.ts';

const seed = Number(process.argv[2] ?? 42);
assert.ok(Number.isSafeInteger(seed));
const plan = astraPlan(seed);
const edge = 32, layer = edge * edge;
const generate = (x, z, near) => rasterizeAstra(buildAtomicConfig(seed, x, z, edge, edge), near, !near);

/** Straddle each seam, then request the same area with the opposite origin.
 * The two 32 m tiles overlap by 24 m. Check every column along both axes
 * and repeat on all four pieces of the shared square at the corners. */
function seams(near) {
  let columns = 0, rows = 0, microBricks = 0;
  const compare = (x, z, dx, dz) => {
    const a = generate(x - dx / 2, z - dz / 2, near);
    const b = generate(x + dx / 2, z + dz / 2, near);
    const colors = patch => patch.palette.map(m => m.color * 256 + m.materialId);
    const ca = colors(a), cb = colors(b);
    assert.equal(a.ceiling, b.ceiling);
    columns += (edge - dx) * (edge - dz);
    rows++;
    for (let h = 0; h < a.ceiling; h++) {
      for (let j = dz; j < edge; j++) {
        for (let i = dx; i < edge; i++) {
          const left = h * layer + j * edge + i, right = left - dz * edge - dx;
          const m = a.cells[left], n = b.cells[right];
          if (m || n) {
            if (m && n && ca[m] === cb[n]) continue;
          } else {
            if (!near) continue;
            const ma = a.mBricks.get(left), mb = b.mBricks.get(right);
            if (!ma && !mb) continue;
            microBricks++;
            if (ma && mb && Buffer.from(ma.buffer).equals(Buffer.from(mb.buffer))) continue;
          }
          assert.fail(`Mismatch at crop (${x},${z}), local (${i},${h},${j}), near=${near}`);
        }
      }
    }
  };
  for (let z = -D / 2 + 16; z < D / 2; z += edge) compare(-W / 2, z, 8, 0);
  for (let x = -W / 2 + 16; x < W / 2; x += edge) compare(x, -D / 2, 0, 8);
  compare(-W / 2, -D / 2, 8, 8);
  return { rows, columns, microBricks };
}

/** A micro cell per step. Follow eleven parallel paths all the way out to
 * the inside of the kerb so a lamp foot on a diagonal path cannot hide
 * between probes. Limit the tile cache to run this on smaller machines. */
function inspectRoads() {
  let count = 0, length = 0, maxRise = 0, maxGrade = 0;
  const lanes = [0, -0.18, 0.18, -0.38, 0.38, -0.58, 0.58, -0.74, 0.74, -0.84, 0.84];
  const tiles = new Map();
  function surface(x, y, z, clearance) {
    const tx = Math.floor(x / edge) * edge, tz = Math.floor(z / edge) * edge;
    const key = tx + ',' + tz;
    let patch = tiles.get(key);
    if (!patch) {
      patch = generate(tx + 16, tz + 16, true);
      if (tiles.size >= 12) tiles.delete(tiles.keys().next().value);
      tiles.set(key, patch);
    }
    const index = Math.floor(x) - tx + (Math.floor(z) - tz) * edge;
    const micro = (Math.floor(x * 8) & 7) + ((Math.floor(z * 8) & 7) << 3);
    const expected = Math.round(y * 8);
    let top = 0;
    for (let h = expected - 9; h < expected + clearance; h++) {
      const at = index + (h >> 3) * layer;
      if (patch.cells[at] || patch.mBricks.get(at)?.[micro + ((h & 7) << 6)]) top = h + 1;
    }
    return top;
  }
  for (const road of plan.streets) {
    const last = new Int16Array(lanes.length);
    length += road.length;
    for (let i = 1; i < road.points.length; i++) {
      const a = road.points[i - 1], b = road.points[i];
      maxGrade = Math.max(maxGrade, Math.abs(b.y - a.y) / (b.s - a.s));
    }
    for (let s = 0; s <= road.length; s += 0.125) {
      const p = along(road, s);
      for (let i = 0; i < lanes.length; i++) {
        const lateral = lanes[i];
        const x = p.x - lateral * p.tz * road.radius;
        const z = p.z + lateral * p.tx * road.radius;
        const top = surface(x, p.y, z, lateral ? 16 : 24);
        if (!top || Math.abs(top - p.y * 8) > 4.5) {
          assert.fail(`Street ${road.id} at ${s} m, lane ${lateral}, surface ${top / 8}, expected ${p.y}`);
        }
        if (last[i]) maxRise = Math.max(maxRise, Math.abs(top - last[i]) / 8);
        last[i] = top;
        count++;
      }
    }
  }
  assert.ok(maxRise <= .375 && maxGrade < .105);
  return { count, interval: 0.125, lanes: lanes.length, metres: Math.round(length * 1000) / 1000, maxRise, maxGrade };
}

/** Compare actual neighbours in both grid directions, including across
 * raster borders. Lane samples alone can jump sideways at a sharp corner. */
function inspectNeighbours() {
  const tiles = new Set();
  for (const road of plan.streets) {
    for (let s = 0; s <= road.length + 1; s++) {
      const p = along(road, Math.min(s, road.length));
      const r = road.radius + 2;
      for (const dx of [-r, r]) for (const dz of [-r, r]) {
        const x = Math.floor((p.x+dx) / edge) & (W/edge-1);
        const z = Math.floor((p.z+dz) / edge) & (D/edge-1);
        tiles.add(x*D/edge + z);
      }
    }
  }
  const side = edge+2, stride = side*8, slice = side*side;
  const heights = new Int16Array(stride*stride);
  let samples = 0, pairs = 0, maxRise = 0, wraps = 0;
  const histogram = {}, examples = [];
  for (const key of tiles) {
    const x0 = Math.floor(key*edge/D)*edge, z0 = (key%(D/edge))*edge;
    const r = rasterizeAstra(buildAtomicConfig(seed, x0 + edge/2 + 1, z0 + edge/2 + 1, side, side), true);
    heights.fill(0);
    for (let z = 0; z <= edge; z++) for (let x = 0; x <= edge; x++) {
      const s = plan.sample(x0+x, z0+z);
      if (!s.road || s.distance > s.road.radius+.75 || s.apron) continue;
      const y = Math.round(s.height*8), col = x+z*side, base = (x+z*stride)*8;
      for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) {
        const u = (i-3.5)/8, v = (j-3.5)/8;
        // At bends measure against the finite centreline segments directly,
        // independently of the tangent used for rasterising the markings.
        if (s.distance > s.road.radius*.9-.71
          && plan.clearsPavement(x0+x+.5+u, z0+z+.5+v, -s.road.radius*.1)) continue;
        let top = 0;
        for (let h = y+14; h >= y-5; h--) {
          const index = col + (h>>3)*slice;
          if (r.cells[index] || r.mBricks.get(index)?.[i+j*8+(h&7)*64]) { top = h+1; break; }
        }
        if (Math.abs(top-y)>4) throw Error('Surface at '+[s.road.id,x0+x+i/8,z0+z+j/8,top/8,y/8]);
        heights[base+i+stride*j] = top;
      }
    }
    for (let z = 0; z < edge*8; z++) for (let x = 0; x < edge*8; x++) {
      const i = x+z*stride, a = heights[i];
      if (!a) continue;
      samples++;
      for (const step of [1,stride]) {
        const b = heights[i+step];
        if (!b) continue;
        const delta = Math.abs(a-b);
        if ((step===1 && x+1===edge*8 && x0+edge===W/2) || (step===stride && z+1===edge*8 && z0+edge===D/2)) wraps++;
        pairs++;
        histogram[delta]=(histogram[delta]||0)+1;
        if(delta>1 && examples.length<12)examples.push([x0+x/8,z0+z/8,step,a/8,b/8]);
        maxRise = Math.max(maxRise,delta/8);
      }
    }
  }
  assert.ok(samples > 0 && wraps > 0 && maxRise <= .25, JSON.stringify(examples));
  return { tiles: tiles.size, samples, pairs, maxRise, wraps, histogram, examples };
}

// All inputs have a clear cell border. Sharing an edge or corner alone
// does not support a piece. Only a face-connected path counts.
function flood(solid, queue, reached, w) {
  const area = w * w;
  const neighbours = [-area, -w, -1, 1, w, area];
  for (let i = 0; i < reached; i++) {
    for (const delta of neighbours) {
      const next = queue[i] + delta;
      if (solid[next]) {
        solid[next] = 0;
        queue[reached++] = next;
      }
    }
  }
  return reached;
}

/** Examine the whole structure above each level forecourt, including the
 * roof, fixtures and trees. The apron needs a clear five metre approach. */
function roadsideStops(res) {
  const w = edge * res, area = w * w, height = 18;
  const solid = new Uint8Array(area * height * res);
  const queue = new Uint32Array(solid.length);
  let total = 0;
  for (const stop of plan.laybys) {
    const { x, y, z, halfWidth: a, halfDepth: b } = stop;
    const patch = generate(x, z, res === 8);
    const face = directions[stop.facing];
    let count = 0, reached = 0;
    for (let u = -a; u < a; u++) for (let v = -b; v < b; v++) {
      const tx = Math.floor(edge / 2 + (u + .5) * face.z - (v + .5) * face.x);
      const tz = Math.floor(edge / 2 - (u + .5) * face.x - (v + .5) * face.z);
      const approach = Math.abs(u + .5) < 2.5 && v < -2;
      for (let k = 0; k < height; k++) {
        const i = tx + tz * edge + (y + k) * layer;
        const cell = patch.cells[i], brick = patch.mBricks.get(i);
        if (!cell && !brick) continue;
        for (let h = 0; h < res; h++) for (let j = 0; j < res; j++) for (let t = 0; t < res; t++) {
          if (!cell && !brick[t + j * 8 + h * 64]) continue;
          const level = k * res + h;
          if (approach && level >= res * .375 && k < 3) assert.fail('Blocked entrance at stop ' + stop.id);
          const key = tx * res + t + (tz * res + j) * w + level * area;
          if (level === 0) queue[reached++] = key;
          else solid[key] = 1;
          count++;
        }
      }
    }
    assert.ok(count > 0);
    assert.equal(flood(solid, queue, reached, w), count,
      'Floating pieces at stop ' + stop.id + ', resolution ' + res);
    total += count;
  }
  return total;
}

/** A complete border in the tile painter can still lie underneath a
 * fountain, a bed or a plate. Check every coloured microcell again on
 * the final assembled near terrain, with headroom for the player. */
function courts() {
  const towns = [];
  for (const t of plan.towns) {
    const radius = mosaicRadius(t), periods = mosaicPeriods(t, radius);
    const half = Math.ceil(radius + 2), n = 2 * half, area = n * n;
    const {cells, mBricks} = rasterizeAstra(buildAtomicConfig(seed, t.x, t.z, n, n), true);
    const skin = livery[t.scheme];
    const colors = [0, brass, skin.trim, tone(skin.tile, -33), skin.patina, skin.flag];
    let checked = 0;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      if (Math.abs(Math.hypot(i + .5 - half, j + .5 - half) - radius) > 2) continue;
      const index = i + j * n + area * (t.y - 1);
      const floor = mBricks.get(index);
      const blocks = [1, 2, 3].map(k => mBricks.get(index + k * area));
      let visited = false;
      for (let a = 0; a < 8; a++) for (let b = 0; b < 8; b++) {
        const x = i - half + (a + .5) / 8, z = j - half + (b + .5) / 8;
        const offset = Math.sqrt(x*x + z*z) - radius;
        if (Math.abs(offset) >= 1.27) continue;
        if (!visited) {
          assert.ok(!cells[index] && floor?.every(Boolean), 'Unsupported inlay ' + t.key);
          for (let k = 1; k <= 3; k++) assert.ok(!cells[index + k * area], 'Blocked court ' + t.key);
          visited = true;
        }
        const slot = b * 8 + a, phase = (Math.atan2(z, x) / (2*Math.PI) + 1) * periods + .5;
        assert.equal(floor[448 + slot] >>> 8, colors[mosaicTile(t.art, phase, offset)], t.key);
        for (let k = 0; k < blocks.length; k++) {
          const block = blocks[k];
          if (!block) continue;
          for (let l = 0; l < (k === 2 ? 1 : 8); l++) {
            assert.ok(!block[l * 64 + slot], 'Low clearance ' + t.key + ' at ' + x + ',' + z);
          }
        }
        checked++;
      }
    }
    assert.ok(checked > 8000);
    towns.push({key: t.key, radius, checked});
  }
  return {clearance: 2.125, total: towns.reduce((a, t) => a + t.checked, 0), towns};
}

/** Flood up from all cells intersecting the supporting plinth. Independent
 * pieces are permitted only when they are also grounded. */
function sculptures(resolution) {
  let total = 0;
  for (const town of plan.towns) {
    const bricks = castSculpture(town.art, town.monumentHeight, resolution);
    let span = 1, height = 1, count = 0;
    const visit = fn => {
      for (const brick of bricks) {
        for (let i = 0; i < brick.data.length; i += 2) {
          const offset = brick.data[i];
          fn(brick.x + (offset & 31), brick.y + ((offset >> 5) & 31), brick.z + (offset >> 10));
        }
      }
    };
    visit((x, y, z) => {
      assert.ok(y >= 0);
      span = Math.max(span, Math.abs(x) + 1, Math.abs(z) + 1);
      height = Math.max(height, y + 1);
      count++;
    });
    const w = 2 * span + 1, area = w * w;
    const solid = new Uint8Array(area * height), queue = new Uint32Array(count);
    const base = rasterizeAstra(buildAtomicConfig(seed, town.x, town.z, edge, edge), resolution === 8, true);
    let reached = 0;
    visit((x, y, z) => {
      const key = x + span + w * (z + span) + y * area;
      if (y === 0) {
        // Inspect the actual landing, including the two separate arch piers.
        const i = edge / 2 + Math.floor(x / resolution);
        const j = edge / 2 + Math.floor(z / resolution);
        const k = i + j * edge + (town.y + 2) * layer;
        assert.ok(base.cells[k] || base.mBricks.get(k)?.[448 + (x & 7) + 8 * (z & 7)], town.key);
        queue[reached++] = key;
      } else solid[key] = 1;
    });
    reached = flood(solid, queue, reached, w);
    assert.ok(count > 0);
    assert.equal(reached, count, town.key + ' has floating pieces at ' + resolution + ' cells/m');
    total += count;
  }
  return total;
}

/** Sweep a five-cell (62.5 cm) footprint and fifteen cells of headroom
 * along the central entrance, both flights and each turn at a landing.
 * Test in each direction with the same two-cell allowance as the player. */
function buildingAccess() {
  let entrances = 0, storeys = 0, balconies = 0, loadingAisles = 0, observatories = 0, samples = 0;
  for (const l of plan.lots) {
    const { x, z, facade, depth, access, kind, floors } = l;
    const { x: nx, z: nz } = directions[l.facing];
    const side = Math.max(32, depth + 2 * access + 4), centre = side * 4;
    const r = rasterizeAstra(buildAtomicConfig(seed, x, z, side, side), true);
    function occupied(i, y, j) {
      const mx = Math.floor(centre + nz*i + nx*(4*depth - j));
      const mz = Math.floor(centre - nx*i + nz*(4*depth - j));
      const my = l.town.y*8 + y;
      const index = (mx >> 3) + (mz >> 3)*side + (my >> 3)*side*side;
      return r.cells[index] || r.mBricks.get(index)?.[(mx & 7) + ((mz & 7) << 3) + ((my & 7) << 6)];
    }
    function walk(feet, path) {
      for (let k = 1; k < path.length; k++) {
        const [a, b] = path[k-1], [c, e] = path[k];
        const count = Math.ceil(Math.hypot(c-a, e-b)*8);
        for (let i = k === 1 ? 0 : 1; i <= count; i++) {
          const u = Math.floor(8*(a + (c-a)*i/count)) + .5;
          const v = Math.floor(8*(b + (e-b)*i/count)) + .5;
          let floor = -Infinity, ceiling = Infinity;
          for (let du = -2; du <= 2; du++) for (let dv = -2; dv <= 2; dv++) {
            for (let h = feet-3; h < feet+17; h++) {
              if (!occupied(u+du, h, v+dv)) continue;
              if (h < feet+2) floor = Math.max(floor, h+1);
              else ceiling = Math.min(ceiling, h);
            }
          }
          samples++;
          if (floor < feet-2 || ceiling - Math.max(feet, floor) < 15) {
            assert.fail(`Blocked at ${l.town.key} ${l.streetNumber}/${l.doorNumber}, local (${u/8}, ${feet/8}, ${v/8})`);
          }
          feet = floor;
        }
      }
      return feet;
    }
    const u = -facade/2 + (kind === 'tower' ? 2 : 1);
    const v = depth - (kind === 'tower' ? 7 : 6);
    const key = astraAddress(l);
    const a = astraArrival(seed, key);
    assert.ok(a?.projection === 'torus' && a.x >= 0 && a.x < W && a.z >= 0 && a.z < D, key);
    const delta = (n, size) => n - Math.round(n/size)*size;
    const dx = delta(a.x - W/2 - x, W), dz = delta(a.z - D/2 - z, D);
    const away = dx*nx + dz*nz - depth*.5;
    assert.ok(away >= 3 && Math.abs(dx*nz - dz*nx) < .001 && Math.abs(a.y-l.town.y-.125) < .001, key);
    assert.ok(Math.sin(a.yaw)*nx + Math.cos(a.yaw)*nz > .999, key);
    const entry = [[0, -Math.max(away, access-.5)], [0, floors === 1 ? 1.875 : v-.625]];
    assert.equal(walk(0, entry), 0, 'Threshold at ' + l.id);
    assert.ok(walk(0, entry.reverse()) <= 1);
    entrances++;
    if (kind === 'hangar' || kind === 'mill') {
      for (const offset of [-1.5, 0, 1.5]) {
        assert.equal(walk(0, [[offset, -.5], [offset, depth-1.625]]), 0, 'Loading aisle at ' + l.id);
      }
      loadingAisles++;
    } else if (kind === 'rotunda') {
      const orbit = [[0, 1.875]];
      for (let j = 0; j <= 32; j++) {
        const angle = Math.PI*j/16;
        orbit.push([3*Math.sin(angle), depth/2 - 3*Math.cos(angle)]);
      }
      orbit.push(orbit[0]);
      assert.equal(walk(0, orbit), 0, 'Telescope clearance at ' + l.id);
      observatories++;
    }
    for (let k = 0; k < floors-1; k++) {
      const path = [[0, v-.625], [u+.625, v-.625], [u+.625, v+3.75],
        [u+2.25, v+3.75], [u+2.25, v-.625], [0, v-.625]];
      assert.equal(walk(k*32, path), (k+1)*32, 'Ascent at ' + l.id);
      assert.equal(walk((k+1)*32, path.reverse()), k*32, 'Descent at ' + l.id);
      if (kind === 'villa' || kind === 'inn' || kind === 'arcade') {
        const upper = (k+1)*32;
        for (const end of (l.tint & 1) ? [-.625, depth+.625] : [-.625]) {
          const out = [[0, v-.625], [0, end]];
          assert.equal(walk(upper, out), upper, 'Balcony at ' + l.id);
          assert.equal(walk(upper, out.reverse()), upper, 'Balcony return at ' + l.id);
          balconies++;
        }
      }
      storeys++;
    }
  }
  return { entrances, storeys, balconies, loadingAisles, observatories, samples };
}

/** A branch may meet a curved road inside its pavement, slightly off the
 * sampled centreline. Only join endpoints within the other road's drivable
 * width, at the same elevation. This excludes bridges above valley roads. */
function roadNetwork() {
  const links = plan.streets.map(() => new Set());
  const delta = (v, period) => v - Math.round(v / period) * period;
  let joins = 0, widest = 0;
  for (const road of plan.streets) {
    for (const end of [road.points[0], road.points.at(-1)]) {
      let gap = Infinity;
      for (const other of plan.streets) {
        if (road === other || road.owner >= 0 && other.owner >= 0 && road.owner !== other.owner) continue;
        for (let i = 1; i < other.points.length; i++) {
          const a = other.points[i-1], b = other.points[i];
          const dx = delta(end.x-a.x, W), dz = delta(end.z-a.z, D);
          if (Math.abs(dx) > 12 || Math.abs(dz) > 12) continue;
          const x = b.x-a.x, z = b.z-a.z;
          const t = Math.max(0, Math.min(1, (dx*x+dz*z)/(x*x+z*z)));
          if (Math.abs(end.y - a.y - (b.y-a.y)*t) > .25) continue;
          const d = Math.hypot(dx-t*x, dz-t*z);
          if (d > other.radius-.35) continue;
          links[road.id].add(other.id);
          links[other.id].add(road.id);
          gap = Math.min(gap, d);
        }
      }
      if (gap < Infinity) {
        joins++;
        widest = Math.max(widest, gap);
      }
    }
  }
  const reached = new Set([0]);
  for (const id of reached) for (const next of links[id]) reached.add(next);
  const missed = plan.streets.filter(r => !reached.has(r.id)).map(r => r.id);
  assert.deepEqual(missed, [], 'Streets outside the connected network');
  return { connected: reached.size, endsOnPavement: joins, maximumCentrelineOffset: +widest.toFixed(4) };
}

const crossings = astraCrossings(seed);
const keys = ['orchard', 'pass', 'skyway', ...crossings.map(s => s.key), ...plan.towns.map(t => t.key),
  ...plan.laybys.map(s => 'stop-' + (s.id + 1))];
for (const key of keys) assert.ok(astraArrival(seed, key), key);
assert.equal(new Set(plan.lots.map(astraAddress)).size, plan.lots.length);
const report = {
  seed, towns: plan.towns.length, stops: plan.laybys.length, destinations: keys.length,
  crossings: crossings.map(s => ({ key: s.key, route: s.road.id + 1, at: s.at, next: s.next })),
  streets: plan.streets.length, lots: plan.lots.length, gardens: plan.parks.length,
  spans: Object.fromEntries(['arches', 'cable', 'beam', 'tunnel'].map(key => [key,
    plan.streets.flatMap(r => r.spans).filter(s => (s.tunnel ? 'tunnel' : s.style) === key).length])),
  network: roadNetwork(),
  buildings: buildingAccess(),
  courts: courts(),
  neighbours: process.argv.includes('--adjacent') ? inspectNeighbours() : undefined,
  nearSeams: seams(true), distantSeams: seams(false), roads: inspectRoads(),
  stopCells: { eighth: roadsideStops(8), metre: roadsideStops(1) },
  sculptureCells: { eighth: sculptures(8), quarter: sculptures(4) },
};
console.log(JSON.stringify(report, null, 2));
