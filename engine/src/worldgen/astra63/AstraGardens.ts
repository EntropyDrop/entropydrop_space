import { ahash, clamp, pnoise } from '../atomic/AtomicPlan.ts';
import type { AtomicCanvas } from '../atomic/AtomicCanvas.ts';
import { along, lotMargin, type AstraPlan, type Park, type RoadSample, type Town } from './AstraPlan.ts';
import { wrapX, wrapZ } from './AstraSites.ts';
import { Frame, brass, iron, ivory, livery, onCanvas } from './AstraKit.ts';
import { inCourt } from './AstraStreets.ts';
import { mosaicRadius } from './AstraMosaic.ts';

const crowns=[
  [0x243726,0x385735,0x5d803b,0x7a913b], // elm
  [0x243827,0x315235,0x42652d,0x657d32], // columnar
  [0x3b4d1c,0x597020,0x7c8f28,0x9eaa42], // orchard
  [0x594322,0x89521f,0xbe6a21,0xe49529], // mountain ash
  [0x603432,0x9d4846,0xd47162,0xea9580], // flowering
  [0x2a4526,0x45662c,0x647e36,0x8fa844], // birch
];
/** A spindle of short overlapping sprays. Keep the taper and the broken
 * outline in the local tree grid, including when a chunk cuts the crown. */
function cypress(f:Frame,h:number,rad:number,salt:number,leaves:number[]) {
  const c=f.c, base=Math.max(1,Math.floor(h*.16)), rows=(h-base)*4;
  const lean=(ahash(salt,58,23,c.seed)-.5)*.52;
  for (let k=0;k<rows;k++) {
    const t=(k+.5)/rows;
    const r=rad*Math.pow(4*t*(1-t),.4)*(1.4-.97*t);
    const x0=lean*t*t, n=Math.ceil((r+.125)*4);
    const y=base+k*.25, u=Math.round(x0*8)*.125;
    const whorl=((k+salt)%5+5)%5;
    for (let i=-n;i<n;i++) for (let j=-n;j<n;j++) {
      const x=(i+.5)*.25,z=(j+.5)*.25,d=Math.sqrt(x*x+z*z);
      const v=ahash(i+Math.floor(k/3)*31,j,salt,c.seed);
      const lim=Math.max(.19,r*(.85+.32*v+.024*(2-whorl)));
      if (d>lim) continue;
      const idx=Math.floor(4*clamp(.1+.34*t+.35*v+.21*d/lim-.15*z/rad,0,.99));
      const a=i*.25+u,b=j*.25;
      if (d>r*.78 && d>.25) {
        const di=i-(Math.abs(x)>Math.abs(z)?Math.sign(x):0);
        const dj=j-(Math.abs(x)>Math.abs(z)?0:Math.sign(z));
        const v0=ahash(di+Math.floor(k/3)*31,dj,salt,c.seed);
        if (Math.hypot(di+.5,dj+.5)*.25>Math.max(.19,r*(.85+.32*v0+.024*(2-whorl)))) {
          f.line(u,y+.125,0,a+.125,y+.125,b+.125,leaves[Math.max(0,idx-1)],2);
        }
      }
      f.detail(a,y,b,.25,.25,.25,leaves[idx]);
      if (d>lim-.25 && v>.54) {
        const dx=Math.sign(x)*.125,dz=Math.sign(z)*.125;
        f.detail(a+dx,y+.125,b+dz,.25,.25,.25,leaves[Math.min(idx+1,3)]);
      }
    }
  }
}

