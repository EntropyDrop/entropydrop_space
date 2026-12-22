import { ASTRA_CITY_ZONE } from './AstraSpec.ts';
import { unzlibSync } from 'fflate';
import { ASTRA_FIELD, ASTRA_RELIEF, type AstraPart, ASTRA_HEIGHTS, ASTRA_PALETTE, ASTRA_STAMPS, ASTRA_TREES } from './AstraData.ts';
import type { AtomicCanvas } from '../atomic/AtomicCanvas.ts';

/** Vertical runs. Origins are relative to the centre of the world, in eighths of a metre. */
type RunTable = { data: Int16Array; length: number; step: number; byTile: Map<number, number[]>; part: AstraPart };
function decode(text: string) {
  const bytes = atob(text), input = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) input[i] = bytes.charCodeAt(i);
  return unzlibSync(input);
}

/** A scalar volume derived from the solid casting before removing its
 * interior. No camera, light or colour is stored in these samples. */
export function castingField() {
  const { origin, size, data } = ASTRA_FIELD;
  return { origin, size, samples: decode(data) };
}

export function portraitField() {
  const { origins, side, data } = ASTRA_RELIEF;
  return { origins, side, samples: decode(data) };
}

let grid: Uint8Array | undefined;
export function orchardHeight(d: number, u: number) {
  // Measured mesh heights, sampled on the 1 m grid. -5 denotes a missing bank or lake bed.
  return (grid ??= decode(ASTRA_HEIGHTS))[d * 896 + u + 448] * .25 - 5;
}

let runs: RunTable[] | undefined;
function tables() {
  return runs ??= ASTRA_STAMPS.map(source => {
    const data = new Int16Array(decode(source.data).buffer);
    const length = data.length / 5;
    const byTile = new Map<number, number[]>();
    for (let i = 0; i < length; i++) {
      const key = (data[i] >> 8) * 128 + (data[i + 2 * length] >> 8);
      let list = byTile.get(key);
      if (!list) byTile.set(key, list = []);
      list.push(i);
    }
    return { data, length, step: 8 / source.rate, byTile, part: source.part };
  });
}

let trees: Int16Array | undefined;
export function gardenTrees() {
  return trees ??= new Int16Array(decode(ASTRA_TREES).buffer);
}

/** Expand only the tile being streamed. Standard blocks stay solid; sub-metre
 * stamps use the very same editable micro grid as a player construction. */
export function placeAstraStamps(c: AtomicCanvas, surface: boolean) {
  if (!c.near(-402, -128, 494, 576)) return;
  const ids = new Uint16Array(ASTRA_PALETTE.length);
  for (const { data, length: n, step, byTile, part } of tables()) {
    // The surface mesher handles the distant landmarks. Only one resolution of
    // the heads and grasping hands may occupy a near construction cell.
    if (surface && part !== 'garden') continue;
    if (part === 'proxy' && c.includeDetails || part === 'detail' && !c.includeDetails) continue;
    for (let tx = c.ox >> 5; tx <= (c.X1 - 1) >> 5; tx++) for (let tz = c.oz >> 5; tz <= (c.Z1 - 1) >> 5; tz++) {
      const indices = byTile.get(tx * 128 + tz);
      if (!indices) continue;
      for (const i of indices) {
        const mx = data[i] - c.ox * 8, mz = data[i + 2*n] - c.oz * 8;
        if (mx < 0 || mz < 0 || mx >= c.width * 8 || mz >= c.depth * 8) continue;
        const start = data[i + n], stop = Math.min(c.ceiling * 8, start + data[i + 3*n] * step);
        const pi = data[i + 4*n], val = ASTRA_PALETTE[pi];
        const col = (mx >> 3) + (mz >> 3) * c.width;
        if (step === 8 || !c.includeDetails) {
          const id = ids[pi] || (ids[pi] = c.idForVal(val));
          for (let y = start >> 3; y * 8 < stop; y++) c.cells[col + y * c.layer] = id;
        } else {
          for (let y = start; y < stop; y += step) {
            if (c.cells[col + (y >> 3) * c.layer]) continue;
            for (let iy = y; iy < y + step; iy++) for (let z = mz; z < mz + step; z++) {
              for (let x = mx; x < mx + step; x++) c.microRaw(x, iy, z, val);
            }
          }
        }
      }
    }
  }
}

/** Split the 25 cm landmark runs at 16 m boundaries. Keep them sparse so
 * the mesher can reuse a single scratch volume for the whole district. */
export function landmarkBricks(zoneX: number, zoneZ: number) {
  const bricks = new Map<number, { origin: [number, number, number]; spans: number[] }>();
  if (zoneX !== ASTRA_CITY_ZONE.x || zoneZ !== ASTRA_CITY_ZONE.z) return bricks;
  for (const { data, length: n, step, part } of tables()) {
    if (part !== 'monument' && part !== 'proxy' && part !== 'landmark') continue;
    const stride = step / 2;
    for (let i = 0; i < n; i++) {
      const x = (data[i] >> 1) + 2048, z = (data[i + 2*n] >> 1) + 2048;
      const start = data[i + n] >> 1, end = start + data[i + 3*n] * stride;
      const val = ASTRA_PALETTE[data[i + 4*n]], mid = (val & 255) - 1;
      const value = (0x80000000 | (val >>> 8) | (Math.max(0, mid - 101) << 24)) >>> 0;
      for (let y = start; y < end;) {
        const key = (x >> 6) * 512 + (y >> 6) * 32 + (z >> 6);
        let brick = bricks.get(key);
        if (!brick) {
          brick = { origin: [(x >> 6) * 16, (y >> 6) * 16, (z >> 6) * 16], spans: [] };
          bricks.set(key, brick);
        }
        const at = (x & 63) + (y & 63) * 64 + (z & 63) * 4096;
        const nextY = Math.min(end, (y | 63) + 1);
        brick.spans.push(at, stride, nextY - y, value);
        y = nextY;
      }
    }
  }
  return bricks;
}
