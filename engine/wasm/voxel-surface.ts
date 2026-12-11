// Volumetric LOD uses x-fastest 64^3 bricks stacked in a 64x256x64 column.
// Zero is air; bit 31 marks occupancy, bits 24..30 hold material code (0 default,
// 1..100 glow 1..100%, 101..111 metal polish 0..100%), and bits 0..23 sRGB.
const VOXEL_SCRATCH: usize = (__heap_base + 15) & ~usize(15);
const REC_HIGH: usize = VOXEL_SCRATCH;
const REC_LOW: usize = VOXEL_SCRATCH + 256;
const REC_COLOR: usize = VOXEL_SCRATCH + 512;
const ROW_MASKS: usize = VOXEL_SCRATCH;
const BATCH_MASKS: usize = VOXEL_SCRATCH + 512;
const BATCH_ANY: usize = BATCH_MASKS + 8192;
const VOXEL_SCRATCH_END: usize = BATCH_ANY + 128;

@inline function surfaceMaterialCode(materialId: u32): u32 {
  if (materialId == 1) return 50;
  if (materialId >= 102 && materialId <= 212) return materialId - 101;
  return 0;
}

export function voxelColumnChunk(column: usize, blocks: usize, colors: usize, materials: usize,
  ox: i32, oz: i32, top: i32): i32 {
  let occupied = 0;
  const zero = i8x16.splat(0);
  for (let y = 0; y <= top; y++) {
    const brick = y >> 6;
    const yBase = brick * 262144 + ox + (y & 63) * 64;
    for (let z = 0; z < 16; z++) {
      const rowOffset = z * 16 + y * 256;
      let bits = i8x16.bitmask(i8x16.ne(v128.load(blocks + usize(rowOffset)), zero));
      if (bits == 0) continue;
      occupied |= 1 << brick;
      const targetRow = yBase + (oz + z) * 4096;
      while (bits != 0) {
        const x = ctz<i32>(bits);
        bits &= bits - 1;
        const source = usize(rowOffset + x);
        const level = surfaceMaterialCode(u32(load<u8>(materials + source)));
        store<u32>(column + usize(targetRow + x) * 4,
          0x80000000 | (load<u32>(colors + source * 4) & 0xffffff) | (level << 24));
      }
    }
  }
  return occupied;
}

export function voxelColumnMicro(column: usize, micro: usize, count: i32, ox: i32, oz: i32): i32 {
  let occupied = 0;
  for (let i = 0; i < count; i++, micro += 16) {
    const mx = load<u32>(micro), my = load<u32>(micro + 4), mz = load<u32>(micro + 8);
    if (mx >= 128 || my >= 2048 || mz >= 128) return -1;
    const y = i32(my >> 3), brick = y >> 6;
    const target = column + usize(brick * 262144 + ox + i32(mx >> 3) + (y & 63) * 64
      + (oz + i32(mz >> 3)) * 4096) * 4;
    // Solids win; the first micro ornament in an empty 1m cell is stable.
    if (load<u32>(target) == 0) {
      const packed = load<u32>(micro + 12);
      const level = surfaceMaterialCode(packed >> 24);
      store<u32>(target, 0x80000000 | (packed & 0xffffff) | (level << 24));
    }
    occupied |= 1 << brick;
  }
  return occupied;
}

