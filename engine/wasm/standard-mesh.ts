const NORMALS: usize = memory.data<i8>([
  0, 127, 0,  0, 127, 0,  0, 127, 0,  0, 127, 0,
  0, -127, 0, 0, -127, 0, 0, -127, 0, 0, -127, 0,
  0, 0, -127, 0, 0, -127, 0, 0, -127, 0, 0, -127,
  0, 0, 127,  0, 0, 127,  0, 0, 127,  0, 0, 127,
  -127, 0, 0, -127, 0, 0, -127, 0, 0, -127, 0, 0,
  127, 0, 0,  127, 0, 0,  127, 0, 0,  127, 0, 0,
]);

const STD_SCRATCH: usize = (__heap_base + 15) & ~usize(15);
const ROW_OCC: usize = STD_SCRATCH;
const ROW_OPQ: usize = STD_SCRATCH + 8192;
const STD_SCRATCH_END: usize = ROW_OPQ + 8192;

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

export function standardFaces(blocks: usize, colors: usize, materials: usize, neighbors: usize,
  minY: i32, maxY: i32, faces: usize, table: usize, counts: usize): i32 {
  if (STD_SCRATCH_END > 65536) unreachable();
  if (minY > maxY) {
    memory.fill(counts, 0, 12);
    return 0;
  }
  const zero8 = i8x16.splat(0);
  const two8 = i8x16.splat(2);
  const c101_8 = i8x16.splat(101);
  const lowY = max(0, minY - 1), highY = min(255, maxY + 1);
  for (let y = lowY; y <= highY; y++) {
    for (let z = 0; z < 16; z++) {
      const rowIdx = y * 16 + z;
      const byteOff = usize(rowIdx) * 16;
      const occ = i8x16.bitmask(i8x16.ne(v128.load(blocks + byteOff), zero8));
      store<u16>(ROW_OCC + usize(rowIdx) * 2, u16(occ));
      if (occ == 0) {
        store<u16>(ROW_OPQ + usize(rowIdx) * 2, 0);
      } else {
        const mVec = v128.load(materials + byteOff);
        const trans = i8x16.bitmask(v128.and(i8x16.ge_u(mVec, two8), i8x16.le_u(mVec, c101_8)));
        store<u16>(ROW_OPQ + usize(rowIdx) * 2, u16(occ & ~trans));
      }
    }
  }

  let tableCleared = false;
  let count = 0;
  let c0 = 0, c1 = 0, c2 = 0;
  const height = maxY - minY + 1;
  const haloFaceStride = height * 16;

  for (let y = minY; y <= maxY; y++) {
    const yRel = (y - minY) * 16;
    for (let z = 0; z < 16; z++) {
      const rowIdx = y * 16 + z;
      const occC = i32(load<u16>(ROW_OCC + usize(rowIdx) * 2));
      if (occC == 0) continue;
      const opqC = i32(load<u16>(ROW_OPQ + usize(rowIdx) * 2));
      const selfOpq = opqC;
      const selfTrans = occC & ~opqC;

      const occ0 = y < 255 ? i32(load<u16>(ROW_OCC + usize(rowIdx + 16) * 2)) : 0;
      const opq0 = y < 255 ? i32(load<u16>(ROW_OPQ + usize(rowIdx + 16) * 2)) : 0;
      const occ1 = y > 0 ? i32(load<u16>(ROW_OCC + usize(rowIdx - 16) * 2)) : 0;
      const opq1 = y > 0 ? i32(load<u16>(ROW_OPQ + usize(rowIdx - 16) * 2)) : 0;

      let occ2 = 0, opq2 = 0, cut2 = 0;
      if (z > 0) {
        occ2 = i32(load<u16>(ROW_OCC + usize(rowIdx - 1) * 2));
        opq2 = i32(load<u16>(ROW_OPQ + usize(rowIdx - 1) * 2));
      } else {
        const hBase = neighbors + usize(yRel) * 2;
        let m = occC;
        while (m != 0) {
          const x = ctz<i32>(m);
          m &= m - 1;
          const nb = i32(load<u16>(hBase + usize(x) * 2));
          if ((nb & 255) != 0) {
            occ2 |= 1 << x;
            if ((nb & 512) == 0) opq2 |= 1 << x;
          }
          if ((nb & 256) != 0) cut2 |= 1 << x;
        }
      }

      let occ3 = 0, opq3 = 0, cut3 = 0;
      if (z < 15) {
        occ3 = i32(load<u16>(ROW_OCC + usize(rowIdx + 1) * 2));
        opq3 = i32(load<u16>(ROW_OPQ + usize(rowIdx + 1) * 2));
      } else {
        const hBase = neighbors + usize(haloFaceStride + yRel) * 2;
        let m = occC;
        while (m != 0) {
          const x = ctz<i32>(m);
          m &= m - 1;
          const nb = i32(load<u16>(hBase + usize(x) * 2));
          if ((nb & 255) != 0) {
            occ3 |= 1 << x;
            if ((nb & 512) == 0) opq3 |= 1 << x;
          }
          if ((nb & 256) != 0) cut3 |= 1 << x;
        }
      }

      let occ4 = (occC << 1) & 0xffff;
      let opq4 = (opqC << 1) & 0xffff;
      let cut4 = 0;
      if ((occC & 1) != 0) {
        const nb4 = i32(load<u16>(neighbors + usize(2 * haloFaceStride + yRel + z) * 2));
        if ((nb4 & 255) != 0) {
          occ4 |= 1;
          if ((nb4 & 512) == 0) opq4 |= 1;
        }
        if ((nb4 & 256) != 0) cut4 = 1;
      }

      let occ5 = occC >>> 1;
      let opq5 = opqC >>> 1;
      let cut5 = 0;
      if ((occC & 0x8000) != 0) {
        const nb5 = i32(load<u16>(neighbors + usize(3 * haloFaceStride + yRel + z) * 2));
        if ((nb5 & 255) != 0) {
          occ5 |= 0x8000;
          if ((nb5 & 512) == 0) opq5 |= 0x8000;
        }
        if ((nb5 & 256) != 0) cut5 = 0x8000;
      }

      const vis0 = (selfOpq & ~opq0) | (selfTrans & ~occ0);
      const vis1 = (selfOpq & ~opq1) | (selfTrans & ~occ1);
      const vis2 = (selfOpq & ~opq2) | (selfTrans & ~occ2);
      const vis3 = (selfOpq & ~opq3) | (selfTrans & ~occ3);
      const vis4 = (selfOpq & ~opq4) | (selfTrans & ~occ4);
      const vis5 = (selfOpq & ~opq5) | (selfTrans & ~occ5);
      let anyVis = vis0 | vis1 | vis2 | vis3 | vis4 | vis5;
      if (anyVis == 0) continue;

      while (anyVis != 0) {
        const x = ctz<i32>(anyVis);
        anyVis &= anyVis - 1;
        const index = usize(rowIdx * 16 + x);
        const color = load<u32>(colors + index * 4);
        const material = i32(load<u8>(materials + index));
        const bucket = materialBucket(material);
        let faceMask = ((vis0 >>> x) & 1)
          | (((vis1 >>> x) & 1) << 1)
          | (((vis2 >>> x) & 1) << 2)
          | (((vis3 >>> x) & 1) << 3)
          | (((vis4 >>> x) & 1) << 4)
          | (((vis5 >>> x) & 1) << 5);
        while (faceMask != 0) {
          const face = ctz<i32>(faceMask);
          faceMask &= faceMask - 1;
          const cutBits = face == 2 ? cut2 : face == 3 ? cut3 : face == 4 ? cut4 : face == 5 ? cut5 : 0;
          const cut = (cutBits & (1 << x)) != 0;
          if (cut) {
            if (!tableCleared) {
              memory.fill(table, 0, 32768 * 16);
              tableCleared = true;
            }
            // Match the reference's numeric run key and first-face output order.
            const key = u64((face * 16 + x) * 16 + z) * 0x1000000 + u64(color) + u64(material) * 0x800000000;
            let hash = u32(key) ^ u32(key >> 32);
            hash ^= hash >> 16; hash *= 0x7feb352d; hash ^= hash >> 15;
            let slot = hash & 32767;
            while (load<u32>(table + usize(slot) * 16 + 8) != 0 && load<u64>(table + usize(slot) * 16) != key) {
              slot = (slot + 1) & 32767;
            }
            const entry = table + usize(slot) * 16, old = load<u32>(entry + 8);
            if (old != 0) {
              const previous = faces + usize(old - 1) * 32;
              if (load<i32>(previous + 4) + load<i32>(previous + 28) == y) {
                store<i32>(previous + 28, load<i32>(previous + 28) + 1);
                continue;
              }
            }
            store<u64>(entry, key);
            store<u32>(entry + 8, count + 1);
          }
          const p = faces + usize(count++) * 32;
          store<i32>(p, x); store<i32>(p + 4, y); store<i32>(p + 8, z); store<i32>(p + 12, face);
          store<i32>(p + 16, cut ? 1 : 0); store<u32>(p + 20, color); store<i32>(p + 24, material); store<i32>(p + 28, 1);
          if (bucket == 0) c0 += 6;
          else if (bucket == 1) c1 += 6;
          else c2 += 6;
        }
      }
    }
  }
  store<i32>(counts, c0);
  store<i32>(counts + 4, c1);
  store<i32>(counts + 8, c2);
  return count;
}

