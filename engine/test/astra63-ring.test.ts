import test from 'node:test';
import assert from 'node:assert/strict';
import { TORUS_SIZE_X as W, TORUS_SIZE_Z as D } from '../src/torus/TorusWorld.ts';
import { createCanvas } from '../src/worldgen/atomic/AtomicCanvas.ts';
import { inlay, mosaicTile, mosaicRadius } from '../src/worldgen/astra63/AstraMosaic.ts';
import { buildAtomicConfig } from '../src/worldgen/atomic/AtomicGenerator.ts';
import { astraPlan, along, lotBounds, lotMargin, directions, blankSample } from '../src/worldgen/astra63/AstraPlan.ts';
import { astraSites, wrapX, wrapZ } from '../src/worldgen/astra63/AstraSites.ts';
import { astraAddress, astraArrival, astraCrossings } from '../src/worldgen/astra63/AstraVisits.ts';
import { rasterizeAstra } from '../src/worldgen/astra63/AstraRaster.ts';
import { fitOut } from '../src/worldgen/astra63/AstraFinishes.ts';
import { castSculpture } from '../src/worldgen/astra63/AstraModels.ts';
import { appendMonumentBricks } from '../src/worldgen/astra63/AstraMonuments.ts';

const seed = 42;
const tile = (x:number,z:number,w=24,h=24) => rasterizeAstra(buildAtomicConfig(seed,x,z,w,h),true);

test('Astra drive graph reaches every gate, wraps both axes and keeps shallow grades on alternate seeds', () => {
  for (const n of [42,28,382,-479]) {
    const plan=astraPlan(n);
    const visited=new Set([15]),todo=[15];
    const routeIds=new Set<number>();
    while (todo.length) {
      const current=todo.pop()!, town=plan.towns[current];
      assert.ok(town.routes.length>=2);
      for (const i of town.routes) {
        const road=plan.streets[i];
        routeIds.add(i);
        const next=road.from===current?road.to:road.from;
        if (!visited.has(next)) {visited.add(next);todo.push(next);}
        const a=road.from===current?road.points[0]:road.points.at(-1)!;
        const gate=town.gates.find(p=>Math.hypot(wrapX(p.x-a.x),wrapZ(p.z-a.z))<1e-4);
        assert.ok(gate);
        assert.ok(town.streets.some(r=>r.points.some(q=>Math.hypot(q.x-gate.x,q.z-gate.z)<.01)));
        assert.ok(Math.abs(a.y-town.y)<1e-4);
      }
    }
    assert.equal(visited.size,27);
    assert.equal(routeIds.size,40);
    const point=blankSample(),windings=new Set<string>();
    for (const road of plan.streets) {
      let a=road.points[0];
      for (const b of road.points.slice(1)) {
        assert.ok(b.s>a.s && b.s-a.s<7.01);
        assert.ok(Math.abs(b.y-a.y)<=(b.s-a.s)*.105+.001);
        if (Math.abs(wrapX(a.x)-wrapX(b.x))>W/2) windings.add('X');
        if (Math.abs(wrapZ(a.z)-wrapZ(b.z))>D/2) windings.add('Z');
        a=b;
      }
      for (let s=0;s<road.length;s+=n===42?2:7) {
        const p=along(road,s);
        plan.sample(p.x,p.z,point);
        assert.ok(point.road && point.distance<point.road.radius);
        assert.ok(Math.abs(point.height-p.y)<.27, n+'/'+road.id+'/'+s);
      }
    }
    assert.equal(windings.size,2);
  }
});

