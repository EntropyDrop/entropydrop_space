import assert from 'node:assert/strict';
import test from 'node:test';
import { unpackVoxelAttributes } from '../src/render/VoxelFaceArena.ts';
import { voxelFaceRuns, voxelSurfaceColors } from '../src/render/VoxelFaceRuns.ts';
import { VoxelLodPlanner, type VoxelLodView } from '../src/render/VoxelLodPlanner.ts';
import { meshVoxelBrick, reduceVoxelBrick } from '../src/worldgen/VoxelSurfaceGenerator.ts';

function mesh(cells: Uint32Array, size: number) {
  const buffer = new Uint8Array(16 * 6 * cells.length);
  const data = new DataView(buffer.buffer);
  let end = 0;
  meshVoxelBrick(cells, 64 / size, size, [0, 0, 0], (x, y, z, u, v, direction, value) => {
    for (const [i, n] of [x, y, z, u, v].entries()) data.setUint16(end + i * 2, n * 8, true);
    const material = (value >>> 24) & 127;
    buffer.set([direction, material ? material + 101 : 0, value >>> 16, value >>> 8, value], end + 10);
    end += 16;
  });
  return { cellSize: size, faces: buffer.slice(0, end) };
}

test('coalescing covers each oriented cell once and preserves material, plane, gaps and local color', () => {
  for (const size of [2, 4, 8, 16]) {
    const n = 64 / size;
    const cells = Uint32Array.from({ length: n ** 3 }, (_, i) => {
      const x = i % n, y = Math.floor(i / n) % n, z = Math.floor(i / n ** 2);
      if (x === 2 && y === 1 || (y > 2 && (x * 3 + z) % 7 === 3)) return 0;
      const code = i % 31 === 1 ? 30 : i % 29 === 7 ? 105 : 0;
      return 0x80000000 | (code << 24) | (x * 6 << 16) | (z * 4 << 8) | (y * 5);
    });
    const { faces } = mesh(cells, size);
    // A real mip can be a subview, and a brick is a range inside it.
    const bytes = new Uint8Array(faces.length + 48).subarray(7);
    bytes.set(faces, 16);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const runs = voxelFaceRuns(bytes, view, 16, 16 + faces.length, size)!;
    assert.ok(runs && runs.count < faces.length / 16);
    const rasterize = (spans?: Uint8Array) => {
      const result = new Map<string, number>();
      for (let i = 0; i < faces.length / 16; i++) {
        if (spans && !spans[i]) continue;
        const at = 16 + i * 16, dir = bytes[at + 10], normal = dir >> 1;
        const read = (axis: number) => view.getUint16(at + axis * 2, true) / (8 * size);
        const u = (normal + 1) % 3, v = (normal + 2) % 3;
        const w = spans ? spans[i] >> 4 : read(3), h = spans ? spans[i] & 15 : read(4);
        assert.ok(w > 0 && h > 0 && w <= [8, 12, 4][u] && h <= [8, 12, 4][v]);
        for (let a = 0; a < w; a++) for (let b = 0; b < h; b++) {
          const key = [dir, read(normal), read(u) + a, read(v) + b].join('/');
          assert.equal(result.has(key), false, key);
          result.set(key, at);
        }
      }
      return result;
    };
    const original = rasterize(), merged = rasterize(runs.spans);
    assert.equal(merged.size, original.size);
    for (const [key, at] of original) {
      const target = merged.get(key);
      assert.ok(target !== undefined);
      assert.equal(bytes[at + 11], bytes[target + 11]);
      if (bytes[at + 11]) assert.equal(at, target);
      for (let i = 12; i <= 14; i++) assert.ok(Math.abs(bytes[at + i] - bytes[target + i]) <= (size === 2 ? 6 : 12));
    }
    assert.equal(runs.spans.filter(Boolean).length, runs.count);
    assert.deepEqual(bytes.slice(16, 16 + faces.length), faces);
  }
});

test('the finest grid, fractional positions and invalid spans keep their original quads', () => {
  const { faces } = mesh(new Uint32Array(512).fill(0x80123456), 8);
  const view = new DataView(faces.buffer);
  const plan = (size: number) => voxelFaceRuns(faces, view, 0, faces.length, size);
  assert.ok(plan(8));
  for (const size of [1, 32, 64]) assert.equal(plan(size), null);
  faces[0]++;
  assert.equal(plan(8), null);
  faces[0]--;
  view.setUint16(6, 0, true);
  assert.equal(plan(8), null);
});

