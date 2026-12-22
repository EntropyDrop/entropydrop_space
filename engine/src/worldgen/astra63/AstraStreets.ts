import type { AtomicCanvas } from '../atomic/AtomicCanvas.ts';
import { ahash } from '../atomic/AtomicPlan.ts';
import { along, laybyMargin, lotMargin, type AstraPlan, type RoadSample, type Town, type Street } from './AstraPlan.ts';
import { inlay, mosaicRadius } from './AstraMosaic.ts';
import { lineVault, vaultBays, vaultFinishes } from './AstraVault.ts';
import { figures, lettering, labelWidth, streetPlate } from './AstraLettering.ts';
import { artTurn, wrapX, wrapZ } from './AstraSites.ts';
import { Frame, brass, bronze, iron, ivory, livery, onCanvas, tone } from './AstraKit.ts';

export const asphalt=[0x4e5355,0x525658,0x55595b,0x585b5a];
export const lanePaint={dash:0xf7e9c6,centre:0xffc86a};
const chips=[0xb19978,0xb59b79,0xb9a381,0xb49d7b];

export function inCourt(t:Town,x:number,z:number) {
  const u=Math.abs(wrapX(x-t.x))/t.courtX,v=Math.abs(wrapZ(z-t.z))/t.courtZ;
  if (u>1 || v>1) return false;
  if (t.form==='parade'||t.form==='quay') return u**4.54+v**4.54<=1;
  if (t.form==='terraces') return u**2.94+v**2.94<=1;
  return u*u+v*v<=1;
}

/** The inlaid compass, paving and radial bands are measured from the court
 * centre, even if the centre is on the other side of both world seams. */
function pavement(c:AtomicCanvas,t:Town,x:number,z:number,y:number) {
  const u=wrapX(x-t.x)+.5,v=wrapZ(z-t.z)+.5,r=Math.sqrt(u*u+v*v);
  const edge=Math.min(t.courtX,t.courtZ)-6,skin=livery[t.scheme];
  const axis=Math.min(Math.abs(u),Math.abs(v)),diag=Math.abs(Math.abs(u)-Math.abs(v));
  const scale=(t.form==='parade'||t.form==='arc')?3:2;
  const tile=(((Math.floor(u/scale)+Math.floor(v/scale))&1)===0);
  const radius=mosaicRadius(t,edge);
  const dark=Math.abs(r-radius)<1 || r<edge-1 && (axis<1||diag<.9);
  const color=dark?skin.tile:axis<2||diag<1.8?skin.trim:tile?skin.stone:tone(skin.stone,12);
  c.put(x,y-1,z,c.normalMat(color));
  if (c.includeDetails && (Math.abs(r-radius)<2 || r<edge+.125 && (axis<=1 || diag<=1.5))) {
    inlay(c,t,u,v,x,z,y,edge,color);
  }
}

type RoadPaint = ReturnType<typeof paints>;
export function paints(c:AtomicCanvas) {
  const pack=c.pack;
  return { finishes:vaultFinishes(c), dash:pack(lanePaint.dash), centre:pack(lanePaint.centre), curb:pack(0xcdc3ab),
    drain:pack(iron,'metal',30), shoulder:pack(0xb4a792), seal:pack(0x928773) };
}