test('Residential frontages have clear access and distinct districts keep their own layouts', () => {
  const p=astraPlan(seed);
  assert.ok(p.lots.length>1100 && p.parks.length>150);
  assert.equal(new Set(p.towns.map(t=>t.art)).size,p.towns.length);
  assert.equal(new Set(p.towns.map(t=>t.form)).size,7);
  assert.equal(new Set(p.lots.map(l=>l.kind)).size,13);
  assert.equal(new Set(p.lots.map(astraAddress)).size,p.lots.length);
  assert.equal(astraArrival(seed,'meridian-00-01'),undefined);
  assert.equal(astraArrival(seed,'cedar-01-00'),undefined);
  for (const t of p.towns) {
    assert.ok(t.lots.length>10);
    for (const lot of t.lots) {
      const f=directions[lot.facing],{rx,rz}=lotBounds(lot);
      assert.equal(t.streets[lot.streetNumber-1].id,lot.frontage);
      assert.ok(lot.doorNumber>=1 && lot.doorNumber<=99);
      const place=astraArrival(seed,astraAddress(lot))!;
      assert.equal(place.projection,'torus');
      const dx=wrapX(place.x-W/2-lot.x),dz=wrapZ(place.z-D/2-lot.z);
      assert.ok(Math.abs(dx*f.z-dz*f.x)<.001);
      assert.ok(dx*f.x+dz*f.z>lot.depth/2);
      assert.ok(Math.sin(place.yaw)*f.x+Math.cos(place.yaw)*f.z>.999);
      for (const other of t.lots) {
        if (lot===other) continue;
        const b=lotBounds(other);
        assert.ok(Math.abs(lot.x-other.x)>=rx+b.rx+2 || Math.abs(lot.z-other.z)>=rz+b.rz+2);
      }
      for (let j=0;j<lot.access;j++) {
        const dx=lot.x+f.x*(lot.depth*.5+j),dz=lot.z+f.z*(lot.depth*.5+j);
        assert.ok(!p.lotsAt.at(dx,dz).some(o=>o!==lot && lotMargin(o,dx,dz)<1));
      }
      const x=lot.x+f.x*(lot.depth/2+lot.access),z=lot.z+f.z*(lot.depth/2+lot.access);
      const s=p.sample(x,z);
      assert.ok(s.road && s.distance<s.road.radius+s.road.verge+1);
      for (const u of [-rx+.5,rx-.5]) for (const v of [-rz+.5,rz-.5]) {
        const q=p.sample(lot.x+u,lot.z+v);
        assert.ok(!q.road || q.distance>q.road.radius+q.road.verge);
      }
    }
  }
});

test('The grade changes at the surveyed crest inside a metre column, including across periodic copies', () => {
  // On R17 the terrain reaches its high point 7 m past Z=0. Extending the
  // descending tangent back over this summit created a two-cell step.
  const plan=astraPlan(-479);
  const centreX=-6410,centreZ=-1017;
  for (const [cx,cz] of [[centreX,centreZ],[centreX+W,centreZ+D],[centreX-W,centreZ-D]]) {
    const tile=rasterizeAstra(buildAtomicConfig(-479,cx,cz,8,8),true);
    let count=0;
    for (let x=3;x<=4;x++) {
      const s=plan.sample(cx+x-4,cz);
      assert.ok(s.road);
      assert.equal(s.road.id,16);
      for (let i=0;i<8;i++) for (let j=0;j<8;j++) {
        const arc=s.arc+((i-3.5)*s.tangentX+(j-3.5)*s.tangentZ)/8;
        const top=Math.round(along(s.road,arc).y*8);
        for (const y of [top-1,top]) {
          const id=x+4*8+(y>>3)*64;
          const filled=!!(tile.cells[id] || tile.mBricks.get(id)?.[i+8*j+(y&7)*64]);
          assert.equal(filled,y<top,`micro surface at ${cx+x-4+i/8},${cz+j/8},${y/8}`);
        }
        count++;
      }
    }
    assert.equal(count,128);
  }
});

test('Consecutive street numbers vary both fabric and form without changing at the wrap', () => {
  const lots=astraPlan(seed).lots.filter(l=>['inn','villa','arcade','house'].includes(l.kind));
  const fronts=lots.slice().sort((a,b)=>a.frontage-b.frontage||a.doorNumber-b.doorNumber);
  const designs=fronts.map(fitOut);
  for (const [field,n] of [['canopy',5],['cloth',7],['light',4],['lobby',5]] as const) {
    assert.equal(new Set(designs.map(d=>d[field])).size,n);
  }
  let pairs=0;
  for (const [i,l] of fronts.entries()) {
    assert.deepEqual(fitOut({...l,x:l.x+W,z:l.z-D}),designs[i]);
    for (let j=i+1;j<fronts.length && fronts[j].frontage===l.frontage;j++) {
      const gap=fronts[j].doorNumber-l.doorNumber;
      if(gap>5)break;
      if(gap<=2||gap===5){
        assert.notEqual(designs[i].canopy,designs[j].canopy);
        assert.notEqual(designs[i].cloth,designs[j].cloth);
        assert.notEqual(designs[i].light,designs[j].light);
        if(l.kind==='inn' && fronts[j].kind==='inn')assert.notEqual(designs[i].lobby,designs[j].lobby);
        pairs++;
      }
    }
  }
  assert.ok(pairs>470);
});

