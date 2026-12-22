import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three/webgpu';
import { getWorldProjection, setWorldProjection, TORUS_SPAWN_X, TORUS_SPAWN_Z } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { TERRAIN_GENERATOR_ASTRA, TerrainGenerator } from '@entropydrop/space-engine/worldgen/TerrainGenerator.ts';
import { ASTRA_LAKE, ASTRA_CITY_ZONE } from '@entropydrop/space-engine/worldgen/astra63/AstraSpec.ts';
import { astraPavingNormals } from '@entropydrop/space-engine/render/AstraPaving.ts';
import { astraCrossings } from '@entropydrop/space-engine/worldgen/astra63/AstraVisits.ts';
import { along, astraPlan } from '@entropydrop/space-engine/worldgen/astra63/AstraPlan.ts';
import { asphalt } from '@entropydrop/space-engine/worldgen/astra63/AstraStreets.ts';
import { astraHeight } from '@entropydrop/space-engine/worldgen/astra63/AstraTerrain.ts';
import { encodeVoxelLevels, generateVoxelSurfaceZone } from '@entropydrop/space-engine/worldgen/VoxelSurfaceGenerator.ts';
import { selectSurfaceLevels } from '../src/bootstrap/SurfaceRefinement.ts';
import { parseSurfaceZoneSnapshot } from '../src/bootstrap/SurfaceSnapshotCodec.ts';
import { DistantSun } from '../src/engine/render/DistantSun.ts';
import { LakeSurface, setLakeCamera } from '../src/engine/render/LakeSurface.ts';
import { worldLookFor } from '../src/engine/render/WorldLook.ts';

test('Astra rounds the light on a single asphalt riser without moving the road or changing nearby walls', () => {
  const paint = astraPavingNormals(42), plan = astraPlan(42);
  const join = astraCrossings(42).find(t => t.key === 'seam-bridge')!;
  const p = along(join.road, join.at);
  const x = Math.floor(p.x), z = Math.floor(p.z);
  const y = Math.round(plan.sample(x, z).height * 8);
  const pos = new Uint16Array([4,y-1,0, 4,y,0, 4,y,4, 4,y-1,4]);
  const normals = new Int8Array([127,0,0, 127,0,0, 127,0,0, 127,0,0]);
  const color = new THREE.Color(asphalt[1]);
  const rgb = new Uint8Array([...color.toArray().map(v => Math.round(v*.85*255)), 255]);
  const before = pos.slice();
  const mx = (x+TORUS_SPAWN_X)*8, mz = (z+TORUS_SPAWN_Z)*8;
  const up = (xx: number, zz: number, pts: Uint16Array, bytes: Uint8Array) => {
    const n = normals.slice();
    const renderBytes = new Uint8Array(16);
    for (let i = 0; i < 4; i++) renderBytes.set(bytes, i*4);
    const untouched = renderBytes.slice();
    paint(xx, zz, pts, n, renderBytes);
    assert.equal(n[1], n[10]);
    if (n[1]) {
      assert.ok(n[1] >= 124 && renderBytes[0] > bytes[0]);
      assert.deepEqual(renderBytes.subarray(0,4), renderBytes.subarray(12));
      assert.equal(renderBytes[3], bytes[3]);
    } else assert.deepEqual(renderBytes, untouched);
    return n[1];
  };
  assert.ok(up(mx, mz, pos, rgb) > 0);
  assert.equal(up(mx, mz-2*TORUS_SPAWN_Z*8, pos, rgb), up(mx, mz, pos, rgb));
  const wall = pos.slice();
  wall[4]++; wall[7]++;
  assert.equal(up(mx, mz, wall, rgb), 0);
  assert.equal(up(mx, mz, pos, new Uint8Array([112,82,16,255])), 0);
  assert.equal(up(0, 0, pos, rgb), 0);
  assert.deepEqual(pos, before);
});

test('Astra reserves room for the current four-corner crossing after a long tour', () => {
  const levels = [64, 32, 16, 8, 4, 2, 1].map(sample_size =>
    ({ sample_size, byte_length: 64 / sample_size }));
  const keys = Array.from({ length: 128 }, (_, i) => `${i >> 2},${i % 4}`);
  const near = new Set(['0,0', '0,3', '31,0', '31,3']);
  const requests = keys.map(key => ({
    key, available: levels, previous: { sampleSize: 2 },
    demand: near.has(key) ? { sampleSize: 1, priority: 0 } : { sampleSize: 16, priority: 1200 },
  }));
  const budget = 4 * 63 + 124 * 3;
  const targets = selectSurfaceLevels(requests, budget, TERRAIN_GENERATOR_ASTRA);
  assert.equal(targets.size, 128);
  for (const [key, target] of targets) assert.equal(target.sample_size, near.has(key) ? 1 : 16);
  const spare = selectSurfaceLevels(requests, 128 * 63, TERRAIN_GENERATOR_ASTRA);
  for (const [key, target] of spare) assert.equal(target.sample_size, near.has(key) ? 1 : 2);
  const cold = selectSurfaceLevels(requests, 0, TERRAIN_GENERATOR_ASTRA);
  assert.ok([...cold.values()].every(target => target.sample_size === 64));
});

