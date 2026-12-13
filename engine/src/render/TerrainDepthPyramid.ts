import * as THREE from 'three';
import { projectBentSphereForView } from '../torus/TorusWorld.ts';

/** Standard WebGPU depth (near=0, clear=1). Each input texel is the maximum
 * of every sample in its screen tile. A hole anywhere prevents rejection. */
export class TerrainDepthPyramid {
  private readonly levels: { width: number; depth: Float32Array }[] = [];
  private readonly view: THREE.Matrix4;
  private readonly projection: THREE.Matrix4;
  private readonly width: number;
  private readonly height: number;
  private readonly tile: number;
  private readonly sphere = new THREE.Sphere();
  private readonly projected = new THREE.Sphere();

  constructor(depth: Float32Array, width: number, height: number, tile: number, camera: THREE.PerspectiveCamera) {
    this.width = width; this.height = height; this.tile = tile;
    this.view = camera.matrixWorldInverse.clone();
    this.projection = camera.projectionMatrix.clone();
    let w = Math.ceil(width / tile), h = Math.ceil(height / tile);
    if (!w || !h || depth.length !== w * h || camera.coordinateSystem !== THREE.WebGPUCoordinateSystem)
      throw Error('Invalid terrain depth capture');
    this.levels.push({ width: w, depth });
    while (w > 1 || h > 1) {
      const nw = Math.ceil(w / 2), nh = Math.ceil(h / 2), next = new Float32Array(nw * nh);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = (y >> 1) * nw + (x >> 1);
        next[i] = Math.max(next[i], depth[y * w + x]);
      }
      this.levels.push({ width: nw, depth: next });
      depth = next; w = nw; h = nh;
    }
  }

  occluded(bounds: Float32Array, at: number) {
    this.sphere.center.fromArray(bounds, at);
    this.sphere.radius = bounds[at + 3] + .02;
    const sphere = projectBentSphereForView(this.sphere, this.projected);
    const center = sphere.center.applyMatrix4(this.view);
    const d = -center.z, r = sphere.radius, near = d - r, p = this.projection.elements;
    if (!(near > 0)) return false;
    const z = -p[10] + p[14] / near;
    if (!(z > 0 && z <= 1)) return false;
    // Project an enclosing camera-space box. Dilation covers subpixel offsets
    // and rounding at triangle edges. Near-plane crossings remain visible.
    const x = p[0] * center.x / d, y = p[5] * center.y / d;
    const rx = (Math.abs(p[0]) + Math.abs(x)) * r / near;
    const ry = (Math.abs(p[5]) + Math.abs(y)) * r / near;
    const sx = (1 + x - p[8]) * this.width / 2, sy = (1 - y + p[9]) * this.height / 2;
    const dx = rx * this.width / 2 + 2, dy = ry * this.height / 2 + 2;
    if (sx + dx < 0 || sy + dy < 0 || sx - dx >= this.width || sy - dy >= this.height) return false;
    let left = Math.floor(Math.max(0, sx - dx) / this.tile);
    let right = Math.floor(Math.min(this.width - 1, sx + dx) / this.tile);
    let top = Math.floor(Math.max(0, sy - dy) / this.tile);
    let bottom = Math.floor(Math.min(this.height - 1, sy + dy) / this.tile);
    if (!(left <= right && top <= bottom)) return false;
    let level = 0;
    while (right - left > 2 || bottom - top > 2) {
      left >>= 1; right >>= 1; top >>= 1; bottom >>= 1; level++;
    }
    const { depth, width } = this.levels[level];
    for (let j = top; j <= bottom; j++) for (let i = left; i <= right; i++)
      if (!(depth[j * width + i] + .000002 < z)) return false;
    return true;
  }
}
