import { createCanvas, type AtomicCanvas } from '../atomic/AtomicCanvas.ts';
import type { AtomicConfig } from '../atomic/AtomicRaster.ts';
import { ahash, ATOMIC_D, ATOMIC_W, centered, clamp, pnoise } from '../atomic/AtomicPlan.ts';
import { groundCover, insidePark, landscapes } from './AstraGardens.ts';
import { monuments } from './AstraMonuments.ts';
import { roadsideStops } from './AstraLaybys.ts';
import { buildings } from './AstraBuildings.ts';
import { astraPlan, blankSample, directions, laybyMargin, lotMargin, type AstraPlan, type RoadSample } from './AstraPlan.ts';
import { inCourt, layStreet, paints, streetFurniture } from './AstraStreets.ts';
import { astraCover, ASTRA_LAKE, MEADOW } from './AstraTerrain.ts';
import { gardenTrees, placeAstraStamps } from './AstraStamps.ts';

const foliage = [
  [0x1d301d,0x2e4221,0x445928,0x556824],
  [0x3f511a,0x5b6823,0x747d22,0x8d9037],
  [0x3d4e1e,0x536321,0x687221,0x78802d],
  [0x1f342b,0x284534,0x395539,0x506337],
  [0x5c3b19,0x864519,0xaf6620,0xd38b32], // Sorbus on the warm woodland edge
  [0x31422b,0x515e25,0x7d8126,0xaa992e], // larch
  [0x173139,0x254541,0x385e4c,0x5e7952], // cool valley conifer
];