function buildSpan(c:AtomicCanvas,x:number,z:number,terrain:number,s:RoadSample,start:number) {
  const road=s.road!,span=s.span!,width=road.radius+road.verge;
  const y=Math.round(s.height),side=s.distance;
  const length=span.end-span.start,run=s.arc-span.start;
  const edge=Math.min(run,length-run);
  const stone=c.normalMat(0xb6a98e),trim=c.normalMat(0xe3d3af),dark=c.normalMat(0x40454b);
  if (span.tunnel) {
    // A clear driving envelope and a continuous stone vault. The rounded
    // metre cap and the fractional road skin can differ by one course.
    const roof=y+6+Math.floor(2.65*Math.sqrt(Math.max(0,1-(side/width)**2)));
    const arch=edge<2.25 || (run+2.25)%13<1.15;
    if (side>width+.375) return;
    if (c.includeDetails) {
      c.boxId(x,y-1,z,1,9,1,0);
      c.put(x,y-2,z,stone);
      c.put(x,y+8,z,arch?trim:stone);
      return;
    }
    c.boxId(x,y-1,z,1,roof-y+1,1,0);
    c.put(x,y-2,z,stone);
    c.put(x,roof,z,arch?trim:stone);
    if (side>width-.625) {
      c.boxId(x,y,z,1,roof-y,1,arch?trim:stone);
      c.put(x,y+1,z,dark);
      if (arch) c.put(x,y+2,z,c.normalMat(0xcf8e3b));
    } else if (side>width-1.625 && arch) {
      c.boxId(x,y+5,z,1,roof-y-4,1,trim);
    }
    if (arch && side<.625) c.put(x,roof,z,c.glowMat(0xffe5b4,29));
    return;
  }
  const bayLength=length/span.bays;
  const n=run/bayLength, pier=Math.abs(n-Math.round(n))*bayLength;
  const cap=side>width-1;
  let bottom=start-2;
  if (span.style==='arches') {
    const u=(bayLength*.5-pier)/Math.max(.5,bayLength*.5-1.45);
    bottom-=Math.round(Math.min(8,bayLength*.42)*(1-Math.sqrt(Math.max(0,1-u*u))));
    if (pier<1.56) bottom=terrain-1;
  } else {
    if (pier<2.5) bottom-=2;
    if (pier<1.5 && Math.abs(side-2.1)<1.28) bottom=terrain-1;
    if (!cap && side>1.625 && side<2.75) bottom--;
  }
  if (edge<2 || (span.style==='cable' && Math.abs(edge-length*.25)<2)) bottom=terrain-1;
  bottom=Math.max(0,Math.min(bottom,start-2));
  c.boxId(x,bottom,z,1,start-1-bottom,1,span.style==='arches'?stone:dark);
  if (bottom<start-3 && bottom>terrain) c.put(x,bottom,z,trim);
  if (cap) {
    c.put(x,start-2,z,trim);
    if (c.includeDetails && span.style!=='cable' && side>=width-.45) {
      c.microBox(x,start,z,x+1,start+.125,z+1,c.pack(0xb0a28f));
    }
  }
}

/** Lay a graded surface, including the sides of the fill. On a slope the
 * last metre is resolved at 1/8 m. Paint follows chainage and the local
 * tangent, so the phase of a dashed line never resets at a chunk boundary. */
