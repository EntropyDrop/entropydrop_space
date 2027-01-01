import type * as THREE from 'three';
import { torusBlockOffsetBound } from '../torus/TorusWorld.ts';
import { VOXEL_VISIBILITY_STRIDE as STRIDE } from './VoxelFaceVisibility.ts';

const up = (length: number) => length * (1 + 1e-12) + 1e-12;
const NODE_WORDS = 14;
const planeLengths = new Float64Array(6);
// Balanced halves and at least one block per leaf bound the depth by 32
// for any addressable entry. Only the deferred right siblings are needed.
const siblings = new Uint32Array(64);

/** Include non-unit and zero planes used by custom cameras. The arena shares
 * this bound across every tile evaluated against the same frustum snapshot. */
export function voxelPlaneLengths(frustum: THREE.Frustum, lengths: Float64Array) {
  for (let i = 0; i < 6; i++) lengths[i] = Math.max(1, frustum.planes[i].normal.length());
  return lengths;
}

type Node = { x: number; y: number; z: number; radius: number; ax: number; ay: number; az: number;
  axisDeviation: number; coneDeviation: number; normalLength: number; deviation: number;
  start: number; end: number; right: number };

/** Ordered native-style hierarchy. Ancestors discharge plane/cone tests, while
 * uncertain leaves use the original Float64 expressions and motion margins.
 * The output stores rejection reasons; the arena still emits its original order.
 * Distance/facing caches are lazy and position-keyed, so turning reuses them. */
