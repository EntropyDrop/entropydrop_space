import { Color } from 'three';
import { MICRO_DIVISIONS as N } from '../voxel/MicroGrid.ts';
import { ATOMIC_W, ATOMIC_D } from '../worldgen/atomic/AtomicPlan.ts';
import { asphalt, lanePaint } from '../worldgen/astra63/AstraStreets.ts';
import { astraPlan, blankSample } from '../worldgen/astra63/AstraPlan.ts';

/** A 12.5 cm riser on a sunlit grade otherwise looks like a full black
 * expansion joint. Round its lighting normal towards the road surface.
 * This runs after either mesher, before batching. No vertices, cell
 * positions, depth values, voxel colours or collision surfaces change. */
export function astraPavingNormals(seed: number) {
  // The opaque mesher stores vertical faces in linear colour with a
  // baked side factor. Reject non-pavement faces before querying the plan.
  const side = (v: number) => Math.round(v * .85 * 255);
  const colours = new Map([...asphalt, lanePaint.centre, lanePaint.dash].map(hex => {
    const c = new Color(hex);
    const code = (side(c.r) << 16) + (side(c.g) << 8) + side(c.b);
    // Replace the baked darkening of a full vertical wall with the shading
    // of a nearly level course. Only the render buffer carries this factor.
    return [code, c.toArray().map(v => Math.round(v * .975 * 255))] as const;
  }));
  const s = blankSample();
  let plan: ReturnType<typeof astraPlan> | undefined;
  return (mx: number, mz: number, pos: Uint16Array, normals: Int8Array, rgb: Uint8Array) => {
    let lastX = NaN, lastZ = NaN;
    for (let i = 0, j = 0; i < pos.length; i += 12, j += 16) {
      if (normals[i+1] || rgb[j+3] !== 255) continue;
      const tint = colours.get((rgb[j] << 16) + (rgb[j+1] << 8) + rgb[j+2]);
      if (!tint) continue;
      // Opposite vertices of a greedy quad specify its full extent.
      if (Math.abs(pos[i+7] - pos[i+1]) !== 1) continue;
      const nx = Math.sign(normals[i]), nz = Math.sign(normals[i+2]);
      const x = Math.floor((mx + (pos[i]+pos[i+6]-nx)*.5) / N) - ATOMIC_W/2;
      const z = Math.floor((mz + (pos[i+2]+pos[i+8]-nz)*.5) / N) - ATOMIC_D/2;
      if (x !== lastX || z !== lastZ) {
        plan ??= astraPlan(seed);
        plan.sample(x, z, s);
        lastX = x;
        lastZ = z;
      }
      if (!s.road || s.road.owner >= 0 || s.road.kind === 'trail' || s.distance > s.road.radius + s.road.verge + .375) continue;
      const top = Math.max(pos[i+1], pos[i+7]);
      if (Math.abs(top - s.height*N) > 1.25) continue;
      // A diagonal step alternates between X and Z faces. Give both
      // orientations the same crossfall and leave a slight bevel so an
      // individual stone stays legible when seen from the side.
      const dx = nx*.035 - .6*s.grade*s.tangentX;
      const dz = nz*.035 - .6*s.grade*s.tangentZ;
      const up = 127 / Math.sqrt(1 + dx*dx + dz*dz);
      for (let k = i, a = j; k < i+12; k += 3, a += 4) {
        rgb[a] = tint[0];
        rgb[a+1] = tint[1];
        rgb[a+2] = tint[2];
        normals[k] = Math.round(dx*up);
        normals[k+1] = Math.round(up);
        normals[k+2] = Math.round(dz*up);
      }
    }
  };
}
