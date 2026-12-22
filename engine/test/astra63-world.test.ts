import test from 'node:test';
import assert from 'node:assert/strict';
import { Chunk } from '../src/voxel/Chunk.ts';
import { isEmissiveVoxelMaterial, isMetalVoxelMaterial, isTranslucentVoxelMaterial } from '../src/voxel/VoxelMaterials.ts';
import { TORUS_SIZE_X, TORUS_SIZE_Z, TORUS_SPAWN_X, TORUS_SPAWN_Z } from '../src/torus/TorusWorld.ts';
import { TERRAIN_GENERATOR_ASTRA, TERRAIN_GENERATOR_ATOMIC, TerrainGenerator } from '../src/worldgen/TerrainGenerator.ts';
import { buildAtomicConfig } from '../src/worldgen/atomic/AtomicGenerator.ts';
import { ASTRA_LAKE, astraHeight } from '../src/worldgen/astra63/AstraTerrain.ts';
import { rasterizeAstra } from '../src/worldgen/astra63/AstraRaster.ts';
import { castingField, landmarkBricks, portraitField } from '../src/worldgen/astra63/AstraStamps.ts';

const seed = 42;
const startX = TORUS_SPAWN_X / 16, startZ = TORUS_SPAWN_Z / 16;

test('Astra has a distinct selector, a dry level spawn and seamless terrain', () => {
  assert.equal(TERRAIN_GENERATOR_ASTRA, 17);
  assert.equal(TERRAIN_GENERATOR_ATOMIC, 16);
  const terrain = new TerrainGenerator(seed, 17);
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) {
    assert.equal(terrain.sampleHeight(TORUS_SPAWN_X+x, TORUS_SPAWN_Z+z), 33);
  }
  for (const [x,z] of [[-545,-51],[-132,0],[28.1,32.2],[-8191,42],[87,1023],[-753,20],[-402,-113]]) {
    const y = astraHeight(x,z,seed);
    assert.equal(astraHeight(x-TORUS_SIZE_X,z+TORUS_SIZE_Z,seed),y);
    assert.equal(astraHeight(x+TORUS_SIZE_X,z-TORUS_SIZE_Z,seed),y);
  }
  const chunk = new Chunk(startX,startZ,null);
  terrain.generateChunk(chunk);
  assert.ok(chunk.blocks[Chunk.getIndex(0,33,0)]);
  for (let y=34;y<256;y++) assert.equal(chunk.blocks[Chunk.getIndex(0,y,0)],0);
  for (let i=0;i<chunk.terrainDetails.length;i+=4) {
    assert.ok(chunk.terrainDetails[i]>=8 || chunk.terrainDetails[i+2]>=8);
  }
  assert.ok(astraHeight(-132,0,seed) < ASTRA_LAKE);
  assert.ok(astraHeight(-868,334,seed) > 130);
});

test('reusing a survey chunk erases earlier spires and handoff micro details', () => {
  const generator = new TerrainGenerator(seed,17);
  const reused = new Chunk(startX-34,startZ-4,null);
  generator.generateSurfaceChunk(reused);
  assert.ok(reused.blocks.subarray(100*256).some(Boolean));
  reused.reuseAt(startX-3,startZ+1,null);
  generator.generateChunk(reused);
  const details = reused.terrainDetails;
  let metal = 0, glow = 0;
  for (let i=3;i<details.length;i+=4) {
    if (isMetalVoxelMaterial(details[i]>>>24)) metal++;
    if (isEmissiveVoxelMaterial(details[i]>>>24)) glow++;
  }
  assert.ok(metal > 150 && glow > 0, 'the articulated robot and its lit iris survive');
  reused.reuseAt(startX-8,startZ,null);
  const fresh = new Chunk(startX-8,startZ,null);
  generator.generateSurfaceChunk(reused);
  generator.generateSurfaceChunk(fresh);
  assert.deepEqual(reused.blocks,fresh.blocks);
  assert.deepEqual(reused.colors,fresh.colors);
  assert.deepEqual(reused.materials,fresh.materials);
  assert.equal(reused.terrainDetails.length,0);
  assert.equal(reused.terrainDetailBricks?.length,0);
});