function groves(c: AtomicCanvas, plan: AstraPlan) {
  const wood = c.normalMat(0x685135);
  const leaves = foliage.map(ramp => ramp.map(color => c.normalMat(color)));
  const tree = (x: number, z: number, h: number, r: number, kind: number, salt: number) => {
    if (!c.near(x,z,r+2)) return;
    const s=plan.sample(x,z);
    if (s.road && s.distance<s.road.radius+s.road.verge+r+.875) return;
    if (plan.laybysAt.at(x,z).some(stop=>laybyMargin(stop,x,z)<r+6)) return;
    for (const stop of plan.viewpoints.at(x,z)) {
      const f=directions[stop.facing],dx=centered(x-stop.x,ATOMIC_W),dz=centered(z-stop.z,ATOMIC_D);
      const v=-dx*f.x-dz*f.z;
      if (v>0 && v<74 && Math.abs(dx*f.z-dz*f.x)<7+v*.12 && s.height+h>stop.y+1) return;
    }
    // Leave the town's two-sided name board visible from both lanes.
    if (s.road && s.road.owner<0 && s.road.from>=0 && s.distance<14+r &&
        Math.abs(Math.min(s.arc,s.road.length-s.arc)-20)<r+5) return;
    if (s.town && (inCourt(s.town,x,z) || insidePark(plan,x,z,r+1)
      || plan.lotsAt.at(x,z).some(l=>lotMargin(l,x,z)<r+1.25) || c.hashAt(x,z,28)<.41)) return;
    const base = c.terrainAt(x,z)+1;
    if (base < ASTRA_LAKE + 1 || base > 109) return;
    if (x < -590 && x > -1240 && base > 68 && c.hashAt(x,z,800) < (base-68)/25) return;
    const fir = kind===3 || kind===5 || kind===6, shrub = kind===2;
    const wild=Math.abs(centered(x,ATOMIC_W))>675 || Math.abs(centered(z,ATOMIC_D))>514;
    const verge=wild && s.road && s.distance<s.road.radius+s.road.verge+14;
    if (c.includeDetails && (verge && (fir||shrub) ||
        x>=-90 && x< -62 && z>=-35 && z<7 && (fir||kind===0))) {
      // Fine needles along the near bank: sparse fluttering tips on a
      // tiered crown, avoiding a single metre-wide pole at the apex.
      const cx=x+.5, cz=z+.5;
      const trunk=(fir && h>=12) ? .25 : .125;
      c.microBox(cx-trunk,base,cz-trunk,cx+trunk,base+h*.88,cz+trunk,c.pack(0x544538));
      for (let k=0;k<=4*h;k++) {
        const v = k/(4*h);
        if (v<.12) continue;
        const extent = Math.max(.08,r*(fir ? (1-v)*(.82-(k%7)*.055) : Math.sin(v*Math.PI)**.45*.69));
        const n = Math.ceil(extent*4);
        for (let i=-n;i<=n;i++) for (let j=-n;j<=n;j++) {
          const a = ahash(i+k*37,j,salt,c.seed);
          if (i*i+j*j > extent*extent*16*(.57+.62*a)) continue;
          const color = foliage[kind][Math.floor(clamp(v*.52+a*.50-.1*j/n,0,.999)*4)];
          const px=cx+i*.25, pz=cz+j*.25;
          c.microBox(px-.125,base+k*.25,pz-.125,px+.125,base+k*.25+.25,pz+.125,c.pack(color));
          if (a>.76 && i*i+j*j>extent*extent*10) {
            const dx=Math.sign(i)*.125,dz=Math.sign(j)*.125;
            c.microBox(px+dx-.125,base+k*.25+.125,pz+dz-.125,px+dx+.125,base+k*.25+.375,pz+dz+.125,c.pack(color));
          }
        }
      }
      return;
    }
    const crown = Math.floor(h*(shrub ? 0 : fir ? .12 : .21));
    if (c.includeDetails && verge && !shrub) {
      c.microBox(x+.25,base,z+.25,x+.75,base+crown+.5,z+.75,c.pack(0x5b4230));
      for (const a of [-1,1]) {
        c.microLine(x+.5,base+crown*.6,z+.5,x+.5+a*r*.65,base+crown+2,z+.5+a*.5,c.pack(0x61432c),2);
      }
    } else if (!shrub) {
      for (let y=0;y<=crown;y++) c.putIfAir(x,base+y,z,wood);
    }
    for (let y = crown; y < h; y++) {
      const v = (y - crown + .5) / (h - crown);
      const radius = Math.max(.37, r*(fir ? (1-v)*(.96 - (y%3)*.13)
        : kind === 0 ? (1-v*v)*.88 : Math.sqrt(Math.max(0,4*v*(1-v)))));
      const size = Math.ceil(radius);
      for (let i = -size; i <= size; i++) for (let j = -size; j <= size; j++) {
        const a = ahash(i+y*19,j,salt,c.seed);
        if (i*i+j*j > radius*radius*(.63+.67*a)) continue;
        const t = clamp(.15 + v*.47 + a*.39 - .11*j/r,0,.999);
        const shade=Math.floor(4*t);
        c.putIfAir(x+i,base+y,z+j,leaves[kind][shade]);
        if (c.includeDetails && verge && i*i+j*j>=(radius-.68)**2) {
          const dx=Math.sign(i)*.375,dz=Math.sign(j)*.375;
          const qx=x+i+.5+dx,qz=z+j+.5+dz,qy=base+y+.125+.25*Math.floor(a*3);
          c.microBox(qx-.375,qy-.25,qz-.375,qx+.375,qy+.25,qz+.375,c.pack(foliage[kind][shade]));
          c.microBox(qx-.25,qy,qz-.25,qx+.25,qy+.5,qz+.25,c.pack(foliage[kind][Math.min(3,shade+1)]));
        }
      }
    }
  };
  if (c.near(-275,-120,238,352)) {
    const a = gardenTrees();
    for (let i = 0; i < a.length; i += 5) {
      const x = Math.round(a[i]/4), z = Math.round(a[i+1]/4);
      if (!c.near(x,z,10)) continue;
      tree(x,z,Math.max(1,Math.round(a[i+2]/4)),clamp(a[i+3]/8,.52,7),a[i+4],i);
    }
  }
  // The wilderness and its shelter belts repeat at the simulation seams.
  for (let i = (c.ox-8) >> 3; i <= (c.X1+8) >> 3; i++) for (let j = (c.oz-8) >> 3; j <= (c.Z1+8) >> 3; j++) {
    const x = i*8+Math.floor(c.hashAt(i*8,j*8,7)*8);
    const z = j*8+Math.floor(c.hashAt(i*8,j*8,8)*8);
    const cx = centered(x,ATOMIC_W), cz = centered(z,ATOMIC_D);
    if (cx < 8 && cx > -469 && Math.abs(cz) < 55 - cx*.72) continue;
    if (Math.hypot(cx,cz)<25) continue;
    const dense = pnoise(cx,cz,64,890,c.seed);
    if (c.hashAt(x,z,74) > (dense-.28)*1.9) continue;
    let h = 6+Math.floor(c.hashAt(x,z,73)*12);
    const chance=c.hashAt(x,z,76);
    let kind=chance<.79?3:1;
    if (Math.abs(cx)>675 || Math.abs(cz)>514) {
      // Let entire slopes share a palette. A change of chunk or a crossing
      // of either seam must not switch the species at a tree's root.
      const damp=pnoise(cx,cz,512,2417,c.seed);
      const copse=pnoise(cx,cz,128,763,c.seed);
      const high=c.terrainAt(x,z)>75;
      if (damp<.25) {
        if (chance<.45) continue;
        kind=chance<.84?2:5;
        h=kind===2?2+Math.floor(c.hashAt(x,z,51)*3):Math.floor(h*.76);
      } else if (high || damp>.63) kind=chance<.24?3:6;
      else if (copse>.61) kind=chance<.33?4:chance<.81?5:1;
      else if (copse<.38) kind=chance<.19?6:1;
      else kind=chance<.45?3:chance<.8?1:0;
    }
    tree(x,z,h,kind===2?h*.44:h*.20,kind,cx*713+cz);
  }
}