export function publicTree(c:AtomicCanvas,x:number,z:number,y:number,kind:number,salt:number,scale=1) {
  const upright=kind===1,fruit=kind===2,birch=kind===5;
  const rnd=(k:number)=>ahash(k,salt,71,c.seed);
  const h=Math.round(scale*(upright?9+5*rnd(0):fruit?4+2*rnd(0):7+3*rnd(0)));
  const rad=scale*(upright?1.2:fruit?2.1:2.5+rnd(1)*.73);
  if (!c.near(x,z,rad+2)) return;
  const wood=birch?0xe6d8b9:0x5b4731,ramp=crowns[kind];
  const f=new Frame(c,x+.5,y,z+.5,1);
  const tr=c.pack(wood);
  if (c.includeDetails) {
    const w=(upright||fruit) ? .25 : .375;
    f.detail(-w*.5,0,-w*.5,w,h*.68,w,tr);
    if (upright) {
      cypress(f,h,rad,salt,ramp.map(a=>c.pack(a)));
      return;
    }
    for (let k=0;k<7;k++) {
      const u=rnd(2+k)*6.283,base=h*(.28+rnd(25+k)*.25);
      const dx=Math.cos(u)*rad*.68,dz=Math.sin(u)*rad*.68;
      f.line(0,base,0,dx,h*(.59+.18*rnd(k+5)),dz,tr,2);
      if (birch) f.detail(-.25,.375*k+.5,-.25,.5,.125,.5,c.pack(0x594e42));
    }
  } else c.boxId(x,y,z,1,Math.ceil(h*.73),1,c.normalMat(wood));
  const bottom=Math.floor(h*(upright?.18:fruit?.32:.44));
  const size=Math.ceil(rad+.5);
  const leaf=ramp.map(a=>c.normalMat(a)),val=ramp.map(a=>c.pack(a));
  for (let j=bottom;j<h;j++) {
    const t=(j-bottom+.5)/(h-bottom),a=rad*Math.sqrt(Math.max(.01,4*t*(1-t)));
    const radius=upright?Math.max(.61,a*(1.25-.61*t)):Math.max(.68,a*(1.1-.19*t));
    for (let i=-size;i<=size;i++) for (let k=-size;k<=size;k++) {
      const v=ahash(i+j*67,k,salt,c.seed);
      const boundary=Math.sqrt(i*i+k*k)-radius-.67*(v-.5);
      if (boundary>.51) continue;
      const n=Math.floor(4*clamp(t*.4+v*.5+.08-.16*k/size,0,.99));
      if (!f.fine || boundary<-.31 || i===0 && k===0) {
        if (boundary<.09) c.putIfAir(x+i,y+j,z+k,leaf[n]);
      } else {
        // Tufts follow the volume towards its core. The lower branches and
        // berries use the same individual cells that a player can remove.
        const rx=i-Math.sign(i)*.25,rz=k-Math.sign(k)*.25;
        // A diagonal tuft can touch only a corner of its neighbour. A
        // two-cell twig keeps it attached to the main crown in all crops.
        f.line(0,j+.375,0,rx,j+.5,rz,val[Math.max(0,n-1)],2);
        f.detail(rx-.25,j+.25,rz-.25,.5,.5,.5,val[n]);
        const r=ahash(i,k+j*29,salt,c.seed);
        f.detail(rx-.375,j+.125+r*.375,rz-.125,.75,.25,.375,val[Math.min(3,n+1)]);
        f.detail(rx-.125,j+.125,rz-.375,.375,.625,.75,val[n]);
        if (fruit && v>.56 || kind===4 && r<.55) {
          const color=kind===4?0xffbe99:v>.83?0xff7318:0xd52917;
          f.detail(rx-.125,j,rz-.125,.25,.25,.25,c.pack(color));
        }
      }
    }
  }
}

