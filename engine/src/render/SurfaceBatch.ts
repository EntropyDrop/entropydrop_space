import * as THREE from 'three/webgpu';
import { TERRAIN_FADE_MS } from './TerrainHandoff.ts';
import { alignedInstanceAttribute } from './NodeMaterials.ts';

type Mesh = THREE.Mesh<THREE.InstancedBufferGeometry, THREE.MeshStandardNodeMaterial>;
type Slot = { top: Mesh; side?: Mesh; coverage: THREE.Vector2; lastUsed: number };
function releaseResources(mesh: Mesh) {
  const release = mesh.geometry.userData.releaseResources;
  delete mesh.geometry.userData.releaseResources;
  if (typeof release === 'function') release();
}

function matches(target: Mesh, source: Mesh, start: number, count: number) {
  if (target.geometry.instanceCount !== count) return false;
  for (const [name, attribute] of Object.entries(source.geometry.attributes)) {
    if (!(attribute instanceof THREE.InstancedBufferAttribute)) continue;
    const existing = target.geometry.getAttribute(name);
    if (!existing) return false;
    for (let i = 0; i < count; i++) for (let c = 0; c < attribute.itemSize; c++) {
      if (existing.array[i * existing.itemSize + c] !== convertedComponent(attribute,
        existing as THREE.BufferAttribute, attribute.array[(start + i) * attribute.itemSize + c])) return false;
    }
  }
  return true;
}

function convertedComponent(source: THREE.BufferAttribute, target: THREE.BufferAttribute, value: number) {
  if (!source.normalized || target.normalized) return value;
  const signed = source.array instanceof Int8Array || source.array instanceof Int16Array;
  return Math.fround(Math.max(-1, value / (2 ** (source.array.BYTES_PER_ELEMENT * 8 - (signed ? 1 : 0)) - 1)));
}

function copy(target: Mesh, source: Mesh, start: number, count: number) {
  for (const [name, attribute] of Object.entries(source.geometry.attributes)) {
    if (!(attribute instanceof THREE.InstancedBufferAttribute)) continue;
    let existing = target.geometry.getAttribute(name) as THREE.InstancedBufferAttribute | undefined;
    const itemSize = attribute.normalized && attribute.array instanceof Uint8Array && attribute.itemSize === 3 ? 4 : attribute.itemSize;
    const length = count * itemSize;
    if (!existing || existing.array.length < length
      || existing.array.length > Math.max(64, count * 4) * itemSize) {
      // GPU buffers cannot grow in place. Geometric capacity growth keeps
      // ordinary motion within the two reusable sets of GPU allocations.
      const capacity = Math.max(16, 2 ** Math.ceil(Math.log2(Math.max(1, count))));
      const ArrayType = attribute.array.constructor as { new(length: number): typeof attribute.array };
      existing = alignedInstanceAttribute(new ArrayType(capacity * attribute.itemSize),
        attribute.itemSize, attribute.normalized);
      // Published snapshots are immutable until the next explicit copy below.
      // WebGPU uploads DynamicDrawUsage attributes every frame, even when their
      // version has not changed; keep the default version-driven static usage.
      // Dispose the old GPU attributes before replacing one of their handles.
      target.geometry.dispose();
      target.geometry.setAttribute(name, existing);
    }
    if (existing.itemSize === attribute.itemSize && existing.normalized === attribute.normalized) {
      existing.array.set(attribute.array.subarray(start * attribute.itemSize, (start + count) * attribute.itemSize));
    } else for (let i = 0; i < count; i++) {
      for (let c = 0; c < attribute.itemSize; c++) existing.array[i * existing.itemSize + c] =
        convertedComponent(attribute, existing as THREE.BufferAttribute, attribute.array[(start + i) * attribute.itemSize + c]);
      if (existing.itemSize === 4 && attribute.itemSize === 3) existing.array[i * 4 + 3] = 255;
    }
    existing.clearUpdateRanges();
    if (length) existing.addUpdateRange(0, length);
    existing.needsUpdate = true;
  }
  target.geometry.instanceCount = count;
  target.geometry.userData = { ...source.geometry.userData };
}

/** At most two drawn generations and one coalesced pending generation per
 * zone. In-flight updates never mutate either side of a visible transition. */