/** Complete the viaduct beyond the original view: a covered hill portal to
 * the north and a lake station with a glazed lift and two island platforms. */
function monorail(c: AtomicCanvas) {
  const station = c.near(-56,-106,60,17), portal = c.near(-274,-267,23,38);
  if (!station && !portal) return;
  const stone = c.normalMat(0xc7ba9c), trim = c.normalMat(0xf2e2bd), soffit = c.normalMat(0x86765e);
  const steel = c.normalMat(0x454b4d), rail = c.normalMat(0x9a8f82), glass = c.normalMat(0x41617a);
  const scarlet = c.normalMat(0xb22813), yellow = c.normalMat(0xf2b13f);
  function pier(x: number,z: number,y: number) {
    const base = c.terrainAt(x,z)-1;
    c.boxId(x-2,base,z-2,5,4,5,soffit);
    c.boxId(x-1,base+4,z-1,3,y-base-5,3,stone);
    for (const side of [-1,1]) c.boxId(x-1,base+4,z+side,1,y-base-5,1,trim);
    c.boxId(x-2,y-3,z-2,5,2,5,stone);
    c.boxId(x-2,y-1,z-3,5,1,7,trim);
  }
  if (station) {
    for (let x=-109; x<2; x++) {
      const t = Math.min(1,(x+109)/48);
      const z = -109+Math.round(5*t*(2-t)), y = 59+Math.round(4*t*(2-t));
      c.boxId(x,y,z-2,1,1,5,soffit);
      c.boxId(x,y+1,z-2,1,1,5,trim);
      c.boxId(x,y+2,z-1,1,1,3,rail);
      c.put(x,y+2,z,steel);
      if (x === -94 || x === -70 || (x+54)%18 === 0 && x>=-54) pier(x,z,y);
      if (x < -61) continue;
      const arch = (x+60)%10 === 0;
      for (const side of [-1,1]) {
        c.boxId(x,y,side<0 ? z-9 : z+3,1,2,7,stone);
        c.boxId(x,y+2,side<0 ? z-9 : z+3,1,1,7,trim);
        c.put(x,y+2,z+side*3,yellow);
        c.put(x,y+1,z+side*10,scarlet);
        if (arch) c.boxId(x,y-1,z+side*9,1,11,1,trim);
        else for (const h of [3,4]) c.put(x,y+h,z+side*9,h===4 ? rail : glass);
        for (let j=1;j<=11;j++) {
          const h = 13-Math.round(j*j*.032);
          c.put(x,y+h,z+side*j,arch || j === 11 ? trim : j<4 ? glass : stone);
          if (arch && j>=7) c.boxId(x,y+9,z+side*j,1,h-8,1,trim);
        }
      }
      c.put(x,y+13,z,scarlet);
    }
    for (const x of [-51,-10]) {
      const z = -98, ground = c.terrainAt(x,z)-1;
      c.boxId(x-4,ground,z-3,9,3,7,stone);
      for (let y=ground+3;y<66;y++) {
        c.boxId(x-3,y,z-2,7,1,5,(y%9===1) ? trim : glass);
        for (const side of [-1,1]) c.boxId(x+3*side,y,z-2,1,1,5,stone);
        c.put(x,y,z+3,scarlet);
      }
    }
    c.boxId(1,65,-106,1,2,5,scarlet);
    for (let i=0;i<4;i++) c.put(1,66,-105+i, i%2 ? trim : scarlet);
  }
  if (portal) {
    for (const [x,z,y] of [[-267,-232,28],[-273,-257,27],[-278,-276,26]]) pier(x,z,y);
    for (let z=-278;z>=-300;z--) {
      const x = -279+Math.round((z+278)*.24);
      c.boxId(x-2,25,z,5,1,1,soffit);
      c.boxId(x-2,26,z,5,1,1,trim);
      c.boxId(x-1,27,z,3,1,1,steel);
      if (z > -283) continue;
      const front = z === -283;
      c.boxId(x-5,23,z,11,14,1,front ? trim : stone);
      for (let i=-3;i<=3;i++) for (let y=28;y<36-Math.floor(i*i/4);y++) {
        if (z > -300) c.clear(x+i,y,z);
        else c.put(x+i,y,z,steel);
      }
      if (front) c.boxId(x-6,37,z,13,1,1,scarlet);
    }
  }
}