function flowerbed(c:AtomicCanvas,x:number,z:number,y:number,extent:number,shade:number,ring=false) {
  if (!c.near(x,z,extent+1)) return;
  const edge=c.pack(0xd7c59f),leaf=c.pack(0x537022),stem=c.pack(0x2c5620),centres=c.pack(0xf1ae21);
  if (!c.includeDetails) {
    c.boxId(x-extent,y,z-extent,2*extent,1,2*extent,c.normalMat(0x54712c));return;
  }
  for (let i=-extent;i<extent;i++) for (let j=-extent;j<extent;j++) {
    const ax=i+x,az=j+z;
    if (!c.near(ax,az,1)) continue;
    const outer=Math.max(Math.abs(i+.5),Math.abs(j+.5));
    if (ring && outer<extent-1) continue;
    c.microBox(ax,y,az,ax+1,y+.125,az+1,c.pack(0x64452c));
    for (let k=0;k<4;k++) {
      const v=c.hashAt(ax,az,238+k),u=c.hashAt(ax,az,273+k);
      const a=ax+(k%2)*.5+.125+v*.19,b=az+(k>>1)*.5+.125+.19*u;
      const h=y+.375+.125*Math.floor(2*u);
      c.microBox(a,y+.125,b,a+.125,h,b+.125,stem);
      c.microBox(a-.125,h-.25,b-.125,a+.25,h-.125,b+.25,leaf);
      if (v<.73) {
        const val=c.pack(v<.57?shade:ivory);
        c.microBox(a-.125,h,b,a+.25,h+.125,b+.125,val);
        c.microBox(a,h,b-.125,a+.125,h+.125,b+.25,val);
        c.micro(a,h+.125,b,centres);
      }
    }
  }
  for (const side of [-1,1]) {
    const a=side<0?-extent:extent-.125;
    c.microBox(x+a,y,z-extent,x+a+.125,y+.25,z+extent,edge);
    c.microBox(x-extent,y,z+a,x+extent,y+.25,z+a+.125,edge);
  }
}

function fountain(c:AtomicCanvas,x:number,y:number,z:number,r:number,scheme:number) {
  const skin=livery[scheme],rim=c.normalMat(skin.trim),water=c.glassMat(0x49969d,46);
  const bronze=c.pack(brass,'metal',44),spray=c.pack(0xb0e4e3,'translucent',43);
  const f=new Frame(c,x,y,z,1);
  for (let i=-r;i<r;i++) for (let k=-r;k<r;k++) {
    const d=Math.hypot(i+.5,(k+.5)*1.31);
    if (d>r) continue;
    c.put(x+i,y-1,z+k,d>r-.875?rim:water);
    c.put(x+i,y-2,z+k,c.normalMat(skin.tile));
    if (d>r-.875) f.detail(i,0,-k-1,1,.375,1,c.pack(skin.stone));
    else if (c.hashAt(x+i,z+k,155)<.16) f.detail(i+.125,0,-k-.5,.625,.125,.125,spray);
  }
  c.boxId(x-1,y-1,z-1,2,2,2,rim);
  f.detail(-.5,1,-.5,1,1.25,1,bronze);
  f.detail(-1,2,-1,2,.375,2,c.pack(skin.trim));
  f.detail(-.25,2.25,-.25,.5,1,.5,bronze);
  if (!c.includeDetails) return;
  for (let i=0;i<8;i++) {
    const a=i*Math.PI/4,dx=Math.cos(a)*(r-1.5),dz=Math.sin(a)*(r-1.5)*.74;
    for (let k=0;k<24;k++) {
      const u=k/24,v=(k+1)/24,b=(t:number)=>3.25*(1-t)+6.5*t*(1-t);
      f.line(u*dx,b(u),u*dz,v*dx,b(v),v*dz,spray);
    }
  }
}

function dishes(c:AtomicCanvas,x:number,y:number,z:number,park:Park) {
  const f=new Frame(c,x,y,z,park.id%4),r=Math.min(6,park.r*.48);
  const pale=c.normalMat(ivory),paint=c.pack(0xebe6d9),steel=c.pack(0x7b8889,'metal',36);
  f.box(-2,0,-2,4,1,4,c.normalMat(0xa29580));
  f.box(-1,1,-1,2,Math.ceil(r),2,c.normalMat(0x496a79));
  const b=1+r,shape=(u:number,v:number)=>b+.065*(u*u+v*v)-.39*v;
  if (!f.fine) {
    for (let i=-6;i<6;i++) for (let j=-6;j<6;j++) {
      if (i*i+j*j<r*r) f.box(i,Math.round(shape(i,j)),j,1,1,1,pale);
    }
    return;
  }
  const n=Math.ceil(r*8);
  for (let i=-n;i<=n;i++) for (let j=-n;j<=n;j++) {
    const u=i*.125,v=j*.125,d=Math.sqrt(u*u+v*v);
    if (d>r) continue;
    const rib=Math.abs(Math.sin(Math.atan2(u,v)*6))*d<.33 || d>r-.125;
    f.detail(u,shape(u,v),v,.125,.25,.125,rib?steel:paint);
  }
  for (let i=0;i<3;i++) {
    const a=i*2*Math.PI/3,u=r*.9*Math.cos(a),v=r*.9*Math.sin(a);
    f.line(u,shape(u,v),v,0,b+r,r*.36,steel,2);
  }
  f.detail(-.375,b+r-.375,r*.36-.375,.75,.75,.75,c.pack(0xa93628));
}

