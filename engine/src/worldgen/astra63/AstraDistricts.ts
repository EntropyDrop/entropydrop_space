import { ahash } from '../atomic/AtomicPlan.ts';
import type { Point, Street, StreetKind, Town } from './AstraPlan.ts';

const PI=Math.PI,tau=2*PI;
const signs=[-1,1];
type Draw=(kind:StreetKind,path:Point[],passes?:number)=>Street;
type Station=(road:Street,s:number)=>Point;

/** Keep through traffic out of pedestrian squares. Each layout is constructed
 * from shared junctions, not independently placed pieces of street. Route
 * chainage is used to join the rounded curves at their actual centreline. */
export function planDistrict(t:Town,seed:number,draw:Draw,at:Station) {
  const random=(n:number)=>ahash(t.id,n,825,seed);
  // Local X follows the long axis. Rotate the whole plan, gates included,
  // without reflecting the street normal used by the frontage allocator.
  const rotation=(t.rx<t.rz?1:0)+(t.id%3===1?2:0);
  const turn=(n:number)=>(n+rotation)&3;
  const w=rotation%2?t.rz:t.rx,h=rotation%2?t.rx:t.rz;
  const rx=rotation%2?t.courtZ:t.courtX,rz=rotation%2?t.courtX:t.courtZ;
  const U=[1,0,-1,0][rotation],V=[0,1,0,-1][rotation];
  const p=(x:number,z:number)=>({x:t.x+U*x-V*z,z:t.z+V*x+U*z});
  // Leave the monument, perimeter gates and their bearings fixed. The land
  // between them bows towards the low ground and the more heavily used gate.
  const bias=(random(37)-.5)*.22, skew=(random(39)-.5)*.23;
  const site=(x:number,z:number)=>{
    const r=Math.max(Math.abs(x),Math.abs(z));
    const bend=Math.min(1,Math.max(0,(r-.22)*5));
    const u=x+bend*bias*(1-x*x)*Math.sin(PI*z);
    const v=z+bend*skew*(1-z*z)*Math.sin(PI*x);
    return p(u*w,v*h);
  };
  const side=(a:Point)=>({x:(a.x-t.x)*U+(a.z-t.z)*V,z:-(a.x-t.x)*V+(a.z-t.z)*U});
  const on=(r:Street,k:number):Point=>at(r,r.length*k);
  const lane=(...path:Point[])=>draw('lane',path);
  const drive=(...path:Point[])=>draw('avenue',path,3);
  const path=(...points:Point[])=>draw('trail',points);
  const entry=(n:number,node:Point,...way:Point[])=>{
    if (t.exits[turn(n)]) drive(t.gates[turn(n)],...way,node);
  };
  const elbow=(origin:Point,x:number,z:number)=>{
    const d=side(origin);
    return p(d.x+x,d.z+z);
  };
  const power=(v:number)=>Math.abs(v)<1e-7?0:Math.sign(v)*Math.abs(v)**(
    t.form==='parade'||t.form==='quay'?.44:t.form==='terraces'?.68:1);
  const court=(a:number)=>p(rx*power(Math.cos(a)),rz*power(Math.sin(a)));
  const square=Array.from({length:65},(_,i)=>court(i*tau/64));
  draw('promenade',square,0);
  const axis=square.filter((_,i)=>i%16===0);
  const sign=t.id%2?1:-1;
  const pier=(i:number,s:number)=>i===0?site(s,0):i===1?site(0,s):i===2?site(-s,0):site(0,-s);

  if (t.form==='parade' && t.use==='academy') {
    // Separate the student paths through the quadrangles from the avenue
    // along the backs of the halls. The skewed wings meet at the library.
    const upper=drive(site(-.78,-.27),site(-.35,-.69),site(.14,-.72),site(.74,-.38));
    const lower=lane(site(-.72,.51),site(-.18,.55),site(.46,.74),site(.79,.35));
    for (const i of [0,2]) {
      const k=i===0?1:0;
      const wing=drive(on(upper,k),site(i===0?.66:-.63,0),on(lower,k));
      lane(axis[i],on(wing,.48));
      entry(i,on(wing,.55));
    }
    for (const j of signs) {
      const end=j<0?upper:lower,i=j<0?3:1;
      entry(i,on(end,.48));
      path(axis[i],on(end,.48));
      const inner=lane(on(end,.12),site(-.32,.31*j),site(.35,.32*j),on(end,.89));
      for (const k of [.27,.67]) path(on(inner,k),on(end,k+.03));
    }
    return;
  }

  if (t.form==='parade' && t.use==='market') {
    // Cantata: a long market street narrows into two smaller pedestrian
    // shopping alleys. Deliveries enter on the cross street behind the stalls.
    const main=drive(site(-.73,-.31),site(.08,-.43),site(.75,-.48));
    const service=lane(site(-.7,.63),site(-.2,.54),site(.67,.55));
    for (const i of [0,2]) {
      const k=i===0?1:0;
      const cross=drive(on(main,k),site(k?.59:-.6,.15),on(service,k));
      entry(i,on(cross,.4)); lane(axis[i],on(cross,.4));
      path(court(i===0?.72:PI-.72),on(service,k?.78:.28));
    }
    entry(3,on(main,.57));entry(1,on(service,.6));
    lane(axis[1],on(service,.5)); path(axis[3],on(main,.5));
    lane(on(main,.1),site(-.41,-.74),site(.19,-.75),on(main,.71));
    return;
  }

  if (t.form==='parade') {
    // A ceremonial axis and two staggered grids, with the industrial courts
    // behind the shops. A smaller market town gets a single open block.
    const A=.53+random(1)*.12,B=.55+random(2)*.14;
    const ends=[pier(0,A),pier(1,B),pier(2,A),pier(3,B)];
    for (let i=0;i<4;i++) {
      entry(i,ends[i]);
      if (t.exits[turn(i)]||i%2===0) drive(axis[i],ends[i]); else lane(axis[i],ends[i]);
    }
    for (const dx of signs) for (const dz of signs) {
      const corner=site(dx*A,dz*B);
      const r=lane(ends[dx===1?0:2],corner,ends[dz===1?1:3]);
      if (w>158 && (dx===sign || t.use==='works')) {
        const a=on(r,.17);
        const k=t.use==='works'?.76:.84;
        lane(a,site(dx*k,dz*.24),site(dx*k,dz*.69),site(dx*.43,dz*.78),on(r,.69));
      } else if (h>106 && dx*dz===sign) {
        lane(on(r,.22),site(dx*.32,dz*.29),on(r,.78));
      }
    }
    if (t.use==='market') path(site(-.61,.38),site(0,.7),site(.6,.44));
    return;
  }

  if (t.form==='circuit' && t.use==='resort') {
    // Overture has two spa gardens of different size.
    // All the inn frontages are on loop roads. Foot traffic takes the chord.
    for (const d of signs) {
      const gate=d>0?0:2;
      const throat=site(.38*d,.02);
      drive(axis[gate],throat);
      const loop=drive(throat,site(.45*d,-.56),site(.77*d,-.58),
        site(.85*d,.12),site(.64*d,d>0?.56:.74),site(.34*d,.51),throat);
      entry(gate,on(loop,.52));
      const edge=d>0?1:3;
      const approach=lane(axis[edge],site(-d*.17,d*.42),site(-d*.13,d*.76));
      entry(edge,on(approach,1));
      lane(on(approach,.64),site(.24*d,.48*d),on(loop,d>0?.85:.21));
      path(on(approach,.76),site(.27*d,.72*d),on(loop,d>0?.72:.32));
      path(on(loop,.14),on(loop,.8));
    }
    return;
  }

  if (t.form==='circuit') {
    // Elliptical bypasses with offset gates. Spokes do not line up between
    // rings, leaving enclosed gardens between the radial neighbourhoods.
    const phase=(random(4)-.5)*.29;
    const oval=(a:number,m:number)=>site(m*Math.cos(a),m*(1+.07*Math.sin(a*3))*Math.sin(a));
    const outer=w>174?.76:t.id===21?.72:.68;
    const ring=draw(t.id===15?'avenue':'lane',Array.from({length:81},(_,i)=>oval(i*tau/80,outer)),0);
    for (let i=0;i<4;i++) {
      const a=i*PI/2+phase+sign*.17;
      entry(i,oval(a,outer));
    }
    const n=t.id===2?6:t.id===15?5:t.id===21?3:4;
    for (let i=0;i<n;i++) {
      const a=i*tau/n+phase+(t.id===15?.22:.04),b=a-sign*.29;
      const k=.5*(outer+Math.min(.32,rz/h));
      const from=court(a),to=oval(b,outer);
      if (i%2===1 && t.id===10) path(from,oval(a,k),to);
      else (i===0||i===n-1?drive:lane)(from,oval(a+.025,k),to);
    }
    if (w>150) {
      const start=t.id===15?.22:1.69;
      for (let i=0;i<(t.id===15?2:1);i++) {
        const a=start+PI*i;
        const points=Array.from({length:32},(_,k)=>oval(a+k*.064,.44));
        const r=draw('lane',points,0);
        lane(on(r,0),oval(a-.08,outer)); lane(on(r,1),oval(a+2.04,outer));
      }
    }
    if (t.id===21) path(on(ring,.47),site(-.62,-.55),on(ring,.7));
    return;
  }

  if (t.form==='fork' && t.use==='market') {
    // Silk grew around a fork in a caravan route. The smaller yards sit
    // in the downstream wedges, linked by a path along the far boundary.
    const spine=drive(site(-.78,.12),site(-.32,-.36),site(.37,-.72),site(.74,-.39));
    const branch=drive(on(spine,.16),site(-.34,.49),site(.31,.6),site(.73,.25));
    const head=lane(on(spine,1),site(.78,-.21),on(branch,1));
    entry(0,on(head,.53));entry(2,on(spine,0));
    entry(3,on(spine,.58));entry(1,on(branch,.56));
    lane(axis[2],on(spine,.18));lane(axis[3],on(spine,.48));
    lane(axis[0],site(.43,.05),on(head,.64));
    path(axis[1],on(branch,.53));
    lane(on(spine,.11),site(-.62,-.68),site(-.19,-.75),on(spine,.48));
    path(on(branch,.05),site(-.77,.58),site(-.37,.73),on(branch,.42));
    lane(on(spine,.76),site(.43,-.26),on(head,.46));
    return;
  }

  if (t.form==='fork') {
    // The old highway skirts the square. The workshops and residential
    // branches fan out from separate Y junctions on opposite sides.
    const main=drive(site(-.69,.02),site(-.37,-.45*sign),site(.18,-.55*sign),
      site(.46,-.44*sign),site(.7,.03));
    entry(0,on(main,1));entry(2,on(main,0));
    const r=lane(on(main,.08),site(-.56,.46*sign),site(-.23,.73*sign),
      site(.27,.53*sign),on(main,.95));
    const a=sign===1?1:3,b=4-a;
    entry(a,on(r,.54),site(.15,.8*sign));entry(b,on(main,.44),site(-.08,-.7*sign));
    drive(axis[2],site(-.34,-.05*sign),on(main,.12));
    lane(axis[0],site(.35,.03*sign),on(r,.84));
    lane(axis[a],on(r,.49));
    path(axis[b],on(main,.53));
    if (w>130) {
      const extra=lane(on(main,.4),site(-.37,-.76*sign),site(-.75,-.72*sign),site(-.78,-.19*sign),on(main,0));
      if (t.use==='works') lane(on(extra,.23),site(-.39,-.56*sign),on(main,.24));
      lane(on(main,.67),site(.67,-.77*sign),site(.78,-.41*sign),on(main,.91));
    }
    return;
  }

  if (t.form==='terraces' && t.use==='science') {
    // Two hairpins connect the observatory courts to a diagonal service drive.
    const ridge=drive(site(-.71,.28),site(-.44,-.46),site(-.03,-.67),site(.72,-.32));
    const ramp=lane(on(ridge,1),site(.87,.15),site(.65,.68),site(-.38,.51),on(ridge,0));
    entry(0,on(ridge,1));entry(2,on(ridge,0));
    entry(1,on(ramp,.57));entry(3,on(ridge,.57));
    drive(axis[2],on(ridge,.19));
    lane(axis[0],site(.43,.14),on(ramp,.17));
    path(axis[1],on(ramp,.54));path(axis[3],on(ridge,.63));
    path(on(ridge,.12),site(-.77,-.48),on(ridge,.34));
    return;
  }

  if (t.form==='terraces') {
    // Contour streets, linked by alternating switchbacks. A short central
    // stair path offers a direct route to the library, hotel or terminal.
    const north=drive(site(-.62,-.49),site(-.18,-.61),site(.32,-.45),site(.68,-.51));
    const south=lane(site(-.7,.49),site(-.29,.41),site(.18,.58),site(.59,.56));
    const left=drive(on(north,0),site(-.84,-.23),site(-.75,.25),on(south,0));
    const right=lane(on(south,1),site(.79,.38),site(.71,-.18),on(north,1));
    entry(0,on(right,.51));entry(1,on(south,.61));entry(2,on(left,.53));entry(3,on(north,.42));
    for (const i of [0,2]) {
      const road=i===0?right:left;
      const z=i===0?.32:.6;
      (i===0?lane:drive)(axis[i],elbow(axis[i],i===0?12:-12,0),on(road,z));
    }
    path(on(south,.44),axis[1]);path(on(north,.59),axis[3]);
    if (t.use==='resort') lane(on(south,.18),site(-.24,.81),site(.44,.77),on(right,.14));
    return;
  }

  if (t.form==='grove' && t.art==='wheat') {
    // The two agricultural lanes follow field boundaries. Short transverse
    // drives serve several barns each and turn back before the windbreak.
    const a=drive(site(-.72,.12),site(-.44,.45),site(.59,.42),site(.78,.09));
    const b=lane(on(a,0),site(-.54,-.55),site(.52,-.49),on(a,1));
    entry(0,on(a,1));entry(2,on(a,0));entry(1,on(a,.55));entry(3,on(b,.47));
    lane(axis[1],on(a,.46));lane(axis[3],on(b,.49));
    for (const k of [.21,.78]) {
      const r=lane(on(a,k),on(b,k));
      path(axis[k>.5?0:2],on(r,.44));
    }
    path(on(b,.29),site(-.28,-.79),site(.53,-.72),on(b,.81));
    return;
  }

  if (t.form==='grove') {
    // Woodland lanes follow a sinuous spine. Their last bends form small
    // teardrop loops; opposite plots are connected by walking paths.
    const angle=sign*(.22+.36*random(19));
    const east=drive(court(angle),site(.27,.23*sign),site(.51,-.07*sign),site(.79,.17*sign));
    const west=drive(court(PI+angle*.55),site(-.32,-.25*sign),site(-.59,.23*sign),site(-.74,0));
    entry(0,on(east,1));entry(2,on(west,1));
    for (const dz of signs) {
      const i=dz===1?1:3;
      const d=dz*sign;
      const branch=lane(court(PI*.5*dz),site(-.07*d,.41*dz),site(.23*d,.63*dz),site(.53*d,.58*dz));
      entry(i,on(branch,.43));
      if (t.use==='garden') {
        lane(on(branch,.72),site(.61*d,.8*dz),site(.79*d,.54*dz),on(branch,1),
          on(d>0?east:west,.62));
      } else lane(on(branch,1),site(.69*d,.54*dz),on(d>0?east:west,.82));
      const pathEnd=site(-.5*d,.67*dz);
      path(on(branch,.42),site(-.25*d,.54*dz),pathEnd,on(d>0?west:east,.62));
      if (t.id===22 || dz===1 && t.id===1) {
        lane(on(d>0?west:east,.3),site(-.39*d,.46*dz),pathEnd,site(-.8*d,.52*dz),on(d>0?west:east,.9));
      }
    }
    return;
  }

  if (t.form==='quay' && t.art==='rotor') {
    // A spine along the power station and a parallel road for the assembly
    // halls, turned out at the ends to leave space for the crane yards.
    const north=drive(site(-.76,-.32),site(.13,-.39),site(.83,-.39));
    const south=drive(site(-.82,.4),site(-.24,.37),site(.68,.45));
    for (const k of [0,1]) {
      const edge=lane(on(north,k),on(south,k));
      const turn=lane(on(north,.23+k*.54),on(south,.23+k*.54));
      entry(k===0?2:0,on(edge,.42));
      lane(axis[k===0?2:0],on(turn,.5));path(on(edge,.58),on(turn,.58));
    }
    entry(3,on(north,.55));entry(1,on(south,.46));
    lane(axis[3],on(north,.48));path(axis[1],on(south,.55));
    lane(on(north,.28),site(-.44,-.75),site(.54,-.76),on(north,.83));
    return;
  }

  if (t.form==='quay') {
    // Twin service streets for the production yards. The public promenade
    // follows one bank and the two transverse approaches serve different ends.
    const a=.49+random(6)*.15;
    const quay=drive(site(-.79,-a),site(-.15,-a),site(.37,-a+.03),site(.72,-a));
    const bank=lane(site(-.68,.59),site(-.29,.52),site(.28,.53),site(.79,.68));
    const corners:Street[]=[];
    for (const d of signs) {
      const i=d>0?0:2,w1=d>0?.92:.12;
      const r=drive(on(quay,w1),site(d*(d>0?.56:.62),-.1),on(bank,w1));
      corners.push(r);
      const node=on(r,d>0?.53:.47);
      entry(i,node);lane(axis[i],node);
    }
    entry(1,on(bank,.68));entry(3,on(quay,.35));
    if (t.use==='works') {
      drive(axis[3],on(quay,.5));path(axis[1],on(bank,.52));
      const western=site(-.8,.24);
      lane(on(quay,0),site(-.87,-.08),western,on(bank,0));
      if (h>110) lane(on(bank,.86),site(.76,.24),on(quay,1));
    } else {
      path(on(quay,.54),axis[3]); lane(axis[1],on(bank,.48));
      lane(on(corners[1],.24),site(.81,-.4),site(.78,.22),on(corners[1],.74));
    }
    return;
  }

  if (t.form==='arc' && t.use==='garden') {
    // Lagoon: a one-sided fan with a narrow raised causeway and a winding
    // trail on the side of the fruit plots.
    const bow=drive(site(-.71,.15),site(-.49,-.64),site(.26,-.76),site(.78,-.11));
    const edge=lane(on(bow,0),site(-.41,.72),site(.16,.37),site(.48,.71),on(bow,1));
    entry(0,on(bow,1));entry(2,on(bow,0));
    entry(3,on(bow,.46));entry(1,on(edge,.54));
    const angles=[PI*1.12,PI*1.38,PI*1.77];
    for (let i=0;i<angles.length;i++) lane(court(angles[i]),on(bow,.16+.32*i));
    lane(axis[0],site(.46,.01),on(edge,.84));
    path(axis[1],on(edge,.44));path(axis[2],on(edge,.21));
    path(on(bow,.27),site(-.55,-.73),site(-.77,-.43),on(bow,.03));
    return;
  }

  // Crescent: open in the direction of the valley. The inner and outer
  // galleries are joined by short tangents, leaving a large common green.
  const end=sign===1?1:3;
  const gallery=(m:number,k:number)=>site(-m*Math.cos(PI*k),-sign*m*Math.sin(PI*k));
  const arc=(m:number,kind:StreetKind)=>draw(kind,Array.from({length:41},(_,i)=>gallery(m,i/40)),0);
  const far=arc(.8,'avenue'),near=arc(.49,'lane');
  for (const i of [0,1]) {
    const gate=i===0?2:0;
    drive(axis[gate],on(near,i)); drive(on(near,i),on(far,i));
    entry(gate,on(far,i));
  }
  for (let i=1;i<=3;i++) {
    const a=i*.25+(random(15+i)-.5)*.11;
    lane(on(far,a),on(near,a+.055));
  }
  entry(4-end,on(far,.48));
  path(axis[4-end],on(near,.49));
  const cove=lane(on(far,0),site(-.64,.55*sign),site(-.17,.69*sign),site(.38,.42*sign),on(near,1));
  entry(end,on(cove,.52));
  lane(axis[end],on(cove,.58));
  if (t.use==='market') path(on(cove,.87),site(.75,.51*sign),on(far,1));
}