function flowers(c: AtomicCanvas, x: number, y: number, z: number) {
  // Dense only in walking range of the orchard. Hash the world positions,
  // including those outside the tile, so boundary-crossing sprays match.
  const seed = c.seed;
  const near = x > -50 && x < 8 && Math.abs(z) < 43;
  const patch = pnoise(x,z,8,77,seed), thick = near ? 4+Math.floor(patch*12) : 2;
  const border = x > -10 ? 1 : x > -17 ? 2 : 3;
  const poppies = near && x < -7 && x > -43 && Math.abs(z-.23*x-5) < 3.2 + 4*patch;
  const colors = [0xf02d16,0xb9200b,0xff4722,0xffedc6,0xf1bc33,0xfef4e5,0xe6e8fa];
  const stem = c.pack(0x55631c);
  for (let i = 0; i < thick; i++) {
    const u = ahash(x,z,321+i*7,seed), v = ahash(x,z,322+i*7,seed);
    const h = ahash(x,z,323+i*7,seed);
    const px = x+u, pz = z+v, count = 1+Math.floor(h*(near ? border : 2));
    const flower = ahash(x,z,324+i*7,seed) < (poppies ? .107+.224*patch : near ? .047+.32*patch*patch : .17);
    const blade = flower ? stem : c.pack(MEADOW[Math.min(6, Math.floor((h+v)*3)+(x < -10 ? 1 : 0))]);
    for (let k = 0; k < count; k++) c.microIfEmpty(px,y+k/8,pz,blade);
    if (!flower) continue;
    const petal = c.pack(colors[Math.floor(ahash(x,z,325+i*7,seed)*(poppies ? 5 : colors.length))]);
    c.microIfEmpty(px,y+count/8,pz,petal);
    if (poppies && h > .91) {
      const dx = u < .5 ? .125 : -.125, dz = v < .5 ? .125 : -.125;
      c.microIfEmpty(px+dx,y+count/8,pz,petal);
      c.microIfEmpty(px,y+count/8,pz+dz,c.pack(h > .93 ? 0xffb920 : 0xe44215));
    }
  }
}