function parkGround(c:AtomicCanvas,park:Park) {
  const {town:t,kind,r}=park,skin=livery[t.scheme],{x,z}=onCanvas(c,park),y=t.y;
  if (!c.near(x,z,r+4)) return;
  const stone=c.normalMat(skin.stone), path=c.normalMat(0xb8a177);
  const color=[0xc9321b,0xeaa025,0xd64430,0x7188c8,0xffedbd][park.id%5];
  const f=new Frame(c,x,y,z,1);
  if (kind==='birch'||kind==='orchard') {
    const pitch=kind==='orchard'?5:6;
    for (let i=3-r;i<=r-2;i+=pitch) for (let j=3-r;j<=r-2;j+=pitch) {
      const a=x+i,b=z+j;
      if (kind==='birch' && c.hashAt(a,b,194)<.24 || Math.abs(i)<1.5) continue;
      publicTree(c,a,b,y,kind==='birch'?5:2,park.id+i+j*67,kind==='orchard'?1:.94);
    }
    c.boxId(x-1,y-1,z-r,2,1,2*r,path);
    for (const a of [-1,1]) flowerbed(c,x+a*2,z-r+2,y,1,color);
  } else if (kind==='basin'||kind==='parterre') {
    c.boxId(x-r,y-1,z-1,2*r,1,2,stone);
    c.boxId(x-1,y-1,z-r,2,1,2*r,stone);
    if (kind==='basin') fountain(c,x,y,z,Math.floor(.72*r),t.scheme);
    const extent=Math.min(4,Math.floor(r*.25));
    for (const a of [-1,1]) for (const b of [-1,1]) {
      const u=x+a*(r-2),v=z+b*(r-2);
      publicTree(c,u,v,y,kind==='basin'?1:4,park.id*17+a+b*3,.72);
      const k=kind==='basin'?r-4:extent+2;
      if (kind==='parterre') flowerbed(c,x+a*k,z+b*k,y,extent,color,true);
      else flowerbed(c,x+a*(r-4),z+b*2,y,1,color);
    }
    if (kind==='parterre') {
      c.boxId(x-1,y,z-1,2,1,2,stone);
      publicTree(c,x,z,y+1,1,park.id,.81);
    }
  } else if (kind==='dish') {
    c.boxId(x-2,y-1,z-r,4,1,2*r,stone);
    dishes(c,x,y,z,park);
    for (const a of [-1,1]) for (let i=0;i<3;i++) {
      f.box(a*(r-2)-1,0,-5+i*4,2,1,2,c.normalMat(0x37586d));
      for (let v=0;v<3;v++) f.detail(a*(r-2)-1,1,-5+i*4+.75*v,2,.125,.125,c.pack(0xa5a7ac));
    }
  } else if (kind==='allotment') {
    const stem=c.pack(0xa08d29),ear=c.pack(0xf5c955);
    for (let i=2-r;i<=r-2;i++) {
      if (i%5===0) continue;
      f.box(i,-1,1-r,1,1,2*r-2,c.normalMat(0x685036));
      if (!f.fine) f.box(i,0,1-r,1,1,2*r-2,c.normalMat(0xc89938));
      else for (let j=2-r;j<r-1;j++) for (let k=0;k<3;k++) {
        const u=i+(k+.5)/3,h=.75+.5*ahash(i*3+k,j,park.id,c.seed);
        f.detail(u,0,j,.125,h,.125,stem);
        f.detail(u,h,j,.125,.375,.125,ear);
        f.line(u,.25,j,u-.25,h-.125,j+.25,stem);
      }
    }
  } else {
    c.boxId(x-r,y-1,z-r,2*r,1,2*r,stone);
    for (let i=2-r;i<=r-2;i+=5) for (const a of [-1,1]) {
      if (kind==='yard') {
        const stack=1+Math.floor(ahash(i,a,park.id,c.seed)*3);
        f.box(i-1,0,a*(r-3)-2,3,stack*2,4,c.normalMat(a===1?0x53655c:0x91442c));
        for (let k=0;k<stack;k++) {
          f.detail(i-1.125,k*2+1.75,a*(r-3)-2.125,3.25,.25,4.25,c.pack(iron));
          for (let n=0;n<4;n++) f.detail(i-1.125,k*2,a*(r-3)-1.75+n,.125,1.75,.125,c.pack(brass));
        }
      } else {
        const v=a*(r-3),banner=c.pack(skin.flag);
        f.box(i-1,0,v-1,3,1,2,c.normalMat(0x945739));
        if (!f.fine) f.box(i-2,3,v-1,4,1,3,c.normalMat(skin.flag));
        for (const j of [-1,1]) for (const k of [-1,1]) f.detail(i+.5+j*1.5,0,v+k,.125,3,.125,c.pack(iron));
        for (let k=0;k<8;k++) {
          f.detail(i-1.5+.5*k,3,v-1.5,.5,.125,3,k%2?banner:c.pack(ivory));
          f.detail(i-1.5+.5*k,2.625,v-a*1.5,.5,.375,.125,k%2?banner:c.pack(ivory));
          f.detail(i-.875+k*.375,1,v-.5,.25,.25+.125*(k%3),1,c.pack(k%2?0xd79021:0xb93325));
        }
      }
    }
  }
}