export class VoxelVisibilityTree {
  private readonly nodes: Node[] = [];
  private separatingPlane = -1;
  private readonly stamps: Float64Array;
  readonly result: Uint8Array;
  readonly selected: Uint32Array;
  count = 0;
  back = 0;
  outside = 0;
  positionTests = 0;
  private readonly data: Float32Array;
  constructor(data: Float32Array, prepared?: Float64Array) {
    this.data = data;
    const count = Math.floor(data.length / STRIDE);
    this.stamps = new Float64Array(count); this.stamps.fill(-1);
    this.result = new Uint8Array(count); this.selected = new Uint32Array(count);
    if (prepared) {
      // Only the immutable topology and conservative bounds cross threads.
      // Rehydrate monomorphic nodes for the hot traversal, keeping all view
      // epochs, masks and scratch storage local to this instance.
      for (let i = 0; i < prepared.length; i += NODE_WORDS) {
        this.nodes.push({ x: prepared[i], y: prepared[i+1], z: prepared[i+2], radius: prepared[i+3],
          ax: prepared[i+4], ay: prepared[i+5], az: prepared[i+6], axisDeviation: prepared[i+7],
          coneDeviation: prepared[i+8], normalLength: prepared[i+9], deviation: prepared[i+10],
          start: prepared[i+11], end: prepared[i+12], right: prepared[i+13] });
      }
    } else if (count) buildNodes(data, this.nodes, 0, count);
  }
  get bytes() { return this.stamps.byteLength + this.result.byteLength + this.selected.byteLength + this.nodes.length * NODE_WORDS * 8; }
  private accept(n: Node, covered?: Uint32Array) {
    this.result.fill(0, n.start, n.end);
    for (let block = n.start; block < n.end; block++) if (!covered || covered[block + 1] === covered[block]) {
      this.selected[this.count++] = block;
    }
  }
  private reject(n: Node, reason: number, covered?: Uint32Array) {
    this.result.fill(reason, n.start, n.end);
    const count = n.end - n.start - (covered ? covered[n.end] - covered[n.start] : 0);
    if (reason === 1) this.back += count; else this.outside += count;
  }
  /** Most terrain stays behind the same clip plane for many queries.
   * Only reuse the plane index. Test the whole root again against the new
   * camera, motion envelope and deformation before leaving the map empty. */
  stillOutside(camera: THREE.Vector3, frustum: THREE.Frustum, padding: number, angular: number,
    lengths: Float64Array, localOffset: number) {
    const i = this.separatingPlane;
    if (i < 0) return false;
    const n = this.nodes[0], p = frustum.planes[i], normal = p.normal;
    const x = camera.x - n.x, y = camera.y - n.y, z = camera.z - n.z;
    const d = Math.sqrt(x * x + y * y + z * z);
    const offset = d - n.radius > 256 + padding ? 0 : localOffset;
    return normal.x * n.x + normal.y * n.y + normal.z * n.z + p.constant
      + (n.radius + offset) * lengths[i] + padding + (d + n.radius) * angular < -.001;
  }
  select(camera: THREE.Vector3, frustum: THREE.Frustum, padding: number, angular: number,
    flattening: boolean, position: number, distances: Float64Array, facing: Uint8Array, covered?: Uint32Array,
    lengths = voxelPlaneLengths(frustum, planeLengths), localOffset = Infinity) {
    this.positionTests = this.count = this.back = this.outside = 0;
    this.separatingPlane = -1;
    if (!this.nodes.length) return this.result;
    // Thousands of trees can be queried in one frame. Reuse scratch for
    // depth-first traversal, preserving leaf order without per-tree closures.
    let depth = 0;
    siblings[depth++] = 0; siblings[depth++] = 127;
    visit: while (depth) {
      let pending = siblings[--depth];
      const index = siblings[--depth];
      const n = this.nodes[index], dx = camera.x - n.x, dy = camera.y - n.y, dz = camera.z - n.z;
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const local = flattening && distance + n.radius <= 256 + padding;
      const outside = !flattening || distance - n.radius > 256 + padding;
      if (local && localOffset === Infinity) { this.accept(n, covered); continue; }
      // The deformation can change winding, so only use the cone outside
      // the entire swept blend region. Plane rejection is safe everywhere
      // after expanding by the maximum displacement of a vertex.
      if (local) pending &= ~64;
      // Reject a whole outside range immediately. Back/outside counters record
      // the proof used, not the old per-leaf test precedence. Visible order is exact.
      // The nearest center in the node already gets this much plane slack
      // in the exact block test. Discharge a plane once even that center is
      // safe, including for non-unit planes and bounds containing the eye.
      const innerMargin = padding + Math.max(0, distance - n.radius) * angular;
      const outerMargin = padding + (distance + n.radius) * angular;
      for (let bits = pending & 63; bits; bits &= bits - 1) {
        const i = 31 - Math.clz32(bits & -bits);
        const p = frustum.planes[i], normal = p.normal;
        const value = normal.x * n.x + normal.y * n.y + normal.z * n.z + p.constant;
        const extent = n.radius * lengths[i];
        if (value + extent + outerMargin
          + (outside ? 0 : localOffset * lengths[i]) < -.001) {
          if (index === 0) this.separatingPlane = i;
          this.reject(n, 2, covered); continue visit;
        }
        if (value - extent + innerMargin > .001) pending &= ~(1 << i);
      }
      if (pending & 64) {
        const dot = n.ax * dx + n.ay * dy + n.az * dz;
        const upper = dot + distance * n.coneDeviation + n.radius * (n.normalLength + n.deviation + 1) + padding;
        if (outside && upper < -.001) { this.reject(n, 1, covered); continue; }
        if (dot - distance * n.axisDeviation - n.radius * n.normalLength + padding > .001) pending &= ~64;
      }
      if (!pending) { this.accept(n, covered); continue; }
      if (n.right) {
        siblings[depth++] = n.right; siblings[depth++] = pending;
        siblings[depth++] = index + 1; siblings[depth++] = pending;
        continue;
      }
      const planes = pending & 63;
      for (let block = n.start; block < n.end; block++) {
        if (covered && covered[block + 1] !== covered[block]) continue;
        const at = block * STRIDE, data = this.data;
        if (this.stamps[block] !== position) {
          const x = camera.x - data[at], y = camera.y - data[at + 1], z = camera.z - data[at + 2];
          const d = Math.sqrt(x * x + y * y + z * z), r = data[at + 3];
          distances[block] = d;
          facing[block] = flattening && d - r <= 256 + padding ? 2
            : data[at + 4] * x + data[at + 5] * y + data[at + 6] * z + d * data[at + 7] + r + padding < 0 ? 1 : 0;
          this.stamps[block] = position; this.positionTests++;
        }
        let reason = facing[block] === 1 ? 1 : 0;
        if (planes && !reason && (facing[block] !== 2 || localOffset !== Infinity)) {
          const extent = data[at + 3] + padding;
          const margin = -extent - distances[block] * angular
            - (facing[block] === 2 ? torusBlockOffsetBound(localOffset, distances[block], extent) : 0);
          for (let bits = planes; bits; bits &= bits - 1) {
            const i = 31 - Math.clz32(bits & -bits);
            const p = frustum.planes[i], normal = p.normal;
            if (normal.x * data[at] + normal.y * data[at + 1] + normal.z * data[at + 2] + p.constant < margin) { reason = 2; break; }
          }
        }
        this.result[block] = reason;
        if (reason === 1) this.back++; else if (reason === 2) this.outside++; else this.selected[this.count++] = block;
      }
    }
    return this.result;
  }
}

