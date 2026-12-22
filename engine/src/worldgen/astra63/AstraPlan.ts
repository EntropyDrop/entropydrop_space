import { planDistrict } from './AstraDistricts.ts';
import { ahash, clamp, lerp, smooth, ATOMIC_W, ATOMIC_D } from '../atomic/AtomicPlan.ts';
import { astraRelief } from './AstraRelief.ts';
import { astraSites, wrapX, wrapZ, type AstraSite } from './AstraSites.ts';

export type Point = { x: number; z: number };
export type Bend = Point & { y: number; s: number };
export type StreetKind = 'trunk' | 'pass' | 'avenue' | 'lane' | 'promenade' | 'trail';
export interface Span {
  start:number; end:number; tunnel:boolean; style:'arches'|'cable'|'beam'; bays:number; peak:number;
}
export interface Street {
  id: number; kind: StreetKind; owner: number; from: number; to: number;
  radius: number; verge: number; length: number; points: Bend[]; spans: Span[];
}
interface Segment {
  start: Bend; section: number; dx: number; dz: number; inv: number; dy: number; span: number; road: Street;
}
export interface Town extends AstraSite {
  y: number; courtX: number; courtZ: number; gates: Point[]; streets: Street[];
  routes: number[]; exits: number[]; lots: Lot[];
}
export type Building = 'house' | 'villa' | 'arcade' | 'inn' | 'mill' | 'greenhouse' | 'tower'
  | 'rotunda' | 'library' | 'hall' | 'farm' | 'hangar' | 'garden';
/** An even footprint on the metre grid. Facing points from the front door
 * to the road. The access strip remains free of later lots, trees and lamps. */
export interface Lot extends Point {
  id: number; facing: number; town: Town; facade: number; depth: number;
  kind: Building; floors: number; access: number; tint: number; frontage: number;
  streetNumber: number; doorNumber: number;
}

export function lotBounds(lot: Lot) {
  const f=directions[lot.facing];
  return {rx:(f.x?lot.depth:lot.facade)/2,rz:(f.z?lot.depth:lot.facade)/2};
}

export function lotMargin(lot: Lot,x: number,z: number) {
  const f=directions[lot.facing],dx=wrapX(x-lot.x),dz=wrapZ(z-lot.z);
  const v=dx*f.x+dz*f.z, u=Math.abs(dx*f.z-dz*f.x);
  return Math.min(Math.max(u-lot.facade*.5,Math.abs(v)-lot.depth*.5),
    Math.max(u-1.5,v-lot.depth*.5-lot.access,-v));
}

const frontage: Record<AstraSite['use'],[Building[],Building[]]>={
  science: [['rotunda','tower','library','tower','hall'],['villa','rotunda','inn','house','garden']],
  resort: [['inn','arcade','villa','hall','garden'],['house','villa','inn','garden','villa']],
  garden: [['greenhouse','hall','arcade','library','villa'],['farm','house','farm','greenhouse','garden']],
  academy: [['library','rotunda','hall','library','tower'],['inn','library','house','villa','garden']],
  market: [['arcade','inn','hall','arcade','tower'],['greenhouse','arcade','villa','inn','house']],
  works: [['tower','mill','hall','arcade','mill'],['hangar','mill','house','hangar','inn']],
  station: [['hall','inn','tower','arcade','library'],['hangar','house','inn','garden','villa']],
};

// Exact hit test of a line segment against a rectangle expanded by the
// sidewalk width. Rejects corner clips on diagonal and curving streets.
function crosses(seg: Segment,x: number,z: number,rx: number,rz: number) {
  const u=wrapX(seg.start.x-x),v=wrapZ(seg.start.z-z);
  const pad=seg.road.radius+seg.road.verge+.875;
  rx+=pad; rz+=pad;
  if (Math.abs(u)>rx+Math.abs(seg.dx)||Math.abs(v)>rz+Math.abs(seg.dz)) return false;
  const a=seg.dx?(-rx-u)/seg.dx:-Infinity,b=seg.dx?(rx-u)/seg.dx:Infinity;
  const c=seg.dz?(-rz-v)/seg.dz:-Infinity,d=seg.dz?(rz-v)/seg.dz:Infinity;
  return Math.max(0,Math.min(a,b),Math.min(c,d))<=Math.min(1,Math.max(a,b),Math.max(c,d));
}

export interface Park extends Point {
  r:number; id:number; town:Town;
  kind:'dish'|'basin'|'parterre'|'orchard'|'fair'|'allotment'|'yard'|'birch';
}
export const stopVariants={orchard:6,shelter:6,station:4,weather:5,overlook:7} as const;
export interface Layby extends Point {
  id:number; y:number; facing:number; town:Town; road:Street; station:number;
  halfWidth:number; halfDepth:number; kind:keyof typeof stopVariants; variant:number;
}

