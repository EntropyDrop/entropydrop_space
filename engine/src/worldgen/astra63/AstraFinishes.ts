import type { Lot } from './AstraPlan.ts';
import type { Palette } from './AstraBuildings.ts';
import { tone, type Frame } from './AstraKit.ts';

// Wool, glazed tile and pale stone. Neighbouring numbers, as well as the
// odd and even sides of a street, step through different material pairs.
const textiles = [
  [0x8b3835,0xe9ad6e], [0x27645c,0xb6ce90], [0xa26833,0xffdd98],
  [0x304c73,0x91bfca], [0x793649,0xdda897], [0x576436,0xf7d790],
  [0x306980,0xd5ece1],
];
export function fitOut(l:Lot) {
  const {id,scheme}=l.town;
  const code=l.streetNumber*3+l.doorNumber;
  const textile=(code+id*5+scheme)%textiles.length;
  const run=Math.floor(l.doorNumber/5);
  const home=l.kind==='house'||l.kind==='villa';
  return {
    cloth:textiles[textile][0], piping:textiles[textile][1],
    canopy:(code+scheme+run)%5, light:(code+id)%4,
    lobby:(code+id+scheme*3+2*run)%5, art:(code+id+l.tint+run)%3,
    runner:home?Math.min(l.depth-1,3+((code+scheme)%4)*2):l.depth-1,
  };
}
type Finish=ReturnType<typeof fitOut>;

// Keep all supports outside the opening. The upper rim clears the street
// sign and the brackets meet the wall on the two sides of the jamb.
export function canopy(f:Frame,p:Palette,l:Lot,h:number) {
  const t=fitOut(l), canvas=f.c.pack(t.cloth);
  if(t.canopy===0 || t.canopy===3) {
    const scallop=t.canopy===3 && h>=3;
    for(let i=0;i<8;i++) {
      const x=-1.5+i*.375, fabric=i%2?p.ledge:canvas;
      for(let j=0;j<4;j++) {
        f.detail(x,h+.25-(scallop?j*.125:0),-.375*(j+1),.375,.125,.375,fabric);
      }
      const drop=scallop?.375:0;
      f.detail(x,h-drop,-1.5,.375,.25,.125,fabric);
      if(scallop)f.detail(x+.125,h-drop-.125,-1.5,.125,.125,.125,fabric);
    }
  } else if(t.canopy===1) {
    // A glazed fan with a brass fascia.
    for(let i=-6;i<6;i++) {
      const radius=1.625-.125*Math.floor((i+.5)**2/6);
      f.detail(i*.25,h+.25,-radius,.25,.125,radius,p.pane);
      f.detail(i*.25,h+.125,-radius,.25,.25,.125,p.brass);
    }
    for(let j=-2;j<=2;j++) f.line(0,h+.125,0,j*.625,h+.125,j%2?-1.25:-1,p.copper);
  } else if(t.canopy===2) {
    f.detail(-1.625,h+.125,-1.375,3.25,.125,1.375,p.oak);
    for(let j=-3;j<=3;j++)f.detail(-.125+j*.5,h,-1.5,.25,.125,1.5,p.oak);
    f.detail(-1.625,h+.25,-1.375,3.25,.125,1.375,p.copper);
    f.detail(-1.375,h,-1.5,2.75,.125,.125,p.brass);
  } else {
    // Folded sheet metal, with a light behind the fascia.
    for(let j=-6;j<6;j++) {
      const y=h+(h===2?.375:.25)-.125*Math.floor(Math.abs(j+.5)/2);
      f.detail(j*.25,y,-1.5,.25,.125,1.5,canvas);
      f.detail(j*.25,y-.125,-1.5,.25,.125,.125,p.ledge);
    }
    f.detail(-.625,h,-1.375,1.25,.125,.25,p.lamp);
  }
  for(const x of [-1.25,1.25]) {
    const low=t.canopy===3 && h>=3;
    f.line(x,h-.5,-.125,x,h+(low?-.125:.125),-1.125,p.metal);
  }
}