export function layStreet(c:AtomicCanvas,x:number,z:number,h:number,s:RoadSample,paint:RoadPaint) {
  const road=s.road, town=s.town;
  if (!road || !s.apron && s.distance>road.radius+road.verge+.375) {
    if (town && inCourt(town,x+.5,z+.5)) pavement(c,town,x,z,h);
    return;
  }
  const urban=road.owner>=0, avenue=road.kind==='avenue';
  const y=s.height,grade=s.apron ? Math.hypot(s.apron.x,s.apron.z) : s.grade;
  let before=grade,after=grade,lower=-1,upper=1;
  // A microcell centre can be up to 7*sqrt(2)/16 m from the sampled
  // column centre. Split the profile where a surveyed bend falls inside
  // that footprint. Continuing one tangent through a crest creates a lip.
  if (c.includeDetails && !urban && !s.apron && !s.beyond) {
    const p=road.points,k=s.section,a=p[k],b=p[k+1];
    lower=a.s-s.arc;upper=b.s-s.arc;
    if (lower>-.62 && k>0) before=(a.y-p[k-1].y)/(a.s-p[k-1].s);
    if (upper<.62 && k+2<p.length) after=(p[k+2].y-b.y)/(p[k+2].s-b.s);
  }
  const maxGrade=Math.max(Math.abs(grade),Math.abs(before),Math.abs(after));
  const start=c.includeDetails?Math.floor(y-.71*maxGrade+.06249):Math.round(y);
  if (s.span) {
    buildSpan(c,x,z,h,s,start);
    h=Math.round(s.height);
  }
  const trail=!!s.apron || road.kind==='trail',walk=road.kind==='promenade',lane=road.kind==='lane';
  const grit=Math.floor(c.hashAt(x,z,923)*4);
  const width=road.radius, d=s.distance, paved=d<width;
  const color=trail ? chips[grit] : paved ? walk ? 0x8d806d : lane ? 0x756f64 : asphalt[grit]
    : urban ? 0xb6aa94 : 0x90897a;
  const base=c.normalMat(color);
  if (!c.includeDetails) {
    c.put(x,h-1,z,base);
    return;
  }
  c.put(x,start-1,z,base);
  if (start<h) c.clear(x,h-1,z);
  const stripe=!trail && !walk && !lane && !s.junction;
  const crosswalk=avenue && road.length>24 && !s.junction && d<width+.75 &&
    ((s.arc>=7 && s.arc<=11) || (s.arc>=road.length-11 && s.arc<=road.length-7));
  const sides=d>=width-1.25;
  const bore=s.span?.tunnel?vaultBays(s,paint.finishes):null;
  if (!bore && !crosswalk && !sides && (!stripe || d>1) && maxGrade===0 && y===start) return;
  const mx=8*(x-c.ox),mz=8*(z-c.oz);
  const fill=c.pack(color), verge=paint.shoulder;
  const dark=c.pack(asphalt[grit]);
  // Drop the curb where a radial walk meets the promenade. Work from
  // the wrapped court axes so the same threshold spans adjoining chunks.
  let offset=Infinity,opening=0,stone=0,trim=0,stud=0,alongZ=false;
  const access=walk && town && !s.junction;
  if (access) {
    const a=wrapX(x-town.x)+.5,b=wrapZ(z-town.z)+.5;
    alongZ=Math.abs(a)<Math.abs(b);
    offset=alongZ?a:b;
    const principal=alongZ===(artTurn(town.art)%2===0);
    opening=!principal?1.625:town.art==='arches'?2.875:town.use==='station'?2.625:
      town.use==='garden'?1.875:2.25;
    if (Math.abs(offset)<opening+.5) {
      stone=c.pack(livery[town.scheme].stone);
      trim=c.pack(livery[town.scheme].tile);
      stud=c.pack(brass,'metal',42);
    }
  }
  let inlaid=false;
  for (let j=0;j<8;j++) for (let i=0;i<8;i++) {
    const u=i*.125-.4375,v=j*.125-.4375;
    const run=u*s.tangentX+v*s.tangentZ, arc=s.arc+run;
    const lateral=s.offset+v*s.tangentX-u*s.tangentZ;
    const cap=s.beyond>0?Math.max(0,s.beyond+run):s.beyond<0?Math.min(0,s.beyond+run):0;
    const m=cap?Math.hypot(lateral,cap):Math.abs(lateral);
    const side=Math.abs(offset+(alongZ?u:v)),entry=side<opening;
    const lift=urban && !s.junction && m>=width && !crosswalk && !entry ? 1:0;
    let dy=s.apron ? u*s.apron.x+v*s.apron.z : run*grade;
    if (run<lower) dy+=(run-lower)*(before-grade);
    else if (run>upper) dy+=(run-upper)*(after-grade);
    const top=Math.round((y+dy)*8)+lift;
    const paving=m>=width && urban, material=paving ? verge : !trail&&!walk&&!lane?dark:fill;
    for (let k=8*start;k<top;k++) c.microRaw(mx+i,k,mz+j,material);
    let val=0;
    if (paving && lift) {
      if (m<width+.25) val=paint.curb;
      else if (Math.abs(arc-Math.round(arc))<.065 || m>=width+1 && m<width+1.125) val=paint.seal;
      if (m<width+.32 && arc%15<.875 && (Math.floor(arc*8)&1)===0) val=paint.drain;
    } else if (paving && entry) {
      // The brass warning studs and the double edge are flush, so the
      // route from the promenade to the sculpture is level at both ends.
      const near=m-width;
      val=side>opening-.25?trim:side>opening-.375?stud:stone;
      if (near<.5) val=(Math.floor(side*8)&1) && (Math.floor(near*8)&1)?stud:trim;
    } else if (crosswalk && m<width-.25) {
      if (Math.min(arc,road.length-arc)>7.5 && Math.min(arc,road.length-arc)<10.5 && m%.875<.5) val=paint.dash;
    } else if (stripe) {
      if (m<.10 && (arc+road.id*.5)%6<3.4) val=paint.centre;
      else if (Math.abs(m-width+.36)<.095) val=paint.dash;
    }
    if (val) {
      // Inlay paint in the wearing course. At an exact metre crossing
      // the old fallback put colour *above* the grade, introducing a
      // two-cell lip beside the first descending tread. Only split the
      // parent block when a stroke actually reaches this boundary.
      if (top===8*start && !inlaid) {
        c.clear(x,start-1,z);
        c.microBox(x,start-1,z,x+1,start,z+1,fill);
        inlaid=true;
      }
      c.microRaw(mx+i,top-1,mz+j,val);
    }
    if (bore) lineVault(c,bore,mx+i,mz+j,top,arc,lateral);
  }
}

