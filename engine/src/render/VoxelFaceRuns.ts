/** An optional draw plan for one closed VXL7 brick. Each byte stores the
 * new spans in cells, or zero for a face absorbed by an earlier rectangle.
 * Offsets, winding and material still come from the immutable mip. */
export type VoxelFaceRuns = { spans: Uint8Array; count: number };
type FaceData = { faces: Uint8Array; data: DataView };
type FaceRange = { start: number; end: number };

// At most 32 cells per side on the eligible grids, plus the upper edge.
// This synchronous pass never holds shared scratch across a worker yield.
const MAX_CELLS = [8, 12, 4] as const;
const rowEnds = new Int32Array(33 * 33);
const sums = new Uint32Array(6 * 8 ** 3);
const samples = new Uint8Array(sums.length);

/** The stored mip averages solid cells, including the rock under the grass.
 * Recover a surface color from the next finer mip already in memory. Index
 * by direction and parent cell so a roof never borrows its underside's color.
 * On this grid each ordinary parent face occupies exactly one cell. */
export function voxelSurfaceColors(size: number, parent: FaceData, range: FaceRange, child: FaceData, fine: FaceRange) {
  if (size !== 8 && size !== 16 && size !== 32) return;
  const step = size * 8, half = step / 2, n = 64 / size;
  samples.fill(0, 0, 6 * n ** 3);
  for (let at = fine.start; at < fine.end; at += 16) {
    const { faces, data } = child, dir = faces[at + 10];
    if (faces[at + 11] || dir > 5) continue;
    const axis = dir >> 1;
    const plane = ((data.getUint16(at + axis * 2, true) - (dir & 1)) & 511) / step | 0;
    const left = data.getUint16(at + (axis + 1) % 3 * 2, true) & 511;
    const top = data.getUint16(at + (axis + 2) % 3 * 2, true) & 511;
    const endU = left + data.getUint16(at + 6, true), endV = top + data.getUint16(at + 8, true);
    if (endU > 512 || endV > 512) return;
    // A 2x2x2 parent exposes at most four child cells towards one side.
    // Ten bits per channel are sufficient. A 4 m quad may cover two rows.
    const rgb = faces[at + 12] | (faces[at + 13] << 10) | (faces[at + 14] << 20);
    for (let v = top; v < endV; v += half) {
      const row = ((dir * n + plane) * n + (v / step | 0)) * n;
      for (let u = left; u < endU; u += half) {
        const k = row + (u / step | 0);
        sums[k] = samples[k]++ ? sums[k] + rgb : rgb;
      }
    }
  }
  const { faces, data } = parent, colors = new Uint8Array(3 * ((range.end - range.start) / 16));
  for (let at = range.start, i = 0; at < range.end; at += 16, i += 3) {
    const dir = faces[at + 10], axis = dir >> 1;
    if (dir > 5 || data.getUint16(at + 6, true) !== step || data.getUint16(at + 8, true) !== step) return;
    const plane = ((data.getUint16(at + axis * 2, true) - (dir & 1)) & 511) / step | 0;
    const u = (data.getUint16(at + (axis + 1) % 3 * 2, true) & 511) / step;
    const v = (data.getUint16(at + (axis + 2) % 3 * 2, true) & 511) / step;
    const k = ((dir * n + plane) * n + v) * n + u, count = samples[k];
    if (count && count <= 4 && !faces[at + 11]) {
      const rgb = sums[k];
      colors[i] = Math.round((rgb & 1023) / count);
      colors[i + 1] = Math.round((rgb >>> 10 & 1023) / count);
      colors[i + 2] = Math.round((rgb >>> 20) / count);
    } else {
      colors[i] = faces[at + 12]; colors[i + 1] = faces[at + 13]; colors[i + 2] = faces[at + 14];
    }
  }
  return colors;
}

