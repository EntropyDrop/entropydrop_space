import * as THREE from 'three/webgpu';

/** Avoid recomputing unchanged static leaf matrices when Scene propagates force.
 * Dynamic children, descendants and custom update methods keep Three's path. */
export class StaticTerrainGroup extends THREE.BundleGroup {
  matrixCachingEnabled = true;
  private readonly previousWorld = new THREE.Matrix4();
  private readonly leaves = new WeakMap<THREE.Object3D, { local: THREE.Matrix4; world: THREE.Matrix4 }>();
  private readonly ownedLeaves = new WeakSet<THREE.Object3D>();
  private readonly fixedLeaves = new WeakSet<THREE.Object3D>();
  private mutableChildren?: Set<THREE.Object3D>;
  private worldValid = false;

  constructor() {
    super();
    this.addEventListener('childadded', ({ child }) => {
      if (this.fixedLeaves.has(child)) {
        // A reattached slot may have spent time under another parent.
        // A subsequent change to our own transform updates it again below.
        if (this.worldValid) child.updateMatrixWorld(true);
        else child.matrixWorldNeedsUpdate = true;
      } else this.mutableChildren?.add(child);
      if (this.ownedLeaves.has(child)) child.matrixWorldNeedsUpdate = true;
    });
    this.addEventListener('childremoved', ({ child }) => this.mutableChildren?.delete(child));
  }

  /** Only for immutable, childless voxel meshes. Their position comes from
   * shader inputs, never the object's local matrix. Register before add(). */
  registerFixedLeaf(child: THREE.Object3D) {
    this.mutableChildren ??= new Set(this.children);
    this.fixedLeaves.add(child);
  }

  /** Only for terrain-owned leaves: their local transforms are immutable during
   * publication/culling. A future transform edit must call updateMatrix() or set
   * matrixWorldNeedsUpdate. Other objects retain exact matrix-value validation. */
  registerStaticLeaf(child: THREE.Object3D) {
    this.ownedLeaves.add(child);
    child.matrixWorldNeedsUpdate = true;
  }

  override updateMatrixWorld(force?: boolean) {
    if (!this.matrixCachingEnabled) { this.worldValid = false; super.updateMatrixWorld(force); return; }
    if (this.matrixAutoUpdate) this.updateMatrix();
    if (this.matrixWorldNeedsUpdate || force) {
      if (this.matrixWorldAutoUpdate) {
        if (this.parent) this.matrixWorld.multiplyMatrices(this.parent.matrixWorld, this.matrix);
        else this.matrixWorld.copy(this.matrix);
      }
      this.matrixWorldNeedsUpdate = false;
      force = true;
    }
    const parentChanged = !this.worldValid || !this.previousWorld.equals(this.matrixWorld);
    this.worldValid = true;
    if (parentChanged) this.previousWorld.copy(this.matrixWorld);
    // Keep the large array traversal separate from the sparse Set iterator.
    // A polymorphic for-of allocated an iterator result for every static leaf.
    if (!parentChanged && this.mutableChildren) {
      for (const child of this.mutableChildren) this.updateChild(child, false, force);
    } else {
      const children = this.children;
      for (let i = 0; i < children.length; i++) this.updateChild(children[i], parentChanged, force);
    }
  }

  private updateChild(child: THREE.Object3D, parentChanged: boolean, force?: boolean) {
    if (parentChanged && this.fixedLeaves.has(child)) { child.updateMatrixWorld(true); return; }
    if (this.ownedLeaves.has(child) && !child.matrixAutoUpdate && child.matrixWorldAutoUpdate
      && child.updateMatrixWorld === THREE.Object3D.prototype.updateMatrixWorld) {
      if (parentChanged || child.matrixWorldNeedsUpdate) child.updateMatrixWorld(true);
      return;
    }
    if (child.matrixAutoUpdate || !child.matrixWorldAutoUpdate || child.children.length
      || child.updateMatrixWorld !== THREE.Object3D.prototype.updateMatrixWorld) {
      this.leaves.delete(child);
      child.updateMatrixWorld(force);
      return;
    }
    const previous = this.leaves.get(child);
    if (!previous || child.matrixWorldNeedsUpdate || (force && (parentChanged
      || !previous.local.equals(child.matrix) || !previous.world.equals(child.matrixWorld)))) {
      child.updateMatrixWorld(force);
      if (previous) { previous.local.copy(child.matrix); previous.world.copy(child.matrixWorld); }
      else this.leaves.set(child, { local: child.matrix.clone(), world: child.matrixWorld.clone() });
    }
  }
}