test('Awnings and runners leave a full metre clear through each type of doorway', () => {
  const seen=new Set<string>();
  for(const l of astraPlan(seed).lots) {
    if(!['inn','villa','arcade','house'].includes(l.kind))continue;
    const key=l.kind+'/'+fitOut(l).canopy;
    if(seen.has(key))continue;
    seen.add(key);
    const {x,z}=directions[l.facing];
    const r=tile(l.x+x*l.depth/2,l.z+z*l.depth/2,8,8);
    for(let u=-3.5;u<=3.5;u++)for(let v=-15.5;v<=13;v++){
      const a=Math.floor(32+z*u-x*v),b=Math.floor(32-x*u-z*v);
      const occupied=(offset:number)=>{
        const y=l.town.y*8+offset,i=(a>>3)+(b>>3)*8+(y>>3)*64;
        return !!(r.cells[i]||r.mBricks.get(i)?.[(a&7)+(b&7)*8+(y&7)*64]);
      };
      assert.ok(occupied(-1),key);
      const feet=occupied(0)?1:0;
      for(let y=feet;y<feet+15;y++)assert.ok(!occupied(y),key);
    }
  }
  assert.equal(seen.size,20);
});

test('Houses straddling the minor circumference keep the same occupied cells and furniture', () => {
  let buildings=0;
  for(const lot of astraPlan(seed).lots){
    const {rz}=lotBounds(lot);
    if(Math.abs(wrapZ(lot.z))<=D/2-rz)continue;
    const edge=Math.round(lot.z/D+.5)*D-D/2;
    compareOverlap(lot.x,edge);
    buildings++;
  }
  assert.equal(buildings,6);
});

function compareOverlap(x:number,z:number) {
  const a=tile(x-3,z-2),b=tile(x+4,z+5);
  for (let j=7;j<24;j++) for (let i=7;i<24;i++) for (let y=0;y<256;y++) {
    const left=i+j*24+y*576,right=left-7*25;
    const u=a.cells[left],v=b.cells[right];
    if (u || v) {
      assert.equal(a.palette[u]?.color,b.palette[v]?.color);
      assert.equal(a.palette[u]?.materialId,b.palette[v]?.materialId);
    } else if (a.mBricks.has(left) || b.mBricks.has(right)) {
      assert.deepEqual(a.mBricks.get(left),b.mBricks.get(right));
    }
  }
}

test('Wrapping a crop keeps every visible block and micro cell, including the four-way crossing and guard rail', () => {
  const plan=astraPlan(seed);
  for (const [x,z] of [[8192,1024],[-8192,-1024],[-8194,-145],[8191,27],[8192,-75],
    [8174,1024],[-8143,1024],[8177,-1021],[-8185,-1003],[-8174,-1002]]) compareOverlap(x,z);
  const corners=plan.towns[15];
  const seamLot=corners.lots.find(l=>Math.abs(l.x-corners.x)<lotBounds(l).rx+1 || Math.abs(l.z-corners.z)<lotBounds(l).rz+1);
  assert.ok(seamLot);
  compareOverlap(seamLot.x,seamLot.z);
  for (const r of plan.streets.filter(r=>r.owner<0)) {
    for (let i=1;i<r.points.length;i++) {
      const a=r.points[i-1],b=r.points[i];
      if (Math.abs(wrapX(a.x)-wrapX(b.x))>W/2 || Math.abs(wrapZ(a.z)-wrapZ(b.z))>D/2) {
        compareOverlap(Math.round(a.x),Math.round(a.z));
      }
    }
  }
});

test('Every monument has a distinct periodic inlay, even with the same palette, width and radius', () => {
  const patterns = new Set<string>();
  for (const { art } of astraPlan(seed).towns) {
    const materials = new Map<number, number>();
    const pattern: number[] = [];
    // Four bays include both the short ticks and the major graduation.
    // Rank colours by first appearance so recolouring cannot pass this check.
    for (let j = 0; j < 20; j++) for (let i = 0; i < 128; i++) {
      const s = (i + .5) / 32, h = (j - 9.5) / 8;
      const tile = mosaicTile(art, s, h);
      assert.ok(tile > 0, art);
      assert.equal(mosaicTile(art, s + 4, h), tile, art);
      assert.equal(mosaicTile(art, s - 4, h), tile, art);
      if (!materials.has(tile)) materials.set(tile, materials.size);
      pattern.push(materials.get(tile)!);
    }
    const key = pattern.join('');
    assert.ok(!patterns.has(key), art);
    patterns.add(key);
  }
  assert.equal(patterns.size, 27);
});