function similar(faces: Uint8Array, a: number, b: number, start: number, tolerance: number, colors?: Uint8Array) {
  // Compare every addition to the original color. A gradual gradient must
  // not drift arbitrarily far through a series of pairwise comparisons.
  if (faces[b + 11]) return false;
  const palette = colors ?? faces;
  const x = colors ? ((a - start) >> 4) * 3 : a + 12;
  const y = colors ? ((b - start) >> 4) * 3 : b + 12;
  return Math.abs(palette[x] - palette[y]) <= tolerance
    && Math.abs(palette[x + 1] - palette[y + 1]) <= tolerance
    && Math.abs(palette[x + 2] - palette[y + 2]) <= tolerance;
}

/** The wire mesh limits flat patches to 8 m even when viewed kilometres
 * away. Extend matching edges in its existing scan order. The vertical axis
 * is linear on the torus, X follows the large ring and Z the tighter tube.
 * Bound the spans separately to limit curvature error. */
export function voxelFaceRuns(faces: Uint8Array, data: DataView, start: number, end: number, size: number,
  colors?: Uint8Array): VoxelFaceRuns | null {
  if (size !== 2 && size !== 4 && size !== 8 && size !== 16) return null;
  // The 2 m grid can meet the near mesh. Keep a tighter color bound
  // there and leave 1 m detail untouched.
  const tolerance = size === 2 ? 6 : 12;
  const step = size * 8, length = (end - start) / 16;
  if (length < 2) return null;
  const spans = new Uint8Array(length);
  const stride = 64 / size + 1;
  rowEnds.fill(-1, 0, stride * stride);
  let count = 0, first = 0, direction = -1, plane = -1;
  for (let i = 0; i < length;) {
    const at = start + i * 16, dir = faces[at + 10], axis = dir >> 1;
    if (dir > 5) return null;
    const u = (axis + 1) % 3, v = (axis + 2) % 3;
    const p = data.getUint16(at + axis * 2, true);
    const x = data.getUint16(at + u * 2, true), y = data.getUint16(at + v * 2, true);
    const su = data.getUint16(at + 6, true), sv = data.getUint16(at + 8, true);
    if (((p | x | y | su | sv) & (step - 1)) || !su || !sv || su > 8 * step || sv > 8 * step
      || (x & 511) + su > 512 || (y & 511) + sv > 512) return null;
    if (direction !== dir || p !== plane) {
      direction = dir; plane = p; first = i;
    }
    let width = su / step;
    const height = sv / step, cell = ((y & 511) * stride + (x & 511)) / step;
    const head = i++;
    if (!faces[at + 11]) {
      const limit = MAX_CELLS[u];
      // Finish a horizontal strip before attempting to append it to a
      // rectangle. Adjacent rows often repeat a complete width.
      while (i < length && width < limit) {
        const next = start + i * 16;
        if (faces[next + 10] !== dir || data.getUint16(next + axis * 2, true) !== p
          || data.getUint16(next + u * 2, true) !== x + width * step || data.getUint16(next + v * 2, true) !== y
          || data.getUint16(next + 8, true) !== sv || !similar(faces, at, next, start, tolerance, colors)) break;
        const extra = data.getUint16(next + 6, true);
        if (!extra || (extra & (step - 1)) || (x & 511) + width * step + extra > 512) return null;
        if (width + extra / step > limit) break;
        width += extra / step;
        i++;
      }
      const above = rowEnds[cell];
      if (above >= first && (spans[above] >> 4) === width
        && (spans[above] & 15) + height <= MAX_CELLS[v]) {
        let k = head;
        const base = start + above * 16;
        while (k < i && similar(faces, start + k * 16, base, start, tolerance, colors)) k++;
        if (k === i) {
          spans[above] += height;
          rowEnds[cell] = -1;
          rowEnds[cell + height * stride] = above;
          continue;
        }
      }
    }
    spans[head] = (width << 4) | height;
    rowEnds[cell + height * stride] = head;
    count++;
  }
  return count === length ? null : { spans, count };
}