export function voxelColumnRecords(column: usize, output: usize, occupied: i32): void {
  if (VOXEL_SCRATCH_END > 65536) unreachable();
  if ((occupied & 15) == 0) {
    memory.fill(output, 0, 64 * 64 * 8);
    return;
  }
  const zero = i32x4.splat(0);
  for (let z = 0; z < 64; z++) {
    memory.fill(REC_HIGH, 255, 256);
    for (let brick = 0; brick < 4; brick++) {
      if ((occupied & (1 << brick)) == 0) continue;
      const zBase = column + usize(brick * 262144 + z * 4096) * 4;
      for (let y = 0; y < 64; y++) {
        const wy = brick * 64 + y;
        const yBase = zBase + usize(y) * 256;
        for (let x = 0; x < 64; x += 4) {
          const v = v128.load(yBase + usize(x) * 4);
          if (!v128.any_true(v)) continue;
          let m = i32x4.bitmask(i32x4.ne(v, zero));
          while (m != 0) {
            const dx = ctz<i32>(m);
            m &= m - 1;
            const xi = usize(x + dx);
            if (load<i32>(REC_HIGH + xi * 4) < 0) store<i32>(REC_LOW + xi * 4, wy);
            store<i32>(REC_HIGH + xi * 4, wy);
            store<u32>(REC_COLOR + xi * 4, load<u32>(yBase + xi * 4));
          }
        }
      }
    }
    for (let x = 0; x < 64; x++) {
      const at = output + usize(x * 64 + z) * 8;
      const high = load<i32>(REC_HIGH + usize(x) * 4);
      if (high < 0) {
        store<u64>(at, 0);
      } else {
        const low = load<i32>(REC_LOW + usize(x) * 4);
        const color = load<u32>(REC_COLOR + usize(x) * 4);
        store<u16>(at, u16((high + 1) * 8));
        store<u16>(at + 2, u16(low * 8));
        store<u32>(at + 4, ((color >> 16) & 255) | (color & 0xff00) | ((color & 255) << 16));
      }
    }
  }
}

@inline function reduceOctant(r00: usize, r01: usize, r10: usize, r11: usize, offsetBytes: usize): u32 {
  const p00 = load<u64>(r00 + offsetBytes), p01 = load<u64>(r01 + offsetBytes);
  const p10 = load<u64>(r10 + offsetBytes), p11 = load<u64>(r11 + offsetBytes);
  if ((p00 | p01 | p10 | p11) == 0) return 0;
  let count = 0, red = 0, green = 0, blue = 0, emissive = 0, emissionSum = 0, metal = 0, metalSum = 0;
  for (let k = 0; k < 4; k++) {
    const pair = k == 0 ? p00 : k == 1 ? p01 : k == 2 ? p10 : p11;
    if (pair == 0) continue;
    for (let half = 0; half < 2; half++) {
      const value = half == 0 ? u32(pair) : u32(pair >> 32);
      if (value == 0) continue;
      count++;
      red += i32((value >> 16) & 255);
      green += i32((value >> 8) & 255);
      blue += i32(value & 255);
      const code = i32((value >> 24) & 127);
      if (code >= 1 && code <= 100) { emissive++; emissionSum += code; }
      else if (code >= 101 && code <= 111) { metal++; metalSum += code; }
    }
  }
  const reducedCode = emissive > 0 && emissive * 2 >= count
    ? (emissionSum * 2 + emissive) / (emissive * 2)
    : metal > 0 && metal * 2 >= count
      ? (metalSum * 2 + metal) / (metal * 2)
      : 0;
  // Positive integer ratios match Math.round, including half ties.
  return 0x80000000 | (u32(reducedCode) << 24)
    | (u32((red * 2 + count) / (count * 2)) << 16)
    | (u32((green * 2 + count) / (count * 2)) << 8)
    | u32((blue * 2 + count) / (count * 2));
}

export function reduceVoxelBrick(data: usize, axis: i32, output: usize): void {
  const n = axis >> 1;
  const s2 = axis * axis;
  for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) {
    const r00 = data + usize(y * 2 * axis + z * 2 * s2) * 4;
    const r01 = r00 + usize(axis) * 4;
    const r10 = r00 + usize(s2) * 4;
    const r11 = r10 + usize(axis) * 4;
    const outRow = output + usize(y * n + z * n * n) * 4;
    let x = 0;
    for (; x + 1 < n; x += 2) {
      const off = usize(x) * 8;
      const v = v128.or(
        v128.or(v128.load(r00 + off), v128.load(r01 + off)),
        v128.or(v128.load(r10 + off), v128.load(r11 + off)),
      );
      if (!v128.any_true(v)) {
        store<u64>(outRow + usize(x) * 4, 0);
        continue;
      }
      store<u32>(outRow + usize(x) * 4, reduceOctant(r00, r01, r10, r11, off));
      store<u32>(outRow + usize(x + 1) * 4, reduceOctant(r00, r01, r10, r11, off + 8));
    }
    for (; x < n; x++) {
      store<u32>(outRow + usize(x) * 4, reduceOctant(r00, r01, r10, r11, usize(x) * 8));
    }
  }
}

