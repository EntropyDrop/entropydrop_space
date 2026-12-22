import { ahash, ATOMIC_D, ATOMIC_W, centered, clamp, lerp, pnoise, smooth } from '../atomic/AtomicPlan.ts';
import { orchardHeight } from './AstraStamps.ts';

import { ASTRA_LAKE } from './AstraSpec.ts';
export { ASTRA_LAKE, TERRAIN_GENERATOR_ASTRA } from './AstraSpec.ts';

/** Ridge stations are survey coordinates, not a background image. The two
 * overlapping ranges have different rock strata, shoulders and snow lines. */
const peaks = [
  [-895, 909, 163, .53], [-685, 832, 186, .76], [-511, 836, 157, .72],
  [-426, 786, 151, .92], [-334, 868, 184, .76], [-259, 802, 164, .69],
  [-156, 813, 148, .75], [-89, 753, 142, .72], [-19, 908, 152, .75],
  [72, 847, 132, .7], [211, 883, 138, .64], [363, 920, 116, .77],
  [494, 955, 155, .87], [633, 907, 152, .83], [875, 895, 169, .67],
];

function mountains(d: number, u: number, seed: number) {
  const a = pnoise(d,u,128,13,seed) - .5, b = pnoise(d,u,32,9,seed) - .5;
  const p = u + 55*a + 9*b;
  let h = 0;
  for (const [east, north, top, slope] of peaks) {
    const dx = p-east, dz = d-north;
    const r = Math.sqrt(dx*dx + dz*dz*.72);
    h = Math.max(h, top - slope*r);
  }
  const strata = Math.abs(pnoise(d,u,64,17,seed)-.5) * 41
    + Math.abs(pnoise(d,u,16,19,seed)-.5) * 18 + Math.abs(pnoise(d,u,8,24,seed)-.5) * 7;
  return h + 18*a + 25*b + strata;
}

/** Centre-relative column coordinates. Looking west, -x is range and -z is right. */
export function astraRelief(dx: number, dz: number, seed: number) {
  const x = centered(Math.floor(dx), ATOMIC_W), z = centered(Math.floor(dz), ATOMIC_D);
  const d = -x, u = -z, side = Math.abs(u);
  const broad = pnoise(x,z,512,962,seed);
  const ridge = pnoise(x,z,128,102,seed);
  const rolling = pnoise(x,z,32,774,seed);
  const granules = pnoise(x,z,8,82,seed);
  const hill = 19 + 37*broad + 24*(rolling-.5) + 4*(granules-.5)
    + Math.max(0,ridge+.45*broad-.55) * 122;
  let h = hill;

  if (d > -220 && d < 690 && side < 530) {
    const valley = smooth((530-side)/130) * smooth((d+220)/152) * smooth((690-d)/110);
    const foothill = 29 + 12*ridge + 5*(rolling-.5) + 2*(granules-.5);
    let v = foothill;
    if (d >= 0 && d < 640 && side < 448) {
      const land = orchardHeight(d,u);
      const spread = smooth(clamp((448-side)/82)) * smooth(clamp((640-d)/65));
      // Continue the orchard out of the survey footprint with a smooth sloping bank.
      const meadow = 34 - .246*d - .109*u - .0023*d*d + 1.2*(granules-.5);
      let y = land+ASTRA_LAKE;
      if (d < 86) {
        const edge = smooth(clamp((d-46)/37));
        const grass = lerp(clamp(meadow,13,39),13 + 1.5*(rolling-.5),edge);
        y = lerp(land > -4.9 ? y : grass,grass, smooth(clamp((side-d*.64+2)/12)));
        y = lerp(34+clamp(-u*.09,-2,2),y,smooth(clamp((d-2)/5)));
      } else if (land <= -4.9) {
        const distance = Math.hypot((u+2)/97,(d-128)/62);
        const bed = 6 + 4*rolling + granules;
        y = lerp(bed,13 + 9*ridge,smooth(clamp((distance-.9)*2.6)));
      }
      if (d < 52 && side < 50) {
        // Drop away from the eye toward the picking robot and the lake.
        const slope = 35.1 - d*.263 + clamp(-u*.18,-5.5,4.6) + .85*(granules-.5);
        const mix = smooth((d-2)/5)*smooth((52-d)/15)*smooth((50-side)/10);
        // A shallow hollow leaves room under the suspended fruit crate.
        const dip = smooth((d-26)/4)*smooth((39-d)/5)*smooth((7-Math.abs(u+17))/4);
        y = lerp(y,Math.min(slope,34.1,30 + 5*(1-dip)),mix);
        if (d > 2) y = Math.min(y, 33.42 - smooth((u+2)/4)*smooth((d-5)/2)*1.1);
      }
      const margin = smooth(clamp((side-106-d*.57)/55));
      v = lerp(foothill,lerp(y,foothill,margin),spread);
    }
    if (d < 0) v = lerp(34 + clamp(-u*.09,-2,2), foothill, smooth(clamp(-d/29)));
    h = lerp(hill,v,valley);
  }
  if (d > 555 && d < 1260) {
    const weight = smooth(clamp((d-555)/155)) * smooth(clamp((1260-d)/240)) * smooth(clamp((1024-side)/150));
    h = lerp(h,Math.max(h,mountains(d,u,seed)),weight);
  }
  if (d > -2 && d < 3 && side < 3) h = 34;
  return clamp(h, 2, 234);
}