test('surface color tracks each side independently, including the positive cap at the upper brick edge', () => {
  const cells = new Uint32Array(4096);
  for (let z = 14; z < 16; z++) for (let y = 14; y < 16; y++) for (let x = 14; x < 16; x++) {
    cells[x + y * 16 + z * 256] = 0x80000000 | ((x & 1 ? 240 : 12) << 16)
      | ((y & 1 ? 255 : 55) << 8) | (z & 1 ? 228 : 28);
  }
  const source = (faces: Uint8Array) => ({ faces, data: new DataView(faces.buffer), start: 0, end: faces.length });
  const child = source(mesh(cells, 4).faces), parent = source(mesh(reduceVoxelBrick(cells, 16), 8).faces);
  const sample = () => voxelSurfaceColors(8, parent, parent, child, child)!;
  const bytes = parent.faces.slice(), fine = child.faces.slice(), colors = sample();
  assert.deepEqual([...colors], [
    12, 155, 128, 240, 155, 128, 126, 55, 128, 126, 255, 128, 126, 155, 28, 126, 155, 228,
  ]);
  assert.deepEqual(parent.faces, bytes);
  assert.deepEqual(child.faces, fine);
  parent.faces[11] = 115;
  for (let i = 0; i < child.end; i += 16) if (child.faces[i + 10] === 1) child.faces[i + 11] = 210;
  const protectedFaces = sample();
  assert.deepEqual(protectedFaces.slice(0, 3), parent.faces.slice(12, 15));
  assert.deepEqual(protectedFaces.slice(3, 6), parent.faces.slice(28, 31));
  assert.deepEqual(protectedFaces.slice(6), colors.slice(6));
  assert.equal(voxelSurfaceColors(4, parent, parent, child, child), undefined);
});

test('a wide child face contributes to both parent cells and a recovered color edge splits a run', () => {
  const cells = new Uint32Array(4096);
  for (let z = 0; z < 2; z++) for (let x = 0; x < 4; x++) {
    // The middle two columns have the same color and meet at the parent boundary.
    cells[x + z * 256] = x === 0 ? 0x80000000 : x === 3 ? 0x80ff0000 : 0x80ffffff;
  }
  const { faces } = mesh(reduceVoxelBrick(cells, 16), 8), fine = mesh(cells, 4).faces;
  const child = { faces: fine, data: new DataView(fine.buffer) };
  const parent = { faces, data: new DataView(faces.buffer) };
  let start = 0;
  while (start < faces.length && faces[start + 10] !== 3) start += 16;
  const end = start + 32;
  faces.set([120, 120, 120], start + 12);
  faces.set([120, 120, 120], start + 28);
  const colors = voxelSurfaceColors(8, parent, { start, end }, child, { start: 0, end: fine.length })!;
  assert.deepEqual([...colors], [128, 128, 128, 255, 128, 128]);
  assert.equal(voxelFaceRuns(faces, parent.data, start, end, 8)!.count, 1);
  assert.equal(voxelFaceRuns(faces, parent.data, start, end, 8, colors), null);
});

const view: VoxelLodView = { projection: 'flat', camera: [-155, 32, 32], focal: 64, area: 64,
  faceBudget: 50000, hasView: true, distance: 32768, farDetail: true };

test('packed and attribute draws resolve coalesced face depth ties in the same order', () => {
  const cells = Uint32Array.from({ length: 512 }, (_, i) => i & 65 ? 0 : 0x80224466);
  const first = mesh(cells, 8).faces, second = first.slice();
  const data = new DataView(second.buffer);
  for (let i = 0; i < second.byteLength; i += 16) {
    data.setUint16(i + 4, data.getUint16(i + 4, true) + 512, true);
    second[i + 12] = 192;
  }
  const faces = new Uint8Array(first.length + second.length);
  faces.set(first); faces.set(second, first.length);
  const planner = new VoxelLodPlanner();
  Array.from(planner.install({ x: 0, z: 0, key: 'a', token: 1, mips: [{ cellSize: 8, faces }],
    brickBounds: new Uint16Array(256 * 6) }));
  const tile = (packed: boolean) => Array.from(planner.build(view, packed)).find(v => v && v.count);
  const plain = tile(false), packed = tile(true);
  assert.ok(plain && 'offset' in plain && packed && 'parts' in packed && !packed.split);
  assert.ok(plain.count < faces.length / 16 && plain.count === packed.count);
  const attrs = unpackVoxelAttributes(packed.parts[0].arenaRecords, packed.count);
  assert.deepEqual([...attrs.voxelOffset.array], [...plain.offset]);
  assert.deepEqual([...attrs.voxelSpan.array], [...plain.span]);
  assert.deepEqual([...attrs.voxelDirection.array], [...plain.direction]);
  assert.deepEqual([...attrs.color.array].filter((_, i) => i % 4 !== 3), [...plain.color]);
});