test('All district borders are flush, solid and continuous across the polar origin', () => {
  const designs=new Set<string>();
  for (const t of astraPlan(seed).towns) {
    const edge=Math.min(t.courtX,t.courtZ)-6;
    const x=-Math.round(mosaicRadius(t,edge))-2;
    const c=createCanvas(seed,x,-3,4,6,4,true,()=>0);
    const base=0xabacaf;
    c.boxId(x,0,-3,4,1,6,c.normalMat(base));
    const face:number[]=[];
    for (let i=x;i<x+4;i++) for (let j=-3;j<3;j++) {
      inlay(c,t,i+.5,j+.5,i,j,1,edge,base);
      const key=i-x+(j+3)*4;
      if (c.cells[key]) continue;
      const slab=c.mBricks.get(key);
      assert.ok(slab?.every(Boolean),t.key);
      assert.ok(!c.mBricks.has(key+24));
      face.push(...slab!.subarray(448));
    }
    const colors=new Set(face);
    assert.ok(colors.size>=4,t.key);
    designs.add(face.join(','));
  }
  assert.equal(designs.size,27);
});

test('Archway keeps the whole pedestrian aisle through both piers at each detail level', () => {
  const t=astraPlan(seed).towns.find(t=>t.art==='arches')!;
  const width=20,depth=24,layer=width*depth;
  for (const near of [false,true]) {
    const {cells,mBricks}=rasterizeAstra(buildAtomicConfig(seed,t.x,t.z,width,depth),near,!near);
    for (let i=0;i<width;i++) for (let j=0;j<depth;j++) {
      const index=i+j*width+(t.y-1)*layer;
      for (let u=0;u<8;u++) {
        const x=Math.abs(i-width/2+(u+.5)/8);
        if (x>2.5) continue;
        assert.ok(cells[index] || mBricks.get(index)?.every(Boolean));
        for (let y=1;y<=4;y++) {
          const k=index+y*layer;
          assert.equal(cells[k],0);
          assert.ok(!mBricks.get(k)?.some((v,k)=>!!v && (k&7)===u));
        }
      }
    }
    // The centre is open but all six feet must still have a landing.
    for (const b of castSculpture(t.art,t.monumentHeight,near?8:4)) {
      for (let i=0;i<b.data.length;i+=2) {
        const pos=b.data[i],res=near?8:4;
        if (b.y+((pos>>5)&31)!==0) continue;
        const x=b.x+(pos&31),z=b.z+(pos>>10);
        const u=Math.floor(x/res)+width/2, v=Math.floor(z/res)+depth/2;
        assert.ok(u>=0 && u<width && v>=0 && v<depth);
        const k=u+v*width+(t.y+2)*layer;
        assert.ok(cells[k] || mBricks.get(k)?.[448+(x&7)+8*(z&7)]);
      }
    }
  }
});

