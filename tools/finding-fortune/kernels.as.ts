export { standardFaces, standardMesh } from '../../engine/wasm/standard-mesh';
export { paintBoxes } from '../../engine/wasm/terrain';

const ROW: u32 = 0xffff;
@inline function translucent(id: u32): bool { return id >= 2 && id <= 101; }
@inline function rowAt(rows: usize, y: i32, z: i32, minY: i32, maxY: i32): u32 {
  return y < minY || y > maxY ? 0 : load<u32>(rows + ((y - minY) * 16 + z) * 4);
}

// Lower bits encode occupied voxels, upper bits encode opaque voxels.
export function maskFaces(blocks: usize, colors: usize, materials: usize, neighbors: usize,
  minY: i32, maxY: i32, faces: usize, table: usize, counts: usize, rows: usize, masks: usize): i32 {
  const height = maxY - minY + 1;
  memory.fill(table, 0, 32768 * 16);
  memory.fill(counts, 0, 12);
  for (let row = 0; row < height * 16; row++) {
    const base = minY * 256 + row * 16;
    let any: u32 = 0, opaque: u32 = 0;
    for (let x = 0; x < 16; x++) {
      if (load<u8>(blocks + base + x) == 0) continue;
      any |= 1 << x;
      if (!translucent(load<u8>(materials + base + x))) opaque |= 1 << x;
    }
    store<u32>(rows + row * 4, any | (opaque << 16));
  }
  let count = 0;
  for (let y = minY; y <= maxY; y++) for (let z = 0; z < 16; z++) {
    const row = rowAt(rows, y, z, minY, maxY);
    const any = row & ROW, opaque = row >>> 16, glass = any ^ opaque;
    if (any == 0) continue;
    let active: u32 = 0;
    for (let face = 0; face < 6; face++) {
      let neighbor: u32 = 0, cut: u32 = 0;
      const halo = neighbors + ((face - 2) * height + y - minY) * 32;
      if (face == 0) neighbor = rowAt(rows, y + 1, z, minY, maxY);
      else if (face == 1) neighbor = rowAt(rows, y - 1, z, minY, maxY);
      else if (face == 2 && z > 0) neighbor = rowAt(rows, y, z - 1, minY, maxY);
      else if (face == 3 && z < 15) neighbor = rowAt(rows, y, z + 1, minY, maxY);
      else {
        let start = 0, end = 16;
        if (face >= 4) {
          neighbor = face == 4 ? (row << 1) & 0xfffefffe : (row >>> 1) & 0x7fff7fff;
          start = face == 4 ? 0 : 15; end = start + 1;
        }
        for (let x = start; x < end; x++) {
          const value = load<u16>(halo + (face < 4 ? x : z) * 2);
          if (value & 256) cut |= 1 << x;
          if (value & 255) {
            neighbor |= 1 << x;
            if ((value & 512) == 0) neighbor |= 1 << (x + 16);
          }
        }
      }
      const visible = (opaque & ~(neighbor >>> 16)) | (glass & ~(neighbor & ROW));
      store<u32>(masks + face * 4, visible | (cut << 16));
      active |= visible;
    }

    // Visit candidate faces in the original voxel and direction order.
    while (active != 0) {
      const x = i32(ctz(active));
      const bit: u32 = 1 << x;
      active &= active - 1;
      const index = (y * 16 + z) * 16 + x;
      const color = load<u32>(colors + index * 4), material = load<u8>(materials + index);
      for (let face = 0; face < 6; face++) {
        const mask = load<u32>(masks + face * 4);
        if ((mask & bit) == 0) continue;
        const cut = ((mask >>> 16) & bit) != 0;
        if (cut && face >= 2) {
          const key = u64((face * 16 + x) * 16 + z) * 0x1000000 + color + u64(material) * 0x800000000;
          let hash = u32(key) ^ u32(key >> 32);
          hash ^= hash >> 16; hash *= 0x7feb352d; hash ^= hash >> 15;
          let slot = hash & 32767;
          while (load<u32>(table + slot * 16 + 8) != 0 && load<u64>(table + slot * 16) != key) slot = (slot + 1) & 32767;
          const entry = table + slot * 16, old = load<u32>(entry + 8);
          if (old != 0) {
            const previous = faces + (old - 1) * 32;
            const length = load<i32>(previous + 28);
            if (load<i32>(previous + 4) + length == y) {
              store<i32>(previous + 28, length + 1);
              continue;
            }
          }
          store<u64>(entry, key); store<u32>(entry + 8, count + 1);
        }
        const p = faces + count++ * 32;
        store<i32>(p, x); store<i32>(p + 4, y); store<i32>(p + 8, z); store<i32>(p + 12, face);
        store<i32>(p + 16, cut ? 1 : 0); store<u32>(p + 20, color); store<i32>(p + 24, material); store<i32>(p + 28, 1);
        const bucket = material == 1 || (material >= 102 && material <= 201) ? 1 : translucent(material) ? 2 : 0;
        store<i32>(counts + bucket * 4, load<i32>(counts + bucket * 4) + 6);
      }
    }
  }
  return count;
}

