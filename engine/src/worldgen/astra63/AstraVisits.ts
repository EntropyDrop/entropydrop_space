import { ATOMIC_D, ATOMIC_W } from '../atomic/AtomicPlan.ts';
import { along, astraPlan, directions, type Lot, type Street } from './AstraPlan.ts';
import { ASTRA_EYE_PITCH, ASTRA_FOV, ASTRA_SPAWN_CM } from './AstraSpec.ts';
import { artTurn,wrapX,wrapZ } from './AstraSites.ts';

export interface AstraArrival {
  x:number; y:number; z:number; yaw:number; pitch:number;
  projection:'flat'|'torus'; fov:number;
}


export interface AstraCrossing {
  road:Street; at:number; axis:'x'|'z'; next?:number;
  key:'seam-road'|'seam-bridge'|'seam-tunnel'|'seam-bend';
  title:string;
}

/** Intersection in unwrapped chainage. The same trip can cross a meridian
 * twice in one short bend. Never replace that curve by its endpoint chord. */
export function astraCrossings(seed:number) {
  const stops:AstraCrossing[]=[];
  let longest=0;
  const include=(stop:AstraCrossing)=>{
    const index=stops.findIndex(s=>s.key===stop.key);
    if (index<0) stops.push(stop);
    else if (stop.key==='seam-bridge') stops[index]=stop;
  };
  for (const road of astraPlan(seed).streets) {
    if (road.owner>=0 || road.from<0) continue;
    let last=-Infinity;
    for (let i=1;i<road.points.length;i++) {
      const a=road.points[i-1],b=road.points[i];
      for (const axis of ['x','z'] as const) {
        const period=axis==='x'?ATOMIC_W:ATOMIC_D;
        const from=Math.floor(a[axis]/period+.5),to=Math.floor(b[axis]/period+.5);
        if (from===to) continue;
        const plane=(Math.max(from,to)-.5)*period;
        const at=a.s+(b.s-a.s)*(plane-a[axis])/(b[axis]-a[axis]);
        if (at<24 || road.length-at<24) continue;
        const span=road.spans.find(s=>s.start<=at && s.end>=at);
        if (axis==='x') {
          include({road,at,axis,key:'seam-road',title:'X · Valley crossing'});
          continue;
        }
        if (at-last>=12 && at-last<=75) {
          include({road,at:last,next:at,axis,key:'seam-bend',title:'Z · Double crossing'});
        }
        last=at;
        if (span?.tunnel) {
          include({road,at,axis,key:'seam-tunnel',title:'Z · Inside the tunnel'});
        } else if (span && Math.min(at-span.start,span.end-at)>longest) {
          longest=Math.min(at-span.start,span.end-at);
          include({road,at,axis,key:'seam-bridge',title:'Z · On the viaduct'});
        }
      }
    }
  }
  return stops;
}

export function astraAddress(lot: Lot) {
  const code=(n:number)=>String(n).padStart(2,'0');
  return lot.town.key+'-'+code(lot.streetNumber)+'-'+code(lot.doorNumber);
}

function atDoor(lot:Lot):AstraArrival {
  // The walk to the door is reserved when placing the lot. Use the
  // sidewalk end of that walk, including on a diagonal or wrapped lot.
  const n=directions[lot.facing];
  const distance=Math.min(8,lot.access+.5), r=lot.depth*.5+distance;
  const open=lot.kind==='garden'||lot.kind==='farm';
  const pitch=open?.025:Math.atan2(lot.kind==='house'?.68:1.12,distance-.75);
  return {x:8192+wrapX(lot.x+n.x*r),z:1024+wrapZ(lot.z+n.z*r),y:lot.town.y+.125,
    yaw:Math.atan2(n.x,n.z),pitch,projection:'torus',fov:distance<5?83:68};
}

/** Public places only. Resolve the local coordinate before wrapping into
 * storage coordinates. The camera looks back at the original, unwrapped site. */
