import type { AtomicCanvas } from '../atomic/AtomicCanvas.ts';
import { astraPlan, type AstraPlan, type Town } from './AstraPlan.ts';
import { artTurn, monumentWindows } from './AstraSites.ts';
import { castSculpture } from './AstraModels.ts';
import { lettering, labelWidth } from './AstraLettering.ts';
import { Frame, brass, iron, livery, onCanvas } from './AstraKit.ts';
import type { landmarkBricks } from './AstraStamps.ts';

// Bounded per worker. Keep the same model for the adjoining tiles of a
// crossing, without making the whole ring permanently resident in memory.
const recent=new Map<string,ReturnType<typeof castSculpture>>();
function casting(t:Town,units:number) {
  const key=t.art+'/'+t.monumentHeight+'/'+units;
  let bricks=recent.get(key);
  if (!bricks) {
    bricks=castSculpture(t.art,t.monumentHeight,units);
    if (recent.size>=3) recent.delete(recent.keys().next().value!);
    recent.set(key,bricks);
  }
  return bricks;
}

/** Three arch ribs land on either side of the axis. Leave the arcade open
 * to through traffic, including at low detail. The wider stone shoes stay
 * inside the clear circle for the inlay, even at the four outer corners. */
function archPiers(c:AtomicCanvas,t:Town,x:number,z:number) {
  const skin=livery[t.scheme],wall=c.normalMat(skin.stone);
  const pale=c.pack(skin.trim),base=c.pack(skin.tile),stone=c.pack(skin.stone);
  const gilded=c.pack(brass,'metal',47),blue=c.pack(skin.patina),black=c.pack(iron,'metal',28);
  const lamp=c.pack(0xffdb8a,'emissive',12),ivory=c.pack(0xffefc8,'emissive',5);
  for (const side of [-1,1]) {
    const cx=x+side*5.5;
    if (!c.includeDetails) {
      c.boxId(cx-2.5,t.y,z-3,5,3,6,wall);
      continue;
    }
    const plinth=new Frame(c,cx,t.y,z,1);
    plinth.detail(-2.875,0,-3.375,5.75,.25,6.75,base);
    plinth.detail(-2.75,.25,-3.25,5.5,.25,6.5,pale);
    plinth.detail(-2.625,.5,-3.125,5.25,.125,6.25,gilded);
    plinth.detail(-2.5,.625,-3,5,1.875,6,stone);
    plinth.detail(-2.625,2.5,-3.125,5.25,.125,6.25,gilded);
    plinth.detail(-2.75,2.625,-3.25,5.5,.375,6.5,pale);
    // Read the station name from inside the passage, in both directions.
    const inward=new Frame(c,cx,t.y,z,side>0?2:0);
    inward.detail(-2.875,1,-2.625,5.75,1.375,.125,black);
    for (const y of [1,2.25]) inward.detail(-2.875,y,-2.75,5.75,.125,.125,gilded);
    lettering(inward,t.key,1.25,-2.75,ivory);
    for (const front of [1,3]) {
      const f=new Frame(c,cx,t.y,z,front);
      for (const a of [-1,1]) {
        f.detail(a*1.875-.25,.625,-3.125,.5,1.875,.125,pale);
        f.detail(a*1.875-.125,.875,-3.25,.25,1.375,.125,blue);
      }
      // Backlit sunburst below each of the two outer vaults.
      f.detail(-1.25,.625,-3.125,2.5,1.875,.125,base);
      for (let k=0;k<12;k++) {
        const a=Math.PI*k/6,dx=Math.sin(a),dy=Math.cos(a);
        f.line(.375*dx,1.5+.375*dy,-3.25,dx*(k%3?.75:.875),1.5+dy*.75,-3.25,gilded);
      }
      f.detail(-.375,1.125,-3.25,.75,.75,.125,black);
      f.detail(-.25,1.25,-3.375,.5,.5,.125,lamp);
    }
  }
}