function eye() {
  const camera = new THREE.PerspectiveCamera(40,1916/821,.1,4500);
  camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  camera.position.set(TORUS_SPAWN_X+.5,35.62,TORUS_SPAWN_Z+.5);
  camera.rotation.set(-.024,Math.PI/2,0,'YXZ');
  camera.updateMatrixWorld(true);
  return camera;
}

test('the reflected camera aligns on the waterline and clips the lake bed in WebGPU depth', () => {
  const camera = eye(), mirror = new THREE.PerspectiveCamera();
  const original = camera.matrixWorld.clone();
  for (const pitch of [-.024,-.32,-.7]) {
    camera.rotation.x = pitch;
    camera.updateMatrixWorld(true);
    assert.ok(setLakeCamera(camera,mirror,ASTRA_LAKE));
    assert.equal(mirror.position.y,ASTRA_LAKE*2-camera.position.y);
    for (const z of [-35,0,35]) {
      const point = new THREE.Vector3(TORUS_SPAWN_X-138,ASTRA_LAKE,TORUS_SPAWN_Z+z);
      const a = point.clone().project(camera), b = point.clone().project(mirror);
      assert.ok(Math.abs(a.x-b.x)<1e-8 && Math.abs(a.y+b.y)<1e-8);
      assert.ok(Math.abs(b.z)<1e-8);
      assert.ok(point.clone().setY(10).project(mirror).z<0);
      assert.ok(point.clone().setY(27).project(mirror).z>0);
    }
  }
  camera.rotation.x = -.024;
  camera.updateMatrixWorld(true);
  assert.ok(original.equals(camera.matrixWorld));
});

test('lake follows submerged columns and avoids recursive reflections and secondary work on Low', () => {
  const mode = getWorldProjection();
  const lake = new LakeSurface(42), sky = new THREE.Mesh(), scene = new THREE.Scene();
  const camera = eye(), sun = new THREE.Vector3(1,2,-4).normalize(), up = new THREE.Vector3(0,1,0);
  let target: any = null, draws = 0;
  const mock = {
    autoClear: false, getDrawingBufferSize(v: THREE.Vector2) { return v.set(1916,821); },
    getRenderTarget() { return target; }, setRenderTarget(t: unknown) { target=t; },
    render(_scene: THREE.Scene, view: THREE.Camera) {
      draws++;
      assert.equal(view,lake.mirror);
      assert.equal(target,lake.target);
      assert.equal(lake.mesh.visible,false);
    },
  };
  try {
    scene.add(lake.mesh,sky);
    const positions = lake.mesh.geometry.getAttribute('position');
    assert.ok(positions.count > 10000);
    for (let i=0;i<positions.count;i+=4) {
      const h = Math.round(astraHeight(positions.getX(i),positions.getZ(i),42));
      assert.ok(h<ASTRA_LAKE);
      assert.equal(lake.mesh.geometry.getAttribute('basinDepth').getX(i),ASTRA_LAKE-h);
    }
    setWorldProjection('flat');
    lake.update(mock as any,scene,camera,sky,'low',sun,up,.25);
    assert.equal(draws,0);
    lake.update(mock as any,scene,camera,sky,'ultra',sun,up,.5);
    assert.equal(draws,1);
    assert.equal(mock.autoClear,false);
    assert.ok(sky.position.equals(new THREE.Vector3()));
    assert.equal(target,null);
    assert.equal(lake.mesh.visible,true);
    assert.ok(lake.target.width <= 1024);
    setWorldProjection('torus');
    lake.update(mock as any,scene,camera,sky,'ultra',sun,up,1);
    assert.equal(draws,1);
  } finally {
    setWorldProjection(mode);
    lake.dispose();
  }
  assert.equal(lake.mesh.parent,null);
});

test('landscape shadows contain city and snow peaks, and restore renderer state even on an interrupted pass', () => {
  assert.ok(worldLookFor(17).distantShadows);
  assert.ok(!worldLookFor(16).distantShadows && !worldLookFor(1).astraMetal);
  const cascade = new DistantSun(), camera = eye();
  const sun = new THREE.Vector3(.198,.546,-.814).normalize(), up = new THREE.Vector3(0,1,0);
  const scene = new THREE.Scene(), sky = new THREE.Mesh(), lake = new THREE.Mesh();
  const previous = new THREE.RenderTarget(10,10);
  let target = previous, calls = 0;
  const renderer = {
    autoClear:false, transparent:true, shadowMap:{enabled:true},
    getRenderTarget:()=>target, setRenderTarget:(t: THREE.RenderTarget)=>{target=t;},
    render() {
      calls++;
      assert.ok(!lake.visible && !sky.visible && scene.overrideMaterial);
      throw new Error('Interrupted capture');
    },
  };
  try {
    cascade.aim(camera,sun,up);
    for (const [x,y,z] of [[-380,140,-117],[-347,64,61],[-868,181,334]]) {
      const ndc = new THREE.Vector3(TORUS_SPAWN_X+x,y,TORUS_SPAWN_Z+z).project(cascade.camera);
      assert.ok(Math.abs(ndc.x)<1 && Math.abs(ndc.y)<1 && ndc.z>0 && ndc.z<1);
    }
    cascade.update(renderer as any,scene,camera,sun,up,sky,lake,false);
    assert.equal(calls,0);
    assert.throws(()=>cascade.update(renderer as any,scene,camera,sun,up,sky,lake,true),/Interrupted/);
    assert.equal(calls,1);
    assert.ok(lake.visible && sky.visible);
    assert.equal(renderer.autoClear,false);
    assert.ok(renderer.transparent);
    assert.equal(target,previous);
    assert.equal(scene.overrideMaterial,null);
  } finally { cascade.dispose(); previous.dispose(); }
});