export function flowerBox(f:Frame,p:Palette,l:Lot,k:number,x:number,z:number) {
  const t=fitOut(l),wood=(k+l.tint)%2?p.oak:p.copper;
  const flower=f.c.pack([0xe05338,0xffbf3c,0xe6e4d5,0xec8092][(k+t.light)%4]);
  const leaf=f.c.pack(0x4d763c),bud=f.c.pack(0x89a248);
  const w=1.125;
  for(const a of [x+.125,x+w-.25]) {
    f.detail(a,.625,z,.125,.5,.375,p.metal);
    f.detail(a,.625,z-.25,.125,.125,.625,p.metal);
  }
  f.detail(x,.75,z-.25,w,.375,.5,wood);
  f.detail(x,1,z-.375,w,.125,.125,p.brass);
  for(let j=0;j<4;j++) {
    const a=x+.125+j*.25,h=(k+j+t.canopy)%3?.25:.375;
    f.detail(a,1.125,z-.125,.125,h,.125,leaf);
    f.detail(a-.125,1.125,z-.25,.25,.125,.25,j%2?leaf:bud);
    f.detail(a,1.125+h,z-.125,.125,.125,.125,flower);
  }
}

// The ground floor stays solid. Vary the boards under the furniture and
// the runner material without raising the centre line or filling a stairwell.
export function floorFinish(f:Frame,l:Lot,t:Finish) {
  const c=f.c,w=l.facade*.5-1;
  const timber=l.kind==='house'||l.kind==='villa'||l.kind==='inn';
  const main=timber?[0xba885c,0xc9a37a,0xb88c70,0xd2b795][(t.light+l.tint)%4]:
    [0xc6b89f,0xaeb7b5,0xe2d4b8,0xb7b4ae][t.light];
  const wood=[c.normalMat(main),c.normalMat(tone(main,-9)),c.normalMat(tone(main,8))];
  for(let i=1;i<l.depth-1;i++) {
    f.box(-w,-1,i,2*w,1,1,wood[(i+Math.floor(i/2)+t.canopy)%3]);
  }
  f.box(-1,-1,0,2,1,t.runner,c.normalMat(t.cloth));
  if(t.canopy%2===0) {
    const accent=c.normalMat(tone(t.cloth,24));
    for(let i=2;i<t.runner;i+=3) f.box(-1,-1,i,2,1,1,accent);
  }
}

export function pendant(f:Frame,p:Palette,t:Finish,k:number,x:number,y:number,z:number) {
  const shape=(t.light+k)%4;
  const metal=shape===1?p.copper:p.brass;
  f.detail(x-.125,y-.25,z-.125,.25,.25,.25,metal);
  if(shape===0) {
    f.detail(x-.625,y-.375,z-.25,1.25,.125,.5,p.metal);
    f.detail(x-.5,y-.5,z-.125,1,.125,.25,p.lamp);
  } else if(shape===1) {
    f.detail(x-.25,y-.375,z-.25,.5,.125,.5,metal);
    f.detail(x-.375,y-.5,z-.375,.75,.125,.75,p.lamp);
    f.detail(x-.25,y-.625,z-.25,.5,.125,.5,p.lamp);
  } else if(shape===2) {
    f.detail(x-.625,y-.25,z-.125,1.25,.125,.25,p.oak);
    for(const a of [-.5,0,.5]) {
      f.detail(x+a-.125,y-.375,z-.125,.25,.125,.25,metal);
      f.detail(x+a-.125,y-.625,z-.125,.25,.25,.25,p.lamp);
    }
  } else {
    f.detail(x-.375,y-.5,z-.375,.75,.25,.75,p.lamp);
    for(const a of [-.5,.375]) for(const b of [-.5,.375]) {
      f.detail(x+a,y-.5,z+b,.125,.25,.125,metal);
    }
    for(const h of [.625,.25])f.detail(x-.5,y-h,z-.5,1,.125,1,metal);
  }
}

