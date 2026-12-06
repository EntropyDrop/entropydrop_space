import * as THREE from 'three/webgpu';
import { clamp, dot, max, texture, uniform, vec3, vec4 } from 'three/tsl';
import BloomNode from 'three/addons/tsl/display/BloomNode.js';
import { VOXEL_EMISSIVE_INTENSITY } from '@entropydrop/space-engine/voxel/VoxelMaterials.ts';
import type { SpaceRenderer } from './SpaceRenderer.ts';
import { applyVoxelMetalSSR } from './VoxelMetalSSR.ts';

export const EMISSIVE_BLOOM_STRENGTH = .32;

export class BoundedBloom extends BloomNode {
  private readonly maxSize: number;

  constructor(input: THREE.Node<'vec4'>, strength: number, maxSize = 2560) {
    super(input, strength, .15, 0);
    this.maxSize = maxSize;
    // Screenshots and entry warm-up can draw a fresh scene within the same animation frame.
    this.updateBeforeType = THREE.NodeUpdateType.RENDER;
  }

  override setSize(width: number, height: number) {
    const scale = Math.min(1, this.maxSize / Math.max(width, height));
    super.setSize(Math.max(64, Math.round(width * scale)), Math.max(64, Math.round(height * scale)));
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
  private readonly bloom: BoundedBloom;
  private readonly pipeline: THREE.RenderPipeline;
  private readonly size = new THREE.Vector2();
  private readonly renderer: SpaceRenderer;

  constructor(renderer: SpaceRenderer) {
    this.renderer = renderer;
    this.sceneTarget = new THREE.RenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      samples: renderer.samples,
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
    this.bloom = new BoundedBloom(vec4(emissiveBloomColor(sceneColor), 1), EMISSIVE_BLOOM_STRENGTH, 1280);
    this.pipeline = new THREE.RenderPipeline(renderer, vec4(reflected.add(this.bloom.rgb), 1));
  }

  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera, ssrEnabled = true) {
    const renderer = this.renderer;
    renderer.getDrawingBufferSize(this.size);
    const width = Math.max(1, Math.round(this.size.x));
    const height = Math.max(1, Math.round(this.size.y));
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