test('The corner accepts refined Astra faces only inside its registered sculpture blocks', () => {
  const volume=generateVoxelSurfaceZone(new TerrainGenerator(42,TERRAIN_GENERATOR_ASTRA),0,0);
  const trailer=encodeVoxelLevels(volume.levels);
  const bytes=new Uint8Array(36+volume.records.length+trailer.length),view=new DataView(bytes.buffer);
  bytes.set([69,68,83,90,7,1,32,8]);
  view.setInt32(12,42,true);
  view.setUint32(16,TERRAIN_GENERATOR_ASTRA,true);
  view.setUint32(28,512*512,true);
  bytes.set(volume.records,32);
  bytes.set(trailer,36+volume.records.length);
  const zone=parseSurfaceZoneSnapshot(bytes);
  assert.equal(zone.voxelMips?.length,7);
  const base=36+volume.records.length+16,faces=volume.levels[0].faces;
  let offset=-1;
  for (let k=0;k<faces.length;k+=16) {
    if (view.getUint16(base+k+6,true)===2) {offset=base+k;break;}
  }
  assert.ok(offset>0);
  const x=view.getUint16(offset,true);
  view.setUint16(offset,1600,true);
  assert.throws(()=>parseSurfaceZoneSnapshot(bytes),/voxel face bounds/);
  view.setUint16(offset,x,true);
  view.setUint16(10,1,true);
  assert.throws(()=>parseSurfaceZoneSnapshot(bytes),/voxel face bounds/);
});

test('all seven lake district mips round-trip, and finer faces are confined to the five original landmarks', () => {
  const volume = generateVoxelSurfaceZone(new TerrainGenerator(42,TERRAIN_GENERATOR_ASTRA),ASTRA_CITY_ZONE.x,ASTRA_CITY_ZONE.z);
  const trailer = encodeVoxelLevels(volume.levels);
  const bytes = new Uint8Array(36 + volume.records.length + trailer.length);
  const view = new DataView(bytes.buffer);
  bytes.set([69,68,83,90,7,1,32,8]);
  view.setUint16(8,ASTRA_CITY_ZONE.x,true);
  view.setUint16(10,ASTRA_CITY_ZONE.z,true);
  view.setInt32(12,42,true);
  view.setUint32(16,TERRAIN_GENERATOR_ASTRA,true);
  view.setUint32(28,512*512,true);
  bytes.set(volume.records,32);
  bytes.set(trailer,36+volume.records.length);
  const zone = parseSurfaceZoneSnapshot(bytes);
  assert.deepEqual(zone.voxelMips?.map(m=>m.cellSize),[1,2,4,8,16,32,64]);
  const faces = volume.levels[0].faces;
  const first = new DataView(faces.buffer,faces.byteOffset,faces.byteLength);
  let subgrid = -1;
  const features = new Set<string>();
  for (let at=0; at<faces.length; at+=16) {
    if (first.getUint16(at+6,true) !== 2) continue;
    const x = first.getUint16(at,true);
    if (x >= 368*8) features.add(first.getUint16(at+4,true) >= 496*8 ? 'sloop' : 'fountain');
    else if (x >= 304*8) features.add('train');
    else if (x >= 208*8) features.add('conservatory');
    else if (faces[at+11]>=202) { features.add('statues'); subgrid=at; }
  }
  assert.deepEqual(features,new Set(['statues','conservatory','train','sloop','fountain']));
  assert.ok(subgrid>=0);
  view.setUint32(16,16,true);
  assert.throws(()=>parseSurfaceZoneSnapshot(bytes),/voxel face bounds/);
  view.setUint32(16,17,true);
  view.setUint16(8,14,true);
  assert.throws(()=>parseSurfaceZoneSnapshot(bytes),/voxel face bounds/);
  view.setUint16(8,ASTRA_CITY_ZONE.x,true);
  view.setUint16(36+volume.records.length+16+subgrid, 4,true);
  assert.throws(()=>parseSurfaceZoneSnapshot(bytes),/voxel face bounds/);
});