export function insidePark(plan:AstraPlan,x:number,z:number,margin:number) {
  return plan.parksAt.at(x,z).some(a=>Math.max(Math.abs(wrapX(x-a.x)),Math.abs(wrapZ(z-a.z)))<a.r+margin);
}

function avenues(c:AtomicCanvas,plan:AstraPlan,t:Town) {
  const type=t.use==='resort'?5:t.use==='academy'?1:t.use==='garden'?2:0;
  for (const road of t.streets) {
    const inner=road.kind==='promenade',major=road.kind==='avenue';
    const n=Math.floor(road.length/(inner?9:major?12:15));
    for (let i=0;i<n;i++) {
      const p=along(road,(i+.5)*road.length/n),q=onCanvas(c,p);
      if (!c.near(q.x,q.z,16)) continue;
      for (const side of [-1,1]) {
        const k=ahash(i,road.id,side+873,c.seed);
        if (!inner && !major && k<.41) continue;
        const push=side*(road.radius+road.verge+(inner?2.75:3.19));
        const x=Math.floor(q.x-p.tz*push),z=Math.floor(q.z+p.tx*push);
        const s=plan.sample(x,z);
        if (s.road!==road || s.junction || s.distance<road.radius+road.verge+2) continue;
        if (s.town!==t || insidePark(plan,x,z,3.5) || plan.lotsAt.at(x,z).some(l=>lotMargin(l,x,z)<3.25)) continue;
        if (inner && side===1) {
          // Keep both crossing axes open for the view of the sculpture.
          const u=Math.abs(wrapX(x-t.x)),v=Math.abs(wrapZ(z-t.z));
          if (Math.min(u,v)<8 || Math.max(u,v)<11 || Math.min(t.courtX,t.courtZ)<20) continue;
          // Test the nearest corner of the planter instead of its centre.
          // Shift a clipping bed into the remaining verge only if it fits.
          let fx=x,fz=z;
          const outside=mosaicRadius(t)+1.375;
          if (Math.hypot(u-1,v-1)<outside) {
            fx+=Math.sign(wrapX(x-t.x));
            fz+=Math.sign(wrapZ(z-t.z));
            const space=plan.sample(fx,fz);
            if (Math.hypot(u,v)<outside || space.road!==road || space.junction ||
                space.distance<road.radius+road.verge+1.5) continue;
          }
          flowerbed(c,fx,fz,t.y,1,k>.5?0xc72c14:0xe68d20);
          const canopy=Math.hypot(wrapX(fx+.5-t.x),wrapZ(fz+.5-t.z));
          if (i%3===0 && canopy>outside+1.375) publicTree(c,fx,fz,t.y,1,road.id+i,.49);
        } else {
          if (inCourt(t,x,z)) continue;
          publicTree(c,x,z,t.y,k<.18?3:major?1:type,road.id+i,major?.8:.73);
          if (major && k<.42) flowerbed(c,x,z,t.y,1,0xd3411e);
        }
      }
    }
  }
}


