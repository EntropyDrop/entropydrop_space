import * as THREE from 'three';
import { StaticTerrainGroup } from './StaticTerrainGroup.ts';
import type { TerrainPrefetchDraw } from './TerrainHandoff.ts';

export type TerrainPrefetch = {
  cameraId?: number;
  masked: Map<THREE.Object3D, TerrainPrefetchDraw>;
  nextOpaque?: [root: THREE.Object3D, draw: TerrainPrefetchDraw];
};

/** A nearby caster can enter or leave the shadow pass while remaining
 * outside one camera's color list. Keep Three's version correct for every
 * other view, including a preview that has not drawn for several frames. */
class NearTerrainGroup extends StaticTerrainGroup {
  private excludedCamera?: number;
  private unchangedFrom = -1;
  private unchangedThrough = -1;

  invalidateExcept(cameraId: number) {
    if (cameraId !== this.excludedCamera || this.version !== this.unchangedThrough) {
      this.excludedCamera = cameraId;
      this.unchangedFrom = this.version;
    }
    this.needsUpdate = true;
    this.unchangedThrough = this.version;
  }

  canReplayFor(cameraId: number, version: number) {
    return cameraId === this.excludedCamera && this.version === this.unchangedThrough
      && version >= this.unchangedFrom && version < this.version;
  }
}

type Region = { key: string; group: NearTerrainGroup; members: number };
type Leaf = {
  mesh: THREE.Mesh;
  visible: boolean;
  castShadow: boolean;
  geometry: THREE.BufferGeometry;
  materials: { material: THREE.Material; version: number; visible: boolean }[];
};

/** Reuse near opaque commands in their original global material/depth order.
 * Geometry, per-chunk culling, collision and ownership remain unchanged.
 * Transparent chunks remain in the ordinary globally sorted render list. */
export class NearTerrainBatches {
  private enabled = true;
  private readonly regions = new Map<string, Region>();
  private readonly members = new Map<THREE.Object3D, {
    region: Region; visible: boolean; shadowOnlyCamera?: number; leaves: Leaf[];
  }>();
  private retiredRecordings = 0;
  private retiredReplays = 0;
  private readonly root: THREE.Group;
  private readonly label: string;
  /** The region is kept right after this sibling (or first when absent). */
  private readonly after: THREE.Object3D | null;

  constructor(root: THREE.Group, label = 'NearTerrain', after: THREE.Object3D | null = null) {
    this.root = root; this.label = label; this.after = after;
  }

  add(mesh: THREE.Object3D, prefetch?: TerrainPrefetchDraw) {
    if (this.members.has(mesh)) return;
    // Keep one opaque bundle per layer so WebGPU executes a single sorted
    // command stream without resetting pipeline state across spatial regions.
    const key = 'opaque';
    let region = this.regions.get(key);
    if (!region) {
      const group = new NearTerrainGroup();
      group.name = `${this.label}:${key}`;
      group.userData.spaceOpaqueTerrain = true;
      this.root.add(group);
      // Ordinary near meshes precede far terrain bundles. Preserve that depth
      // tie order when near draws become bundles as well.
      this.root.children.splice(this.root.children.indexOf(group), 1);
      const anchor = this.after ? this.root.children.indexOf(this.after) : -1;
      this.root.children.splice(anchor + 1, 0, group);
      region = { key, group, members: 0 };
      this.regions.set(key, region);
    }
    region.members++;
    const leaves: Leaf[] = [];
    mesh.traverse(child => {
      const leaf = child as THREE.Mesh;
      if (!leaf.isMesh) return;
      leaf.userData.staticTerrainCaster = this.isOpaque(leaf);
      const materials = Array.isArray(leaf.material) ? leaf.material : [leaf.material];
      leaves.push({ mesh: leaf, visible: leaf.visible, castShadow: leaf.castShadow, geometry: leaf.geometry,
        materials: materials.map(material => ({ material, version: material.version, visible: material.visible })) });
    });
    this.members.set(mesh, { region, visible: mesh.visible, shadowOnlyCamera: mesh.userData.shadowOnlyCamera, leaves });
    if (this.enabled && leaves.every(leaf => this.isOpaque(leaf.mesh))) {
      if (!mesh.matrixAutoUpdate) region.group.registerStaticLeaf(mesh);
      region.group.add(mesh);
      if (prefetch && !mesh.visible) {
        const queue: TerrainPrefetch = region.group.userData.terrainPrefetch ??= { masked: new Map() };
        queue.masked.set(mesh, prefetch);
      }
      if (mesh.visible) { region.group.visible = true; region.group.needsUpdate = true; }
    } else this.root.add(mesh);
  }