export function laybyMargin(a:Layby,x:number,z:number) {
  const f=directions[a.facing],dx=Math.abs(wrapX(x-a.x)),dz=Math.abs(wrapZ(z-a.z));
  return Math.max((f.x?dz:dx)-a.halfWidth,(f.x?dx:dz)-a.halfDepth);
}
export interface RoadSample {
  apron?: Point;
  height: number; raw: number; terrain: number; span: Span|null; town: Town | null;
  road: Street | null; offset: number; beyond: number; distance: number; arc: number; section: number; tangentX: number; tangentZ: number; grade: number; junction: boolean;
}
export function blankSample(): RoadSample {
  return { height: 0, raw: 0, terrain: 0, span: null, town: null, road: null, offset: 0, beyond: 0, distance: Infinity, arc: 0, section: 0, tangentX: 0, tangentZ: 0, grade: 0, junction: false };
}

export const directions = [{x:1,z:0},{x:0,z:1},{x:-1,z:0},{x:0,z:-1}];
export function offset(p: Point, x: number, z: number): Point { return {x:p.x+x,z:p.z+z}; }
export function local(p: Point, origin: Point): Point {
  return { x: wrapX(p.x-origin.x), z: wrapZ(p.z-origin.z) };
}
export function unwrap(p: Point, anchor: Point): Point {
  return offset(anchor,wrapX(p.x-anchor.x),wrapZ(p.z-anchor.z));
}
const length = (a: Point, b: Point) => Math.hypot(b.x-a.x,b.z-a.z);
const mix = (a: Point,b: Point,t: number) => ({x:lerp(a.x,b.x,t),z:lerp(a.z,b.z,t)});
const sq = (a: number) => a*a;
const key = (x: number,z: number) => ((Math.floor(x/32) & (ATOMIC_W/32-1)) << 6) + (Math.floor(z/32) & (ATOMIC_D/32-1));

/** Entries live in one unwrapped coordinate frame. Only the bucket key wraps.
 * A query touching two seams sees each object once, in construction order. */
export class SpatialIndex<T> {
  private readonly bins = new Map<number,T[]>();
  private readonly empty: T[] = [];
  add(item: T, x: number, z: number, rx: number, rz: number) {
    for (let i=Math.floor((x-rx)/32);i<=Math.floor((x+rx)/32);i++) {
      for (let j=Math.floor((z-rz)/32);j<=Math.floor((z+rz)/32);j++) {
        const k = key(i*32,j*32);
        let bin = this.bins.get(k);
        if (!bin) this.bins.set(k,bin=[]);
        bin.push(item);
      }
    }
  }
  at(x: number,z: number) { return this.bins.get(key(x,z)) ?? this.empty; }
  region(x: number,z: number,w: number,d: number) {
    const result = new Set<T>();
    for (let i=Math.floor(x/32); i<=Math.floor((x+w-1)/32); i++) {
      for (let j=Math.floor(z/32); j<=Math.floor((z+d-1)/32); j++) {
        for (const item of this.at(i*32,j*32)) result.add(item);
      }
    }
    return [...result];
  }
}

const dimensions: Record<StreetKind,[number,number]> = {
  trunk:[3.75,1.25], pass:[2.875,1.125], avenue:[3.625,2.5],
  lane:[2.375,1.5], promenade:[2.875,2], trail:[1.375,.625],
};

function rounded(path: Point[],passes: number): Point[] {
  let a=path;
  for (let n=0;n<passes;n++) {
    const b: Point[]=[a[0]];
    for (let i=0;i+1<a.length;i++) b.push(mix(a[i],a[i+1],.25),mix(a[i],a[i+1],.75));
    b.push(a[a.length-1]);
    a=b;
  }
  return a;
}

function chainage(path: Point[], spacing: number): Bend[] {
  const len=[0];
  for (let i=1;i<path.length;i++) len.push(len[i-1]+length(path[i-1],path[i]));
  const total=len[len.length-1], n=Math.max(1,Math.ceil(total/spacing)), points:Bend[]=[];
  let cursor=1;
  for (let i=0;i<=n;i++) {
    const s=total*(i/n);
    while (cursor+1<path.length && len[cursor]<s) cursor++;
    const p=mix(path[cursor-1],path[cursor],(s-len[cursor-1])/Math.max(.00001,len[cursor]-len[cursor-1]));
    const prev=points[points.length-1];
    if (!prev || length(prev,p)>.005) points.push({...p,y:0,s:prev ? prev.s+length(prev,p) : 0});
  }
  return points;
}

/** Distance to a rounded rectangular urban footprint. */
export function townMargin(t: AstraSite,x: number,z: number) {
  const r = .28*Math.min(t.rx,t.rz);
  const u = Math.abs(wrapX(x-t.x))-t.rx+r, v = Math.abs(wrapZ(z-t.z))-t.rz+r;
  return Math.sqrt(sq(Math.max(0,u))+sq(Math.max(0,v)))+Math.min(Math.max(u,v),0)-r;
}

