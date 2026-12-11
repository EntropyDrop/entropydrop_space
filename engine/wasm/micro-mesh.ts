// Halo layout: x-fastest, then z, then y; token 0 is air, otherwise
// 1 + sRGB + material * 2^24 (u32, up to material 212 -> 0xD5000000).
// mask holds 256 u32 tokens followed by 256 u8 face-direction flags (1 = +axis, 0 = -axis).
const MICRO_NORMALS: usize = memory.data<i8>([
  -127, 0, 0, -127, 0, 0, -127, 0, 0, -127, 0, 0,
  127, 0, 0,  127, 0, 0,  127, 0, 0,  127, 0, 0,
  0, -127, 0, 0, -127, 0, 0, -127, 0, 0, -127, 0,
  0, 127, 0,  0, 127, 0,  0, 127, 0,  0, 127, 0,
  0, 0, -127, 0, 0, -127, 0, 0, -127, 0, 0, -127,
  0, 0, 127,  0, 0, 127,  0, 0, 127,  0, 0, 127,
]);

const MICRO_SCRATCH: usize = (__heap_base + 15) & ~usize(15);
const MICRO_ROW_BITS: usize = MICRO_SCRATCH;
const MICRO_X_DIFF: usize = MICRO_SCRATCH + 32;
const MICRO_SCRATCH_END: usize = MICRO_X_DIFF + 1024;

@inline function isTranslucent(id: i32): bool { return id >= 2 && id <= 101; }
@inline function isEmissive(id: i32): bool { return id == 1 || (id >= 102 && id <= 201); }
@inline function isMetal(id: i32): bool { return id >= 202 && id <= 212; }
@inline function materialBucket(id: i32): i32 { return isEmissive(id) ? 1 : isTranslucent(id) ? 2 : 0; }
@inline function materialAlpha(id: i32): u8 {
  if (isTranslucent(id)) return u8(101 - id);
  if (id == 1) return 50;
  if (id >= 102 && id <= 201) return u8(id - 101);
  if (isMetal(id)) return u8(id);
  return 255;
}

@inline function classifyPair(a: u32, b: u32, allowPos: bool, allowNeg: bool, mask: usize, maskDir: usize, cell: i32): bool {
  const aMat = a != 0 ? i32((a - 1) >> 24) : 0;
  const bMat = b != 0 ? i32((b - 1) >> 24) : 0;
  if (allowPos && a != 0 && (b == 0 || (isTranslucent(bMat) && !isTranslucent(aMat)))) {
    store<u32>(mask + usize(cell) * 4, a);
    store<u8>(maskDir + usize(cell), 1);
    return true;
  }
  if (allowNeg && b != 0 && (a == 0 || (isTranslucent(aMat) && !isTranslucent(bMat)))) {
    store<u32>(mask + usize(cell) * 4, b);
    store<u8>(maskDir + usize(cell), 0);
    return true;
  }
  return false;
}

function greedyMicroSlice(axis: i32, slice: i32, u: i32, width: i32, rows: i32,
  mask: usize, maskDir: usize, quads: usize, count: i32): i32 {
  for (let j = 0; j < rows; j++) {
    let bits = i32(load<u16>(MICRO_ROW_BITS + usize(j) * 2));
    while (bits != 0) {
      const i = ctz<i32>(bits);
      const index = j * width + i;
      const value = load<u32>(mask + usize(index) * 4);
      const dir = load<u8>(maskDir + usize(index));
      let w = 1;
      while (i + w < width && ((bits >>> (i + w)) & 1) != 0
        && load<u32>(mask + usize(index + w) * 4) == value
        && load<u8>(maskDir + usize(index + w)) == dir) {
        w++;
      }
      const spanMask = ((1 << w) - 1) << i;
      let h = 1;
      while (j + h < rows) {
        const nextBits = i32(load<u16>(MICRO_ROW_BITS + usize(j + h) * 2));
        if ((nextBits & spanMask) != spanMask) break;
        let matches = true;
        const rowBase = index + h * width;
        for (let k = 0; k < w; k++) {
          const at = rowBase + k;
          if (load<u32>(mask + usize(at) * 4) != value || load<u8>(maskDir + usize(at)) != dir) {
            matches = false;
            break;
          }
        }
        if (!matches) break;
        h++;
      }
      const q = quads + usize(count++) * 32;
      store<i32>(q, axis == 0 ? slice + 1 : u == 0 ? i : j);
      store<i32>(q + 4, axis == 1 ? slice + 1 : u == 1 ? i : j);
      store<i32>(q + 8, axis == 2 ? slice + 1 : u == 2 ? i : j);
      store<i32>(q + 12, axis); store<i32>(q + 16, w); store<i32>(q + 20, h);
      store<i32>(q + 24, i32(dir)); store<u32>(q + 28, value - 1);
      bits &= ~spanMask;
      for (let row = 1; row < h; row++) {
        const p = MICRO_ROW_BITS + usize(j + row) * 2;
        store<u16>(p, u16(i32(load<u16>(p)) & ~spanMask));
      }
    }
  }
  return count;
}