// The right-hand bay of an inn is a reception area. Keep a passage
// to the counter from the side, and leave the opposite flight unobstructed.
export function innDesk(f:Frame,p:Palette,l:Lot,t:Finish,right:number,rear:number) {
  const x=right-2.25;
  if(x<1 || rear<6)return;
  const v=5.375,h=2.5;
  const oak=(t.lobby===1 || t.lobby===3)?p.render:p.oak;
  const felt=f.c.pack(t.cloth), rim=f.c.pack(t.piping);
  // A freestanding rack of room keys, a concierge clock, or a pigeonhole
  // cabinet. The low doors and two brass handles face the attendant.
  f.detail(x,0,v,2.25,.875,.5,oak);
  f.detail(x,.875,v-.125,2.25,.125,.75,p.ledge);
  f.detail(x,.875,v+.25,2.25,1.5,.125,oak);
  for(const u of [x,x+2.125])f.detail(u,.875,v,.125,1.625,.5,p.oak);
  f.detail(x-.125,h-.125,v-.125,2.5,.125,.75,p.brass);
  for(const u of [x+.375,x+1.75])f.detail(u,.375,v-.125,.125,.25,.125,p.brass);
  if(t.lobby===0 || t.lobby===4) {
    for(let j=0;j<3;j++)for(let i=0;i<5;i++) {
      const u=x+.25+i*.375,y=1.125+j*.375;
      f.detail(u,y+.125,v,.125,.125,.25,p.metal);
      if((i+j+l.tint)%4!==1)f.detail(u,y-.125,v-.125,.125,.25,.125,p.brass);
    }
  } else if(t.lobby===1 || t.lobby===2) {
    for(let i=1;i<5;i++)f.detail(x+i*.375+.125,1,v,.125,1.375,.375,oak);
    for(let j=0;j<3;j++){
      f.detail(x+.125,1.25+j*.5,v,2,.125,.375,p.oak);
      const u=x+.25+.375*((j+l.tint)%5);
      f.detail(u,1+j*.5,v-.125,.25,.25,.375,j===1?rim:p.ledge);
    }
  } else {
    f.detail(x+.5,1,v,1.25,1.25,.25,felt);
    for(let i=-3;i<=3;i++) {
      const half=Math.floor(Math.sqrt(13-i*i));
      f.detail(x+1+(0.125*i),1.625-half*.125,v-.125,.125,(half*2+1)*.125,.125,p.ledge);
    }
    f.detail(x+1,1.625,v-.25,.125,.375,.125,p.metal);
    f.detail(x+1,1.625,v-.25,.375,.125,.125,p.metal);
  }
  // A pair of cases with metal straps and raised handles at the luggage bay.
  if(x>=2.75 && t.lobby%2===0) {
    for(let j=0;j<2;j++) {
      const u=x-1.375+j*.125,y=j*.5;
      f.detail(u,y,4.875,1.125,.5,.75,j===0?felt:p.oak);
      for(const a of [.125,.875])f.detail(u+a,y,4.75,.125,.5,.875,p.brass);
      f.detail(u+.375,y+.25,4.75,.375,.125,.125,rim);
    }
    f.detail(x-.875,1,5.125,.375,.125,.125,p.metal);
  }
  // A low patterned mat beyond the rack. Stay clear of the central aisle.
  if(rear>8.5 && right>4) {
    const w=right-1.5,d=rear-7.25;
    f.detail(1.25,0,6.625,w,.125,d,felt);
    for(const u of [1.375,right-.5])f.detail(u,0,6.75,.125,.125,d-.25,rim);
    for(const z of [6.75,rear-.875])f.detail(1.375,0,z,w-.25,.125,.125,rim);
    for(let i=1.75;i<right-1;i+=.875) {
      const z=Math.floor((6.625+d/2)*8)/8;
      f.detail(i,0,z,.625,.125,.125,rim);
      f.detail(i+.125,0,z-.125,.375,.125,.375,rim);
      f.detail(i+.25,0,z-.25,.125,.125,.625,felt);
    }
  }
}