function surveySite(t: AstraSite,seed: number): Town {
  const samples:number[]=[];
  for (let i=-2;i<=2;i++) for (let j=-2;j<=2;j++) {
    samples.push(astraRelief(t.x+i*t.rx*.44,t.z+j*t.rz*.44,seed));
  }
  samples.sort((a,b)=>a-b);
  const y=Math.round(clamp(samples[12]*.67+astraRelief(t.x,t.z,seed)*.33,26,
    t.key==='lotus' ? 47 : t.key==='lantern' ? 51 : 105));
  const size=Math.min(t.rx,t.rz);
  const court=clamp(Math.round(t.monumentHeight*.55+9),17,29);
  const courtX=Math.min(court+(t.form==='parade'||t.form==='arc'?9:0),size*.36);
  const courtZ=Math.min(court+(t.form==='quay'?9:0),size*.36);
  const gates=directions.map(({x,z},i)=>{
    const sway=Math.round((ahash(t.id,i,16,seed)-.5)*size*(t.form==='parade'?.14:.63));
    return offset(t,x*(t.rx+4)-z*sway,z*(t.rz+4)+x*sway);
  });
  return {...t,y,courtX,courtZ,gates,streets:[],routes:[],exits:[0,0,0,0],lots:[]};
}

/** A route stays in one winding class. Choose its alignment on cross
 * sections at 48 m intervals. Grades, bends and deep cuttings cost more
 * than a modest detour around a spur. The endpoints are fixed. */
function trace(a: Point,b: Point,seed: number,ground: (x: number,z: number)=>number, salt: number) {
  const dist=length(a,b), nx=(a.z-b.z)/dist, nz=(b.x-a.x)/dist;
  const n=Math.max(2,Math.round(dist/48)), steps=Math.min(8,Math.ceil(dist/140));
  interface State { p: Point; y: number; score: number; parent: number; side: number; shift: number }
  const layers:State[][]=[[{p:a,y:ground(a.x,a.z),score:0,parent:-1,side:0,shift:0}]];
  for (let i=1;i<=n;i++) {
    const t=i/n, base=mix(a,b,t), limit=Math.min(steps,i*2,(n-i)*2);
    const target = Math.sin(Math.PI*t)*(1.9*Math.sin(t*7+ahash(salt,2,8,seed)*6.28)+ahash(salt,7,2,seed)*3-1.5);
    const row: State[]=[];
    for (let j=-limit;j<=limit;j++) {
      const p=offset(base,nx*j*21,nz*j*21), y=ground(p.x,p.z);
      let score=Infinity, parent=-1, shift=0;
      for (let k=0;k<layers[i-1].length;k++) {
        const prev=layers[i-1][k], turn=j-prev.side;
        if (Math.abs(turn)>2) continue;
        const rise=Math.abs(y-prev.y);
        const candidate=prev.score+length(p,prev.p)+rise*.93+sq(Math.max(0,rise-6))*.17
          +sq(turn-prev.shift)*3.2+sq(j-target)*.58+Math.max(0,y-92)*.36;
        if (candidate<score) {score=candidate;parent=k;shift=turn;}
      }
      row.push({p,y,score,parent,side:j,shift});
    }
    layers.push(row);
  }
  const path:Point[]=[];
  for (let i=n,k=0;i>=0;i--) {
    const state=layers[i][k];
    path.push(state.p); k=state.parent;
  }
  return path.reverse();
}

function grade(points: Bend[],a: number,b: number,ground: (x: number,z: number)=>number, urban: boolean) {
  const last=points[points.length-1], n=points.length;
  if (urban) { for (const p of points) p.y=a; return; }
  const length=last.s, slope=Math.max(.104,Math.abs(b-a)/length*1.05);
  let elevations=points.map(p=>ground(p.x,p.z));
  for (let pass=0;pass<18;pass++) {
    elevations=elevations.map((h,i)=>{
      const p=points[i];
      const w=Math.min(32,length*.09);
      const m=Math.min(w,Math.max(0,(length-Math.abs(a-b)/slope)*.49));
      const u=Math.max(0,p.s-m)*slope,v=Math.max(0,length-p.s-m)*slope;
      const y=i===0?a:i===n-1?b:(elevations[i-1]+2*h+elevations[i+1])/4;
      return clamp(y,Math.max(a-u,b-v),Math.min(a+u,b+v));
    });
  }
  // Symmetric slope limits give an anchored, monotone ramp at a pass.
  for (let k=0;k<2;k++) {
    for (let i=1;i<n;i++) {
      const d=(points[i].s-points[i-1].s)*slope;
      elevations[i]=clamp(elevations[i],elevations[i-1]-d,elevations[i-1]+d);
    }
    for (let i=n-2;i>=0;i--) {
      const d=(points[i+1].s-points[i].s)*slope;
      elevations[i]=clamp(elevations[i],elevations[i+1]-d,elevations[i+1]+d);
    }
  }
  for (let i=0;i<n;i++) points[i].y=elevations[i];
}


/** Consecutive elevated or deeply buried cross-sections become actual
 * engineering works. Keep the survey and the deck in the same winding. */