function numberPlate(f:Frame,n:number,height:number) {
  const c=f.c, face=c.pack(0x175260), edge=c.pack(ivory), post=c.pack(iron,'metal',35);
  f.detail(-.0625,0,-.0625,.125,height+.5,.125,post);
  f.detail(-.875,height,-.125,1.75,1.375,.25,edge);
  f.detail(-.75,height+.125,-.25,1.5,1.125,.5,face);
  for (const side of [-1,1]) for (let k=0;k<2;k++) {
    const bits=figures[k===0?Math.floor(n/10)%10:n%10];
    for (let i=0;i<15;i++) {
      if (!(bits&(1<<(14-i)))) continue;
      const x=side*((i%3+k*4-3)*.125);
      f.detail(x-.0625,height+.875-Math.floor(i/3)*.125,side<0?.25:-.375,.125,.125,.125,edge);
    }
  }
}

function lantern(f:Frame,grand:boolean,flag:number,style:number) {
  const c=f.c,post=c.pack(0x424b4f,'metal',46),gold=c.pack(brass,'metal',60);
  const frost=c.pack(0xffe5b3,'emissive',14),height=grand?6:3.875;
  if (!f.fine) {
    f.box(0,0,0,1,Math.ceil(height),1,c.normalMat(iron));
    f.box(0,Math.ceil(height),0,1,1,1,c.normalMat(0xffe7ac));
    return;
  }
  f.detail(-.375,0,-.375,.75,.25,.75,c.pack(0xb2a085));
  f.detail(-.25,.25,-.25,.5,.625,.5,post);
  f.detail(-.125,.5,-.125,.25,height-.125,.25,post);
  for (const y of [.75,1,height-.875,height-.25]) f.detail(-.25,y,-.25,.5,.125,.5,gold);
  if (grand && flag) {
    f.detail(-.125,4.875,-.125,.25,.125,1.75,gold);
    for (let i=0;i<9;i++) {
      const h=2.375-.125*Math.min(i,8-i);
      f.detail(i%6<3?-.125:0,4.875-h,.375+i*.125,.125,h,.125,c.pack(flag));
      f.detail(i%6<3?-.125:0,4.625-h,.375+i*.125,.125,.25,.125,gold);
      if (i>1 && i<7) f.detail(i%6<3?-.125:0,4.125-Math.abs(4-i)*.125,.375+i*.125,.125,.25,.125,c.pack(ivory));
    }
  }
  const count=style===2?2:1;
  for (let i=0;i<count;i++) {
    const x=count===2?(i===1?.75:-.75):0, v=style===0?-.75:0;
    f.line(0,height-.875,0,x,height,v,post,2);
    f.detail(x-.375,height-.125,v-.375,.75,.125,.75,gold);
    f.detail(x-.25,height,v-.25,.5,.625,.5,frost);
    f.detail(x-.375,height+.625,v-.375,.75,.125,.75,post);
    f.detail(x-.125,height+.75,v-.125,.25,.125,.25,gold);
    for (const a of [-.25,.25]) f.detail(x+a,height,v-.125,.125,.625,.125,post);
  }
}

function bench(f:Frame) {
  const c=f.c, slat=c.pack(0x985933), leg=c.pack(iron,'metal',30);
  if (!f.fine) return;
  for (let i=0;i<3;i++) {
    f.detail(-1.375,.5,-.375+i*.25,2.75,.125,.125,slat);
    f.detail(-1.375,.75+i*.25,.375,2.75,.125,.125,slat);
  }
  for (const a of [-1,1]) {
    for (const b of [-.25,.25]) f.detail(a,0,b,.125,b>0?1.375:.625,.125,leg);
    f.detail(a,.375,-.375,.125,.125,.875,leg);
    f.detail(a,.75,-.375,.125,.125,.75,leg);
  }
}