function mergedCount(cells: Uint32Array, size: 4 | 8) {
  const { faces } = mesh(size === 4 ? cells : reduceVoxelBrick(cells, 16), size);
  return voxelFaceRuns(faces, new DataView(faces.buffer), 0, faces.length, size)?.count ?? faces.length / 16;
}

function prepare(cells: Uint32Array, closed = true) {
  const planner = new VoxelLodPlanner();
  const mips = [mesh(cells, 4), mesh(reduceVoxelBrick(cells, 16), 8)];
  const brickBounds = new Uint16Array(256 * 6);
  brickBounds.set([0, 0, 0, 512, 512, 512]);
  Array.from(planner.install({ x: 0, z: 0, key: 'a', token: 1, mips, brickBounds: closed ? brickBounds : undefined }));
  return (options: Partial<VoxelLodView> = {}, packed = true) => {
    const stream = planner.build({ ...view, ...options }, packed);
    let step = stream.next(), faces = 0, changes = 0;
    while (!step.done) {
      if (step.value) {
        const tile = step.value;
        faces += tile.count; changes++;
        if ('parts' in tile) for (const part of tile.parts) assert.equal(part.count * 4, part.arenaRecords.length);
      }
      step = stream.next();
    }
    if (changes) assert.equal(faces, step.value.faces);
    return { changes, faces: step.value.faces, area: step.value.effectiveAreaPx2 };
  };
}

test('shape-based detail spends the spare face budget on gaps and keeps the same flat roof', () => {
  const cells = Uint32Array.from({ length: 4096 }, (_, i) => {
    const x = i % 16, y = (i >> 4) % 16, z = i >> 8;
    return x % 2 === 0 && y === 2 && z % 2 === 0 ? 0x80123456 : 0;
  });
  const build = prepare(cells);
  const ordinary = build({ farDetail: false });
  assert.equal(ordinary.faces, mergedCount(cells, 8));
  assert.equal(prepare(cells, false)().faces, mesh(reduceVoxelBrick(cells, 16), 8).faces.length / 16,
    'a source without a regular grid never infers extra detail');
  const high = build();
  assert.equal(high.faces, mergedCount(cells, 4));
  assert.ok(high.faces > ordinary.faces);
  assert.equal(build().changes, 0);
  const tight = build({ faceBudget: ordinary.faces });
  assert.ok(tight.faces <= ordinary.faces && tight.area === view.area);
  assert.equal(build().faces, high.faces);
  assert.equal(build({ farDetail: false }).faces, ordinary.faces);
  const close = { farDetail: false, camera: [-120, 32, 32] as [number, number, number] };
  assert.equal(build(close).faces, high.faces, 'closer views also recover gaps on the standard preset');
  assert.equal(build({ ...close, faceBudget: ordinary.faces }).faces, ordinary.faces);
  const flat = Uint32Array.from(cells, (_, i) => (i >> 4) % 16 < 3 ? 0x80123456 : 0);
  const slab = prepare(flat);
  const unmerged = slab({ fixedCellSize: 8 });
  const roof = slab();
  assert.equal(roof.faces, mergedCount(flat, 8));
  assert.ok(roof.faces < unmerged.faces);
  assert.equal(slab({ faceBudget: roof.faces }).changes, 0);
  assert.equal(slab({}, false).faces, roof.faces);
  assert.equal(slab({ fixedCellSize: 8 }).faces, unmerged.faces);
  assert.equal(slab({ farDetail: false }).faces, roof.faces);
  assert.equal(slab({ fixedCellSize: 8, farDetail: false }).faces, unmerged.faces);
  assert.throws(() => slab({ fixedCellSize: 8, faceBudget: roof.faces }), /exceeds face budget/);
});

test('a shallow step hidden by a coarse layer gets a shorter reach than a broken silhouette', () => {
  const hill = Uint32Array.from({ length: 4096 }, (_, i) => {
    const x = i % 16, y = (i >> 4) % 16;
    return y < (x < 8 ? 3 : 4) ? 0x80123456 : 0;
  });
  const fine = mergedCount(hill, 4), coarse = mergedCount(hill, 8);
  assert.ok(fine > coarse);
  const build = prepare(hill);
  assert.equal(build().faces, fine);
  assert.equal(build({ camera: [-265, 32, 32] }).faces, coarse);
  assert.equal(build().faces, fine);
  assert.equal(build({ faceBudget: coarse }).faces, coarse);
  assert.equal(build().faces, fine);
});
