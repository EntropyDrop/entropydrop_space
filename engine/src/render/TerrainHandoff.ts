import * as THREE from 'three/webgpu';
import { reference, modelWorldMatrix, floor, vec4, int } from 'three/tsl';
import { asNodeMaterial, terrainCoverage, terrainDither, discardWhen } from './NodeMaterials.ts';
import { hookSceneMaterials } from '../torus/TorusWorld.ts';
import { cloneVoxelMaterial, makeVoxelMaterialOpaque } from './VoxelTranslucency.ts';

type NearMaterial = { opaque: THREE.NodeMaterial; masked: THREE.NodeMaterial;
  farOpaque: THREE.NodeMaterial; farMasked: THREE.NodeMaterial };
type NearDraw = {
  mesh: THREE.Mesh;
  index: number;
  opaque: THREE.Material | THREE.Material[];
  masked: THREE.Material | THREE.Material[];
  farOpaque: THREE.Material | THREE.Material[];
  farMasked: THREE.Material | THREE.Material[];
};

export type TerrainPrefetchDraw = Pick<NearDraw, 'mesh' | 'masked' | 'opaque'>;

export const TERRAIN_FADE_MS = 400;
/** Coverage lives independently of meshes, so reversing an AOI crossing does
 * not restart its fade or let standard and micro terrain disagree. */
export class TerrainHandoff {
  readonly data = new Uint8Array(1024 * 128 * 2);
  readonly texture = new THREE.DataTexture(this.data, 1024, 128, THREE.RGFormat);
  private readonly tileVersions = new Uint32Array(128 * 16);
  readonly enabled = { value: false };
  private readonly changes = new Map<number, { from: number; to: number; start: number; duration: number; fresh: boolean }>();
  private readonly settled: number[] = [];
  private starting = false;
  private readonly roots = new WeakMap<THREE.Object3D, NearDraw[]>();
  private readonly materials = new WeakMap<THREE.Material, NearMaterial>();
  private opaqueFastPath = true;
  private readonly ready = new Set<number>();
  private forced: 'masked' | 'farOpaque' | 'farMasked' | null = null;

  constructor() {
    this.texture.userData.voxelVisibilityVersion = 0;
    this.texture.userData.voxelTileVersionEpoch = 0;
    this.texture.userData.voxelTileVersions = this.tileVersions;
    this.texture.name = 'TerrainHandoffCoverage';
    this.texture.magFilter = this.texture.minFilter = THREE.NearestFilter;
    this.texture.wrapS = this.texture.wrapT = THREE.RepeatWrapping;
    this.texture.generateMipmaps = false;
    this.texture.needsUpdate = true;
  }

  private index(cx: number, cz: number) {
    return ((cz % 128 + 128) % 128 * 1024 + (cx % 1024 + 1024) % 1024) * 2;
  }

  private touchTiles(byteIndex: number) {
    // Each 128 m distant tile spans 8x8 chunks; voxelHandoffMode pads tile
    // bounds by 0.02 m, so chunk changes on tile borders also touch neighbors.
    const chunk = byteIndex >> 1;
    const cx = chunk & 1023, cz = chunk >> 10;
    const tx = cx >> 3, tz = cz >> 3;
    const lx = cx & 7, lz = cz & 7;
    const dxMin = lx === 0 ? -1 : 0, dxMax = lx === 7 ? 1 : 0;
    const dzMin = lz === 0 ? -1 : 0, dzMax = lz === 7 ? 1 : 0;
    const version = this.texture.userData.voxelVisibilityVersion as number;
    this.texture.userData.voxelTileVersionEpoch = version;
    for (let dz = dzMin; dz <= dzMax; dz++) {
      const ntz = (tz + dz + 16) & 15;
      for (let dx = dxMin; dx <= dxMax; dx++) {
        const ntx = (tx + dx + 128) & 127;
        this.tileVersions[(ntx << 4) | ntz] = version;
      }
    }
  }

  setAuthored(cx: number, cz: number) {
    const index = this.index(cx, cz) + 1;
    if (this.data[index] === 255) return;
    this.data[index] = 255;
    this.visibilityChanged(index - 1);
    this.texture.needsUpdate = true;
  }

  private visibilityChanged(index: number) {
    this.texture.userData.voxelVisibilityVersion++;
    this.touchTiles(index);
  }

  private setCoverage(index: number, value: number, staged = false) {
    const previous = this.data[index];
    if (previous === value) return;
    const classification = (v: number) => v === 0 ? 0 : v === 255 ? 2 : 1;
    if (classification(previous) !== classification(value)) {
      // A mixed far draw still samples the exact live texture at either
      // endpoint. Retire that conservative draw list one frame after the
      // near meshes switch. Expansions must always invalidate immediately.
      if (staged && classification(previous) === 1) this.settled.push(index);
      else this.visibilityChanged(index);
    }
    this.data[index] = value; this.texture.needsUpdate = true;
  }

  setReady(cx: number, cz: number, ready: boolean, animate: boolean, now = performance.now()) {
    const index = this.index(cx, cz), to = ready ? 255 : 0;
    if (ready) this.ready.add(index);
    else this.ready.delete(index);
    this.advanceOne(index, now);
    if (this.changes.get(index)?.to === to && animate) return;
    this.changes.delete(index);
    const from = this.data[index];
    if (from === to) return;
    if (animate) this.changes.set(index, { from, to, start: now, duration: TERRAIN_FADE_MS * Math.abs(to - from) / 255, fresh: true });
    else this.setCoverage(index, to);
  }