export function fillBoxRows(ops: usize, count: i32, blocks: usize, colors: usize): void {
  for (let op = 0; op < count; op++, ops += 28) {
    const x0 = load<i32>(ops), y0 = load<i32>(ops + 4), z0 = load<i32>(ops + 8);
    const x1 = load<i32>(ops + 12), y1 = load<i32>(ops + 16), z1 = load<i32>(ops + 20);
    const color = load<u32>(ops + 24);
    const pair = u64(color) | (u64(color) << 32);
    for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) {
      const start = y * 256 + z * 16;
      memory.fill(blocks + start + x0, color == 0 ? 0 : 1, x1 - x0);
      let x = x0;
      for (; x + 1 < x1; x += 2) store<u64>(colors + (start + x) * 4, pair);
      if (x < x1) store<u32>(colors + (start + x) * 4, color);
    }
  }
}

@inline function mix64(n: u64): u64 {
  n = (n ^ (n >> 30)) * 0xbf58476d1ce4e5b9;
  n = (n ^ (n >> 27)) * 0x94d049bb133111eb;
  return n ^ (n >> 31);
}
@inline function seedColumn(x: i32, z: i32, word: i32, seed: i32): u64 {
  return mix64(u64(x & 16383) * 0xd6e8feb86659fd93 ^ u64(z & 2047) * 0xa0761d6478bd642f
    ^ u64(word) * 0xe7037ed1a0b428db ^ u64(seed));
}

@inline function majority(a: u64, b: u64, c: u64, d: u64, e: u64, f: u64, g: u64): u64 {
  const p = a ^ b ^ c, q = d ^ e ^ f;
  const carry1 = (a & b) | ((a | b) & c), carry2 = (d & e) | ((d | e) & f);
  const carry3 = (p & q) | ((p | q) & g);
  return (carry1 & carry2) | ((carry1 | carry2) & carry3);
}

// Two six-neighbor majority steps with a two-cell horizontal halo.
// Three 64-bit Y words make the central 64 cells independent of the endpoint.
export function caveCA(x0: i32, y0: i32, z0: i32, width: i32, height: i32, depth: i32,
  seed: i32, scratch: usize, output: usize): void {
  const pitch = width + 4, rows = depth + 4, area = pitch * rows;
  const word0 = (y0 >> 6) - 1, offset = y0 & 63;
  const next = scratch + area * 4 * 8;
  // Four words allow a shifted 64-cell output at any integer Y.
  for (let word = 0; word < 4; word++) for (let z = 0; z < rows; z++) for (let x = 0; x < pitch; x++) {
    store<u64>(scratch + (word * area + z * pitch + x) * 8, seedColumn(x0 + x - 2, z0 + z - 2, word0 + word, seed));
  }
  let from = scratch, to = next;
  for (let step = 1; step <= 2; step++) {
    for (let word = 0; word < 4; word++) for (let z = step; z < rows - step; z++) for (let x = step; x < pitch - step; x++) {
      const at = from + (word * area + z * pitch + x) * 8, c = load<u64>(at);
      const lower = word == 0 ? 0 : load<u64>(at - area * 8);
      const higher = word == 3 ? 0 : load<u64>(at + area * 8);
      store<u64>(to + (at - from), majority(c, load<u64>(at - 8), load<u64>(at + 8), load<u64>(at - pitch * 8),
        load<u64>(at + pitch * 8), (c << 1) | (lower >> 63), (c >> 1) | (higher << 63)));
    }
    const swap = from; from = to; to = swap;
  }
  for (let z = 0; z < depth; z++) for (let x = 0; x < width; x++) {
    const at = from + (area + (z + 2) * pitch + x + 2) * 8;
    let bits = load<u64>(at);
    if (offset != 0) bits = (bits >> offset) | (load<u64>(at + area * 8) << (64 - offset));
    for (let y = 0; y < height; y++) store<u8>(output + (z * height + y) * width + x, u8((bits >> y) & 1));
  }
}
