/** Shared v17 wire and camera parameters. Keep the snapshot decoder independent of the mesh data. */
export const TERRAIN_GENERATOR_ASTRA = 17;
export const ASTRA_LAKE = 12;
export const ASTRA_EYE_PITCH = -.0335;
export const ASTRA_FOV = 40;
export const ASTRA_SPAWN_CM = { x: 819250, y: 3400, z: 102450 } as const;

/** Player saves record yaw but no pitch. Keep the overlook framing on
 * re-entry only when the player is still at the original viewpoint. */
export function astraStartPitch(pose: { x: number; y: number; z: number; yaw: number }) {
  return Math.abs(pose.x - ASTRA_SPAWN_CM.x/100) < .05
    && Math.abs(pose.z - ASTRA_SPAWN_CM.z/100) < .05
    && Math.abs(pose.y - ASTRA_SPAWN_CM.y/100) < .1
    && Math.abs(pose.yaw - Math.PI/2) < .002 ? ASTRA_EYE_PITCH : 0;
}

export const ASTRA_CITY_ZONE = { x: 15, z: 1 } as const;
export const ASTRA_REFINEMENT = 4;
/** The initial view crosses the city and the next pair of mountain districts. */
export const ASTRA_OVERLOOK_ZONES = [[15,1],[15,2],[14,1],[14,2]] as const;

/** Only these 16 m brick ranges have a finer surface lattice. Inputs are in
 * construction micro units, relative to the district's lower corner. */
export function isAstraLandmarkFace(x: number, y: number, z: number, w: number, h: number, axis: number) {
  const endX = x + (axis === 0 ? 0 : axis === 1 ? h : w);
  const endY = y + (axis === 1 ? 0 : axis === 2 ? h : w);
  const endZ = z + (axis === 2 ? 0 : axis === 0 ? h : w);
  // The armillary and sloop share an X range but are on opposite shores.
  if (x >= 368*8 && z >= 496*8) return endX <= 384*8 && endY <= 32*8 && endZ <= 512*8;
  if (x >= 368*8 && z >= 400*8) return endX <= 400*8 && y >= 16*8 && endY <= 48*8 && endZ <= 448*8;
  if (x >= 304*8) return endX <= 368*8 && y >= 48*8 && endY <= 64*8 && z >= 384*8 && endZ <= 400*8;
  if (x >= 208*8) return endX <= 272*8 && y >= 16*8 && endY <= 48*8 && z >= 336*8 && endZ <= 448*8;
  return x >= 112*8 && endX <= 160*8 && y >= 64*8 && endY <= 160*8 && z >= 352*8 && endZ <= 432*8;
}