/** Roll the last metre of turf over the edge of the orchard in eight
 * courses. All the clumps and seed heads root in the same local surface. */
function orchardLip(c:AtomicCanvas) {
  const grasses=[0x495718,0x5f6a1c,0x697728,0x79852e,0x9b9231,0xb3a946].map(x=>c.pack(x));
  const blooms=[0xae2913,0xc82c0e,0xe33c11,0xeab624,0xf5e3c4,0xd0901c].map(x=>c.pack(x));
  for (let x=Math.max(c.ox,-13);x<Math.min(-2,c.X1);x++) {
    for (let z=Math.max(c.oz,-9);z<Math.min(9,c.Z1);z++) {
      const y=c.terrainAt(x,z)+1;
      if (c.getW(x,y,z)) continue;
      for (let i=0;i<8;i++) for (let j=0;j<8;j++) {
        const X=x*8+i,Z=z*8+j,px=(X+.5)/8,pz=(Z+.5)/8;
        const r=ahash(X,Z,461,c.seed),q=ahash(X,Z,462,c.seed);
        const cover=pnoise(px,pz,2,881,c.seed), tuft=pnoise(px,pz,1,213,c.seed);
        const mx=X-c.ox*8,mz=Z-c.oz*8;
        const soil=34.48+px*.23+Math.min(.33,pz*.08)+.14*(tuft-.5)+.08*r;
        const top=8*y+Math.round(8*clamp(soil-y,0,.875));
        const shade=Math.floor(clamp(cover*1.9+tuft*1.4+r*.83,0,3.95));
        const grass=grasses[shade];
        for (let k=8*y;k<top;k++) c.microRawIfEmpty(mx,k,mz,grass);
        const chance=clamp(cover*.6+tuft*.44-.16,.09,.66);
        if (q>chance) continue;
        const h=1+Math.floor(r*tuft*(px>-5?2.25:4.62));
        for (let k=0;k<h;k++) c.microRawIfEmpty(mx,top+k,mz,grasses[Math.min(5,shade+k)]);
        if (px<-5.8 && h>1 && ahash(X,Z,463,c.seed)<.21) {
          const petals=blooms[Math.floor(ahash(X,Z,464,c.seed)*6)];
          c.microRawIfEmpty(mx,top+h,mz,petals);
        }
      }
    }
  }
}

