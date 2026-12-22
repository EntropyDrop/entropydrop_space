import * as THREE from 'three/webgpu';
import {
  Fn, abs, attribute, cameraPosition, clamp, cos, dot, float, max, mix,
  normalize, positionGeometry, positionWorld, pow, reflect, sin, smoothstep,
  texture, uniform, vec2, vec3, vec4,
} from 'three/tsl';
import { getWorldProjection, setFlatViewOwner, TORUS_SPAWN_X, TORUS_SPAWN_Z } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { ASTRA_LAKE } from '@entropydrop/space-engine/worldgen/astra63/AstraSpec.ts';
import { astraHeight } from '@entropydrop/space-engine/worldgen/astra63/AstraTerrain.ts';
import type { SpaceRenderer } from './SpaceRenderer.ts';
import type { LightingQuality } from './LightingQuality.ts';

/** A non-solid surface over the surveyed basin. The shallow shelf is coloured
 * from water depth, not from a screen-space copy of the shoreline. */
export function lakeGeometry(seed: number) {
  const xyz: number[] = [], depths: number[] = [], indices: number[] = [];
  for (let x = -239; x < -50; x++) for (let z = -154; z < 156; z++) {
    const depth = ASTRA_LAKE - Math.round(astraHeight(x,z,seed));
    if (depth <= 0) continue;
    const i = xyz.length/3;
    xyz.push(x,0,z, x,0,z+1, x+1,0,z+1, x+1,0,z);
    depths.push(depth,depth,depth,depth);
    indices.push(i,i+1,i+2, i,i+2,i+3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position',new THREE.Float32BufferAttribute(xyz,3));
  g.setAttribute('basinDepth',new THREE.Float32BufferAttribute(depths,1));
  g.setIndex(indices);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

/** Mirror the view across a horizontal plane. Replace clip Z with the
 * waterline in eye space, so lake-bed geometry cannot occlude reflections.
 * WebGPU maps the near plane to zero, not minus W. */
export function setLakeCamera(camera: THREE.PerspectiveCamera, mirror: THREE.PerspectiveCamera, height: number) {
  mirror.coordinateSystem = camera.coordinateSystem;
  mirror.near = camera.near;
  mirror.far = camera.far;
  mirror.layers.mask = camera.layers.mask;
  mirror.position.copy(camera.position);
  mirror.position.y = 2*height-camera.position.y;
  const direction = camera.getWorldDirection(new THREE.Vector3());
  direction.y *= -1;
  mirror.up.setFromMatrixColumn(camera.matrixWorld,1);
  mirror.up.set(-mirror.up.x,mirror.up.y,-mirror.up.z);
  mirror.lookAt(direction.add(mirror.position));
  mirror.updateMatrixWorld(true);
  const plane = new THREE.Plane(new THREE.Vector3(0,1,0),-height);
  plane.applyMatrix4(mirror.matrixWorldInverse);
  const p = new THREE.Vector4(plane.normal.x,plane.normal.y,plane.normal.z,plane.constant);
  const farCorner = new THREE.Vector4(p.x < 0 ? -1 : 1,p.y < 0 ? -1 : 1,1,1)
    .applyMatrix4(camera.projectionMatrixInverse);
  const extent = p.dot(farCorner);
  if (extent <= 1e-5) return false;
  p.multiplyScalar(1/extent);
  const m = mirror.projectionMatrix.copy(camera.projectionMatrix).elements;
  m[2] = p.x; m[6] = p.y; m[10] = p.z; m[14] = p.w;
  mirror.projectionMatrixInverse.copy(mirror.projectionMatrix).invert();
  return true;
}

export class LakeSurface {
  readonly mesh: THREE.Mesh<THREE.BufferGeometry,THREE.MeshBasicNodeMaterial>;
  readonly mirror = new THREE.PerspectiveCamera();
  // Explicit single-sampling keeps r183's attachment context separate from
  // the default (samples=0, also single-sampled) HDR target. Replaying the
  // main terrain bundle must never reuse the mirror's camera bindings.
  readonly target = new THREE.RenderTarget(1,1,{
    samples: 1, type: THREE.HalfFloatType, depthBuffer: true, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
  });
  private readonly project = uniform(new THREE.Matrix4());
  private readonly time = uniform(0);
  private readonly reflection = uniform(0);
  private readonly light = uniform(new THREE.Vector3());
  private readonly up = uniform(new THREE.Vector3(0,1,0));
  private readonly size = new THREE.Vector2();
  private readonly oldSky = new THREE.Vector3();
  private readonly previous = new THREE.Matrix4();
  private readonly frustum = new THREE.Frustum();
  private readonly vp = new THREE.Matrix4();
  private lastUpdate = -Infinity;

  constructor(seed: number) {
    this.target.texture.name = 'Space.Lake.Reflection';
    const material = new THREE.MeshBasicNodeMaterial({ side:THREE.DoubleSide, fog:false });
    material.colorNode = Fn(() => {
      const p = positionGeometry.xz, t = this.time;
      const view = cameraPosition.sub(positionWorld);
      const eye = normalize(view);
      const depth = attribute<'float'>('basinDepth','float');
      const range = view.length();
      // Cross-wind wave trains and a shorter capillary ripple. The finest
      // band fades in the distance to keep glints stable at gameplay resolution.
      const chop = sin(dot(p,vec2(1.35,1.8)).add(t.mul(.96)));
      const a = cos(dot(p,vec2(4.86,1.1)).add(t.mul(1.57)).add(chop.mul(.91)));
      const b = sin(dot(p,vec2(8.56,-2.3)).sub(t.mul(2.14)).add(chop.mul(1.8)));
      const c = cos(dot(p,vec2(17.2,4.91)).add(t.mul(2.73)).add(a.mul(1.13)));
      const fine = smoothstep(42,181,range).oneMinus();
      const slopes = vec2(a.mul(.44).add(b.mul(.25)).add(c.mul(fine).mul(.28)),
        b.mul(.29).add(chop.mul(.30)).sub(c.mul(fine).mul(.31)));
      const normal = normalize(this.up.add(vec3(slopes.x,0,slopes.y).mul(.10)));
      const ray = reflect(eye.negate(),normal);
      const sun = max(dot(ray,this.light),0);
      const fresnel = pow(clamp(abs(dot(normal,eye)),0,1).oneMinus(),4.4);
      const sky = mix(vec3(.47,.65,.88),vec3(.069,.24,.53),smoothstep(0,.72,dot(ray,this.up)));
      const hom = this.project.mul(vec4(positionWorld,1));
      const uv = hom.xy.div(max(hom.w,.001)).mul(vec2(.5,-.5)).add(.5);
      // Keep small, distant silhouettes legible. Increase displacement only
      // toward the viewer, where individual wave fronts are visible.
      const rippled = uv.add(slopes.mul(vec2(.0045,.016)).mul(fine.mul(.52).add(.71)));
      const inside = float(1).sub(smoothstep(.464,.5,max(abs(rippled.x.sub(.5)),abs(rippled.y.sub(.5)))));
      const reflected = texture(this.target.texture,clamp(rippled,.001,.999)).rgb;
      const env = mix(sky,reflected,inside.mul(this.reflection));
      const shallow = smoothstep(.45,5.5,depth);
      const water = mix(vec3(.103,.245,.222),vec3(.025,.108,.14),shallow);
      const horizon = mix(water,env,fresnel.mul(.69).add(.184));
      const sparkle = pow(sun,540).mul(.75).add(pow(sun,3550).mul(15));
      return horizon.mul(a.mul(.025).add(b.mul(.042)).add(1)).add(vec3(1,.82,.54).mul(sparkle));
    })();
    setFlatViewOwner(material, vec3(TORUS_SPAWN_X - 144, 0, TORUS_SPAWN_Z));
    this.mesh = new THREE.Mesh(lakeGeometry(seed),material);
    this.mesh.name = 'Lake / Alpine shallows';
    this.mesh.position.set(TORUS_SPAWN_X,ASTRA_LAKE,TORUS_SPAWN_Z);
    this.mesh.userData.skipShadowTraversal = true;
    this.mesh.castShadow = false;
  }

  update(renderer: SpaceRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, sky: THREE.Mesh,
    quality: LightingQuality, sun: THREE.Vector3, up: THREE.Vector3, time: number) {
    this.light.value.copy(sun);
    this.up.value.copy(up);
    this.time.value = time;
    const flat = getWorldProjection() === 'flat';
    const canMirror = flat && camera.position.y > ASTRA_LAKE+.045 &&
      (quality === 'high' || quality === 'ultra' || quality === 'ultra-rt');
    this.frustum.setFromProjectionMatrix(this.vp.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse),camera.coordinateSystem);
    this.mesh.updateMatrixWorld(true);
    this.mesh.visible = !flat || this.frustum.intersectsObject(this.mesh);
    if (!canMirror || !this.mesh.visible) {
      this.reflection.value = 0;
      this.lastUpdate = -Infinity;
      return;
    }
    renderer.getDrawingBufferSize(this.size);
    const w = Math.min(quality === 'high' ? 512 : 1024, Math.max(64, Math.round(this.size.x*.55)));
    const h = Math.max(32,Math.round(w / camera.aspect));
    const changed = !this.previous.equals(this.vp);
    const now = performance.now();
    if (w === this.target.width && h === this.target.height
      && now - this.lastUpdate < (changed ? 45 : 210)) return;
    if (!setLakeCamera(camera,this.mirror,ASTRA_LAKE)) {
      this.reflection.value = 0;
      return;
    }
    this.target.setSize(w,h);
    const saved = renderer.getRenderTarget(), auto = renderer.autoClear;
    this.oldSky.copy(sky.position);
    try {
      this.mesh.visible = false;
      sky.position.copy(this.mirror.position);
      sky.updateMatrixWorld(true);
      renderer.autoClear = true;
      renderer.setRenderTarget(this.target);
      renderer.render(scene,this.mirror);
      this.project.value.multiplyMatrices(this.mirror.projectionMatrix,this.mirror.matrixWorldInverse);
      this.previous.copy(this.vp);
      this.reflection.value = 1;
      this.lastUpdate = now;
    } finally {
      sky.position.copy(this.oldSky);
      sky.updateMatrixWorld(true);
      this.mesh.visible = true;
      renderer.setRenderTarget(saved);
      renderer.autoClear = auto;
    }
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.target.dispose();
  }
}