function stop(f:Frame,route:number,roof:number) {
  const c=f.c;
  if (!f.fine) {
    f.box(-2,0,1,5,3,1,c.normalMat(0x476a78));
    f.box(-3,3,-1,6,1,3,c.normalMat(roof));
    return;
  }
  const steel=c.pack(iron,'metal',60),glass=c.pack(0x66899c,'translucent',64);
  for (const x of [-2.5,0,2.5]) {
    f.detail(x-.125,0,.75,.25,3,.25,steel);
    f.line(x,2.5,.875,x,3.125,-.75,steel,2);
  }
  f.detail(-2.5,.375,1,5,2.375,.125,glass);
  f.detail(-2.75,2.75,.875,5.5,.25,.5,steel);
  f.detail(-2.875,3,-1,5.75,.125,2.5,c.pack(roof));
  f.detail(-2.875,3.125,-1,5.75,.125,.25,c.pack(brass,'metal',40));
  bench(f);
  f.detail(-2.375,.875,.625,1.125,1.5,.125,c.pack(ivory));
  for (let i=0;i<4;i++) f.detail(-2.25,1+i*.25,.5,.875,.125,.125,c.pack(i===3?0xb13224:0x516474));
  numberPlate(f,route,3.125);
}

/** A motorist approaching a gate sees the town name. On the reverse,
 * leaving town, the same sign names the next destination along the road. */
function gateway(c:AtomicCanvas,plan:AstraPlan,road:Street,exit:boolean) {
  if (!c.includeDetails || road.owner>=0 || road.from<0) return;
  const here=plan.towns[exit?road.to:road.from], there=plan.towns[exit?road.from:road.to];
  const p=along(road,exit?road.length-20:20);
  const tx=exit?-p.tx:p.tx,tz=exit?-p.tz:p.tz;
  const facing=Math.abs(tx)>Math.abs(tz) ? tx>0?0:2 : tz>0?1:3;
  const w=Math.ceil(4*(Math.max(labelWidth(here.key),labelWidth(there.key))+.875))*.25;
  const offset=road.radius+road.verge+w*.5+1;
  const site={x:Math.round(p.x+tz*offset),z:Math.round(p.z-tx*offset)};
  const {x,z}=onCanvas(c,site);
  if (!c.near(x,z,5)) return;
  const y=Math.round(p.y*8)*.125;
  const front=new Frame(c,x,y,z,facing), back=new Frame(c,x,y,z,(facing+2)%4);
  const rim=c.pack(0xebdfc1),frame=c.pack(0x484b48,'metal',35),band=c.pack(0xe4ad40);
  const enamel=c.pack(road.kind==='trunk'?0x154e57:0x334d73),paint=c.pack(0xffefcc,'emissive',13);
  for (const side of [-1,1]) {
    const u=side*(w*.5-.75);
    const base=c.terrainAt(x+u*front.fz,z-u*front.fx)+1-y;
    front.detail(u-.375,base-.625,-.375,.75,1,.75,c.pack(0xa49e89));
    front.detail(u-.125,base,-.125,.25,2-base,.25,frame);
    front.detail(u-.125,.75,-.125,.25,.25,.25,band);
  }
  front.detail(-w*.5,1.75,-.125,w,1.625,.25,rim);
  front.detail(-w*.5+.125,1.875,-.25,w-.25,1.375,.5,enamel);
  front.detail(-w*.5-.125,3.375,-.375,w+.25,.125,.75,frame);
  lettering(front,here.key,2.125,-.375,paint);
  lettering(back,there.key,2.125,-.375,paint);
}