function structures(road:Street,ground:(x:number,z:number)=>number,seed:number) {
  if (road.from<0 || road.owner>=0) return;
  let first=0,peak=0;
  const samples=road.points.map(p=>p.s>50 && road.length-p.s>50 ? p.y-ground(p.x,p.z) : 0);
  for (const tunnel of [false,true]) {
    const threshold=tunnel?10:4.625;
    first=0;peak=0;
    for (let i=1;i<samples.length;i++) {
      const depth=tunnel?-samples[i]:samples[i];
      if (depth>threshold) {
        if (!first) first=i;
        peak=Math.max(peak,depth);
      } else if (first) {
        const start=road.points[first].s,end=road.points[i-1].s;
        if (end-start>(tunnel?33:29) && peak>(tunnel?16:8.5)) {
          const variant=ahash(first,road.id,121,seed);
          const style=variant<.43?'arches':end-start>112 && variant>.68?'cable':'beam';
          const bays=Math.max(2,Math.round((end-start)/(style==='arches'?17:23)));
          road.spans.push({start,end,tunnel,style,bays,peak});
        }
        first=0;peak=0;
      }
    }
  }
}

export function along(road: Street,s: number) {
  const pts=road.points;
  let a=0,b=pts.length-1;
  while (b-a>1) { const m=(a+b)>>1; if (pts[m].s>s) b=m; else a=m; }
  const p=pts[a],q=pts[b],len=q.s-p.s;
  return { ...mix(p,q,clamp((s-p.s)/len)), y:lerp(p.y,q.y,clamp((s-p.s)/len)), tx:(q.x-p.x)/len,tz:(q.z-p.z)/len };
}

// Exit indices progress east, south, west, north. Each intercity drive
// connects two named gates. Unused radial drives terminate on a local loop.
const connections: [number,number,number,number][] = [
  [0,0,1,2],[1,0,2,2],[2,0,3,2],[3,0,4,2],[4,0,5,2],[5,0,6,2],
  [6,1,7,2],[7,0,8,1],[8,0,9,2],[9,0,10,2],[10,0,11,2],[11,0,12,2],
  [12,0,13,2],[13,0,14,2],[14,0,0,2],
  [15,0,16,2],[16,0,17,2],[17,0,18,2],[18,0,19,2],[19,0,20,2],
  [20,0,21,2],[21,0,22,2],[22,0,23,2],[23,0,24,2],[24,0,25,2],
  [25,0,26,2],[26,0,15,2],
  [0,3,15,1],[1,1,16,3],[2,3,17,1],[3,1,18,3],[4,3,19,1],
  [5,3,20,1],[6,3,21,1],[8,3,22,1],[9,1,23,3],[10,1,24,3],
  [12,3,25,1],[13,3,26,1],[14,1,15,3],
];

export class AstraPlan {
  readonly towns: Town[];
  readonly streets: Street[]=[];
  readonly lots: Lot[]=[];
  readonly parks:Park[]=[];
  readonly laybys:Layby[]=[];
  readonly laybysAt=new SpatialIndex<Layby>();
  readonly viewpoints=new SpatialIndex<Layby>();
  readonly parksAt=new SpatialIndex<Park>();
  readonly districts=new SpatialIndex<Town>();
  readonly lotsAt=new SpatialIndex<Lot>();
  readonly roads=new SpatialIndex<Street>();
  private readonly segments=new SpatialIndex<Segment>();
  readonly seed: number;

  constructor(seed: number) {
    this.seed=seed;
    this.towns=astraSites(seed).map(t=>surveySite(t,seed));
    for (const t of this.towns) this.districts.add(t,t.x,t.z,t.rx+140,t.rz+140);
    for (const [from,d1,to,d2] of connections) this.link(from,d1,to,d2);
    this.valley();
    for (const t of this.towns) this.localNetwork(t);
    for (const t of this.towns) this.parcels(t);
    for (const t of this.towns) this.landscape(t);
    for (const r of this.streets) if (r.owner<0 && r.from>=0) this.roadside(r);
  }

  private terrain(x: number,z: number,sample?: RoadSample) {
    let h=astraRelief(x,z,this.seed);
    if (sample) {sample.raw=h;sample.town=null;}
    for (const t of this.districts.at(x,z)) {
      const margin=townMargin(t,x,z);
      if (sample && margin<=9) sample.town=t;
      if (margin<=12) return t.y;
      h=lerp(t.y,h,smooth((margin-12)/(72+Math.min(55,Math.abs(h-t.y)*.95))));
    }
    return h;
  }

  private street(kind: StreetKind,path: Point[],y0: number,y1: number,
    owner=-1,from=-1,to=-1,smoothPasses=2) {
    const points=chainage(rounded(path,smoothPasses),owner>=0?4.5:7);
    grade(points,y0,y1,(x,z)=>this.terrain(x,z),owner>=0);
    const [radius,verge]=dimensions[kind];
    const road: Street={id:this.streets.length,kind,from,to,owner,radius,verge,points,spans:[],length:points.at(-1)!.s};
    structures(road,(x,z)=>this.terrain(x,z),this.seed);
    this.streets.push(road);
    if (owner>=0) this.towns[owner].streets.push(road);
    for (let i=1;i<points.length;i++) {
      const a=points[i-1],b=points[i],dx=b.x-a.x,dz=b.z-a.z,span=b.s-a.s;
      const seg={start:a,section:i-1,dx,dz,inv:1/(span*span),dy:b.y-a.y,span,road};
      const cx=a.x+dx*.5,cz=a.z+dz*.5,rx=Math.abs(dx)*.5,rz=Math.abs(dz)*.5;
      const influence=owner>=0 ? 14 : kind==='trail'?14:48;
      this.segments.add(seg,cx,cz,rx+Math.max(29,influence),rz+Math.max(29,influence));
      this.roads.add(road,cx,cz,rx+17,rz+17);
    }
    return road;
  }