test('Laybys have a level floor, a drivable apron, and an open view from both scopes', () => {
  const plan=astraPlan(seed);
  assert.equal(new Set(plan.laybys.map(s=>s.kind)).size,5);
  assert.equal(new Set(plan.laybys.map(s=>s.kind+'-'+s.variant)).size,plan.laybys.length);
  for (const stop of plan.laybys) {
    const {x,z,y,halfWidth:w,halfDepth:d}=stop,f=directions[stop.facing];
    const point=(u:number,v:number)=>({x:x+u*f.z-v*f.x,z:z-u*f.x-v*f.z});
    for (const u of [.5-w,0,w-.5]) for (const v of [.5-d,0,d-.5]) {
      const p=point(u,v),s=plan.sample(p.x,p.z);
      assert.equal(s.road,stop.road);
      assert.equal(s.span,null);
      assert.equal(Math.round(s.height),y);
    }
    const centre=point(0,-d-4),patch=tile(centre.x,centre.z);
    for (const u of [-2,0,2]) {
      let last=y*8;
      for (let j=-4;j<=64;j++) {
        const p=point(u,-d-j/8),a=Math.floor((p.x-centre.x+12)*8),b=Math.floor((p.z-centre.z+12)*8);
        const col=(a>>3)+(b>>3)*24;
        let top=0;
        for (let h=(y-3)*8;h<=(y+3)*8;h++) {
          const key=col+(h>>3)*576;
          if (patch.cells[key] || patch.mBricks.get(key)?.[(a&7)+((b&7)<<3)+((h&7)<<6)]) top=h+1;
        }
        assert.ok(top>0 && Math.abs(last-top)<=2, stop.kind+' '+stop.id+' at '+j);
        last=top;
      }
    }
    if (stop.kind==='overlook') {
      for (const u of [-4,4]) for (const dist of [6,12,20,32,48,64]) {
        const p=point(u,dist+d);
        assert.ok(plan.sample(p.x,p.z).terrain<=y+dist*.09+1);
      }
    }
    if (Math.abs(wrapZ(z))>D/2-d || Math.abs(wrapX(x))>W/2-w) compareOverlap(x,z);
  }
});

test('The four quarter-metre fragments reconstruct the entire meridian sculpture without double writes', () => {
  const t=astraPlan(seed).towns[15];
  const source=castSculpture(t.art,t.monumentHeight,4);
  const pack=(x:number,y:number,z:number)=>((x+128)*256+y)*256+z+128;
  const expected=new Map<number,number>();
  for (const b of source) for (let i=0;i<b.data.length;i+=2) {
    const p=b.data[i],v=b.data[i+1];
    expected.set(pack(b.x+(p&31),b.y+((p>>5)&31),b.z+(p>>10)),v>>>8);
  }
  assert.ok(expected.size>20000);
  for (const x of [0,31]) for (const z of [0,3]) {
    const bricks=new Map<number,{origin:[number,number,number];spans:number[]}>();
    appendMonumentBricks(bricks,seed,x,z);
    assert.ok(bricks.size);
    for (const {origin,spans} of bricks.values()) {
      for (let i=0;i<spans.length;i+=4) {
        const a=spans[i];
        const dx=4*origin[0]+(a&63)-(x===31?2048:0);
        const dy=4*(origin[1]-t.y-3)+((a>>6)&63);
        const dz=4*origin[2]+(a>>12)-(z===3?2048:0);
        const key=pack(dx,dy,dz);
        assert.equal(expected.get(key),spans[i+3]&0xffffff);
        expected.delete(key);
      }
    }
  }
  assert.equal(expected.size,0);
});

test('The crossing visits begin just before a real wrap in the advertised terrain', () => {
  const crossings=astraCrossings(seed);
  assert.equal(new Set(crossings.map(s=>s.key)).size,4);
  assert.equal(astraArrival(seed,'seam-unknown'),undefined);
  for (const {key,axis,at,road,next} of crossings) {
    const p=along(road,at-12),v=astraArrival(seed,key)!;
    assert.ok(Math.hypot(wrapX(v.x-W/2-p.x),wrapZ(v.z-D/2-p.z))<1e-6);
    const sector=(s:number)=>Math.floor(along(road,s)[axis]/(axis==='x'?W:D)+.5);
    assert.notEqual(sector(at-1),sector(at+1));
    const span=road.spans.find(s=>s.start<=at && s.end>=at);
    if (key==='seam-bridge') assert.equal(span?.tunnel,false);
    if (key==='seam-tunnel') assert.equal(span?.tunnel,true);
    if (key==='seam-bend') {
      assert.ok(next && next-at<30);
      assert.equal(sector(at+1),sector(next-1));
      assert.equal(sector(at-1),sector(next+1));
    }
  }
});