function buildNodes(data: Float32Array, nodes: Node[], start: number, end: number): number {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = start; i < end; i++) {
    const at = i * STRIDE;
    x0 = Math.min(x0, data[at]); x1 = Math.max(x1, data[at]);
    y0 = Math.min(y0, data[at + 1]); y1 = Math.max(y1, data[at + 1]);
    z0 = Math.min(z0, data[at + 2]); z1 = Math.max(z1, data[at + 2]);
  }
  const node: Node = { x: (x0 + x1) / 2, y: (y0 + y1) / 2, z: (z0 + z1) / 2, radius: 0,
    ax: data[start * STRIDE + 4], ay: data[start * STRIDE + 5], az: data[start * STRIDE + 6],
    axisDeviation: 0, coneDeviation: 0, normalLength: 0, deviation: 0, start, end, right: 0 };
  // Math.hypot is an order of magnitude slower than sqrt in V8, and this
  // runs for every published far tile. Every field below
  // is conservative when larger, so round each length up by far more than
  // sqrt's last-bit error to stay a strict bound.
  for (let i = start; i < end; i++) {
    const at = i * STRIDE, ax = data[at + 4], ay = data[at + 5], az = data[at + 6];
    const cx = node.x - data[at], cy = node.y - data[at + 1], cz = node.z - data[at + 2];
    node.radius = Math.max(node.radius, up(Math.sqrt(cx * cx + cy * cy + cz * cz)) + data[at + 3] + .001);
    const dx = ax - node.ax, dy = ay - node.ay, dz = az - node.az;
    const deviation = up(Math.sqrt(dx * dx + dy * dy + dz * dz));
    node.axisDeviation = Math.max(node.axisDeviation, deviation);
    node.coneDeviation = Math.max(node.coneDeviation, deviation + data[at + 7]);
    node.normalLength = Math.max(node.normalLength, up(Math.sqrt(ax * ax + ay * ay + az * az)));
    node.deviation = Math.max(node.deviation, data[at + 7]);
  }
  const index = nodes.length; nodes.push(node);
  // At 24 blocks the extra boundary tests cost less than visiting
  // another pair of nodes for most medium-sized terrain tiles.
  if (end - start > 24) {
    const mid = (start + end) >>> 1;
    buildNodes(data, nodes, start, mid); node.right = buildNodes(data, nodes, mid, end);
  }
  return index;
}

/** Worker-side preparation. Preserve Float64 bounds including the outward rounding. */
export function prepareVisibilityTree(data: Float32Array) {
  const nodes: Node[] = [];
  if (data.length) buildNodes(data, nodes, 0, data.length / STRIDE);
  const packed = new Float64Array(nodes.length * NODE_WORDS);
  let i = 0;
  for (const n of nodes) {
    packed[i++] = n.x; packed[i++] = n.y; packed[i++] = n.z; packed[i++] = n.radius;
    packed[i++] = n.ax; packed[i++] = n.ay; packed[i++] = n.az;
    packed[i++] = n.axisDeviation; packed[i++] = n.coneDeviation; packed[i++] = n.normalLength;
    packed[i++] = n.deviation; packed[i++] = n.start; packed[i++] = n.end; packed[i++] = n.right;
  }
  return packed;
}