@inline function storeVertex16(dst: usize, vx: u32, vy: u32, vz: u32): void {
  store<u32>(dst, vx | (vy << 16));
  store<u16>(dst + 4, u16(vz));
}

export function standardMesh(faces: usize, faceCount: i32, vertexCount: i32,
  positions: usize, normals: usize, colors: usize, indices: usize, linear: usize): void {
  let written = 0;
  const idxVec = i32x4(0, 1, 2, 0);
  const shortIndices = vertexCount <= 65535;

  for (let material = 0; material < 3; material++) {
    if (written >= faceCount) break;
    for (let i = 0; i < faceCount; i++) {
      const p = faces + usize(i) * 32;
      const id = load<i32>(p + 24);
      if (materialBucket(id) != material) continue;

      const x = load<i32>(p), y = load<i32>(p + 4), z = load<i32>(p + 8);
      const face = load<i32>(p + 12), color = load<u32>(p + 20), spanY = load<i32>(p + 28);

      const x0 = u32(x) & 0xffff, x1 = u32(x + 1) & 0xffff;
      const y0 = u32(y) & 0xffff, y1 = u32(y + spanY) & 0xffff;
      const z0 = u32(z) & 0xffff, z1 = u32(z + 1) & 0xffff;
      const pDst = positions + usize(written) * 24;
      if (face == 0) {
        storeVertex16(pDst, x0, y1, z1); storeVertex16(pDst + 6, x1, y1, z1);
        storeVertex16(pDst + 12, x1, y1, z0); storeVertex16(pDst + 18, x0, y1, z0);
      } else if (face == 1) {
        storeVertex16(pDst, x0, y0, z0); storeVertex16(pDst + 6, x1, y0, z0);
        storeVertex16(pDst + 12, x1, y0, z1); storeVertex16(pDst + 18, x0, y0, z1);
      } else if (face == 2) {
        storeVertex16(pDst, x1, y1, z0); storeVertex16(pDst + 6, x1, y0, z0);
        storeVertex16(pDst + 12, x0, y0, z0); storeVertex16(pDst + 18, x0, y1, z0);
      } else if (face == 3) {
        storeVertex16(pDst, x0, y1, z1); storeVertex16(pDst + 6, x0, y0, z1);
        storeVertex16(pDst + 12, x1, y0, z1); storeVertex16(pDst + 18, x1, y1, z1);
      } else if (face == 4) {
        storeVertex16(pDst, x0, y1, z0); storeVertex16(pDst + 6, x0, y0, z0);
        storeVertex16(pDst + 12, x0, y0, z1); storeVertex16(pDst + 18, x0, y1, z1);
      } else {
        storeVertex16(pDst, x1, y1, z1); storeVertex16(pDst + 6, x1, y0, z1);
        storeVertex16(pDst + 12, x1, y0, z0); storeVertex16(pDst + 18, x1, y1, z0);
      }

      const nSrc = NORMALS + usize(face) * 12;
      const nDst = normals + usize(written) * 12;
      store<u64>(nDst, load<u64>(nSrc));
      store<u32>(nDst + 8, load<u32>(nSrc + 8));

      const ch0 = (color >> 16) & 255, ch1 = (color >> 8) & 255, ch2 = color & 255;
      let r: u32, g: u32, b: u32;
      if (material == 1) {
        r = ch0; g = ch1; b = ch2;
      } else {
        const shade: f64 = isMetal(id) || face == 0 || load<i32>(p + 16) != 0 ? 1 : face == 1 ? 0.6 : 0.85;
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
  }
}
