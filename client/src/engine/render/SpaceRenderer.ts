import { GpuFrameSampler } from './GpuFrameSampler.ts';
import { SplitShadowMap } from './SplitShadowMap.ts';
import { WebGPURenderer, type Camera, type Object3D } from 'three/webgpu';
import { installOpaqueTerrainBundles } from './OpaqueTerrainBundles.ts';
import { installVoxelArenaSupport } from './VoxelArenaRenderer.ts';
import { trackRenderObjectLifetime } from './RenderObjectLifetime.ts';
import { installUniformRangeCoalescing } from './UniformRangeCoalescing.ts';
import { installProgramRetention } from './ProgramRetention.ts';

/** WebGPU only: never silently render the production game with WebGL. */
export class SpaceRenderer extends WebGPURenderer {
  readonly splitShadows = new SplitShadowMap();
  readonly gpuFrameSampler = new GpuFrameSampler();
  readonly terrainCommandCaching: boolean;
  terrainMergedBuffers = false;
  private retireRenderObjects: (() => void) | null = null;
  private releaseRetainedPrograms: (() => void) | null = null;
  constructor(options: ConstructorParameters<typeof WebGPURenderer>[0] = {}) {
    super(options);
    // r183 installs its fallback unconditionally in WebGPURenderer. Disable
    // that single callback; keep all materials/renderers on the public bundle
    // so there is exactly one TSL stack (mixing src/ imports duplicates it).
    if (!('_getFallback' in this)) throw new Error('Three renderer initialization contract changed.');
    (this as unknown as { _getFallback: unknown })._getFallback = null;
    this.terrainCommandCaching = installOpaqueTerrainBundles(this);
  }
  async initialize() {
    if (!globalThis.navigator?.gpu) throw new Error('WebGPU is required. Open Space in a browser with WebGPU enabled.');
    try { await this.init(); }
    catch (cause) { throw new Error('Unable to initialize WebGPU. Check browser GPU acceleration and reload Space.', { cause }); }
    if (!(this.backend as any).isWebGPUBackend) throw new Error('Space requires the WebGPU backend.');
    this.retireRenderObjects ??= trackRenderObjectLifetime((this as any)._objects);
    installUniformRangeCoalescing(this);
    this.releaseRetainedPrograms ??= installProgramRetention(this);
    if (!this.terrainMergedBuffers) this.terrainMergedBuffers = installVoxelArenaSupport(this);
  }
  override render(scene: Object3D, camera: Camera) {
    if (!this.splitShadows.matches(camera)) return super.render(scene, camera);
    this.splitShadows.render(this, scene, () => super.render(scene, camera));
  }
  override dispose() {
    // Before Three clears its maps: retained programs must not leave material
    // dispose listeners pointing at this renderer.
    this.releaseRetainedPrograms?.();
    this.releaseRetainedPrograms = null;
    this.retireRenderObjects?.();
    this.retireRenderObjects = null;
    this.splitShadows.invalidate();
    this.gpuFrameSampler.dispose();
    super.dispose();
  }
  get maxTextureSize() { return (this.backend as any).device?.limits.maxTextureDimension2D ?? 8192; }
}
