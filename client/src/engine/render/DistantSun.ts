import * as THREE from 'three/webgpu';
import { abs, clamp, float, max, smoothstep, texture, uniform, vec2, vec3, vec4 } from 'three/tsl';
import type { SpaceRenderer } from './SpaceRenderer.ts';

const SIZE = 2048;
const RADIUS = 640;
const RANGE = 2400;
const TEXEL = RADIUS * 2 / SIZE;

/** A second sunlight cascade for landscape-scale views. Capture the streamed
 * geometry visible in the scene, including the instanced distant voxel layers
 * which are deliberately excluded from ordinary player shadow traversal. */
export class DistantSun {
  readonly camera = new THREE.OrthographicCamera(-RADIUS, RADIUS, RADIUS, -RADIUS, 1, RANGE + 1);
  private readonly target = new THREE.RenderTarget(SIZE, SIZE, {
    format: THREE.RedFormat,
    depthTexture: new THREE.DepthTexture(SIZE, SIZE, THREE.UnsignedIntType),
  });
  private readonly material = new THREE.MeshBasicNodeMaterial({
    colorWrite: false, side: THREE.DoubleSide, fog: false, toneMapped: false,
  });
  private readonly vp = uniform(new THREE.Matrix4());
  private readonly strength = uniform(0);
  private readonly center = new THREE.Vector3();
  private readonly side = new THREE.Vector3();
  private readonly vertical = new THREE.Vector3();
  private readonly last = new THREE.Vector3();
  private readonly lastSun = new THREE.Vector3();
  private lastTime = -Infinity;

  constructor() {
    this.camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
    this.camera.updateProjectionMatrix();
    this.target.texture.name = 'Space.Landscape.Coverage';
    this.target.depthTexture!.name = 'Space.Landscape.SunDepth';
    this.material.name = 'Space.Landscape.Casters';
  }

  /** Keep the light-space XY grid stationary during sub-texel camera motion. */
  aim(eye: THREE.Camera, sun: THREE.Vector3, up: THREE.Vector3) {
    eye.getWorldDirection(this.center).projectOnPlane(up).multiplyScalar(400).add(eye.position);
    this.side.crossVectors(up, sun).normalize();
    if (this.side.lengthSq() < .01) this.side.setFromMatrixColumn(eye.matrixWorld, 0).projectOnPlane(up).normalize();
    this.vertical.crossVectors(sun, this.side).normalize();
    for (const axis of [this.side, this.vertical]) {
      const coord = this.center.dot(axis);
      this.center.addScaledVector(axis, Math.round(coord / TEXEL) * TEXEL - coord);
    }
    this.camera.position.copy(this.center).addScaledVector(sun, RANGE / 2);
    this.camera.up.copy(this.vertical);
    this.camera.lookAt(this.center);
    this.camera.updateMatrixWorld(true);
  }

  update(renderer: SpaceRenderer, scene: THREE.Scene, eye: THREE.Camera, sun: THREE.Vector3,
    up: THREE.Vector3, sky: THREE.Object3D, lake: THREE.Object3D | undefined, enabled: boolean) {
    if (!enabled || !renderer.shadowMap.enabled) {
      this.strength.value = 0;
      this.lastTime = -Infinity;
      return;
    }
    const now = performance.now();
    this.aim(eye, sun, up);
    const travel = this.center.distanceToSquared(this.last);
    // Streaming, edits and moving models can invalidate a static view as well.
    if (travel < 160 * 160 && this.lastSun.dot(sun) > .99995
      && now - this.lastTime < (travel < 12 * 12 ? 430 : 105)) return;
    const previousTarget = renderer.getRenderTarget(), auto = renderer.autoClear;
    const previousMaterial = scene.overrideMaterial, transparent = renderer.transparent;
    const skyVisible = sky.visible, lakeVisible = lake?.visible;
    try {
      sky.visible = false;
      if (lake) lake.visible = false;
      renderer.transparent = false;
      renderer.autoClear = true;
      // Three forwards each source material's positionNode to the override,
      // preserving the voxel arena's packed offsets and the torus transform.
      scene.overrideMaterial = this.material;
      renderer.setRenderTarget(this.target);
      renderer.render(scene, this.camera);
      this.vp.value.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
      this.last.copy(this.center);
      this.lastSun.copy(sun);
      this.strength.value = 1;
      this.lastTime = now;
    } finally {
      scene.overrideMaterial = previousMaterial;
      renderer.setRenderTarget(previousTarget);
      renderer.autoClear = auto;
      renderer.transparent = transparent;
      sky.visible = skyVisible;
      if (lake) lake.visible = lakeVisible!;
    }
  }

  /** Four bilinearly weighted depth comparisons, in metres along the sun.
   * Fade between the local and landscape maps and before the far map edges. */
  attenuation(world: THREE.Node<'vec3'>, distance: THREE.Node<'float'>, coverage: THREE.Node<'float'>) {
    const ndc = this.vp.mul(vec4(world, 1)).xyz;
    const uv = ndc.xy.mul(vec2(.5, -.5)).add(.5);
    const px = uv.mul(SIZE).sub(.5), base = px.floor(), f = px.fract();
    const occluded = float(0).toVar();
    for (const offset of [vec2(0,0), vec2(0,1), vec2(1,0), vec2(1,1)]) {
      const weights = f.oneMinus().mul(offset.oneMinus()).add(f.mul(offset));
      const sample = clamp(base.add(offset).add(.5).div(SIZE), .0001, .9999);
      const caster = texture(this.target.depthTexture!, sample).r;
      occluded.addAssign(smoothstep(.68, 1.4, ndc.z.sub(caster).mul(RANGE)).mul(weights.x).mul(weights.y));
    }
    const border = max(max(abs(ndc.x),abs(ndc.y)), abs(ndc.z.mul(2).sub(1)));
    const span = smoothstep(54, 88, distance).mul(smoothstep(.87, .996, border).oneMinus());
    return vec3(1).sub(vec3(.66, .58, .45).mul(occluded).mul(span).mul(coverage.oneMinus()).mul(this.strength));
  }

  dispose() {
    this.material.dispose();
    this.target.depthTexture?.dispose();
    this.target.dispose();
  }
}
