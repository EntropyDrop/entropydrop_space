import * as THREE from 'three/webgpu';
import { vec4 } from 'three/tsl';
import { Chunk } from '@entropydrop/space-engine/voxel/Chunk.ts';
import { VoxelMaterialIds } from '@entropydrop/space-engine/voxel/VoxelMaterials.ts';
import { applyCameraBend, bendDirection, setTorusViewCorrection, setWorldProjection,
  TORUS_SIZE_X, TORUS_SIZE_Z, wrapX, wrapZ } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { CinematicEffects } from '../src/engine/render/CinematicEffects.ts';
import { SpaceRenderer } from '../src/engine/render/SpaceRenderer.ts';

/** A fixed HDR surface and a single invisible-to-raster voxel. Only a traced
 * ray can transport its colour to the centre of the image. */
export async function renderRayProbe() {
  const renderer = new SpaceRenderer({ antialias: false });
  await renderer.initialize();
  const width = 320, height = 192;
  renderer.setSize(width, height);
  const device = (renderer.backend as any).device as GPUDevice;
  device.pushErrorScope('validation');
  const target = new THREE.RenderTarget(width, height, { depthBuffer: false });
  renderer.setOutputRenderTarget(target);
  const effects = new CinematicEffects(true);
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(60, width / height, .1, 1000);
  // Match SceneRenderer before the first HDR uniforms capture the projection.
  camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  const material = new THREE.NodeMaterial();
  // The negative HDR alpha is the polished voxel tag written by VoxelMetal.
  material.fragmentNode = vec4(.35, .35, .35, -1.1);
  const panel = new THREE.Mesh(new THREE.PlaneGeometry(7, 4), material);
  scene.add(panel);
  const position = new THREE.Vector3(), orientation = new THREE.Quaternion();
  const sun = new THREE.Vector3(), up = new THREE.Vector3();
  const chunks = new Map<string, Chunk>();
  const world = { getChunk: (x: number, z: number) => chunks.get(`${x},${z}`) ?? null };
  const place = (x: number, y: number, z: number, color: number | null, id = 0) => {
    x = Math.floor(wrapX(x)); z = Math.floor(wrapZ(z));
    const cx = x >> 4, cz = z >> 4, key = `${cx},${cz}`;
    const chunk = chunks.get(key) ?? new Chunk(cx, cz, null);
    chunks.set(key, chunk);
    chunk.setLocalBlock(x & 15, y, z & 15, color === null ? 0 : 1, color ?? 0, id);
    chunk.publishedDataVersion = chunk.dataVersion;
  };
  const aim = (torus: boolean, yaw: number) => {
    chunks.clear();
    setWorldProjection(torus ? 'torus' : 'flat');
    position.set(torus ? TORUS_SIZE_X - 1.5 : 32.5, 32.5, torus ? TORUS_SIZE_Z - 1.5 : 32.5);
    orientation.setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    camera.position.copy(position); camera.quaternion.copy(orientation);
    setTorusViewCorrection(position); applyCameraBend(camera);
    panel.position.copy(camera.position); panel.quaternion.copy(camera.quaternion); panel.translateZ(-4.5);
    bendDirection(position.x, position.y, position.z, new THREE.Vector3(0, 0, 1), sun);
    bendDirection(position.x, position.y, position.z, new THREE.Vector3(0, 1, 0), up);
  };
  const draw = async (pipeline: CinematicEffects, shadows = true) => {
    const nodes = (renderer as any)._nodes;
    nodes.nodeFrame.update();
    // Advance Three's per-frame bindings in this manual, offscreen render loop.
    Object.assign(renderer.info, { frame: nodes.nodeFrame.frameId });
    pipeline.rayTracing?.update(world, position, orientation, camera, sun, shadows);
    pipeline.render(renderer, scene, camera, sun, up);
    return renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height);
  };
  const sample = async (shadows = true) => {
    const pixels = await draw(effects, shadows);
    const at = (height / 2 * width + width / 2) * 4;
    return [pixels[at], pixels[at + 1], pixels[at + 2]];
  };
  try {
    const reflections = [];
    for (const [torus, yaw] of [[false, 0], [true, 0], [true, Math.PI / 2]] as const) {
      aim(torus, yaw);
      const mirror = new THREE.Vector3(0, 0, -5).applyQuaternion(orientation).add(position);
      place(mirror.x, 32, mirror.z, 0xe8eef3, VoxelMaterialIds.METAL_MAX);
      const behind = new THREE.Vector3(0, 0, 3).applyQuaternion(orientation).add(position);
      const farther = new THREE.Vector3(0, 0, 4).applyQuaternion(orientation).add(position);
      const edit = (color: number | null) => place(behind.x, 32, behind.z, color);
      const empty = await sample();
      edit(0xff0000); const red = await sample();
      place(farther.x, 32, farther.z, 0x00ff00);
      const both = await sample();
      edit(null); const second = await sample();
      place(farther.x, 32, farther.z, null);
      edit(0x00ff00); const green = await sample();
      place(behind.x, 32, behind.z, 0xff0000, VoxelMaterialIds.TRANSLUCENT);
      const glass = await sample();
      edit(null); const removed = await sample();
      reflections.push({ empty, red, both, second, green, glass, removed });
    }
    aim(false, 0);
    material.fragmentNode = vec4(.35, .35, .35, 1);
    material.needsUpdate = true;
    const unlit = await sample();
    place(32, 32, 30, 0x333333);
    const blocked = await sample(), disabled = await sample(false);
    place(32, 32, 30, null);
    for (let y = 31; y <= 33; y++) place(31, y, 28, 0xff0000, VoxelMaterialIds.EMISSIVE_MAX);
    const bounce = await sample();

    // An empty volume must preserve Ultra's HDR effects, including the
    // bilinear shaft reconstruction in the separate R16F attachment.
    chunks.clear();
    scene.background = new THREE.Color(2, 2, 2);
    panel.scale.setScalar(.48);
    sun.set(.5, .24, -1).normalize();
    const base = new CinematicEffects();
    let maxDelta = 0;
    try {
      const reference = await draw(base), traced = await draw(effects);
      for (let i = 0; i < reference.length; i++) maxDelta = Math.max(maxDelta, Math.abs(reference[i] - traced[i]));
    } finally { base.dispose(); }
    const error = await device.popErrorScope();
    if (error) throw Error(error.message);
    return { reflections, unlit, blocked, disabled, bounce, maxDelta, sunVisible: effects.sunVisibility.value };
  } finally {
    panel.geometry.dispose(); material.dispose(); effects.dispose(); target.dispose(); renderer.dispose();
    setTorusViewCorrection(null); setWorldProjection('torus');
  }
}