function plinth(c:AtomicCanvas,t:Town,x:number,z:number) {
  if (t.art==='arches') return archPiers(c,t,x,z);
  const skin=livery[t.scheme];
  const radius=t.art==='crane'?9:t.art==='ram'||t.art==='stag'?6:
    Math.max(4,Math.ceil(t.monumentHeight*.21));
  const height=t.y,terrace=t.art==='pages'||t.use==='academy';
  const water=['heron','sail','wave','calla','beacon'].includes(t.art);
  const rock=['ram','stag','pine'].includes(t.art);
  const farm=t.use==='garden' && !water && !rock;
  const yard=t.use==='works';
  const square=terrace||yard||farm;
  const stone=c.normalMat(skin.stone),base=c.normalMat(skin.tile),top=c.normalMat(skin.trim);
  const gold=c.pack(brass,'metal',47),black=c.pack(iron,'metal',39),pale=c.pack(skin.trim);
  const gravel=[0x51524a,0x676454,0x817b6b,0x868579,0x69635a];
  const compact=t.art==='wave';
  const reach=water?radius+(compact?3.5:5):radius+3,extent=Math.ceil(reach);
  const chamfer=yard||t.art==='pages'?.687:.565;
  for (let i=-extent;i<extent;i++) for (let j=-extent;j<extent;j++) {
    const px=x+i,pz=z+j;
    if (!c.inCrop(px,pz)) continue;
    const a=Math.abs(i+.5),b=Math.abs(j+.5),hash=c.hashAt(px,pz,t.id+76);
    const d=square?Math.max(a,b,(a+b)*chamfer):Math.hypot(a,b);
    if (rock) {
      if (d>=radius+3) continue;
      const y=d<radius+.38?3:Math.min(3,Math.max(0,Math.round(2.7-(d-radius)*1.15+1.2*(hash-.5))));
      const col=gravel[Math.floor(hash*gravel.length)];
      for (let k=0;k<y;k++) c.put(px,height+k,pz,c.normalMat(k===y-1&&d>radius-.5&&hash>.7?0x69703b:col));
      if (d>=radius+.25 && c.includeDetails) {
        for (let k=0;k<3;k++) {
          const u=c.hashAt(px,pz,4*k),v=c.hashAt(px,pz,4*k+1);
          const m=px+.625*u,n=pz+.625*v;
          c.microBox(m,height+y,n,m+.375,height+y+.125*(1+k),n+.375,c.pack(k===2 && v>.59?0x5a6a2c:col));
        }
      }
      continue;
    }
    if (water && d>=radius+1 && d<reach) {
      const rim=d>reach-1;
      c.put(px,height-2,pz,base);
      // The pool replaces the radial paving, including its inlaid spokes.
      c.clear(px,height-1,pz);
      c.put(px,height-1,pz,rim?top:c.glassMat(0x4a999c,42));
      c.microBox(px,height,pz,px+1,height+(rim?.375:.125),pz+1,rim?pale:c.pack(0x6baeb7,'translucent',60));
      continue;
    }
    if (d>=radius+(terrace?3:2)) continue;
    if (d<radius+(terrace?2.5:1.5)) c.put(px,height,pz,stone);
    if (d<radius+(terrace?1.5:.6)) {
      c.put(px,height+1,pz,terrace?top:yard?c.metalMat(0x605751,26):base);
      if (d<radius+.6) c.put(px,height+2,pz,farm?c.normalMat(0xa16643):top);
    }
    if (!c.includeDetails) continue;
    if (d>=radius+(terrace?2.5:1.5)) c.microBox(px,height,pz,px+1,height+.5,pz+1,c.pack(skin.stone));
    else if (d>=radius+.6 && d<radius+1.5 && !terrace) {
      const val=Math.min(a,b)<.75||yard?gold:black;
      c.microBox(px,height+1,pz,px+1,height+1.125,pz+1,val);
    }
  }
  if (!c.includeDetails) return;
  const f=new Frame(c,x,height,z,(1-artTurn(t.art)+4)%4);
  if (water) {
    const spray=c.pack(0xbaeff2,'translucent',30);
    for (let i=0;i<16;i++) {
      const a=i*Math.PI/8;
      if (Math.abs(Math.sin(a))<.55) continue;
      const jets=radius+(compact?1.75:2.5);
      const u=jets*Math.sin(a),v=jets*Math.cos(a);
      const h=i%2===1?1.75:2.8;
      f.detail(u-.125,.125,v-.125,.25,.25,.25,gold);
      f.line(u,.25,v,u,h,v,spray,2);
      for (let j=0;j<4;j++) {
        const angle=j*Math.PI*.5+i;
        f.line(u,h*.75,v,u+.32*Math.sin(angle),h+.25,v+.32*Math.cos(angle),spray);
      }
    }
  }
  if (square) for (let j=0;j<4;j++) {
    const g=new Frame(c,x,height,z,j);
    for (let i=3-radius;i<=radius-3;i+=2) {
      g.detail(i-.25,1,-radius-1.25,.5,2,1.25,terrace?pale:yard?black:c.pack(0xb77553));
      g.detail(i-.375,2.75,-radius-1.375,.75,.25,1.375,gold);
      if (yard) for (const y of [1.25,2,2.5]) g.detail(i-.125,y,-radius-1.375,.25,.25,.25,gold);
    }
  }
  if (!rock && !square) {
    for (let i=0;i<96;i++) {
      const a=2*i*Math.PI/96,b=2*(i+1)*Math.PI/96,r=radius+.68;
      const x0=Math.round(r*Math.cos(a)*8)/8,z0=Math.round(r*Math.sin(a)*8)/8;
      const x1=Math.round(r*Math.cos(b)*8)/8,z1=Math.round(r*Math.sin(b)*8)/8;
      for (const y of [1.25,2.68]) f.line(x0,y,z0,x1,y,z1,gold,2);
      if (i%4===0) f.detail(x0-.125,1.125,z0-.125,.25,1.75,.25,water?pale:c.pack(skin.tile));
    }
  }
  // Set the plaque proud of the outermost stone course.
  const name=t.key,w=labelWidth(name)+.625,d=radius+(rock?2.75:square?1.5:1.25),y=rock?1.25:1.5;
  f.detail(-w*.5,y-.125,-d,w,1.375,2.5,c.pack(0x18252d));
  f.detail(-w*.5,y-.125,-d-.125,w,.125,.125,gold);
  f.detail(-w*.5,y+1.125,-d-.125,w,.125,.125,gold);
  lettering(f,name,y+.125,-d-.125,c.pack(0xffefc8,'emissive',5));
  for (const a of [-1,1]) {
    f.detail(a*(w/2-.25)-.125,y+.375,-d-.125,.25,.25,.125,gold);
  }
}