test('All destinations stand on stable, unobstructed ground and face their own sculpture', () => {
  assert.equal(astraArrival(seed,'not-a-place'),undefined);
  assert.equal(astraArrival(seed,'stop-0'),undefined);
  assert.equal(astraArrival(seed,'stop-99'),undefined);
  const rest=astraPlan(seed).laybys.map(s=>'stop-'+(s.id+1));
  for (const key of ['orchard','skyway','pass',...astraCrossings(seed).map(v=>v.key),...astraSites(seed).map(t=>t.key),...rest]) {
    const a=astraArrival(seed,key)!;
    assert.ok(a && a.x>=0 && a.x<W && a.z>=0 && a.z<D && a.y>0);
    const x=a.x-W*.5,z=a.z-D*.5;
    const t=astraPlan(seed).towns.find(t=>t.key===key);
    if (t) {
      const u=wrapX(t.x-x),v=wrapZ(t.z-z),r=Math.hypot(u,v);
      assert.ok((-u*Math.sin(a.yaw)-v*Math.cos(a.yaw))/r>.999);
      assert.equal(a.y,t.y);
    }
    const m=tile(Math.floor(x),Math.floor(z),6,6);
    for (const dx of [-.26,0,.26]) for (const dz of [-.26,0,.26]) {
      const qx=Math.floor(8*(3+x-Math.floor(x)+dx)),qz=Math.floor(8*(3+z-Math.floor(z)+dz));
      const occupied=(y:number)=>{
        const i=(qx>>3)+(qz>>3)*6+(y>>3)*36;
        return m.cells[i] || m.mBricks.get(i)?.[(qx&7)+((qz&7)<<3)+((y&7)<<6)];
      };
      const y=Math.floor(a.y*8);
      assert.ok(occupied(y-1)||occupied(y-2)||occupied(y-3)||occupied(y-4),key);
      for (let h=y+1;h<=y+15;h++) assert.ok(!occupied(h),key);
    }
  }
});

test('A kerb light cannot obstruct a diagonal walking path, including at the wrap', () => {
  const plan=astraPlan(seed);
  let checked=0;
  for (const t of plan.towns.filter(t=>t.key==='foundry'||t.key==='meridian')) {
    for (const road of t.streets.filter(r=>r.kind==='trail')) {
      const count=Math.floor(road.length/18);
      for (let i=0;i<count;i++) {
        const s=road.length*(i+.5)/count,p=along(road,s);
        const x=Math.floor(p.x),z=Math.floor(p.z);
        const m=tile(x,z,8,8);
        for (let ds=-.75;ds<=.75;ds+=.125) {
          const q=along(road,s+ds);
          for (const side of [-.84,.84]) {
            const u=q.x-q.tz*side*road.radius,v=q.z+q.tx*side*road.radius;
            assert.ok(!plan.clearsPavement(u+W,v-D,.5625));
            const mx=Math.floor((u-x+4)*8),mz=Math.floor((v-z+4)*8);
            const k=(mx>>3)+(mz>>3)*8;
            for (let h=t.y*8+2;h<t.y*8+16;h++) {
              const at=k+(h>>3)*64;
              assert.ok(!m.cells[at]&&!m.mBricks.get(at)?.[(mx&7)+((mz&7)<<3)+((h&7)<<6)],
                t.key+' / '+road.id+' / '+(s+ds));
            }
            checked++;
          }
        }
      }
    }
  }
  assert.ok(checked>0);
});

test('Bridges suspend the carriageway, and tunnels keep a roof over a clear passage', () => {
  const plan=astraPlan(seed);
  for (const style of ['cable','beam','arches','tunnel']) {
    const works=plan.streets.flatMap(r=>r.spans.map(s=>({r,s})))
      .filter(({s})=>(s.tunnel?'tunnel':s.style)===style);
    assert.ok(works.length>=2);
    for (const {r,s} of works.slice(0,2)) {
      const samples=Array.from({length:31},(_,i)=>along(r,s.start+(s.end-s.start)*(i+1)/32));
      const point=samples.find(p=>{
        const q=plan.sample(p.x,p.z);
        const n=(q.arc-s.start)*s.bays/(s.end-s.start);
        return s.tunnel || (Math.abs(n-Math.round(n))>.4 && p.y>q.terrain+7
          && Math.abs(Math.min(q.arc-s.start,s.end-q.arc)-(s.end-s.start)*.25)>3);
      });
      assert.ok(point);
      const x=Math.floor(point.x),z=Math.floor(point.z),h=Math.round(point.y);
      const a=tile(x,z,8,8);
      const cell=(y:number)=>a.cells[4+4*8+y*64];
      assert.ok(cell(h-2));
      for (let i=1;i<=4;i++) assert.equal(cell(h+i),0);
      if (s.tunnel) assert.ok(cell(h+9)||cell(h+8));
      else assert.equal(cell(h-5),0);
    }
  }
});
