import { ahash, ATOMIC_D, ATOMIC_W, centered, clamp, pnoise, smooth } from '../atomic/AtomicPlan.ts';
import { ASTRA_LAKE } from './AstraSpec.ts';
import { astraPlan } from './AstraPlan.ts';
export { ASTRA_LAKE, TERRAIN_GENERATOR_ASTRA } from './AstraSpec.ts';

export function astraHeight(dx: number, dz: number, seed: number) {
  return astraPlan(seed).sample(dx,dz).height;
}

export const MEADOW = [0x465426,0x556527,0x657332,0x757d32,0x878c3b,0x98983d,0xa9a451];
export const ROCK = [0x454945,0x50585b,0x646869,0x727776,0x898984,0x999896];
const DRY = [0x645328,0x79632e,0x89713a,0x9c813e,0xaa904a,0xb6a155,0xc3ac65];
const FERN = [0x253d29,0x304b2b,0x405d32,0x4f6a33,0x587c3c,0x71944c,0x8ba456];
const HEATH = [0x4c4b32,0x575636,0x69603c,0x776442,0x886e43,0x9f8046,0xad8f51];
const SLATE = [0x354055,0x40516e,0x536882,0x60758a,0x7084a6,0x788ca6];
const SNOW = [0x8caccf,0xadc5e2,0xc0daf5,0xe1ebf8,0xf2f5f8,0xfffcf1];
export function astraCover(x: number, z: number, h: number, slope: number, seed: number) {
  x=centered(x,ATOMIC_W); z=centered(z,ATOMIC_D);
  const low = pnoise(x,z,32,66,seed), high = pnoise(x,z,8,144,seed);
  const r = ahash(x,z,811,seed);
  const tone = clamp(low*.68 + high*.56 + r*.19 - .19,.01,.99);
  if (h < ASTRA_LAKE) return h > 9 ? 0x62827c : 0x2a5559;
  if (h < ASTRA_LAKE + 1) return 0xb0a17b;
  const alpine = smooth((-x-590)/100) * smooth((1240+x)/160);
  const frost = 115 - 8*alpine + 34*(low-.5) + 22*(high-.5) + 8*slope;
  if (h > frost) return SNOW[Math.min(5, Math.floor(3.5*tone + .6 + (h-frost)*.04))];
  if (alpine > .45 && (slope > .78 || h > 83)) return SLATE[Math.floor(tone * SLATE.length)];
  if (slope > 1.26 || h > 100 + 21*(low-.5) || (h > 79 && slope > .55)) {
    return ROCK[Math.floor(tone * ROCK.length)];
  }
  let grass=MEADOW;
  if (Math.abs(x)>615 || Math.abs(z)>512) {
    const fade=smooth(Math.max(Math.abs(x)-615,Math.abs(z)-512)/150);
    const humidity=.5+fade*(pnoise(x,z,512,2417,seed)-.5+(low-.5)*.22);
    if (humidity<.265) grass=DRY;
    else if (humidity>.65) grass=FERN;
    else if (h>67 && humidity<.45) grass=HEATH;
  }
  return grass[Math.floor(tone*grass.length)];
}