export function monuments(c:AtomicCanvas,plan:AstraPlan,surface:boolean) {
  for (const t of plan.districts.region(c.ox,c.oz,c.width,c.depth)) {
    const {x,z}=onCanvas(c,t);
    if (!c.near(x,z,20)) continue;
    plinth(c,t,x,z);
    if (surface) continue; // The surface mesher appends the 25 cm version below.
    const units=c.includeDetails?8:4;
    for (const brick of casting(t,units)) {
      const bx=(x-c.ox)*units+brick.x,bz=(z-c.oz)*units+brick.z,by=(t.y+3)*units+brick.y;
      if (bx+32<=0 || bz+32<=0 || bx>=c.width*units || bz>=c.depth*units) continue;
      const data=brick.data;
      for (let i=0;i<data.length;i+=2) {
        const a=data[i],mx=bx+(a&31),my=by+((a>>5)&31),mz=bz+(a>>10);
        if (c.includeDetails) c.microRaw(mx,my,mz,data[i+1]);
        else c.put(c.ox+(mx>>2),my>>2,c.oz+(mz>>2),c.idForVal(data[i+1]));
      }
    }
  }
}

export function appendMonumentBricks(bricks:ReturnType<typeof landmarkBricks>,seed:number,zoneX:number,zoneZ:number) {
  for (const win of monumentWindows(seed,zoneX,zoneZ)) {
    const t=astraPlan(seed).towns[win.id];
    for (const piece of casting(t,4)) {
      const bx=win.x*4+piece.x,bz=win.z*4+piece.z,by=(t.y+3)*4+piece.y;
      if (bx+32<=0 || bz+32<=0 || bx>=2048 || bz>=2048) continue;
      for (let i=0;i<piece.data.length;i+=2) {
        const a=piece.data[i],x=bx+(a&31),z=bz+(a>>10),y=by+((a>>5)&31);
        if (x<0 || z<0 || x>=2048 || z>=2048) continue;
        const key=(x>>6)*512+(y>>6)*32+(z>>6);
        let b=bricks.get(key);
        if (!b) {
          b={origin:[(x>>6)*16,(y>>6)*16,(z>>6)*16],spans:[]};
          bricks.set(key,b);
        }
        const val=piece.data[i+1],mid=(val&255)-1;
        const value=(0x80000000|(val>>>8)|(Math.max(0,mid-101)<<24))>>>0;
        b.spans.push((x&63)+(y&63)*64+(z&63)*4096,1,1,value);
      }
    }
  }
}
