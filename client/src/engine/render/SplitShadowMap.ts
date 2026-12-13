import * as THREE from 'three/webgpu';
import { ShadowMapCache } from './ShadowMapCache.ts';

/** Split only the main directional PCF shadow pass. Keep the target owned by
 * Three, including its comparison sampler. A snapshot of the terrain-only
 * color and depth attachments seeds each subsequent dynamic pass. */
export class SplitShadowMap {
  enabled = false;
  readonly stats = { terrainPasses: 0, restores: 0, dynamicPasses: 0, bytes: 0 };
  private readonly terrain = new ShadowMapCache(true);
  private light?: THREE.DirectionalLight;
  private inputs: number[] = [];
  private copies: { live: GPUTexture; saved: GPUTexture }[] = [];

  prepare(light: THREE.DirectionalLight, projection: number, correction: number, handoff: number) {
    this.light = light;
    this.inputs[0] = projection; this.inputs[1] = correction; this.inputs[2] = handoff;
  }
  invalidate() {
    this.light = undefined;
    this.terrain.invalidate();
    for (const copy of this.copies) copy.saved.destroy();
    this.copies = []; this.stats.bytes = 0;
  }
  matches(camera: THREE.Camera) { return this.enabled && this.light?.shadow.camera === camera; }

  render(renderer: THREE.WebGPURenderer, scene: THREE.Object3D, draw: () => void) {
    const light = this.light!, shadow = light.shadow;
    const target = renderer.getRenderTarget(), original = renderer.getRenderObjectFunction();
    const backend = renderer.backend as any, device: GPUDevice = backend.device;
    if (!original || !target?.depthTexture || target !== shadow.map || !scene.isObject3D
      || renderer.shadowMap.type !== THREE.PCFShadowMap || target.samples || !device || THREE.REVISION !== '183') {
      this.invalidate(); draw(); return;
    }
    const textures = () => [backend.get(target.texture).texture, backend.get(target.depthTexture).texture] as GPUTexture[];
    this.inputs[3] = shadow.camera.layers.mask;
    const dirty = this.terrain.needsRender(scene, shadow, light, this.inputs);
    const current = textures();
    const refresh = dirty || !this.copies.length || this.copies.some((p,i) => p.live !== current[i]);
    const autoClear = renderer.autoClear;
    const renderGroup = (terrain: boolean) => {
      renderer.setRenderObjectFunction((object, ...args) => {
        if ((object.userData.staticTerrainCaster === true) === terrain) original(object, ...args);
      });
      draw();
    };
    try {
      if (refresh) {
        renderGroup(true);
        this.stats.terrainPasses++;
        const live = textures();
        if (live.some(t => !t || t.sampleCount !== 1 || !(t.usage & GPUTextureUsage.COPY_SRC)
          || !(t.usage & GPUTextureUsage.COPY_DST))) {
          renderer.setRenderObjectFunction(original);
          this.invalidate(); draw(); return;
        }
        if (!this.copies.length || this.copies.some((copy,i) => copy.live !== live[i])) {
          for (const copy of this.copies) copy.saved.destroy();
          this.copies = live.map(texture => ({ live: texture, saved: device.createTexture({
            size: [texture.width, texture.height], format: texture.format,
            usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
          }) }));
          this.stats.bytes = live.reduce((n,t) => n + t.width * t.height * (t.format === 'rgba16float' ? 8 : 4), 0);
        }
      } else this.stats.restores++;
      const encoder = device.createCommandEncoder();
      for (const { live, saved } of this.copies) {
        encoder.copyTextureToTexture({ texture: refresh ? live : saved }, { texture: refresh ? saved : live },
          [live.width, live.height]);
      }
      device.queue.submit([encoder.finish()]);
      renderer.autoClear = false;
      renderGroup(false);
      this.stats.dynamicPasses++;
    } catch (error) {
      this.invalidate();
      throw error;
    } finally {
      renderer.autoClear = autoClear;
      renderer.setRenderObjectFunction(original);
    }
  }
}