/** The roadside verge is sparse enough for the normal chunk stream. Hash
 * the metre cell, then place the finer plants in its local 8 by 8 lattice. */
export function groundCover(c:AtomicCanvas,x:number,z:number,s:RoadSample) {
  if (!c.includeDetails || s.town || s.road && s.distance<s.road.radius+s.road.verge+1.25) return;
  const u=wrapX(x),v=wrapZ(z);
  if (u>-550 && u<85 && Math.abs(v)<452 || s.terrain<15) return;
  const chance=ahash(u,v,8003,c.seed);
  if (chance>.48) return;
  const h=Math.round(Math.fround(s.terrain));
  const x0=8*(x-c.ox),z0=8*(z-c.oz),y0=h*8;
  const r=ahash(u,v,8004,c.seed);
  const a=x0+2+Math.floor(r*4),b=z0+2+Math.floor(ahash(u,v,8005,c.seed)*4);
  if (h>96 || s.road && s.distance<s.road.radius+s.road.verge+4 && Math.abs(s.raw-s.height)>7) {
    if (chance>.081) return;
    const rubble=h>124?0xc5cfdb:r>.6?0x978d78:0x726e62;
    for (let i=-2;i<=2;i++) for (let j=-2;j<=2;j++) {
      const d=i*i+j*j;
      if (d<4+r*3) c.microRaw(a+i,y0,b+j,c.pack(rubble));
      if (d<2*r) c.microRaw(a+i,y0+1,b+j,c.pack(rubble));
    }
    return;
  }
  const patch=pnoise(u,v,32,882,c.seed);
  if (chance>patch*.67-.095) return;
  const wild=pnoise(u,v,512,2417,c.seed);
  const blade=c.pack(wild<.3?0xb08d3b:patch>.6?0x5c7328:0x657a2d);
  const shoot=c.pack(wild<.3?0xd6b255:r>.6?0x809036:0x53632b);
  const height=2+Math.floor(3*r);
  for (let j=0;j<height;j++) c.microRaw(a,y0+j,b,blade);
  for (const side of [-1,1]) {
    c.microRaw(a+side,y0,b,blade);
    c.microRaw(a+side,y0+1,b+side,shoot);
    if (r>.52) c.microRaw(a+side*2,y0+2,b+side,shoot);
  }
  if (r<.23 && patch>.5) {
    const color=wild<.3?0xe6af44:wild>.62?0xa4a5de:patch>.68?0xcb321a:0xffe4af;
    for (const i of [-1,1]) {
      c.microRaw(a+i,y0+height,b,c.pack(color));
      c.microRaw(a,y0+height,b+i,c.pack(color));
    }
    c.microRaw(a,y0+height,b,c.pack(0xefaa2f));
  }
}

export function landscapes(c:AtomicCanvas,plan:AstraPlan) {
  for (const park of plan.parksAt.region(c.ox,c.oz,c.width,c.depth).sort((a,b)=>a.id-b.id)) parkGround(c,park);
  for (const t of plan.districts.region(c.ox,c.oz,c.width,c.depth)) {
    const q=onCanvas(c,t);
    if (c.near(q.x,q.z,t.rx+8,t.rz+8)) avenues(c,plan,t);
  }
}