export function astraArrival(seed:number,key:string):AstraArrival|undefined {
  if (key==='orchard') return {x:ASTRA_SPAWN_CM.x/100,y:ASTRA_SPAWN_CM.y/100,z:ASTRA_SPAWN_CM.z/100,
    yaw:Math.PI/2,pitch:ASTRA_EYE_PITCH,projection:'flat',fov:ASTRA_FOV};
  const plan=astraPlan(seed);
  if (key.startsWith('seam-')) {
    const stop=astraCrossings(seed).find(visit=>visit.key===key);
    if (!stop) return undefined;
    // Start one short walk before the join, facing down the actual lane.
    const p=along(stop.road,stop.at-12),q=along(stop.road,stop.at+(stop.next?2:9));
    return {x:8192+wrapX(p.x),z:1024+wrapZ(p.z),y:Math.ceil(p.y*8)/8+.125,
      yaw:Math.atan2(p.x-q.x,p.z-q.z),
      pitch:Math.atan2(q.y-p.y,Math.hypot(q.x-p.x,q.z-p.z))+.035,projection:'torus',fov:64};
  }
  const address=/^([a-z]+)-([0-9]{2})-([0-9]{2})$/.exec(key);
  if (address) {
    const town=plan.towns.find(t=>t.key===address[1]);
    const lot=town?.lots.find(l=>l.streetNumber===Number(address[2]) && l.doorNumber===Number(address[3]));
    return lot?atDoor(lot):undefined;
  }
  const rest=/^stop-([1-9][0-9]?)$/.exec(key);
  if (rest) {
    const stop=plan.laybys[Number(rest[1])-1];
    if (!stop) return undefined;
    const f=directions[stop.facing],v=stop.halfDepth-1.25;
    const x=stop.x+f.x*v+f.z*.5,z=stop.z+f.z*v-f.x*.5;
    const pitch=stop.kind==='weather' ? .29 : stop.kind==='station' ? .15 : .04;
    return {x:8192+wrapX(x),y:stop.y,z:1024+wrapZ(z),
      yaw:Math.atan2(x-stop.x,z-stop.z),pitch,projection:'torus',fov:69};
  }
  if (key==='skyway' || key==='pass') {
    const road=plan.streets.find(r=>r.spans.some(s=>key==='pass'?s.tunnel&&s.end-s.start>180:!s.tunnel&&s.style==='cable'));
    const span=road?.spans.find(s=>key==='pass'?s.tunnel&&s.end-s.start>180:!s.tunnel&&s.style==='cable');
    if (!road || !span) return undefined;
    const p=along(road,span.start+(span.tunnel?-14:2)),q=along(road,span.start+17);
    return {x:8192+wrapX(p.x),z:1024+wrapZ(p.z),y:Math.ceil(p.y*8)/8+.125,
      yaw:Math.atan2(p.x-q.x,p.z-q.z),pitch:Math.atan2(q.y-p.y,Math.hypot(q.x-p.x,q.z-p.z))+.08,projection:'torus',fov:64};
  }
  const t=plan.towns.find(site=>site.key===key);
  if (!t) return undefined;
  const turn=artTurn(t.art);
  const u=t.id%2===1?2.5:-2.5,v=Math.floor(turn%2?t.courtX:t.courtZ)-.5;
  const dx=[u,v,-u,-v][turn],dz=[v,-u,-v,u][turn];
  const angle=Math.atan2(t.monumentHeight+1.5,Math.hypot(dx,dz));
  // Antlers, crowns and tilted rings project towards the viewer above
  // the centreline. Leave a little sky without losing the plaque below.
  const lift=t.art==='stag'||t.art==='orbits'||t.art==='seed'?.065:
    t.art==='globe'||t.art==='prism'?.036:0;
  return {x:8192+wrapX(t.x+dx),y:t.y,z:1024+wrapZ(t.z+dz),
    yaw:Math.atan2(dx,dz),pitch:angle*.44+lift,fov:Math.max(60,Math.ceil(angle*180/Math.PI)+20),projection:'torus'};
}