export class SurfaceBatch {
  readonly bounds: THREE.Sphere;
  private readonly slots: Slot[] = [];
  private current: Slot;
  private previous: Slot | null = null;
  private pending: Slot | null = null;
  private startedAt = 0;
  private visible = true;
  private visibilityDirty = true;
  private nextCleanupAt = Infinity;
  private readonly root: THREE.Object3D;
  private readonly key: string;
  private readonly make: (side: boolean, coverage: THREE.Vector2) => Mesh;
  private readonly fadeMs: number;
  private readonly layout: 'heightfield' | 'voxel';

  constructor(root: THREE.Object3D, key: string, bounds: THREE.Sphere,
    make: (side: boolean, coverage: THREE.Vector2) => Mesh, fadeMs = TERRAIN_FADE_MS,
    layout: 'heightfield' | 'voxel' = 'heightfield') {
    this.root = root; this.key = key; this.bounds = bounds.clone(); this.make = make;
    this.layout = layout;
    this.fadeMs = Math.max(1, fadeMs);
    this.current = this.allocate();
  }

  get top() { return this.current.top; }
  get side() { return this.ensureSide(this.current); }
  get transitioning() { return this.previous !== null; }
  /** Idle owners can skip scans until a fade or delayed buffer cleanup is due. */
  get nextUpdateTime() { return this.previous ? 0 : this.nextCleanupAt; }

  /** Includes the outgoing generation while its coverage is fading. */
  forEachActiveMesh(visit: (mesh: Mesh) => void) {
    visit(this.current.top);
    if (this.current.side) visit(this.current.side);
    if (this.previous) {
      visit(this.previous.top);
      if (this.previous.side) visit(this.previous.side);
    }
  }
  forEachMesh(visit: (mesh: Mesh) => void) {
    for (const slot of this.slots) { visit(slot.top); if (slot.side) visit(slot.side); }
  }

  /** Worker output is already packed, immutable and revision-checked by its
   * owner. Adopt its attributes without another O(faces) comparison/copy. Do not
   * queue a third generation: its later activation would bypass upload budgets. */
  submitPrepared(attributes: Record<string, THREE.InstancedBufferAttribute>, count: number,
    animate: boolean, now = performance.now(), metadata: Record<string, unknown> = {}, fadeFromEmpty = false) {
    if (this.previous || this.pending) return false;
    // The initial voxel slot is empty and has never been submitted. Keep
    // a distinct outgoing slot when fading from a sibling tile's coverage.
    let target = this.layout === 'voxel' && this.slots.length === 1
      && !this.current.top.geometry.instanceCount && !this.current.side?.geometry.instanceCount
      && !(animate && fadeFromEmpty) ? this.current : this.slots.find(slot => slot !== this.current);
    if (target === this.current) {
      // The first publication normally occupies the second slot. Keep that
      // order even if its unused partner won't be allocated until a later fade.
      target.top.userData.voxelSourceOrder = target.top.id + 0.5;
    } else if (!target) {
      target = this.allocate();
      if (this.current.top.userData.voxelSourceOrder !== undefined) {
        target.top.userData.voxelSourceOrder = this.current.top.id;
      }
    }
    releaseResources(target.top);
    target.top.geometry.dispose();
    for (const [name, attribute] of Object.entries(target.top.geometry.attributes)) {
      if (attribute instanceof THREE.InstancedBufferAttribute) target.top.geometry.deleteAttribute(name);
    }
    for (const [name, attribute] of Object.entries(attributes)) target.top.geometry.setAttribute(name, attribute);
    target.top.geometry.instanceCount = count;
    target.top.geometry.userData = metadata;
    if (target.side) target.side.geometry.instanceCount = 0;
    target.lastUsed = now;
    this.activate(target, animate, now, fadeFromEmpty);
    return true;
  }

  private allocate() {
    const coverage = new THREE.Vector2(0, 1);
    const slot: Slot = { top: this.make(false, coverage), coverage, lastUsed: 0 };
    slot.top.userData.terrainCoverage = coverage;
    // Voxel faces already contain all six directions. A separate side
    // geometry is only needed for heightfields or explicit inspection.
    if (this.layout === 'heightfield') this.ensureSide(slot);
    this.slots.push(slot);
    return slot;
  }

  private ensureSide(slot: Slot) {
    if (!slot.side) {
      slot.side = this.make(true, slot.coverage);
      slot.side.userData.terrainCoverage = slot.coverage;
    }
    return slot.side;
  }