@inline function storeMicroVertex(dst: usize, vx: u32, vy: u32, vz: u32): void {
  store<u32>(dst, (vx & 0xffff) | ((vy & 0xffff) << 16));
  store<u16>(dst + 4, u16(vz));
}

export function microMesh(halo: usize, height: i32, minY: i32, mask: usize, quads: usize,
  positions: usize, normals: usize, colors: usize, indices: usize, linear: usize, counts: usize): i32 {
  if (MICRO_SCRATCH_END > 65536) unreachable();
  const maskDir = mask + 1024;
  const zero = i32x4.splat(0);
  let count = 0;

  // axis == 0 (X faces): u = 1 (i = y, width = height), v = 2 (j = z, rows = 16), depth = 16
  let allXDiff = 0;
  for (let z = 0; z < 16; z++) {
    for (let y = 0; y < height; y++) {
      const rowPtr = halo + usize((y + 1) * 324 + (z + 1) * 18) * 4;
      const m0 = i32x4.bitmask(i32x4.ne(v128.load(rowPtr), v128.load(rowPtr + 4)));
      const m1 = i32x4.bitmask(i32x4.ne(v128.load(rowPtr + 16), v128.load(rowPtr + 20)));
      const m2 = i32x4.bitmask(i32x4.ne(v128.load(rowPtr + 32), v128.load(rowPtr + 36)));
      const m3 = i32x4.bitmask(i32x4.ne(v128.load(rowPtr + 48), v128.load(rowPtr + 52)));
      const m4 = load<u32>(rowPtr + 64) != load<u32>(rowPtr + 68) ? 1 : 0;
      const diff17 = m0 | (m1 << 4) | (m2 << 8) | (m3 << 12) | (m4 << 16);
      store<u32>(MICRO_X_DIFF + usize(z * 16 + y) * 4, u32(diff17));
      allXDiff |= diff17;
    }
  }
  if (allXDiff != 0) {
    for (let slice = -1; slice < 16; slice++) {
      const sBit = u32(1) << u32(slice + 1);
      if ((u32(allXDiff) & sBit) == 0) continue;
      const allowPos = slice >= 0, allowNeg = slice + 1 < 16;
      let sliceOr = 0;
      for (let j = 0; j < 16; j++) {
        let rBits = 0;
        const zBase = (j + 1) * 18 + slice + 1;
        for (let i = 0; i < height; i++) {
          if ((load<u32>(MICRO_X_DIFF + usize(j * 16 + i) * 4) & sBit) == 0) continue;
          const ptr = halo + usize((i + 1) * 324 + zBase) * 4;
          if (classifyPair(load<u32>(ptr), load<u32>(ptr + 4), allowPos, allowNeg, mask, maskDir, j * height + i)) {
            rBits |= 1 << i;
          }
        }
        store<u16>(MICRO_ROW_BITS + usize(j) * 2, u16(rBits));
        sliceOr |= rBits;
      }
      if (sliceOr != 0) count = greedyMicroSlice(0, slice, 1, height, 16, mask, maskDir, quads, count);
    }
  }

  // axis == 1 (Y faces): u = 2 (i = z, width = 16), v = 0 (j = x, rows = 16), depth = height
  for (let slice = -1; slice < height; slice++) {
    const allowPos = slice >= 0, allowNeg = slice + 1 < height;
    memory.fill(MICRO_ROW_BITS, 0, 32);
    let sliceOr = 0;
    const baseA = halo + usize((slice + 1) * 324 + 1) * 4;
    const baseB = baseA + 324 * 4;
    for (let i = 0; i < 16; i++) {
      const rowA = baseA + usize((i + 1) * 18) * 4;
      const rowB = baseB + usize((i + 1) * 18) * 4;
      const d0 = v128.xor(v128.load(rowA), v128.load(rowB));
      const d1 = v128.xor(v128.load(rowA + 16), v128.load(rowB + 16));
      const d2 = v128.xor(v128.load(rowA + 32), v128.load(rowB + 32));
      const d3 = v128.xor(v128.load(rowA + 48), v128.load(rowB + 48));
      if (!v128.any_true(v128.or(v128.or(d0, d1), v128.or(d2, d3)))) continue;
      let diffMask = i32x4.bitmask(i32x4.ne(d0, zero))
        | (i32x4.bitmask(i32x4.ne(d1, zero)) << 4)
        | (i32x4.bitmask(i32x4.ne(d2, zero)) << 8)
        | (i32x4.bitmask(i32x4.ne(d3, zero)) << 12);
      const iBit = 1 << i;
      while (diffMask != 0) {
        const j = ctz<i32>(diffMask);
        diffMask &= diffMask - 1;
        const off = usize(j) * 4;
        if (classifyPair(load<u32>(rowA + off), load<u32>(rowB + off), allowPos, allowNeg, mask, maskDir, j * 16 + i)) {
          const p = MICRO_ROW_BITS + usize(j) * 2;
          store<u16>(p, u16(i32(load<u16>(p)) | iBit));
          sliceOr = 1;
        }
      }
    }
    if (sliceOr != 0) count = greedyMicroSlice(1, slice, 2, 16, 16, mask, maskDir, quads, count);
  }

  // axis == 2 (Z faces): u = 0 (i = x, width = 16), v = 1 (j = y, rows = height), depth = 16
  for (let slice = -1; slice < 16; slice++) {
    const allowPos = slice >= 0, allowNeg = slice + 1 < 16;
    let sliceOr = 0;
    const zOff = (slice + 1) * 18 + 1;
    for (let j = 0; j < height; j++) {
      const rowA = halo + usize((j + 1) * 324 + zOff) * 4;
      const rowB = rowA + 18 * 4;
      const d0 = v128.xor(v128.load(rowA), v128.load(rowB));
      const d1 = v128.xor(v128.load(rowA + 16), v128.load(rowB + 16));
      const d2 = v128.xor(v128.load(rowA + 32), v128.load(rowB + 32));
      const d3 = v128.xor(v128.load(rowA + 48), v128.load(rowB + 48));
      if (!v128.any_true(v128.or(v128.or(d0, d1), v128.or(d2, d3)))) {
        store<u16>(MICRO_ROW_BITS + usize(j) * 2, 0);
        continue;
      }
      let diffMask = i32x4.bitmask(i32x4.ne(d0, zero))
        | (i32x4.bitmask(i32x4.ne(d1, zero)) << 4)
        | (i32x4.bitmask(i32x4.ne(d2, zero)) << 8)
        | (i32x4.bitmask(i32x4.ne(d3, zero)) << 12);
      let rBits = 0;
      while (diffMask != 0) {
        const i = ctz<i32>(diffMask);
        diffMask &= diffMask - 1;
        const off = usize(i) * 4;
        if (classifyPair(load<u32>(rowA + off), load<u32>(rowB + off), allowPos, allowNeg, mask, maskDir, j * 16 + i)) {
          rBits |= 1 << i;
        }
      }
      store<u16>(MICRO_ROW_BITS + usize(j) * 2, u16(rBits));
      sliceOr |= rBits;
    }
    if (sliceOr != 0) count = greedyMicroSlice(2, slice, 0, 16, height, mask, maskDir, quads, count);
  }

  let written = 0;
  const shortIndices = count * 4 <= 65535;
  const idxVec = i32x4(0, 1, 2, 0);
  for (let material = 0; material < 3; material++) {
    if (written >= count) {
      store<u32>(counts + usize(material) * 4, 0);
      continue;
    }
    const start = written;
    for (let i = 0; i < count; i++) {
      const q = quads + usize(i) * 32, token = load<u32>(q + 28);
      const id = i32(token >> 24);
      if (materialBucket(id) != material) continue;
      const qx = load<i32>(q), qy = load<i32>(q + 4) + minY, qz = load<i32>(q + 8);
      const axis = load<i32>(q + 12), qw = load<i32>(q + 16), qh = load<i32>(q + 20);
      const positive = load<i32>(q + 24) != 0;

      const pDst = positions + usize(written) * 24;
      if (axis == 0) {
        // u = 1 (y += qw), v = 2 (z += qh)
        if (positive) {
          storeMicroVertex(pDst, u32(qx), u32(qy), u32(qz));
          storeMicroVertex(pDst + 6, u32(qx), u32(qy + qw), u32(qz));
          storeMicroVertex(pDst + 12, u32(qx), u32(qy + qw), u32(qz + qh));
          storeMicroVertex(pDst + 18, u32(qx), u32(qy), u32(qz + qh));
        } else {
          storeMicroVertex(pDst, u32(qx), u32(qy), u32(qz));
          storeMicroVertex(pDst + 6, u32(qx), u32(qy), u32(qz + qh));
          storeMicroVertex(pDst + 12, u32(qx), u32(qy + qw), u32(qz + qh));
          storeMicroVertex(pDst + 18, u32(qx), u32(qy + qw), u32(qz));
        }
      } else if (axis == 1) {
        // u = 2 (z += qw), v = 0 (x += qh)
        if (positive) {
          storeMicroVertex(pDst, u32(qx), u32(qy), u32(qz));
          storeMicroVertex(pDst + 6, u32(qx), u32(qy), u32(qz + qw));
          storeMicroVertex(pDst + 12, u32(qx + qh), u32(qy), u32(qz + qw));
          storeMicroVertex(pDst + 18, u32(qx + qh), u32(qy), u32(qz));
        } else {
          storeMicroVertex(pDst, u32(qx), u32(qy), u32(qz));
          storeMicroVertex(pDst + 6, u32(qx + qh), u32(qy), u32(qz));
          storeMicroVertex(pDst + 12, u32(qx + qh), u32(qy), u32(qz + qw));
          storeMicroVertex(pDst + 18, u32(qx), u32(qy), u32(qz + qw));
        }
      } else {
        // axis == 2: u = 0 (x += qw), v = 1 (y += qh)
        if (positive) {
          storeMicroVertex(pDst, u32(qx), u32(qy), u32(qz));
          storeMicroVertex(pDst + 6, u32(qx + qw), u32(qy), u32(qz));
          storeMicroVertex(pDst + 12, u32(qx + qw), u32(qy + qh), u32(qz));
          storeMicroVertex(pDst + 18, u32(qx), u32(qy + qh), u32(qz));
        } else {
          storeMicroVertex(pDst, u32(qx), u32(qy), u32(qz));
          storeMicroVertex(pDst + 6, u32(qx), u32(qy + qh), u32(qz));
          storeMicroVertex(pDst + 12, u32(qx + qw), u32(qy + qh), u32(qz));
          storeMicroVertex(pDst + 18, u32(qx + qw), u32(qy), u32(qz));
        }
      }

      const nSrc = MICRO_NORMALS + usize(axis * 2 + (positive ? 1 : 0)) * 12;
      const nDst = normals + usize(written) * 12;
      store<u64>(nDst, load<u64>(nSrc));
      store<u32>(nDst + 8, load<u32>(nSrc + 8));

      const ch0 = (token >> 16) & 255, ch1 = (token >> 8) & 255, ch2 = token & 255;
      let r: u32, g: u32, b: u32;
      if (material == 1) {
        r = ch0; g = ch1; b = ch2;
      } else {
        const shade: f64 = isMetal(id) ? 1 : axis == 1 ? (positive ? 1 : 0.6) : 0.85;
        r = u32(i32(Math.floor(load<f64>(linear + usize(ch0) * 8) * shade * 255 + 0.5))) & 255;
        g = u32(i32(Math.floor(load<f64>(linear + usize(ch1) * 8) * shade * 255 + 0.5))) & 255;
        b = u32(i32(Math.floor(load<f64>(linear + usize(ch2) * 8) * shade * 255 + 0.5))) & 255;
      }
      const rgba = i32(r | (g << 8) | (b << 16) | (u32(materialAlpha(id)) << 24));
      v128.store(colors + usize(written) * 16, i32x4.splat(rgba));

      if (shortIndices) {
        const base = u32(written * 4);
        const iDst = indices + usize(written) * 12;
        store<u32>(iDst, base | ((base + 1) << 16));
        store<u32>(iDst + 4, (base + 2) | (base << 16));
        store<u32>(iDst + 8, (base + 2) | ((base + 3) << 16));
      } else {
        const base = written * 4;
        const iDst = indices + usize(written) * 24;
        v128.store(iDst, i32x4.add(i32x4.splat(base), idxVec));
        store<u64>(iDst + 16, u64(u32(base + 2)) | (u64(u32(base + 3)) << 32));
      }
      written++;
    }
    store<u32>(counts + usize(material) * 4, u32((written - start) * 6));
  }
  return written;
}