  private link(from: number,d1: number,to: number,d2: number) {
    const a=this.towns[from], b=this.towns[to], dir1=directions[d1], dir2=directions[d2];
    const p=a.gates[d1],q=unwrap(b.gates[d2],p);
    // Keep the assigned pass even if a seed moves an endpoint across
    // the half-period where the shortest winding changes direction.
    if (d1===3 && q.z>p.z) q.z-=ATOMIC_D;
    if (d1===1 && q.z<p.z) q.z+=ATOMIC_D;
    const start=offset(p,dir1.x*52,dir1.z*52), end=offset(q,dir2.x*52,dir2.z*52);
    let via=trace(start,end,this.seed,(x,z)=>this.terrain(x,z),from*173+to);
    if (from===6 && to===7) {
      via=[start,{x:-1312,z:591},{x:-1146,z:776},{x:-990,z:955},{x:-822,z:996},
        {x:end.x-100,z:870},{x:end.x-74,z:end.z+21},end];
    }
    if (from===21 && to===22) {
      via=[start,{x:-928,z:-665},{x:-832,z:-568},{x:-715,z:-569},{x:-569,z:-657},
        {x:-344,z:-703},{x:-132,z:-618},end];
    }
    const road=this.street(from<15 && to<15?'trunk':'pass',[p,...via,q],a.y,b.y,-1,from,to,3);
    a.routes.push(road.id);b.routes.push(road.id);
    a.exits[d1]++;b.exits[d2]++;
  }

  private valley() {
    const hill=this.towns[7],market=this.towns[8];
    const hillGate=hill.gates[3], eastGate=market.gates[2];
    hill.exits[3]++; market.exits[2]++;
    const way=(a: number,b: number,xy: number[][],kind: StreetKind='pass') =>
      this.street(kind,xy.map(([x,z])=>({x,z})),a,b,-1,-1,-1);
    // The trunk meets the existing surveyed entrance at the station. A
    // separate pedestrian path leads up the orchard without crossing the lake.
    way(market.y,34,[[eastGate.x,eastGate.z],[113,121],[76,94],[58,51],[56,18]]);
    way(34,14,[[56,18],[61,-32],[61,-76],[31,-128],[-28,-143]]);
    way(14,14,[[-28,-143],[-43,-125],[-42,-96],[-30,-90]],'lane');
    way(34,34,[[56,18],[43,13],[33,5],[21,6],[11,2],[4,0]],'trail');
    way(hill.y,33,[[hillGate.x,hillGate.z],[-467,483],[-527,401],[-521,316],[-498,236]]);
    way(33,32,[[-498,236],[-528,112],[-522,39],[-489,-4],[-493,-116],[-527,-170],[-523,-249],[-442,-306],[-328,-321]]);
    way(32,14,[[-328,-321],[-221,-315],[-156,-280],[-74,-246],[-42,-188],[-28,-143]]);
    way(33,34,[[-498,236],[-427,216],[-375,195],[-362,162]],'lane');
    way(32,29,[[-328,-321],[-340,-288],[-353,-259],[-405,-239]],'trail');
  }

  private localNetwork(t: Town) {
    const route=(kind:StreetKind,path:Point[],passes=2)=>this.street(kind,path,t.y,t.y,t.id,t.id,t.id,passes);
    planDistrict(t,this.seed,route,along);
  }

  /** Road samples use block centres for grading. Fixtures need their actual
   * sub-block centre, including clearance to the inside of the next bend. */
  clearsPavement(x: number,z: number,radius: number) {
    for (const seg of this.segments.at(x,z)) {
      const dx=wrapX(x-seg.start.x),dz=wrapZ(z-seg.start.z);
      const t=clamp((dx*seg.dx+dz*seg.dz)*seg.inv);
      if (sq(dx-t*seg.dx)+sq(dz-t*seg.dz)<sq(seg.road.radius+radius)) return false;
    }
    return true;
  }