  submit(top: Mesh, topStart: number, topCount: number, side: Mesh, sideStart: number,
    sideCount: number, animate: boolean, now = performance.now()) {
    const same = (slot: Slot) => matches(slot.top, top, topStart, topCount)
      && (slot.side ? matches(slot.side, side, sideStart, sideCount) : sideCount === 0);
    if (same(this.pending ?? this.current)) return false;
    if (same(this.current)) {
      if (this.pending) this.nextCleanupAt = Math.min(this.nextCleanupAt, this.pending.lastUsed + 5000);
      this.pending = null; return false;
    }
    let target = this.pending ?? this.slots.find(slot => slot !== this.current && slot !== this.previous);
    if (!target) target = this.allocate();
    target.lastUsed = now;
    copy(target.top, top, topStart, topCount);
    if (sideCount || target.side) copy(this.ensureSide(target), side, sideStart, sideCount);
    if (this.previous) this.pending = target;
    else this.activate(target, animate, now);
    return true;
  }

  private activate(next: Slot, animate: boolean, now: number, fadeFromEmpty = false) {
    const old = this.current;
    old.lastUsed = next.lastUsed = now;
    this.current = next;
    this.pending = null;
    // Volumetric batches have no side mesh; omit empty objects from Three's
    // per-frame scene traversal instead of only marking them invisible.
    if (next.top.geometry.instanceCount) this.root.add(next.top);
    if (next.side?.geometry.instanceCount) this.root.add(next.side);
    next.top.name = `DistantSurface:${this.key}:tops`;
    if (next.side) next.side.name = `DistantSurface:${this.key}:sides`;
    // During a whole-tile to column transition the old coverage can belong
    // to a sibling batch. All columns must use the same dither interval.
    if (old !== next && animate && (fadeFromEmpty || old.top.geometry.instanceCount || old.side?.geometry.instanceCount)) {
      this.previous = old;
      this.startedAt = now;
      next.coverage.set(0, 0);
      old.top.name = `DistantSurface:${this.key}:previous-tops`;
      if (old.side) old.side.name = `DistantSurface:${this.key}:previous-sides`;
    } else {
      if (old !== next) this.retire(old);
      next.coverage.set(0, 1);
    }
    this.visibilityDirty = true;
    this.setVisible(this.visible);
  }

  private retire(slot: Slot) {
    this.root.remove(slot.top);
    releaseResources(slot.top);
    if (slot.side) {
      this.root.remove(slot.side);
      releaseResources(slot.side);
    }
    this.nextCleanupAt = Math.min(this.nextCleanupAt, slot.lastUsed + 5000);
  }

  advance(now = performance.now()) {
    if (!this.previous && now < this.nextCleanupAt) return;
    if (now >= this.nextCleanupAt) this.cleanup(now);
    if (!this.previous) return;
    const linear = Math.max(0, Math.min(1, (now - this.startedAt) / this.fadeMs));
    const t = linear * linear * (3 - 2 * linear);
    this.current.coverage.set(0, t);
    this.previous.coverage.set(t, 1);
    if (linear < 1) return;
    this.retire(this.previous);
    this.previous = null;
    if (this.pending) this.activate(this.pending, this.visible, now);
  }

  private cleanup(now: number) {
    this.nextCleanupAt = Infinity;
    for (const slot of this.slots) {
      if (slot === this.current || slot === this.previous || slot === this.pending) continue;
      if (now - slot.lastUsed < 5000) {
        this.nextCleanupAt = Math.min(this.nextCleanupAt, slot.lastUsed + 5000);
        continue;
      }
      for (const mesh of [slot.top, slot.side]) {
        if (!mesh?.geometry.instanceCount) continue;
        releaseResources(mesh);
        mesh.geometry.dispose();
        for (const [name, attribute] of Object.entries(mesh.geometry.attributes)) {
          if (attribute instanceof THREE.InstancedBufferAttribute) mesh.geometry.deleteAttribute(name);
        }
        mesh.geometry.instanceCount = 0;
        mesh.geometry.userData = {};
      }
    }
  }

  setVisible(visible: boolean) {
    if (this.visible === visible && !this.visibilityDirty) return;
    this.visible = visible;
    this.visibilityDirty = false;
    for (const slot of [this.current, this.previous]) if (slot) {
      slot.top.visible = visible && slot.top.geometry.instanceCount > 0;
      if (slot.side) slot.side.visible = visible && slot.side.geometry.instanceCount > 0;
    }
  }

  dispose() {
    for (const slot of this.slots) for (const mesh of [slot.top, slot.side]) {
      if (!mesh) continue;
      this.root.remove(mesh);
      releaseResources(mesh);
      mesh.geometry.dispose();
      if (!mesh.material.userData.sharedTerrainMaterial) mesh.material.dispose();
    }
  }
}