  private advanceOne(index: number, now: number, staged = false) {
    const change = this.changes.get(index);
    if (!change) return;
    const t = Math.min(1, Math.max(0, (now - change.start) / change.duration));
    // Bind the masked near meshes together on the crossing frame, then
    // start sampling a mixed mask on the next view. Keep the original clock.
    if (change.fresh) {
      change.fresh = false;
      if (staged && t < 1 && (change.from === 0 || change.from === 255)) {
        this.starting = true;
        return;
      }
    }
    this.setCoverage(index, Math.round(change.from + (change.to - change.from) * t), staged);
    if (t === 1) this.changes.delete(index);
  }

  advance(now = performance.now(), staged = false) {
    this.starting = false;
    for (const index of this.settled) this.visibilityChanged(index);
    this.settled.length = 0;
    for (const index of this.changes.keys()) this.advanceOne(index, now, staged);
  }

  /** Near material or visibility changes can re-record the whole bundle. */
  get switchingNearDraws() { return this.starting || this.settled.length > 0; }

  retains(cx: number, cz: number) {
    return this.enabled.value && this.data[this.index(cx, cz)] > 0;
  }

  /** Entry warm-up: draw hooked terrain with one variant, so its program and
   * pipelines exist before the first fade or far handoff needs them mid-play.
   * Pass null to return to classification by coverage. */
  forceVariant(variant: 'masked' | 'farOpaque' | 'farMasked' | null) { this.forced = variant; }

  getOpaqueFastPathEnabled() { return this.opaqueFastPath; }
  setOpaqueFastPathEnabled(enabled: boolean) { this.opaqueFastPath = enabled; }

  /** Only pre-warm a standard single-mesh chunk. Both materials already
   * exist and can be prepared without changing its actual coverage. */
  getPrefetchDraw(root: THREE.Object3D): TerrainPrefetchDraw | undefined {
    const draws = this.roots.get(root);
    return this.enabled.value && draws?.length === 1 ? draws[0] : undefined;
  }

  private prepareDraws(root: THREE.Object3D) {
    // Bend before cloning so both pipelines share exactly the same position,
    // normal and emission nodes, including the shadow deformation.
    hookSceneMaterials(root);
    root.updateWorldMatrix(true, true);
    const draws: NearDraw[] = [];
    const origin = new THREE.Vector3();
    root.traverse(object => {
      const mesh = object as THREE.Mesh, material = mesh.material;
      if (!material) return;
      const pairs = (Array.isArray(material) ? material : [material]).map(source => this.materialPair(source));
      mesh.getWorldPosition(origin);
      draws.push({ mesh, index: this.index(Math.floor((origin.x + .01) / 16), Math.floor((origin.z + .01) / 16)),
        opaque: Array.isArray(material) ? pairs.map(pair => pair.opaque) : pairs[0].opaque,
        masked: Array.isArray(material) ? pairs.map(pair => pair.masked) : pairs[0].masked,
        farOpaque: Array.isArray(material) ? pairs.map(pair => pair.farOpaque) : pairs[0].farOpaque,
        farMasked: Array.isArray(material) ? pairs.map(pair => pair.farMasked) : pairs[0].farMasked });
    });
    this.roots.set(root, draws);
    return draws;
  }

  hook(root: THREE.Object3D) {
    // Only the first visit needs a traversal closure and its captured state.
    const draws = this.roots.get(root) ?? this.prepareDraws(root);
    // Reclassify on every culling pass: a reversal must return to the masked
    // shader before the next draw. Do not allocate materials/arrays per frame.
    for (let i = 0; i < draws.length; i++) {
      const draw = draws[i];
      if (this.forced) { draw.mesh.material = draw[this.forced]; continue; }
      const near = !this.enabled.value || this.ready.has(draw.index);
      const opaque = this.opaqueFastPath && (!this.enabled.value || (near && this.data[draw.index] === 255));
      draw.mesh.material = near ? (opaque ? draw.opaque : draw.masked)
        : (opaque ? draw.farOpaque : draw.farMasked);
    }
  }

  private materialPair(source: THREE.Material): NearMaterial {
    const mat = asNodeMaterial(source), existing = this.materials.get(mat);
    if (existing) return existing;
    const masked = cloneVoxelMaterial(mat);
    const flat = vec4(modelWorldMatrix.element(int(3))).xz.add(.01);
    const coverage = terrainCoverage(this.texture, flat).r;
    discardWhen(masked, reference('value', 'bool', this.enabled).and(terrainDither().greaterThanEqual(coverage)));
    const farOpaque = mat.userData.voxelTranslucent ? cloneVoxelMaterial(mat) : mat;
    const farMasked = mat.userData.voxelTranslucent ? cloneVoxelMaterial(masked) : masked;
    if (mat.userData.voxelTranslucent) {
      makeVoxelMaterialOpaque(farOpaque);
      makeVoxelMaterialOpaque(farMasked);
    }
    const pair = { opaque: mat, masked, farOpaque, farMasked };
    // Variants are drawn only while chunks fade or hand off. A renderer that
    // honours this flag keeps their compiled programs between those uses.
    for (const material of [mat, masked, farOpaque, farMasked]) material.userData.retainProgram = true;
    this.materials.set(mat, pair); this.materials.set(masked, pair);
    this.materials.set(farOpaque, pair); this.materials.set(farMasked, pair);
    const dispose = () => {
      mat.removeEventListener('dispose', dispose);
      this.texture.removeEventListener('dispose', dispose);
      masked.dispose();
      if (farOpaque !== mat) farOpaque.dispose();
      if (farMasked !== masked) farMasked.dispose();
    };
    mat.addEventListener('dispose', dispose);
    this.texture.addEventListener('dispose', dispose);
    return pair;
  }
}
