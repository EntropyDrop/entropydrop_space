import * as THREE from 'three/webgpu';
import { TerrainDepthPyramid } from '@entropydrop/space-engine/render/TerrainDepthPyramid.ts';
import { getTorusViewCorrectionRevision, getWorldProjectionRevision } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import type { World } from '@entropydrop/space-engine/voxel/World.ts';
import type { SpaceRenderer } from './SpaceRenderer.ts';

const TILE = 16;
const STABLE_FRAMES = 20;

/** Only terrain at the exact current camera can occlude far blocks. A separate
 * opaque near pass excludes dynamic objects, helpers and the far terrain itself.
 * The GPU reduces all MSAA samples. Only one float per 16x16 tile is read back. */
export class TerrainOcclusion {
  readonly stats = { captures: 0, accepted: 0, discarded: 0, error: '' };
  private source: THREE.BundleGroup | null = null;
  private version = -1;
  private projection = -1;
  private correction = -1;
  private coverage = -1;
  private camera = new THREE.PerspectiveCamera();
  private width = 0;
  private height = 0;
  private frames = 0;
  private epoch = 0;
  private pending = false;
  private result: TerrainDepthPyramid | null = null;
  private pipeline?: GPUComputePipeline;
  private samples = -1;

  invalidate() {
    this.result = null; this.frames = 0; this.source = null; this.epoch++;
  }

  update(renderer: SpaceRenderer, world: World, camera: THREE.PerspectiveCamera, target: THREE.RenderTarget | undefined) {
    const group = world.nearTerrainBatches.getOpaqueGroup();
    const handoff = world.distantSurface.handoff.texture.version;
    const correction = getTorusViewCorrectionRevision(), projection = getWorldProjectionRevision();
    if (!group || !target || !world.distantSurface.isEnabled() || !world.distantSurface.voxels.getMergedBuffersEnabled()
      || this.stats.error || renderer.reversedDepthBuffer || camera.coordinateSystem !== THREE.WebGPUCoordinateSystem
      || camera.view?.enabled || camera.viewport || renderer.xr.isPresenting) {
      this.invalidate(); return null;
    }
    if (group !== this.source || group.version !== this.version || handoff !== this.coverage
      || this.correction !== correction || this.projection !== projection
      || !this.camera.matrixWorldInverse.equals(camera.matrixWorldInverse)
      || !this.camera.projectionMatrix.equals(camera.projectionMatrix) || this.camera.layers.mask !== camera.layers.mask
      || this.width !== target.width || this.height !== target.height || this.samples !== target.samples) {
      this.invalidate();
      this.source = group; this.version = group.version; this.coverage = handoff;
      this.width = target.width; this.height = target.height;
      this.correction = correction; this.projection = projection;
      if (this.samples !== target.samples) this.pipeline = undefined;
      this.samples = target.samples;
      this.camera.copy(camera, false);
    }
    if (!this.result && !this.pending && ++this.frames >= STABLE_FRAMES) {
      this.pending = true;
      const epoch = this.epoch;
      this.stats.captures++;
      void this.capture(renderer, group).then(result => {
        if (epoch !== this.epoch) { this.stats.discarded++; return; }
        this.result = result;
        this.stats.accepted++;
      }).catch(error => { this.stats.error = String(error); }).finally(() => { this.pending = false; });
    }
    return this.result;
  }

  private async capture(renderer: SpaceRenderer, group: THREE.BundleGroup) {
    const { width, height, samples } = this;
    const backend = renderer.backend as any, device: GPUDevice = backend.device;
    const target = new THREE.RenderTarget(width, height, { samples, type: THREE.HalfFloatType,
      depthTexture: new THREE.DepthTexture(width, height, THREE.UnsignedIntType) });
    const previous = renderer.getRenderTarget(), autoClear = renderer.autoClear;
    let read: GPUBuffer | undefined, storage: GPUBuffer | undefined;
    try {
      try {
        renderer.autoClear = true;
        renderer.setRenderTarget(target);
        renderer.render(group, this.camera);
        this.version = group.version;
      } finally {
        renderer.setRenderTarget(previous);
        renderer.autoClear = autoClear;
      }
      const depth: GPUTexture = backend.get(target.depthTexture).texture;
      if (!depth || depth.sampleCount !== Math.max(1, samples)) throw Error('Unsupported near depth sample count');
      const multi = depth.sampleCount > 1;
      const code = `
        @group(0) @binding(0) var src: ${multi ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'};
        @group(0) @binding(1) var<storage, read_write> tiles: array<u32>;
        var<workgroup> farthest: atomic<u32>;
        @compute @workgroup_size(8,8)
        fn main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) local: vec3u) {
          let size = textureDimensions(src);
          var z = 0.0;
          for (var i = 0u; i < 4u; i++) {
            let xy = group.xy * 16u + local.xy * 2u + vec2u(i & 1u, i >> 1u);
            if (any(xy >= size)) { z = 1.0; continue; }
            for (var s = 0; s < ${depth.sampleCount}; s++) {
              z = max(z, textureLoad(src, vec2i(xy), ${multi ? 's' : '0'}));
            }
          }
          atomicMax(&farthest, bitcast<u32>(z));
          workgroupBarrier();
          if (all(local.xy == vec2u(0))) {
            tiles[group.y * ((size.x + 15u) / 16u) + group.x] = atomicLoad(&farthest);
          }
        }`;
      const cols = Math.ceil(width / TILE), rows = Math.ceil(height / TILE), bytes = cols * rows * 4;
      this.pipeline ??= device.createComputePipeline({ layout: 'auto',
        compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } });
      storage = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      read = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const bind = device.createBindGroup({ layout: this.pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: depth.createView({ aspect: 'depth-only' }) },
        { binding: 1, resource: { buffer: storage } },
      ] });
      const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
      pass.setPipeline(this.pipeline); pass.setBindGroup(0, bind); pass.dispatchWorkgroups(cols, rows); pass.end();
      encoder.copyBufferToBuffer(storage, 0, read, 0, bytes);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const values = new Float32Array(read.getMappedRange()).slice();
      read.unmap();
      if (!values.every(v => v > 0 && v <= 1)) throw Error('Invalid near depth reduction');
      return new TerrainDepthPyramid(values, width, height, TILE, this.camera);
    } finally {
      read?.destroy(); storage?.destroy();
      target.dispose();
    }
  }
}
