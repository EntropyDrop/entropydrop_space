import * as THREE from 'three/webgpu';
import { Fn, clamp, dot, luminance, max, mix, smoothstep, texture, uniform, uv, vec2, vec3, vec4 } from 'three/tsl';
import BloomNode from 'three/addons/tsl/display/BloomNode.js';
import { VOXEL_EMISSIVE_INTENSITY } from '@entropydrop/space-engine/voxel/VoxelMaterials.ts';
import type { SpaceRenderer } from './SpaceRenderer.ts';
import { applyVoxelMetalSSR } from './VoxelMetalSSR.ts';

export const EMISSIVE_BLOOM_STRENGTH = .32;

const kawaseFullscreen = (fragmentNode: any, name: string) => {
  const material = Object.assign(new THREE.NodeMaterial(), {
    name,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  material.fragmentNode = fragmentNode;
  return material;
};

/**
 * 5-pass Dual-Kawase HDR bloom replacement for Three's 12-pass separable Gaussian
 * BloomNode. Reuses BloomNode's bright/mip render targets and PassTextureNode
 * contract while cutting per-frame bloom render passes from 12 down to 5.
 */
export class BoundedBloom extends BloomNode {
  private readonly maxSize: number;
  private readonly invD0 = uniform(new THREE.Vector2(1 / 640, 1 / 360));
  private readonly invD1 = uniform(new THREE.Vector2(1 / 320, 1 / 180));
  private readonly invD2 = uniform(new THREE.Vector2(1 / 160, 1 / 90));
  private readonly kawaseQuad = new THREE.QuadMesh();
  private readonly kawaseSize = new THREE.Vector2();
  private kawaseRendererState: any;
  private down1Material: THREE.NodeMaterial | null = null;
  private down2Material: THREE.NodeMaterial | null = null;
  private up1Material: THREE.NodeMaterial | null = null;
  private up0Material: THREE.NodeMaterial | null = null;

  constructor(input: THREE.Node<'vec4'>, strength: number, maxSize = 2560) {
    super(input, strength, .15, 0);
    this.maxSize = maxSize;
    // Screenshots and entry warm-up can draw a fresh scene within the same animation frame.
    this.updateBeforeType = THREE.NodeUpdateType.RENDER;
  }

  override setSize(width: number, height: number) {
    const scale = Math.min(1, this.maxSize / Math.max(width, height));
    const w0 = Math.max(32, Math.round(width * scale * 0.5));
    const h0 = Math.max(32, Math.round(height * scale * 0.5));
    const w1 = Math.max(16, Math.round(w0 * 0.5));
    const h1 = Math.max(16, Math.round(h0 * 0.5));
    const w2 = Math.max(8, Math.round(w1 * 0.5));
    const h2 = Math.max(8, Math.round(h1 * 0.5));
    const self = this as any;
    self._renderTargetBright.setSize(w0, h0);
    self._renderTargetsHorizontal[0].setSize(w0, h0);
    self._renderTargetsVertical[1].setSize(w1, h1);
    self._renderTargetsHorizontal[1].setSize(w1, h1);
    self._renderTargetsVertical[2].setSize(w2, h2);
    this.invD0.value.set(1 / w0, 1 / h0);
    this.invD1.value.set(1 / w1, 1 / h1);
    this.invD2.value.set(1 / w2, 1 / h2);
  }

  override setup(builder: any) {
    const self = this as any;
    const highPass = Fn(() => {
      const texel = this.inputNode as THREE.Node<'vec4'>;
      const v = luminance(texel.rgb);
      const alpha = smoothstep(this.threshold, this.threshold.add(this.smoothWidth), v);
      return mix(vec4(0), texel, alpha);
    });
    self._highPassFilterMaterial = self._highPassFilterMaterial || new THREE.NodeMaterial();
    self._highPassFilterMaterial.fragmentNode = highPass().context(builder.getSharedContext());
    self._highPassFilterMaterial.name = 'Bloom_highPass';
    self._highPassFilterMaterial.depthTest = false;
    self._highPassFilterMaterial.depthWrite = false;
    self._highPassFilterMaterial.toneMapped = false;
    self._highPassFilterMaterial.needsUpdate = true;

    const kawaseDown = (tex: THREE.Texture, inv: any) => Fn(() => {
      const p = uv(), hx = inv.x, hy = inv.y, nhx = hx.negate(), nhy = hy.negate();
      const center = texture(tex, p).rgb.mul(4.0);
      const sum = center
        .add(texture(tex, p.add(vec2(nhx, nhy))).rgb)
        .add(texture(tex, p.add(vec2(hx, nhy))).rgb)
        .add(texture(tex, p.add(vec2(nhx, hy))).rgb)
        .add(texture(tex, p.add(vec2(hx, hy))).rgb);
      return vec4(sum.mul(0.125), 1.0);
    })().context(builder.getSharedContext());

    const kawaseUp = (lowTex: THREE.Texture, highTex: THREE.Texture, invLow: any, highWeight: number, finalScale?: any) => Fn(() => {
      const p = uv(), hx = invLow.x, hy = invLow.y, nhx = hx.negate(), nhy = hy.negate();
      const hx2 = hx.mul(2.0), hy2 = hy.mul(2.0);
      const acc = texture(lowTex, p.add(vec2(hx2.negate(), 0))).rgb
        .add(texture(lowTex, p.add(vec2(hx2, 0))).rgb)
        .add(texture(lowTex, p.add(vec2(0, hy2.negate()))).rgb)
        .add(texture(lowTex, p.add(vec2(0, hy2))).rgb)
        .add(texture(lowTex, p.add(vec2(nhx, nhy))).rgb.mul(2.0))
        .add(texture(lowTex, p.add(vec2(hx, nhy))).rgb.mul(2.0))
        .add(texture(lowTex, p.add(vec2(nhx, hy))).rgb.mul(2.0))
        .add(texture(lowTex, p.add(vec2(hx, hy))).rgb.mul(2.0))
        .mul(1.0 / 12.0);
      const combined = acc.add(texture(highTex, p).rgb.mul(highWeight));
      return vec4(finalScale ? combined.mul(finalScale) : combined, 1.0);
    })().context(builder.getSharedContext());

    const d0 = self._renderTargetBright;
    const d1 = self._renderTargetsVertical[1];
    const d2 = self._renderTargetsVertical[2];
    const u1 = self._renderTargetsHorizontal[1];

    this.down1Material?.dispose();
    this.down2Material?.dispose();
    this.up1Material?.dispose();
    this.up0Material?.dispose();
    this.down1Material = kawaseFullscreen(kawaseDown(d0.texture, this.invD0), 'Bloom_DualKawaseDown1');
    this.down2Material = kawaseFullscreen(kawaseDown(d1.texture, this.invD1), 'Bloom_DualKawaseDown2');
    this.up1Material = kawaseFullscreen(kawaseUp(d2.texture, d1.texture, this.invD2, 0.85), 'Bloom_DualKawaseUp1');
    this.up0Material = kawaseFullscreen(kawaseUp(u1.texture, d0.texture, this.invD1, 0.9, this.strength.mul(1.45)), 'Bloom_DualKawaseUp0');

    return self._textureOutput;
  }

  override updateBefore(frame: THREE.NodeFrame): undefined {
    const { renderer } = frame as any;
    if (!renderer || !this.down1Material || !this.down2Material || !this.up1Material || !this.up0Material) return undefined;
    const self = this as any;
    this.kawaseRendererState = THREE.RendererUtils.resetRendererState(renderer, this.kawaseRendererState);
    const size = renderer.getDrawingBufferSize(this.kawaseSize);
    this.setSize(size.width, size.height);

    const d0 = self._renderTargetBright;
    const d1 = self._renderTargetsVertical[1];
    const d2 = self._renderTargetsVertical[2];
    const u1 = self._renderTargetsHorizontal[1];
    const u0 = self._renderTargetsHorizontal[0];

    renderer.setRenderTarget(d0);
    this.kawaseQuad.material = self._highPassFilterMaterial;
    this.kawaseQuad.render(renderer);

    renderer.setRenderTarget(d1);
    this.kawaseQuad.material = this.down1Material;
    this.kawaseQuad.render(renderer);

    renderer.setRenderTarget(d2);
    this.kawaseQuad.material = this.down2Material;
    this.kawaseQuad.render(renderer);

    renderer.setRenderTarget(u1);
    this.kawaseQuad.material = this.up1Material;
    this.kawaseQuad.render(renderer);

    renderer.setRenderTarget(u0);
    this.kawaseQuad.material = this.up0Material;
    this.kawaseQuad.render(renderer);

    THREE.RendererUtils.restoreRendererState(renderer, this.kawaseRendererState);
    return undefined;
  }

  override dispose() {
    this.down1Material?.dispose();
    this.down2Material?.dispose();
    this.up1Material?.dispose();
    this.up0Material?.dispose();
    this.down1Material = this.down2Material = this.up1Material = this.up0Material = null;
    this.kawaseQuad.geometry.dispose();
    super.dispose();
  }
}

export function emissiveCoverage(sceneColor: THREE.Node<'vec4'>) {
  return clamp(sceneColor.a.sub(1), 0, 1);
}

export function emissiveStrength(sceneColor: THREE.Node<'vec4'>) {
  return max(sceneColor.a.sub(1), 0);
}

export function emissiveBloomColor(sceneColor: THREE.Node<'vec4'>) {
  const color = sceneColor.rgb;
  const luminance = dot(color, vec3(.2126, .7152, .0722));
  return color.mul(VOXEL_EMISSIVE_INTENSITY).div(max(luminance, .000001)).mul(emissiveStrength(sceneColor));
}

/** Selective HDR bloom and metallic screen-space reflections for the standard lighting presets. */
export class EmissiveBloom {
  readonly sceneTarget: THREE.RenderTarget;
  readonly resolution = uniform(new THREE.Vector2(1, 1));
  readonly projection = uniform(new THREE.Matrix4());
  readonly inverseProjection = uniform(new THREE.Matrix4());
  readonly ssrEnabled = uniform(1);
  /** Per-world grade before tone mapping; 1 leaves colours unchanged. */
  readonly saturation = uniform(1);
  readonly bloomScale = uniform(1);
  readonly emissionScale = uniform(1);
  private readonly bloom: BoundedBloom;
  private readonly pipeline: THREE.RenderPipeline;
  private readonly size = new THREE.Vector2();
  private readonly renderer: SpaceRenderer;
  private readonly maxDimension: number;

  constructor(renderer: SpaceRenderer, samples = renderer.samples ?? 0, maxDimension = 2560) {
    this.renderer = renderer;
    this.maxDimension = maxDimension;
    this.sceneTarget = new THREE.RenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      samples,
      depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType),
    });
    this.sceneTarget.texture.name = 'Space.EmissiveBloom.SceneHDR';
    this.sceneTarget.texture.userData.voxelEmissionMask = true;

    const sceneColor = texture(this.sceneTarget.texture);
    const reflected = applyVoxelMetalSSR({
      scene: sceneColor,
      sceneTexture: this.sceneTarget.texture,
      depthTexture: this.sceneTarget.depthTexture!,
      resolution: this.resolution,
      projection: this.projection,
      inverseProjection: this.inverseProjection,
      enabled: this.ssrEnabled,
    });
    this.bloom = new BoundedBloom(vec4(emissiveBloomColor(sceneColor).mul(this.bloomScale), 1), EMISSIVE_BLOOM_STRENGTH, 1280);
    const graded = reflected.mul(mix(1, this.emissionScale, emissiveCoverage(sceneColor))).add(this.bloom.rgb);
    const luminance = dot(graded, vec3(.2126, .7152, .0722));
    this.pipeline = new THREE.RenderPipeline(renderer, vec4(max(mix(vec3(luminance), graded, this.saturation), vec3(0)), 1));
  }

  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera, ssrEnabled = true) {
    const renderer = this.renderer;
    renderer.getDrawingBufferSize(this.size);
    const rawWidth = Math.max(1, Math.round(this.size.x));
    const rawHeight = Math.max(1, Math.round(this.size.y));
    const scale = Math.min(1, this.maxDimension / Math.max(rawWidth, rawHeight));
    const width = Math.max(1, Math.round(rawWidth * scale));
    const height = Math.max(1, Math.round(rawHeight * scale));
    this.sceneTarget.setSize(width, height);
    this.resolution.value.set(width, height);
    this.projection.value.copy(camera.projectionMatrix);
    this.inverseProjection.value.copy(camera.projectionMatrixInverse);
    this.ssrEnabled.value = ssrEnabled ? 1 : 0;
    const previousTarget = renderer.getRenderTarget();
    const { autoClear, toneMapping, outputColorSpace } = renderer;
    const xrEnabled = renderer.xr.enabled;
    try {
      renderer.autoClear = true;
      renderer.setRenderTarget(this.sceneTarget);
      renderer.render(scene, camera);
      renderer.setRenderTarget(previousTarget);
      this.pipeline.render();
    } finally {
      renderer.setRenderTarget(previousTarget);
      renderer.autoClear = autoClear;
      renderer.toneMapping = toneMapping;
      renderer.outputColorSpace = outputColorSpace;
      renderer.xr.enabled = xrEnabled;
    }
  }

  dispose() {
    this.pipeline.dispose();
    this.bloom.dispose();
    this.sceneTarget.depthTexture?.dispose();
    this.sceneTarget.dispose();
  }
}