function emitVoxelSlice(data: usize, axis: i32, size: i32, limit: i32, dim: i32, positive: i32, plane: i32,
  ox: i32, oy: i32, oz: i32, mask: usize, rowMasksPtr: usize, readFromMask: bool,
  output: usize, count: i32, capacity: i32): i32 {
  const u = (dim + 1) % 3;
  const dirByte = u8(dim * 2 + positive);
  for (let j = 0; j < axis; j++) {
    let bits = load<u64>(rowMasksPtr + usize(j) * 8);
    while (bits != 0) {
      const i = i32(ctz<u64>(bits));
      const value = readFromMask
        ? load<u32>(mask + usize(i + j * axis) * 4)
        : load<u32>(data + usize(plane + i * axis + j * axis * axis) * 4);
      let width = 1;
      const maxW = min(limit, axis - i);
      if (readFromMask) {
        const rowPtr = mask + usize(i + j * axis) * 4;
        while (width < maxW && ((bits >> u64(i + width)) & 1) != 0 && load<u32>(rowPtr + usize(width) * 4) == value) {
          width++;
        }
      } else {
        const basePtr = data + usize(plane + i * axis + j * axis * axis) * 4;
        while (width < maxW && ((bits >> u64(i + width)) & 1) != 0 && load<u32>(basePtr + usize(width * axis) * 4) == value) {
          width++;
        }
      }
      const spanMask: u64 = ((u64(1) << u64(width)) - 1) << u64(i);
      let height = 1;
      const maxH = min(limit, axis - j);
      while (height < maxH) {
        const nextBits = load<u64>(rowMasksPtr + usize(j + height) * 8);
        if ((nextBits & spanMask) != spanMask) break;
        let matches = true;
        if (readFromMask) {
          const nextPtr = mask + usize(i + (j + height) * axis) * 4;
          for (let k = 0; k < width; k++) {
            if (load<u32>(nextPtr + usize(k) * 4) != value) { matches = false; break; }
          }
        } else {
          const nextPtr = data + usize(plane + i * axis + (j + height) * axis * axis) * 4;
          for (let k = 0; k < width; k++) {
            if (load<u32>(nextPtr + usize(k * axis) * 4) != value) { matches = false; break; }
          }
        }
        if (!matches) break;
        height++;
      }
      if (count >= capacity) return -1;
      const at = output + usize(count++) * 16;
      const level = (value >> 24) & 127;
      store<u16>(at, u16((ox + (dim == 0 ? plane + positive : u == 0 ? i : j) * size) * 8));
      store<u16>(at + 2, u16((oy + (dim == 1 ? plane + positive : u == 1 ? i : j) * size) * 8));
      store<u16>(at + 4, u16((oz + (dim == 2 ? plane + positive : u == 2 ? i : j) * size) * 8));
      store<u16>(at + 6, u16(width * size * 8));
      store<u16>(at + 8, u16(height * size * 8));
      store<u8>(at + 10, dirByte);
      store<u8>(at + 11, u8(level > 0 ? level + 101 : 0));
      store<u32>(at + 12, ((value >> 16) & 255) | (value & 0xff00) | ((value & 255) << 16));
      bits &= ~spanMask;
      for (let y = 1; y < height; y++) {
        const p = rowMasksPtr + usize(j + y) * 8;
        store<u64>(p, load<u64>(p) & ~spanMask);
      }
    }
  }
  return count;
}