test('the monument has an independent metal shell, solid core and a registered density volume', () => {
  const generator = new TerrainGenerator(seed,17);
  const casting = new Chunk(startX-24,startZ-8,null);
  generator.generateChunk(casting);
  let metallic = 0;
  const polish = new Set<number>();
  for (let i=3;i<casting.terrainDetails.length;i+=4) {
    const id = casting.terrainDetails[i]>>>24;
    if (isMetalVoxelMaterial(id)) {
      metallic++;
      polish.add(id);
    }
  }
  assert.ok(metallic > 150000 && polish.size >= 5);
  assert.ok(casting.materials.some(isMetalVoxelMaterial));
  assert.equal(landmarkBricks(15,2).size,0);
  assert.equal(landmarkBricks(14,1).size,0);
  const field = castingField();
  assert.equal(field.samples.length,field.size.reduce((a,b)=>a*b));
  assert.ok(field.samples.includes(0) && field.samples.includes(31));
  const fountain = new Chunk(startX-8,startZ-6,null);
  generator.generateChunk(fountain);
  const spray = fountain.terrainDetails.some((v,i) => i%4 === 3 && isTranslucentVoxelMaterial(v>>>24));
  assert.ok(spray);
});

test('both portraits and the joined hands replace the 25 cm proxy with editable 12.5 cm reliefs', () => {
  const generator = new TerrainGenerator(seed,17);
  const { origins, side, samples } = portraitField();
  const dim = side*8;
  assert.equal(origins.length,3);
  assert.equal(samples.length,origins.length * dim**3);
  for (const [index, [x,y,z]] of origins.entries()) {
    const density = samples.subarray(index * dim**3, (index+1) * dim**3);
    assert.ok(density.includes(0) && density.includes(31));
    const occupied = new Set<number>();
    let metallic = 0;
    for (let cx = x >> 4; cx <= (x+side-1) >> 4; cx++) for (let cz = z >> 4; cz <= (z+side-1) >> 4; cz++) {
      const chunk = new Chunk(startX+cx,startZ+cz,null);
      generator.generateChunk(chunk);
      const v = chunk.terrainDetails;
      for (let i = 0; i < v.length; i += 4) {
        const a = v[i]+cx*128-x*8, b = v[i+1]-y*8, c = v[i+2]+cz*128-z*8;
        if (a < 0 || b < 0 || c < 0 || a >= dim || b >= dim || c >= dim) continue;
        occupied.add(a + (b*dim+c)*dim);
        if (isMetalVoxelMaterial(v[i+3] >>> 24)) metallic++;
      }
    }
    // Each 25 cm proxy cell always has both x-neighbours in its 2x2x2
    // expansion. Numerous unpaired facets prove the finer lattice survived.
    let unpaired = 0;
    for (const key of occupied) if (!occupied.has(key ^ 1)) unpaired++;
    assert.ok(metallic > 10000 && unpaired > 5000, 'missing fine casting ' + index);
  }
});

test('overlapping tiles agree at the orchard, station, shore and mountain seam', () => {
  for (const [cx,cz] of [[-9,7],[-53,-104],[-107,3],[-793,320],[-262,-258],[8192,1024]]) {
    const a = rasterizeAstra(buildAtomicConfig(seed,cx,cz,20,20),true);
    const b = rasterizeAstra(buildAtomicConfig(seed,cx+5,cz+7,20,20),true);
    for (let z=7;z<20;z++) for (let x=5;x<20;x++) for (let y=0;y<256;y++) {
      const i = x+z*20+y*400, j = i-145;
      const ca = a.cells[i], cb = b.cells[j];
      if (ca || cb) {
        assert.equal(a.palette[ca]?.color,b.palette[cb]?.color);
        assert.equal(a.palette[ca]?.materialId,b.palette[cb]?.materialId);
      } else assert.deepEqual(a.mBricks.get(i),b.mBricks.get(j));
    }
  }
});