  sample(x: number,z: number,out=blankSample()): RoadSample {
    x=wrapX(Math.floor(x));z=wrapZ(Math.floor(z));
    const base=this.terrain(x,z,out);
    out.road=null;out.span=null;out.apron=undefined;out.height=out.terrain=base;out.distance=Infinity;out.junction=false;
    const px=x+.5,pz=z+.5;
    let best=Infinity, rank=Infinity, other=Infinity, elevation=0;
    for (const seg of this.segments.at(x,z)) {
      const a=seg.start, dx=wrapX(px-a.x), dz=wrapZ(pz-a.z);
      const t=clamp((dx*seg.dx+dz*seg.dz)*seg.inv);
      const u=dx-t*seg.dx,v=dz-t*seg.dz;
      const d2=u*u+v*v;
      if (d2>2304) continue;
      const road=seg.road, d=Math.sqrt(d2), margin=d-road.radius-road.verge;
      if (road.owner>=0 && d>14 || road.kind==='trail' && d>14) continue;
      // A narrow path meeting a wide avenue must win over the avenue's
      // verge until it reaches the carriageway. Blend earthworks using
      // the real margin, independently of this junction priority.
      const score=d<road.radius?d-road.radius-8:margin;
      if (score>=rank) {
        if (road!==out.road && margin<other) other=margin;
        continue;
      }
      if (road!==out.road) other=Math.min(best,other);
      out.road=road;
      rank=score;best=margin;out.distance=d;
      out.tangentX=seg.dx/seg.span;out.tangentZ=seg.dz/seg.span;
      out.offset=v*out.tangentX-u*out.tangentZ;
      // At the outside of a bend, perpendicular distance to the
      // infinite tangent can be much shorter than distance to the road.
      out.beyond=t===0 || t===1 ? u*out.tangentX+v*out.tangentZ : 0;
      out.arc=a.s+t*seg.span;out.section=seg.section;
      out.grade=t>0 && t<1 ? seg.dy/seg.span : 0;
      elevation=a.y+t*seg.dy;
    }
    const road=out.road;
    if (road) {
      out.junction=other<2.5;
      const reach=road.owner>=0 ? 6 : road.kind==='trail' ? (x<0 && x>-20 ? 3 : 9) : 20+Math.min(20,Math.abs(elevation-base)*.66);
      out.terrain=out.height=lerp(elevation,base,smooth((best-1)/reach));
      for (const span of road.spans) {
        const depth=Math.min(out.arc-span.start,span.end-out.arc);
        if (depth<0) continue;
        out.span=span;
        if (span.tunnel) {
          const portal=1-smooth((best-2)/7);
          out.terrain=lerp(out.height,base,Math.max(portal,smooth(depth/11)));
          if (best<=1.75) out.terrain=Math.max(out.terrain,elevation+8);
        } else {
          const earth=lerp(out.height,base,smooth(depth/9));
          out.terrain=best<=.5?Math.min(earth,elevation):earth;
        }
        if (best>.5) out.height=out.terrain;
        break;
      }
    }
    if (road && road.owner<0 && !out.span && best>.375) {
      for (const stop of this.laybysAt.at(x,z)) {
        if (road!==stop.road) continue;
        const margin=laybyMargin(stop,x+.5,z+.5);
        const f=directions[stop.facing],dx=wrapX(px-stop.x),dz=wrapZ(pz-stop.z);
        const b=dx*f.x+dz*f.z-stop.halfDepth;
        if (b>0 && b<10 && Math.abs(dx*f.z-dz*f.x)<3) {
          // Meet the exact derivative of the shoulder at one end, and
          // the level apron at the other. Gradients are in world axes.
          const a=best-.375,t=a/(a+b), blend=smooth(t);
          const axis=(1-blend)*out.grade, scale=6*t*(1-t)*(stop.y-elevation)/sq(a+b);
          const k=b*Math.sign(out.offset);
          out.apron={
            x:axis*out.tangentX-scale*(k*out.tangentZ+a*f.x),
            z:axis*out.tangentZ+scale*(k*out.tangentX-a*f.z),
          };
          out.terrain=out.height=lerp(elevation,stop.y,blend);
          break;
        }
        if (margin>=11) continue;
        const weight=smooth((11-margin)/11)*smooth((best-.5)/.875);
        out.terrain=out.height=lerp(out.height,stop.y,weight);
      }
    }
    return out;
  }