function streetProps(c:AtomicCanvas,plan:AstraPlan,road:Street) {
  const urban=road.owner>=0, path=road.kind==='trail', grand=road.kind==='avenue';
  const town=urban?plan.towns[road.owner]:null;
  const separation=urban ? grand?23:18 : path?30:94;
  const n=Math.floor(road.length/separation);
  if (!n) return;
  for (let i=0;i<n;i++) {
    const s=road.length*(i+.5)/n, p=along(road,s);
    const q=onCanvas(c,p);
    if (!c.near(q.x,q.z,13)) continue;
    const choice=ahash(road.id,i,62,c.seed);
    for (const side of [-1,1]) {
      if (!grand && (side===1)!==((road.id+i)%2===1)) continue;
      const station=grand && i===1 && n>=3 && side>0 && choice>.2;
      const seat=road.kind==='promenade' && i%3===1;
      const range=side*(road.radius+(station?3.875:path?.875:urban?road.verge-.5:1.35));
      const x=Math.round((q.x-p.tz*range)*4)*.25,z=Math.round((q.z+p.tx*range)*4)*.25;
      if (!c.near(x,z,4)) continue;
      if (!urban && plan.laybysAt.at(x,z).some(a=>laybyMargin(a,x,z)<7)) continue;
      const sample=plan.sample(x,z);
      if (sample.road!==road || sample.span || sample.junction || sample.distance<road.radius+.3) continue;
      if (!plan.clearsPavement(x,z,station?3.25:seat?1.5:.5625)) continue;
      if (town && road.kind==='promenade' && Math.min(Math.abs(wrapX(x-town.x)),Math.abs(wrapZ(z-town.z)))<5) continue;
      if (plan.lotsAt.at(x,z).some(l=>lotMargin(l,x,z)<(station?3.5:1))) continue;
      const d=Math.abs(p.tx)>Math.abs(p.tz)?(p.tx*side>0?3:1):(p.tz*side>0?0:2);
      const y=town?town.y:Math.round(sample.height*8)*.125;
      const f=new Frame(c,x,y,z,d);
      if (town) {
        const skin=livery[town.scheme];
        if (station) stop(f,1+town.id,skin.roof);
        else if (seat) bench(f);
        else {
          lantern(f,grand,grand && (i+town.id)%2===0?skin.flag:0,town.scheme%3);
          if (f.fine && (i===0 || i===n-1 || i%3===1) && town.lots.some(l=>l.frontage===road.id)) {
            streetPlate(f,town.streets.indexOf(road)+1);
          }
        }
      } else if (c.includeDetails) {
        if (road.from>=0 && (i===0||i===n-1)) {
          numberPlate(f,road.id+1,1.75);
        } else if (path || choice>.39) {
          f.detail(-.125,-.25,-.125,.25,1.25,.25,c.pack(path?bronze:ivory));
          f.detail(-.125,.625,-.125,.25,.25,.25,c.pack(path?0xce4f30:iron));
          f.detail(-.125,.875,-.125,.25,.125,.25,c.pack(0xf8b636));
        } else lantern(f,false,0,0);
      }
    }
  }
}

function guardRails(c:AtomicCanvas,plan:AstraPlan,road:Street) {
  if (!c.includeDetails || road.owner>=0 || road.kind==='trail') return;
  const post=c.pack(0x757475,'metal',38), rail=c.pack(0xb5b7af,'metal',30);
  const reflector=c.pack(0xeaa655);
  for (let i=0;i+1<road.points.length;i++) {
    const a=road.points[i],b=road.points[i+1];
    // Calculate both ends on the same global eighth-metre lattice. Adding a
    // rounded offset to an unsnapped anchor changed the final bit at x=0.
    const u=onCanvas(c,{x:Math.round(a.x*8)/8,z:Math.round(a.z*8)/8});
    if (!c.near(u.x,u.z,16)) continue;
    for (const sign of [-1,1]) {
      const edge=(j:number)=>{
        const p=road.points[j],prev=road.points[Math.max(0,j-1)],next=road.points[Math.min(road.points.length-1,j+1)];
        const dx=next.x-prev.x,dz=next.z-prev.z;
        const d=sign*(road.radius+1.125)/Math.max(.01,Math.hypot(dx,dz));
        const x=(Math.round((p.x-d*dz)*8)-Math.round(a.x*8))/8+u.x;
        const z=(Math.round((p.z+d*dx)*8)-Math.round(a.z*8))/8+u.z;
        return {x,y:Math.round(p.y*8)/8,z,dx:-dz*d,dz:dx*d};
      };
      const p=edge(i),q=edge(i+1);
      if (plan.laybysAt.at(p.x,p.z).some(stop=>laybyMargin(stop,p.x,p.z)<9)) continue;
      const span=road.spans.find(w=>w.start<=a.s && w.end>=b.s);
      if (span?.tunnel || !span && (plan.sample(p.x+p.dx,p.z+p.dz).raw>p.y-6 || a.s<30 || road.length-b.s<30)) continue;
      const f=new Frame(c,p.x,p.y,p.z,1);
      f.detail(-.125,-.5,-.125,.25,1.375,.25,post);
      f.detail(q.x-p.x-.125,q.y-p.y-.5,p.z-q.z-.125,.25,1.375,.25,post);
      f.detail(-.125,.875,-.125,.25,.125,.25,reflector);
      for (const h of [.375,.75]) f.line(0,h,0,q.x-p.x,h+q.y-p.y,p.z-q.z,rail,2);
    }
  }
}