  remove(mesh: THREE.Object3D) {
    const member = this.members.get(mesh);
    const parent = mesh.parent;
    mesh.removeFromParent();
    if (!member) return;
    const queue: TerrainPrefetch | undefined = member.region.group.userData.terrainPrefetch;
    queue?.masked.delete(mesh);
    if (queue?.nextOpaque?.[0] === mesh) queue.nextOpaque = undefined;
    for (const leaf of member.leaves) delete leaf.mesh.userData.staticTerrainCaster;
    this.members.delete(mesh);
    const region = member.region;
    if (parent === region.group && (mesh.visible || member.visible)) region.group.needsUpdate = true;
    if (--region.members === 0) {
      const stats = region.group.userData.commandCacheStats;
      this.retiredRecordings += stats?.recordings ?? 0;
      this.retiredReplays += stats?.replays ?? 0;
      region.group.removeFromParent();
      this.regions.delete(region.key);
    }
  }

  setEnabled(enabled: boolean) {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    for (const [mesh, member] of this.members) {
      member.region.group.visible = enabled;
      const target = enabled && member.leaves.every(leaf => this.isOpaque(leaf.mesh)) ? member.region.group : this.root;
      if (target === member.region.group && !mesh.matrixAutoUpdate) member.region.group.registerStaticLeaf(mesh);
      target.add(mesh);
      member.region.group.needsUpdate = true;
    }
  }

  private isOpaque(leaf: THREE.Mesh) {
    if (!Array.isArray(leaf.material)) return !leaf.material.transparent;
    for (const group of leaf.geometry.groups) {
      if (group.count && leaf.material[group.materialIndex ?? 0]?.transparent) return false;
    }
    return true;
  }

  /** Call after bent culling for each camera, before Three builds its lists. */
  sync(cameraId?: number) {
    if (!this.enabled) return;
    for (const { group } of this.regions.values()) {
      group.visible = false;
      if (group.userData.terrainPrefetch) group.userData.terrainPrefetch.cameraId = cameraId;
    }
    // Avoid allocating an entry tuple per resident mesh on every view.
    this.members.forEach((member, mesh) => {
      let opaque = true;
      const shadowOnlyCamera = mesh.userData.shadowOnlyCamera;
      let changed = mesh.visible !== member.visible || shadowOnlyCamera !== member.shadowOnlyCamera;
      for (const state of member.leaves) {
        const leaf = state.mesh;
        leaf.userData.staticTerrainCaster = this.isOpaque(leaf);
        opaque &&= leaf.userData.staticTerrainCaster;
        changed ||= leaf.visible !== state.visible || leaf.castShadow !== state.castShadow || leaf.geometry !== state.geometry;
        state.visible = leaf.visible; state.castShadow = leaf.castShadow; state.geometry = leaf.geometry;
        const leafMaterial = leaf.material;
        const isArray = Array.isArray(leafMaterial);
        const count = isArray ? leafMaterial.length : 1;
        if (state.materials.length !== count) { state.materials.length = count; changed = true; }
        for (let i = 0; i < count; i++) {
          const material = isArray ? leafMaterial[i] : leafMaterial;
          const previous = state.materials[i];
          if (!previous) {
            state.materials[i] = { material, version: material.version, visible: material.visible };
            changed = true;
          } else if (previous.material !== material || previous.version !== material.version || previous.visible !== material.visible) {
            previous.material = material; previous.version = material.version; previous.visible = material.visible;
            changed = true;
          }
        }
      }
      const parent = opaque ? member.region.group : this.root;
      if (mesh.parent !== parent) {
        if (parent === member.region.group && !mesh.matrixAutoUpdate) member.region.group.registerStaticLeaf(mesh);
        parent.add(mesh);
        member.region.group.needsUpdate = true;
      }
      if (opaque && mesh.visible) member.region.group.visible = true;
      if (changed && parent === member.region.group) {
        // The root must be absent from the same color list both before and
        // after this update. A turn that reveals it always invalidates.
        const excluded = member.visible ? member.shadowOnlyCamera : shadowOnlyCamera;
        if (excluded !== undefined && (!mesh.visible || shadowOnlyCamera === excluded)) {
          member.region.group.invalidateExcept(excluded);
        } else member.region.group.needsUpdate = true;
      }
      member.visible = mesh.visible;
      member.shadowOnlyCamera = shadowOnlyCamera;
    });
  }

  // Three r183 uploads changed vertex attributes when recording a bundle.
  geometryUpdated(mesh: THREE.Mesh) {
    const region = this.members.get(mesh)?.region;
    if (region && mesh.parent === region.group) region.group.needsUpdate = true;
  }

  /** A depth capture must exclude transparent, dynamic and distant meshes. */
  getOpaqueGroup() {
    const group = this.regions.get('opaque')?.group;
    return this.enabled && group?.visible && this.root.visible ? group : null;
  }

  getStats() {
    let recordings = this.retiredRecordings, replays = this.retiredReplays;
    for (const { group } of this.regions.values()) {
      recordings += group.userData.commandCacheStats?.recordings ?? 0;
      replays += group.userData.commandCacheStats?.replays ?? 0;
    }
    return { enabled: this.enabled, regions: this.regions.size, recordings, replays };
  }
}