function orchard(c: AtomicCanvas,plan: AstraPlan) {
  if (!c.includeDetails || !c.near(-24,4,122,108)) return;
  // Extend the three actual trunk sockets down to the stepped meadow.
  for (const [x,z,top,r] of [[-15.89,14.12,31.1,.66],[-25.2,18.94,28.8,.45],[-33.06,25.76,28.68,.27]]) {
    if (!c.near(x,z,2)) continue;
    const base = c.terrainAt(x,z)+.35;
    for (let y=base; y<top; y+=.125) {
      const u = (y-base)/(top-base);
      const mark = ahash(Math.floor(x),Math.floor(y*5),Math.floor(z),c.seed);
      const radius = (.85 + .26*(1-u))*r;
      const bark = c.pack(mark < .18 ? 0x3b3222 : mark < .35 ? 0x9c886d : 0xd6cdb5);
      c.microBox(x-radius,y,z-radius,x+radius,y+.125,z+radius,bark);
    }
  }
  const wood = c.pack(0x483426);
  const spray = (x:number,y:number,z:number, spread:number, salt:number) => {
    if (!c.near(x,z,spread+1)) return;
    for (let i=0;i<250;i++) {
      const dx = ahash(i,2,salt,c.seed)*2-1, dz = ahash(i,3,salt,c.seed)*2-1;
      const dy = ahash(i,4,salt,c.seed)*2-1;
      if (dx*dx+dz*dz+dy*dy>1) continue;
      const light = clamp(.42+.34*dy-.19*dz+.27*ahash(i,5,salt,c.seed),0,.99);
      const color = [0x212910,0x35471a,0x526217,0x718122,0xb5a937][Math.floor(light*5)];
      const px=x+spread*dx, py=y+spread*dy*.72, pz=z+spread*dz;
      c.microIfEmpty(px,py,pz,c.pack(color));
      if (i%3) c.microIfEmpty(px+.125,py,pz,c.pack(color));
    }
  };
  for (const [x,z] of [[-9.7,8.95],[-12.1,10.4],[-14.7,12.5],[-18.5,15.3],[-8.1,6.4]]) {
    if (!c.near(x,z,3)) continue;
    const y = c.terrainAt(x,z)+1;
    for (let i=0;i<7;i++) {
      const u = x+Math.sin(i*2.4)*.86, v=z+Math.cos(i*2.4)*.91, top=y+.24+(i%3)*.155;
      c.microLine(x,y-.12,z,u,top,v,wood);
      spray(u,top,v,.53,71+i);
    }
  }
  if (c.near(-17,11,8,10)) {
    for (let i=0;i<15;i++) {
      const u = -17.1+(i%3)*.7, z = 15-i*.56;
      const y = 40.4+Math.sin(1.23*i)*.89+i*.044;
      c.microLine(-16.6,41.9,12.72,u,y,z,wood);
      spray(u,y,z,.79,41+i);
    }
  }
  // Poppy cups along the sunlit rim of the overlook. The stalks, leaves,
  // dark seed heads and folded petals are all individual construction cells.
  for (const [sx,sz,h] of [[-5.72,4.61,.96],[-6.3,4.44,.74],[-6.73,4.31,.91],[-7.8,5.83,.72],
    [-8.6,5.98,.75],[-9.2,6.37,.82],[-9.4,4.83,.54],[-11.6,3.6,.62],[-10.2,3.7,.46]]) {
    if (!c.near(sx,sz,1)) continue;
    // Anchor in world coordinates so micro-line rounding is tile independent.
    const x = (Math.floor(sx*8)+.5)/8, z = (Math.floor(sz*8)+.5)/8;
    const stem = c.pack(0x46521b), base = c.terrainAt(x,z)+1;
    const y = base + Math.round(h*8)/8, u = x + .125;
    c.microLine(x,base,z+.125,u,y,z,stem);
    c.microLine(x,base+.125,z+.125,x-.25,y-.25,z+.25,c.pack(0x72792b));
    c.microLine(x,base+.125,z+.125,x+.25,y-.25,z-.125,c.pack(0x8f9232));
    c.micro(u,y,z,c.pack(0x4e210b));
    c.micro(u+.125,y,z,c.pack(0xde3113));
    c.micro(u-.125,y+.125,z,c.pack(0xff5120));
    c.micro(u,y+.125,z-.125,c.pack(0xff4926));
    c.micro(u,y,z+.125,c.pack(0xa6190a));
  }
  // Weathered granite slabs marking the edge of the overlook.
  for (const [x,z,y,rx,rz,ry] of [[-5.42,3.44,33.06,1.12,1.27,.95],[-5.19,2.73,33,.81,.75,.87],
    [-5.13,1.77,32.82,.61,.51,.78],[-9.8,7.1,32.8,1.1,1.2,.96],[-14.6,.9,31.23,1.05,.96,.7]]) {
    if (!c.near(x,z,2)) continue;
    for (let i=-rx; i<rx; i+=.125) for (let j=-rz; j<rz; j+=.125) {
      const v = (i/rx)**2 + (j/rz)**2;
      if (v>1) continue;
      const noise = ahash(Math.floor((x+i)*8),Math.floor((z+j)*8),29,c.seed);
      const height = y + Math.sqrt(1-v)*ry - j*.16 + noise*.16;
      for (let k = Math.round((y-.85)*8); k < Math.floor(height*8); k++) {
        const stratum = (Math.floor(x*8+i*4+j*3+k*2) & 7);
        const color = stratum === 0 ? 0xbcb2a5 : noise<.18 ? 0x686048 : stratum<4 ? 0x807975 : 0x524e4d;
        c.microIfEmpty(x+i,k/8,z+j,c.pack(color));
      }
    }
  }
  if (c.near(-7,0,7,10)) orchardLip(c);
  for (let x = c.ox; x < c.X1; x++) for (let z = c.oz; z < c.Z1; z++) {
    if (x < -117 || x > 42 || Math.abs(z)>79 || (Math.abs(x)<2 && Math.abs(z)<2)) continue;
    const base = c.terrainAt(x,z)+1;
    if (base <= ASTRA_LAKE || c.getW(x,base,z)) continue;
    if (x < -61 && z< -14) continue;
    if (x > -4 && x < 5 && Math.abs(z)<5) continue;
    if (x>=-13 && x< -2 && z>=-9 && z<9 || x > -7 && x < 5 && z < 4) continue;
    const s=plan.sample(x,z);
    if (s.road && s.distance<s.road.radius+s.road.verge+.25) continue;
    flowers(c,x,base,z);
  }
}