function suspension(c:AtomicCanvas,road:Street) {
  for (const span of road.spans) {
    if (span.tunnel || span.style!=='cable') continue;
    const len=span.end-span.start, rise=Math.min(24,12+len*.043);
    const n=4*Math.ceil(len/16);
    const deck=c.normalMat(0x657776), band=c.normalMat(0xebdebf), beacon=c.glowMat(0xd74123,22);
    const wire=c.pack(0x454a4f,'metal',36), guy=c.pack(0x8f999b,'metal',30);
    for (const sign of [-1,1]) {
      let prev: {x:number;y:number;z:number}|undefined;
      for (let i=0;i<=n;i++) {
        const t=i/n,p=along(road,span.start+t*len);
        const tower=i*4===n||i*4===n*3;
        const w=sign*(road.radius+.86);
        const x=Math.round((p.x-p.tz*w)*8)/8,z=Math.round((p.z+p.tx*w)*8)/8;
        const h=Math.min(t,1-t);
        const lift=h<.25?1+(rise-1)*h*4:2+(rise-2)*(2-4*h)**2;
        const y=Math.round((p.y+lift)*8)*.125;
        const q=onCanvas(c,{x,z}),a=onCanvas(c,{x:p.x,z:p.z});
        if (c.near(q.x,q.z,8)) {
          if (tower) {
            const u=Math.floor(q.x),v=Math.floor(q.z),b=Math.floor(p.y)-3,r=Math.ceil(y);
            c.boxId(u,b,v,1,r+2-b,1,deck);
            for (const k of [3,r-b-3,r-b+1]) c.put(u,b+k,v,band);
            if (c.includeDetails) {
              c.microBox(q.x-.625,b,q.z-.625,q.x+.625,r+2,q.z+.625,c.pack(0x657776));
              for (const k of [3,r-b-3,r-b+1]) {
                c.microBox(q.x-.75,b+k,q.z-.75,q.x+.75,b+k+1,q.z+.75,c.pack(0xebdebf));
              }
            }
            c.put(u,r+2,v,beacon);
            const length=Math.ceil(Math.hypot(q.x-a.x,q.z-a.z));
            for (let j=0;j<=length;j++) {
              const X=Math.round(q.x+(a.x-q.x)*j/length),Z=Math.round(q.z+(a.z-q.z)*j/length);
              c.boxId(X-1,r-3,Z-1,2,2,2,deck);
            }
          }
          if (c.includeDetails) {
            const f=new Frame(c,q.x,Math.floor(p.y),q.z,1),top=y-Math.floor(p.y);
            f.detail(-.125,0,-.125,.25,top,.25,guy);
            if (prev) f.line(0,top,0,prev.x-x,prev.y-Math.floor(p.y),z-prev.z,wire,3);
          } else if (prev) {
            const k=Math.ceil(Math.max(Math.abs(prev.x-x),Math.abs(prev.y-y),Math.abs(z-prev.z)));
            for (let j=0;j<=k;j++) {
              c.put(q.x+(prev.x-x)*j/k,y+(prev.y-y)*j/k,q.z+(prev.z-z)*j/k,deck);
            }
          }
        }
        prev={x,y,z};
      }
    }
  }
}

export function streetFurniture(c:AtomicCanvas,plan:AstraPlan) {
  const roads=plan.roads.region(c.ox,c.oz,c.width,c.depth).sort((a,b)=>a.id-b.id);
  for (const road of roads) {
    gateway(c,plan,road,false);
    gateway(c,plan,road,true);
    streetProps(c,plan,road);
    guardRails(c,plan,road);
    suspension(c,road);
  }
}