// Small framed panels face the entry from the far wall. They are made of
// the same eighth-metre blocks as the rest of the room and hung from a rail.
export function wallPanel(f:Frame,p:Palette,l:Lot,t:Finish,k:number,right:number,rear:number) {
  if(right<3.25)return;
  const x=right-2.25,y=k*4+1.75,z=rear;
  const variant=(t.art+k)%3;
  const c=f.c;
  const cloth=c.pack(t.cloth), cream=c.pack(t.piping);
  const sky=variant===0?c.pack(0x718da8):variant===1?c.pack(0xedc78c):c.pack(0x356f78);
  for(const a of [x+.25,x+1.875])f.detail(a,y+.75,z,.125,.5,.125,p.brass);
  f.detail(x,y,z,2.25,1.125,.125,p.oak);
  f.detail(x+.125,y+.125,z-.125,2,.875,.125,sky);
  for(let i=0;i<16;i++) {
    const u=x+.125+i*.125;
    if(variant===2) {
      const a=Math.abs(3-i%8);
      f.detail(u,y+.125+.125*a,z-.125,.125,.125,.125,p.ledge);
      f.detail(u,y+.875-.125*a,z-.125,.125,.125,.125,cream);
    } else {
      const a=variant===0?4:10,b=14-a;
      const h=Math.max(1,6-Math.abs(a-i),4-Math.abs(b-i));
      f.detail(u,y+.125,z-.125,.125,h*.125,.125,cloth);
      if(h>=5)f.detail(u,y+.125*h,z-.125,.125,.125,.125,p.ledge);
      if(i===b || i===b+1)f.detail(u,y+.625,z-.125,.125,.25,.125,variant===1?p.flag:cream);
      f.detail(u,y+.125,z-.125,.125,.125,.125,p.copper);
    }
  }
}

// Shelves sit against a side wall beside a window, leaving the return to
// the stairs free. Some contain books, some ceramics or a small valve radio.
export function parlour(f:Frame,p:Palette,l:Lot,t:Finish,k:number,right:number,rear:number) {
  if (!(l.kind==='house'||l.kind==='villa') || k!==0)return;
  const limit=l.floors===1?rear:l.depth-7.25;
  const wide=limit>=4;
  if(limit<2.75)return;
  const x=-right,z=wide?1.25:1.125;
  const w=wide?.5:.625,d=wide?.625:Math.min(1.25,limit-z-.25);
  const textile=f.c.pack(t.cloth),piping=f.c.pack(t.piping);
  f.detail(x,0,z,w,1,d,p.oak);
  f.detail(x-.125,1,z,w+.25,.125,d,p.ledge);
  for(const v of [z+.125,z+d-.25])f.detail(x+w,.25,v,.125,.5,.125,p.brass);
  if(wide || t.art===2) {
    f.detail(x,1.125,z,w,.5,d,textile);
    f.detail(x+w,1.25,z+.125,.125,.25,d-.25,piping);
    f.detail(x+.125,1.625,z+.125,.125,.125,.25,p.brass);
  } else if(t.art===0) {
    for(let i=0;i<4;i++){
      const h=1.125+i*.25;
      f.detail(x,h,z-.125,.5,.125,d+.25,p.oak);
      f.detail(x,h+.125,z+.125,.5,.125,d-.25,i%2?p.tile:p.ledge);
    }
  } else {
    for(const a of [z+.125,z+d-.5]) {
      f.detail(x+.125,1.125,a,.375,.25,.375,textile);
      f.detail(x+.25,1.375,a+.125,.125,.25,.125,piping);
    }
  }
}