  /** Place turnouts on straight, gently graded sections. Pick from both
   * shoulders and reject cuttings, spans, difficult earthworks and blind
   * approaches before changing a single terrain column. */
  private roadside(road:Street) {
    const n=Math.max(1,Math.round(road.length/610)),clearance=road.radius+road.verge;
    const options:Record<Town['use'],Layby['kind'][]>={
      garden:['orchard','orchard','shelter'],market:['orchard','shelter','station'],
      works:['station','weather','station'],station:['station','overlook','shelter'],
      academy:['weather','shelter','overlook'],science:['weather','overlook','weather'],
      resort:['overlook','shelter','orchard'],
    };
    for (let i=0;i<n;i++) {
      const random=(k:number)=>ahash(road.id,i,1400+k,this.seed);
      const hw=10+Math.floor(4*random(0)),hd=8+Math.floor(3*random(1));
      for (let j=0;j<80;j++) {
        const station=road.length*(i+.13+.74*random(j+5))/n;
        if (Math.min(station,road.length-station)<93 ||
          road.spans.some(s=>station>s.start-44 && station<s.end+44)) continue;
        const p=along(road,station);
        if (Math.max(Math.abs(p.tx),Math.abs(p.tz))<.965) continue;
        const east=Math.abs(p.tx)>Math.abs(p.tz);
        const facing=(east?1:0)+(random(66+j)<.5?0:2),f=directions[facing];
        const d=hd+clearance+4;
        const x=Math.round(p.x-f.x*d),z=Math.round(p.z-f.z*d),y=Math.round(p.y);
        if (x>-1320 && x<220 && Math.abs(wrapZ(z))<570) continue;
        if (this.laybys.some(a=>Math.hypot(wrapX(x-a.x),wrapZ(z-a.z))<250)) continue;
        let legal=true;
        for (const u of [-hw,0,hw]) for (const v of [-hd,0,hd]) {
          const sample=this.sample(x+u*f.z-v*f.x,z-u*f.x-v*f.z);
          if (sample.road!==road || sample.span || sample.town || sample.distance<clearance+1.75
            || Math.abs(sample.height-y)>10 || Math.abs(sample.raw-y)>20
            || v===-hd && Math.abs(sample.height-y)>(u===0?1:2.75)) legal=false;
        }
        if (!legal) continue;
        const town=this.towns[station<road.length*.5?road.from:road.to];
        const uses=options[town.use].filter(k=>k!=='overlook');
        let kind:Layby['kind']=uses[Math.floor(random(113)*uses.length)];
        const last=this.laybys.at(-1)?.kind;
        if (last===kind) kind=uses.find(k=>k!==kind) ?? kind;
        // Both eyepieces look away from the traffic. Reserve the viewing
        // platform for a drop with a clear foreground on both sightlines.
        let drop=0,open=true;
        for (const u of [-4,0,4]) for (const depth of [6,12,20,32,48,64]) {
          const x1=x+f.z*u-f.x*(hd+depth),z1=z-f.x*u-f.z*(hd+depth);
          const h=this.sample(x1,z1).terrain;
          if (h>y+depth*.09+1) open=false;
          if (depth>=32) drop=Math.max(drop,y-h);
        }
        if (open && drop>8 && last!=='overlook' && (kind!=='station' || town.use!=='works')) kind='overlook';
        // Travel order is stable across chunks. Exhaust the silhouettes for
        // each use before repeating one, even at the join of the two rings.
        const variant=this.laybys.filter(a=>a.kind===kind).length%stopVariants[kind];
        const stop:Layby={id:this.laybys.length,x,z,y,road,town,facing,kind,variant,station,halfWidth:hw,halfDepth:hd};
        this.laybys.push(stop);
        this.laybysAt.add(stop,x,z,hw+12,hw+12);
        if (kind==='overlook') this.viewpoints.add(stop,x-f.x*38,z-f.z*38,
          f.x ? 38 : 19,f.z ? 38 : 19);
        break;
      }
    }
  }

  /** Claim only residual ground. A small park cannot consume the entrance
   * strip of an existing lot or intrude into the crown of a curved road. */
  private landscape(t:Town) {
    const candidates:{x:number;z:number;r:number;bias:number}[]=[];
    const parks:Park[]=[];
    for (let i=16-t.rx;i<t.rx-12;i+=14) for (let j=16-t.rz;j<t.rz-12;j+=14) {
      const x=t.x+i+Math.floor(ahash(i,j,t.id,this.seed)*8);
      const z=t.z+j+Math.floor(ahash(i,j,t.id+1,this.seed)*8);
      if (Math.abs(x-t.x)<t.courtX+14 && Math.abs(z-t.z)<t.courtZ+14) continue;
      const margin=townMargin(t,x,z);
      if (margin>-10) continue;
      let r=Math.min(20,Math.floor(-margin*.72));
      for (const l of t.lots) {
        r=Math.min(r,Math.floor(lotMargin(l,x,z)-2.5));
        if (r<7) break;
      }
      if (r<7) continue;
      for (const seg of this.segments.at(x,z)) {
        while (r>=7 && crosses(seg,x,z,r+1,r+1)) r-=2;
        if (r<7) break;
      }
      if (r<7) continue;
      candidates.push({x,z,r,bias:ahash(i,j,t.id+2,this.seed)});
    }
    const choices:Record<Town['use'],Park['kind'][]>={
      science:['dish','basin','parterre','birch'],station:['basin','parterre','birch','orchard'],
      garden:['orchard','allotment','orchard','parterre'],market:['fair','orchard','parterre','basin'],
      academy:['parterre','dish','birch','basin'],works:['yard','birch','yard','parterre'],
      resort:['basin','birch','parterre','orchard'],
    };
    candidates.sort((a,b)=>b.r+b.bias*3-a.r-a.bias*3);
    const count=Math.ceil(t.rx*t.rz/2150);
    for (const a of candidates) {
      if (parks.length>=count) break;
      if (parks.some(b=>Math.abs(b.x-a.x)<a.r+b.r+9 && Math.abs(b.z-a.z)<a.r+b.r+9)) continue;
      const kind=choices[t.use][parks.length%4];
      const park:Park={x:a.x,z:a.z,r:a.r,kind,id:this.parks.length,town:t};
      this.parks.push(park);parks.push(park);
      this.parksAt.add(park,a.x,a.z,a.r+6,a.r+6);
    }
  }

