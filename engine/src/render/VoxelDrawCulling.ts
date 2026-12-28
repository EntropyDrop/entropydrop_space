import type { DataTexture } from 'three/webgpu';

/** TerrainHandoff stamps every touched tile, including neighbors at a seam.
 * A custom mask, mismatched epoch or wrapped counter needs a global check. */
export function voxelHandoffVersions(texture: DataTexture, version: number): Uint32Array | undefined {
  const { voxelTileVersionEpoch, voxelTileVersions } = texture.userData;
  if (version >= 0 && version <= 0xffffffff && voxelTileVersionEpoch === version
    && voxelTileVersions instanceof Uint32Array && voxelTileVersions.length === 128 * 16) return voxelTileVersions;
}

/** Conservative handoff classification for a flat rectangle. The shader moves
 * side faces 0.01 m toward their owner; pad both sides to include that shift,
 * interpolation roundoff and boundary pixels. Periodic seams share ownership.
 * 0: no handoff, 1: mixed/fading, 2: every possible fragment is fully replaced. */
export function voxelHandoffMode(data: ArrayLike<number>, bounds: ArrayLike<number>, offset = 0): 0 | 1 | 2 {
  const minX = Math.floor((bounds[offset] - .02) / 16), maxX = Math.floor((bounds[offset + 1] + .02) / 16);
  const minZ = Math.floor((bounds[offset + 2] - .02) / 16), maxZ = Math.floor((bounds[offset + 3] + .02) / 16);
  let any = false, full = true;
  for (let z = minZ; z <= maxZ; z++) for (let x = minX; x <= maxX; x++) {
    const index = (((z % 128 + 128) % 128) * 1024 + (x % 1024 + 1024) % 1024) * 2;
    const near = data[index], authored = data[index + 1] > 127;
    any ||= near > 0 || authored;
    full &&= near === 255 || authored;
    if (any && !full) return 1;
  }
  return full ? 2 : any ? 1 : 0;
}