export function rasterizeAstra(config: AtomicConfig, includeDetails: boolean, surface = false) {
  const { sizeX: width, sizeZ: depth, seed } = config;
  const ox = Math.floor(centered(config.offsetX,ATOMIC_W) - width/2);
  const oz = Math.floor(centered(config.offsetZ,ATOMIC_D) - depth/2);
  const ceiling = Math.min(config.yCutoff,config.sizeY);
  const plan=astraPlan(seed), scratch=blankSample();
  const height = (x:number,z:number) => Math.fround(plan.sample(x,z,scratch).height);
  const c = createCanvas(seed,ox,oz,width,depth,ceiling,includeDetails,(x,z)=> Math.round(height(x,z))-1);
  const { cells, layer, palette, tmap } = c;
  const stone = c.normalMat(0x655f56,true), earth = c.normalMat(0x6c583b,true);
  const stride = width + 2, grid = new Float32Array(stride*(depth+2));
  const paint=paints(c), streets:(RoadSample|undefined)[]=new Array(layer);
  for (let z = -1; z <= depth; z++) for (let x = -1; x <= width; x++) {
    grid[x+1+(z+1)*stride] = plan.sample(ox+x,oz+z,scratch).terrain;
    if (x<0 || z<0 || x>=width || z>=depth) continue;
    if (!scratch.apron && !plan.laybysAt.at(x+ox,z+oz).some(stop=>laybyMargin(stop,x+ox,z+oz)<1)) {
      groundCover(c,ox+x,oz+z,scratch);
    }
    if (scratch.apron || (scratch.road &&
      scratch.distance<=scratch.road.radius+scratch.road.verge+.375) ||
      (scratch.town && inCourt(scratch.town,ox+x+.5,oz+z+.5))) {
      streets[x+z*width]={...scratch};
    }
  }
  for (let z = 0; z < depth; z++) for (let x = 0; x < width; x++) {
    const i = (z+1)*stride+x+1, col = z*width+x;
    const h = Math.min(ceiling, Math.round(grid[i]));
    const slope = Math.hypot(grid[i+1]-grid[i-1], grid[i+stride]-grid[i-stride])*.5;
    const cap = c.normalMat(astraCover(ox+x,oz+z,h,slope,seed),true);
    tmap[col] = h-1;
    const rock = h > 83 || slope > 1.4;
    for (let y=0; y<h; y++) cells[col+y*layer] = y<h-5 ? stone : (rock || y===h-1 ? cap : earth);
    const s=streets[col];
    if (s) {
      tmap[col]=Math.round(Math.fround(s.height))-1;
      layStreet(c,ox+x,oz+z,h,s,paint);
    }
  }
  placeAstraStamps(c,surface);
  monorail(c);
  buildings(c,plan);
  monuments(c,plan,surface);
  landscapes(c,plan);
  streetFurniture(c,plan);
  roadsideStops(c,plan);
  groves(c,plan);
  orchard(c,plan);
  return { width,depth,ceiling,halo:0,cells,palette,mBricks:c.mBricks };
}