// Write the existing 16-byte wire faces directly, in JS traversal order.
export function meshVoxelBrick(data: usize, axis: i32, size: i32, ox: i32, oy: i32, oz: i32,
  mask: usize, output: usize, capacity: i32): i32 {
  if (VOXEL_SCRATCH_END > 65536) unreachable();
  let count = 0;
  const limit = max(1, 8 / size);
  if (axis < 4 || axis > 64 || (axis & 3) != 0) {
    for (let dim = 0; dim < 3; dim++) {
      const u = (dim + 1) % 3;
      const stride = dim == 0 ? 1 : dim == 1 ? axis : axis * axis;
      const strideU = dim == 0 ? axis : dim == 1 ? axis * axis : 1;
      const strideV = dim == 0 ? axis * axis : dim == 1 ? 1 : axis;
      for (let positive = 0; positive < 2; positive++) for (let plane = 0; plane < axis; plane++) {
        for (let j = 0; j < axis; j++) for (let i = 0; i < axis; i++) {
          const index = plane * stride + i * strideU + j * strideV;
          const value = load<u32>(data + usize(index) * 4), neighbour = plane + (positive != 0 ? 1 : -1);
          const visible = value != 0 && (neighbour < 0 || neighbour >= axis
            || load<u32>(data + usize(index + (positive != 0 ? stride : -stride)) * 4) == 0);
          store<u32>(mask + usize(i + j * axis) * 4, visible ? value : 0);
        }
        for (let j = 0; j < axis; j++) for (let i = 0; i < axis;) {
          const value = load<u32>(mask + usize(i + j * axis) * 4);
          if (value == 0) { i++; continue; }
          let width = 1, height = 1;
          while (width < limit && i + width < axis && load<u32>(mask + usize(i + width + j * axis) * 4) == value) width++;
          while (height < limit && j + height < axis) {
            let matches = true;
            for (let k = 0; k < width; k++) {
              if (load<u32>(mask + usize(i + k + (j + height) * axis) * 4) != value) { matches = false; break; }
            }
            if (!matches) break;
            height++;
          }
          if (count >= capacity) return -1;
          const at = output + usize(count++) * 16;
          const level = (value >> 24) & 127;
          store<u16>(at, u16((ox + (dim == 0 ? plane + positive : u == 0 ? i : j) * size) * 8));
          store<u16>(at + 2, u16((oy + (dim == 1 ? plane + positive : u == 1 ? i : j) * size) * 8));
          store<u16>(at + 4, u16((oz + (dim == 2 ? plane + positive : u == 2 ? i : j) * size) * 8));
          store<u16>(at + 6, u16(width * size * 8)); store<u16>(at + 8, u16(height * size * 8));
          store<u8>(at + 10, u8(dim * 2 + positive)); store<u8>(at + 11, u8(level > 0 ? level + 101 : 0));
          store<u8>(at + 12, u8(value >> 16)); store<u8>(at + 13, u8(value >> 8));
          store<u8>(at + 14, u8(value)); store<u8>(at + 15, 0);
          for (let y = 0; y < height; y++) memory.fill(mask + usize(i + (j + y) * axis) * 4, 0, usize(width) * 4);
          i += width;
        }
      }
    }
    return count;
  }

  const zero = i32x4.splat(0);
  const s2 = axis * axis;

  // dim == 0 (X faces): sequential 16-plane SIMD occupancy batching avoids strided cache misses.
  for (let positive = 0; positive < 2; positive++) {
    for (let batch = 0; batch < axis; batch += 16) {
      const batchLen = min(16, axis - batch);
      memory.fill(BATCH_MASKS, 0, usize(batchLen * axis) * 8);
      memory.fill(BATCH_ANY, 0, usize(batchLen) * 8);
      for (let j = 0; j < axis; j++) {
        const zOffset = j * s2;
        for (let i = 0; i < axis; i++) {
          const lineBase = data + usize(batch + i * axis + zOffset) * 4;
          let occ = 0;
          if (batchLen == 16) {
            const v0 = v128.load(lineBase);
            const v1 = v128.load(lineBase + 16);
            const v2 = v128.load(lineBase + 32);
            const v3 = v128.load(lineBase + 48);
            if (!v128.any_true(v128.or(v128.or(v0, v1), v128.or(v2, v3)))) continue;
            occ = i32x4.bitmask(i32x4.ne(v0, zero))
              | (i32x4.bitmask(i32x4.ne(v1, zero)) << 4)
              | (i32x4.bitmask(i32x4.ne(v2, zero)) << 8)
              | (i32x4.bitmask(i32x4.ne(v3, zero)) << 12);
          } else {
            for (let k = 0; k < batchLen; k += 4) {
              const v = v128.load(lineBase + usize(k) * 4);
              occ |= i32x4.bitmask(i32x4.ne(v, zero)) << k;
            }
            if (occ == 0) continue;
          }
          let vis: i32;
          if (positive == 0) {
            const prevBit = batch > 0 && load<u32>(lineBase - 4) != 0 ? 1 : 0;
            vis = occ & ~((occ << 1) | prevBit);
          } else {
            const nextBit = batch + batchLen < axis && load<u32>(lineBase + usize(batchLen) * 4) != 0
              ? (1 << (batchLen - 1))
              : 0;
            vis = occ & ~((occ >>> 1) | nextBit);
          }
          if (vis == 0) continue;
          const iBit = u64(1) << u64(i);
          while (vis != 0) {
            const p = ctz<i32>(vis);
            vis &= vis - 1;
            const ptr = BATCH_MASKS + usize(p * axis + j) * 8;
            store<u64>(ptr, load<u64>(ptr) | iBit);
            store<u64>(BATCH_ANY + usize(p) * 8, 1);
          }
        }
      }
      for (let p = 0; p < batchLen; p++) {
        if (load<u64>(BATCH_ANY + usize(p) * 8) == 0) continue;
        count = emitVoxelSlice(data, axis, size, limit, 0, positive, batch + p, ox, oy, oz,
          mask, BATCH_MASKS + usize(p * axis) * 8, false, output, count, capacity);
        if (count < 0) return -1;
      }
    }
  }

  // dim == 1 (Y faces): 4x4 SIMD load along unit-stride X (j) and transpose into Z (i) rows.
  for (let positive = 0; positive < 2; positive++) {
    for (let plane = 0; plane < axis; plane++) {
      const neighbour = plane + (positive != 0 ? 1 : -1);
      const inBounds = neighbour >= 0 && neighbour < axis;
      const curPlane = data + usize(plane * axis) * 4;
      const nbrPlane = inBounds ? data + usize(neighbour * axis) * 4 : 0;
      let sliceOr: u64 = 0;
      for (let j = 0; j < axis; j += 4) {
        let rb0: u64 = 0, rb1: u64 = 0, rb2: u64 = 0, rb3: u64 = 0;
        const jBytes = usize(j) * 4;
        for (let i = 0; i < axis; i += 4) {
          const off0 = usize(i * s2) * 4 + jBytes;
          const off1 = off0 + usize(s2) * 4;
          const off2 = off1 + usize(s2) * 4;
          const off3 = off2 + usize(s2) * 4;
          let vis0 = v128.load(curPlane + off0);
          let vis1 = v128.load(curPlane + off1);
          let vis2 = v128.load(curPlane + off2);
          let vis3 = v128.load(curPlane + off3);
          if (!v128.any_true(v128.or(v128.or(vis0, vis1), v128.or(vis2, vis3)))) continue;
          if (inBounds) {
            vis0 = v128.and(vis0, i32x4.eq(v128.load(nbrPlane + off0), zero));
            vis1 = v128.and(vis1, i32x4.eq(v128.load(nbrPlane + off1), zero));
            vis2 = v128.and(vis2, i32x4.eq(v128.load(nbrPlane + off2), zero));
            vis3 = v128.and(vis3, i32x4.eq(v128.load(nbrPlane + off3), zero));
            if (!v128.any_true(v128.or(v128.or(vis0, vis1), v128.or(vis2, vis3)))) continue;
          }
          const t0 = v128.shuffle<i32>(vis0, vis1, 0, 4, 1, 5);
          const t1 = v128.shuffle<i32>(vis2, vis3, 0, 4, 1, 5);
          const t2 = v128.shuffle<i32>(vis0, vis1, 2, 6, 3, 7);
          const t3 = v128.shuffle<i32>(vis2, vis3, 2, 6, 3, 7);
          const c0 = v128.shuffle<i32>(t0, t1, 0, 1, 4, 5);
          const c1 = v128.shuffle<i32>(t0, t1, 2, 3, 6, 7);
          const c2 = v128.shuffle<i32>(t2, t3, 0, 1, 4, 5);
          const c3 = v128.shuffle<i32>(t2, t3, 2, 3, 6, 7);
          const shift = u64(i);
          v128.store(mask + usize(i + j * axis) * 4, c0);
          v128.store(mask + usize(i + (j + 1) * axis) * 4, c1);
          v128.store(mask + usize(i + (j + 2) * axis) * 4, c2);
          v128.store(mask + usize(i + (j + 3) * axis) * 4, c3);
          rb0 |= u64(i32x4.bitmask(i32x4.ne(c0, zero))) << shift;
          rb1 |= u64(i32x4.bitmask(i32x4.ne(c1, zero))) << shift;
          rb2 |= u64(i32x4.bitmask(i32x4.ne(c2, zero))) << shift;
          rb3 |= u64(i32x4.bitmask(i32x4.ne(c3, zero))) << shift;
        }
        store<u64>(ROW_MASKS + usize(j) * 8, rb0);
        store<u64>(ROW_MASKS + usize(j + 1) * 8, rb1);
        store<u64>(ROW_MASKS + usize(j + 2) * 8, rb2);
        store<u64>(ROW_MASKS + usize(j + 3) * 8, rb3);
        sliceOr |= rb0 | rb1 | rb2 | rb3;
      }
      if (sliceOr != 0) {
        count = emitVoxelSlice(data, axis, size, limit, 1, positive, plane, ox, oy, oz,
          mask, ROW_MASKS, true, output, count, capacity);
        if (count < 0) return -1;
      }
    }
  }

  // dim == 2 (Z faces): unit-stride SIMD along X (i).
  for (let positive = 0; positive < 2; positive++) {
    for (let plane = 0; plane < axis; plane++) {
      const neighbour = plane + (positive != 0 ? 1 : -1);
      const inBounds = neighbour >= 0 && neighbour < axis;
      const curPlane = data + usize(plane * s2) * 4;
      const nbrPlane = inBounds ? data + usize(neighbour * s2) * 4 : 0;
      let sliceOr: u64 = 0;
      for (let j = 0; j < axis; j++) {
        let rowBits: u64 = 0;
        const rowOff = usize(j * axis) * 4;
        const curRow = curPlane + rowOff;
        const maskRow = mask + rowOff;
        if (!inBounds) {
          for (let i = 0; i < axis; i += 4) {
            const v = v128.load(curRow + usize(i) * 4);
            if (v128.any_true(v)) {
              v128.store(maskRow + usize(i) * 4, v);
              rowBits |= u64(i32x4.bitmask(i32x4.ne(v, zero))) << u64(i);
            }
          }
        } else {
          const nbrRow = nbrPlane + rowOff;
          for (let i = 0; i < axis; i += 4) {
            const v = v128.load(curRow + usize(i) * 4);
            if (v128.any_true(v)) {
              const vis = v128.and(v, i32x4.eq(v128.load(nbrRow + usize(i) * 4), zero));
              if (v128.any_true(vis)) {
                v128.store(maskRow + usize(i) * 4, vis);
                rowBits |= u64(i32x4.bitmask(i32x4.ne(vis, zero))) << u64(i);
              }
            }
          }
        }
        store<u64>(ROW_MASKS + usize(j) * 8, rowBits);
        sliceOr |= rowBits;
      }
      if (sliceOr != 0) {
        count = emitVoxelSlice(data, axis, size, limit, 2, positive, plane, ox, oy, oz,
          mask, ROW_MASKS, true, output, count, capacity);
        if (count < 0) return -1;
      }
    }
  }
  return count;
}