  private parcels(t: Town) {
    const addresses=new Map<number,{at:number;lot:Lot}[]>();
    const family=frontage[t.use], leafy=t.use==='garden'||t.form==='grove';
    const rects:{x:number;z:number;rx:number;rz:number}[]=[];
    const overlaps=(x:number,z:number,rx:number,rz:number,gap:number)=>{
      for (const rect of rects) {
        if (Math.abs(x-rect.x)<rx+rect.rx+gap && Math.abs(z-rect.z)<rz+rect.rz+gap) return true;
      }
      return false;
    };
    const accept=(road:Street,s:number,side:number,small:boolean)=>{
      const p=along(road,s), nx=-p.tz*side, nz=p.tx*side;
      const facing=Math.abs(nx)>Math.abs(nz)?(nx<0?0:2):(nz<0?1:3), f=directions[facing];
      const seed=Math.round(s*32)*side, random=(i:number)=>ahash(road.id,seed,i,this.seed);
      if (road.kind==='promenade'&&side>0) return;
      const civic=road.kind==='promenade'||(road.kind==='avenue'&&length(t,p)<Math.min(t.rx,t.rz)*.6);
      const types=family[civic?0:1];
      let kind=types[Math.floor(random(31)*types.length)];
      if (small) kind=leafy && random(37)<.45?'garden':'house';
      if (road.kind==='trail') kind=leafy && !small && random(56)>.52?'farm':'garden';
      const large=['hall','library','mill','hangar','farm','rotunda'].includes(kind);
      let facade=2*((small?4:large?8:5)+Math.floor(random(33)*(small?2:4)));
      let depth=2*((small?4:large?6:5)+Math.floor(random(34)*(small?2:3)));
      if (kind==='rotunda') depth=facade=Math.min(18,facade);
      const rx=(f.x?depth:facade)*.5,rz=(f.z?depth:facade)*.5;
      const clearance=road.radius+road.verge, delta=clearance+Math.abs(nx)*rx+Math.abs(nz)*rz
        +1.9+random(35)*(leafy?5:civic?1.5:3);
      const x=Math.round(p.x+nx*delta),z=Math.round(p.z+nz*delta);
      if (townMargin(t,x+Math.sign(x-t.x)*rx,z+Math.sign(z-t.z)*rz)>-1) return;
      const u=Math.max(0,Math.abs(x-t.x)-rx)/t.courtX,v=Math.max(0,Math.abs(z-t.z)-rz)/t.courtZ;
      if (u*u+v*v<1 || overlaps(x,z,rx,rz,leafy?4:2.75)) return;
      const nearby=this.segments.at(x,z);
      for (const seg of nearby) if (crosses(seg,x,z,rx,rz)) return;

      // Ray cast from the actual, snapped door, not the centre of the plot.
      const doorX=x+f.x*depth*.5,doorZ=z+f.z*depth*.5;
      let access=1;
      for (;access<20;access++) {
        const px=doorX+access*f.x,pz=doorZ+access*f.z;
        if (nearby.some(seg=>{
          if (seg.road!==road) return false;
          const dx=px-seg.start.x,dz=pz-seg.start.z,k=clamp((dx*seg.dx+dz*seg.dz)*seg.inv);
          return sq(dx-k*seg.dx)+sq(dz-k*seg.dz)<sq(clearance-.5);
        })) break;
      }
      if (access>=20) return;
      const path={x:doorX+f.x*access*.5,z:doorZ+f.z*access*.5,
        rx:f.x?access*.5:1.5,rz:f.z?access*.5:1.5};
      if (overlaps(path.x,path.z,path.rx,path.rz,.75)) return;
      const floors=kind==='tower'?5+Math.floor(random(45)*6):kind==='inn'||kind==='arcade'
        ?2+Math.floor(random(45)*(civic?4:3)):kind==='villa'||kind==='library'?2:kind==='house'&&random(45)>.58?2:1;
      const lot:Lot={id:this.lots.length,x,z,facade,depth,access,facing,town:t,kind,floors,
        tint:Math.floor(random(51)*256),frontage:road.id,streetNumber:t.streets.indexOf(road)+1,doorNumber:0};
      const row=road.id*2+(side>0?1:0);
      if (!addresses.has(row)) addresses.set(row,[]);
      addresses.get(row)!.push({at:s,lot});
      this.lots.push(lot);t.lots.push(lot);rects.push({x,z,rx,rz},path);
      this.lotsAt.add(lot,x,z,rx+9+access*Math.abs(f.x),rz+9+access*Math.abs(f.z));
    };
    for (const small of [false,true]) for (const road of t.streets) {
      for (const side of [-1,1]) {
        const spacing=small?9:leafy?18:13;
        const start=5+spacing*ahash(road.id,side,small?28:7,this.seed);
        for (let s=start;s<road.length-4;s+=spacing) {
          if (small && ahash(road.id,side,Math.round(s),this.seed)<(leafy?.8:.48)) continue;
          accept(road,s,side,small);
        }
      }
    }
    // Infill is allocated after larger sites. Number the combined frontage
    // by chainage, including reserved plots, before any tile is rendered.
    for (const [row,sites] of addresses) {
      sites.sort((a,b)=>a.at-b.at);
      sites.forEach(({lot},i)=>{lot.doorNumber=2*i+1+(row&1);});
    }
  }
}

let lastPlan: AstraPlan | undefined;
export function astraPlan(seed: number) {
  if (lastPlan?.seed!==seed) lastPlan=new AstraPlan(seed);
  return lastPlan;
}
