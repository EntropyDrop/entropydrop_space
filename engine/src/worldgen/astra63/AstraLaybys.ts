import type { AtomicCanvas } from '../atomic/AtomicCanvas.ts';
import type { AstraPlan, Layby } from './AstraPlan.ts';
import { Frame, brass, iron, ivory, livery, onCanvas } from './AstraKit.ts';
import { lettering } from './AstraLettering.ts';
import { pavilionRoof, stallRoof, produce, chargerRoof, chargerName } from './AstraCanopies.ts';
import { weather } from './AstraWeather.ts';
import { publicTree } from './AstraGardens.ts';

/** Small independent stops between districts. Local +v leads away from
 * the carriageway. No props cross the apron connecting to the shoulder. */
function table(f:Frame,u:number,v:number) {
  const c=f.c,wood=c.pack(0x965733),base=c.pack(iron,'metal',35);
  for (const side of [-1,1]) {
    f.detail(u-1.875,.5,v+side*.875-.25,3.75,.125,.5,wood);
    for (const leg of [-1.25,1.25]) {
      f.line(u+leg,0,v+side, u+leg,.875,v+side*.25,base,2);
      f.detail(u+leg-.125,.375,v-1,.25,.125,2,base);
    }
  }
  for (let i=0;i<4;i++) f.detail(u-2,.875,v-.5+i*.25,4,.125,.25,i%2?wood:c.pack(0xad7346));
  f.detail(u-.75,1,v-.5,.875,.125,1,c.pack(0xe5dbb6));
  f.detail(u+.5,1,v-.125,.25,.5,.25,c.pack(0x33606d));
  f.detail(u+.5,1.5,v-.125,.25,.125,.25,c.pack(ivory));
}

function fruitStall(f:Frame,s:Layby) {
  const c=f.c;
  f.box(-5,0,4,10,3,1,c.normalMat(0x87532e));
  f.box(-5,0,0,10,1,2,c.normalMat(0x835034));
  stallRoof(f,s);
  if (!f.fine) return;
  const wood=c.pack(0x6c3b24),board=c.pack(0xc18c51),pale=c.pack(ivory);
  const colors=[[0xc53217,0x9fb03a],[0xc6c13a,0x8ead36],[0x702c56,0xbf2630],
    [0xf79518,0xffc447],[0xbd3214,0xeb9425],[0xbd3214,0xe5a021,0x8ca731,0xe3561f]][s.variant];
  for (let i=0;i<6;i++) {
    const x=-4.5+i*1.5,fruit=c.pack(colors[(s.id+i)%colors.length]);
    f.detail(x,1,.125,1.375,.125,1.5,wood);
    for (const v of [.125,1.5]) f.detail(x,1.125,v,1.375,.25,.125,board);
    for (const u of [x,x+1.25]) f.detail(u,1.125,.25,.125,.25,1.25,board);
    for (let j=0;j<9;j++) {
      const a=x+.25+(j%3)*.375,b=.375+Math.floor(j/3)*.375;
      f.detail(a,1.125,b,.25,.375,.25,fruit);
      if (j%2===0) f.detail(a+.125,1.5,b,.125,.125,.125,c.pack(0x4a6d22));
    }
    f.detail(x+.375,1,-.125,.625,.25,.25,pale);
  }
  f.detail(-2.25,1.625,3.75,4.5,1.25,.25,c.pack(0x344939));
  lettering(f,produce[s.variant],1.75,3.625,pale);
}

function charging(f:Frame,s:Layby) {
  const c=f.c,skin=livery[s.town.scheme];
  const trim=c.pack(ivory),dark=c.pack(0x222934),red=c.pack(skin.flag),hose=c.pack(iron);
  for (const u of [-6,5]) {
    f.box(u,0,1,1,5,1,c.normalMat(0xe6dbc2));
    f.detail(u-.125,.25,.875,1.25,.375,1.25,red);
    f.detail(u-.125,4.5,.875,1.25,.375,1.25,red);
  }
  chargerRoof(f,s);
  if (!f.fine) {
    for (const u of [-3,2]) f.box(u,0,1,1,2,1,c.normalMat(skin.flag));
    return;
  }
  f.detail(-2.25,4.875,-2.375,4.5,1.375,.25,c.pack(0x154651));
  lettering(f,chargerName[s.variant],5.125,-2.5,c.pack(0xffedae,'emissive',12));
  for (const u of [-3,3]) {
    f.detail(u-1,0,-.25,2,.125,3.5,c.pack(0xc0b29a));
    f.detail(u-.625,.125,1,1.25,1,.875,red);
    f.detail(u-.625,1.125,1,1.25,1.25,.875,trim);
    f.detail(u-.5,1.375,.875,1,.75,.125,dark);
    f.detail(u-.375,1.625,.75,.75,.125,.125,c.pack(0x7ed6ab,'emissive',24));
    f.detail(u-.75,2.375,.875,1.5,.25,1.125,red);
    for (const a of [-1,1]) {
      f.line(u+a*.625,2.25,1.5,u+a*1.125,2,1.5,hose,2);
      f.line(u+a*1.125,2,1.5,u+a*1.25,.625,1.375,hose,2);
      f.line(u+a*1.25,.625,1.375,u+a*.875,.5,1.125,hose,2);
      f.line(u+a*.875,.5,1.125,u+a*.75,1.375,1.125,hose,2);
    }
  }
}

function pavilion(f:Frame,s:Layby) {
  pavilionRoof(f,s);
  if (!f.fine) return;
  const c=f.c,post=c.pack(0x66432d);
  for (const u of [-2.5,2.5]) {
    table(f,u,2);
    f.detail(u-.125,3.75,-1.625,.25,.125,.75,post);
    f.detail(u-.125,3.625,-1.625,.25,.375,.25,post);
    f.detail(u-.25,3.125,-1.75,.5,.5,.5,c.pack(0xffd397,'emissive',26));
    f.detail(u-.25,3,-1.75,.5,.125,.5,post);
  }
}


/** Keep both outward sightlines open. The high shade and signs frame the
 * view, and tables stay to the sides of the walk from the road. */
function deckFurniture(f:Frame,s:Layby) {
  const {halfWidth:w,halfDepth:d,variant,town}=s;
  const c=f.c,skin=livery[town.scheme],metal=c.pack(iron,'metal',42),wood=c.pack(0x724426);
  const gold=c.pack(brass,'metal',42),pale=c.pack(ivory),accent=c.pack(skin.flag);
  for (const sign of [-1,1]) {
    const u=sign*(w-4),a=sign*(w-1);
    if (variant===0) {
      // Canvas parasols with alternating radial segments.
      f.detail(u-.125,0,1.875,.25,4.125,.25,wood);
      for (let x=-10;x<=10;x++) for (let z=-10;z<=10;z++) {
        const r=Math.hypot(x,z);
        if (r>10) continue;
        const y=3.875-.125*Math.round(r*.625);
        const m=Math.floor(Math.atan2(z,x)*4/Math.PI)%2===0?accent:pale;
        f.detail(u+x*.25-.125,y,2+z*.25-.125,.25,.25,.25,m);
      }
      f.detail(u-.25,4,1.75,.5,.25,.5,gold);
    } else if (variant===1) {
      // Paired signal flags at a ridge crossing.
      f.detail(a-.375,0,d-2,.75,.75,.75,wood);
      f.detail(a-.125,.75,d-1.75,.25,5.75,.25,metal);
      f.detail(a-.25,6.5,d-1.875,.5,.375,.5,gold);
      for (let i=0;i<21;i++) {
        const h=19-Math.floor(i/1.25);
        const z=d-1.75+.125*Math.round(2*Math.sin(i*.41));
        f.detail(a-sign*i*.125-.125,5-h*.0625,z,.25,h*.125,.25,
          i>=5 && i<9?pale:sign>0?accent:c.pack(skin.roof));
      }
    } else if (variant===2) {
      f.detail(sign*3.125-.25,0,d-1,.5,5,.5,wood);
      f.detail(sign*3.125-.375,.125,d-1.125,.75,.5,.75,gold);
      f.line(sign*3.125,3,d-.75,sign*2,4.375,d-.75,wood,3);
    } else if (variant===3) {
      const glass=c.pack(0x8fc9cc,'translucent',53);
      // Glazed windbreaks, with the clamping plates on their outside edge.
      for (let j=0;j<3;j++) {
        f.detail(a-.125,0,1.875*j,.25,3.125,.25,metal);
        f.detail(a-.0625,.25,.25+1.875*j,.125,2.625,1.625,glass);
        f.detail(a-.125,2.875,.125+1.875*j,.25,.25,2,metal);
      }
      f.detail(a-.125,0,5.625,.25,3.125,.25,metal);
      f.detail(u-1.875,0,4.75,.25,2.25,.25,wood);
      f.detail(u+1.625,0,4.75,.25,2.25,.25,wood);
      f.detail(u-2,1.125,4.5,4,1.875,.25,c.pack(skin.roof));
      for (let i=0;i<24;i++) {
        const h=Math.round(4+2*Math.sin(i*.6)+Math.sin(i*.32));
        f.detail(u-1.5+i*.125,1.375,4.375,.125,h*.125,.125,c.pack(0x729252));
        f.detail(u-1.5+i*.125,1.375+h*.125,4.375,.125,.125,.125,pale);
      }
    } else if (variant===4) {
      // Sloped deck awnings, open on the valley side.
      for (const x of [u-2.25,u+2.25]) {
        f.detail(x-.125,0,-.25,.25,4.625,.25,metal);
        f.detail(x-.125,0,4.25,.25,3.625,.25,metal);
        f.line(x,3,0,x,4,1.5,gold,2);
      }
      for (let j=0;j<22;j++) {
        const h=4.625-.125*Math.floor(j/2);
        f.detail(u-2.625,h,-.625+.25*j,5.25,.25,.25,j%5===0?pale:accent);
      }
    } else if (variant===5) {
      for (const v of [.25,d-1.125]) {
        f.detail(a-.625,0,v-.625,1.25,.5,1.25,c.pack(skin.stone));
        f.detail(a-.375,.5,v-.375,.75,2.625,.75,c.pack(skin.trim));
        f.detail(a-.625,3.125,v-.625,1.25,.25,1.25,gold);
        f.detail(a-.5,3.375,v-.5,1,1,1,c.pack(0xffe5aa,'emissive',22));
        for (let j=0;j<5;j++) {
          const r=.75-.125*j;
          f.detail(a-r,4.375+.125*j,v-r,r*2,.125,r*2,metal);
        }
      }
    }
  }
  if (variant===2) {
    f.detail(-4,4.125,d-1.25,8,1.375,.5,c.pack(skin.roof));
    for (const y of [4.125,5.375]) f.detail(-4,y,d-1.375,8,.125,.125,gold);
    lettering(f,town.key,4.375,d-1.375,pale);
  }
  if (variant===6) {
    // Freestanding brass bearing circle, with its North point in world space.
    const hx=f.fx,hz=f.fz;
    for (let i=-9;i<=9;i++) for (let j=-9;j<=9;j++) {
      const r=i*i+j*j;
      if (r>81) continue;
      const x=i*.125-.125,z=d-3.5+j*.125;
      if (r<=17) f.detail(x,.125,z,.125,.875,.125,metal);
      f.detail(x,1,z,.125,.25,.125,r>55?gold:c.pack(0x1b535b));
      if (i*j===0||Math.abs(i)===Math.abs(j)) {
        f.detail(x,1.25,z,.125,.125,.125,i*hx+j*hz>0&&i*hz-j*hx===0?accent:pale);
      }
    }
  }
}

function platform(f:Frame,s:Layby) {
  const c=f.c,w=s.halfWidth,d=s.halfDepth;
  const ironwork=c.pack(iron,'metal',33),bronze=c.pack(brass,'metal',52),slat=c.pack(0xb67e50);
  f.box(-w,-1,0,2*w,1,d,c.normalMat(0x81563a));
  if (!f.fine) {
    const timber=c.normalMat(0x665236),color=c.normalMat(livery[s.town.scheme].flag);
    f.box(-w,0,d-1,w*2,1,1,timber);
    for (const sign of [-1,1]) {
      const u=sign*(w-4);
      if (s.variant===0 || s.variant===4) {
        f.box(u,0,2,1,4,1,timber);
        f.box(u-2,3,0,5,1,5,color);
      } else if (s.variant===1) {
        f.box(sign*(w-1),0,d-2,1,6,1,timber);
        f.box(sign*(w-2)-1,4,d-2,3,2,1,color);
      } else if (s.variant===2) {
        f.box(3*sign,0,d-1,1,5,1,timber);
        f.box(-4,4,d-1,8,1,1,color);
      }
    }
    return;
  }
  for (let i=0;i<d;i++) f.detail(-w,0,i,2*w,.125,.875,i%2?slat:c.pack(0xa37049));
  for (let i=1-w;i<w;i+=2) f.detail(i-.125,0,d-.25,.25,1.25,.25,ironwork);
  for (const y of [.5,1.125]) f.detail(-w,y,d-.375,2*w,.125,.25,y<1?ironwork:slat);
  for (const u of [-w+.125,w-.25]) {
    for (let i=0;i<d;i+=2) f.detail(u,0,i,.125,1.25,.25,ironwork);
    f.detail(u,1.125,0,.125,.125,d,slat);
  }
  // Twin eyepieces and sloped viewing tubes over the rear railing.
  for (const u of [-3.5,3.5]) {
    f.detail(u-.5,.125,d-2.625,1,.25,1,ironwork);
    f.detail(u-.125,.375,d-2.25,.25,1.25,.25,bronze);
    f.detail(u-.375,1.5,d-2.375,.75,.25,.5,ironwork);
    for (const j of [-.25,.25]) {
      f.line(u+j,1.5,d-2.625,u+j,1.875,d-1.375,ironwork,3);
      f.detail(u+j-.125,1.375,d-2.875,.25,.25,.25,bronze);
      f.detail(u+j-.25,1.625,d-1.625,.5,.5,.25,bronze);
      f.detail(u+j-.125,1.75,d-1.375,.25,.25,.125,c.pack(0x395561,'metal',50));
    }
  }
  for (const u of [4-w,w-4]) table(f,u,2);
  deckFurniture(f,s);
}

export function roadsideStops(c:AtomicCanvas,plan:AstraPlan) {
  for (const s of plan.laybysAt.region(c.ox,c.oz,c.width,c.depth)) {
    const {x,z}=onCanvas(c,s),w=s.halfWidth,d=s.halfDepth;
    const f=new Frame(c,x,s.y,z,s.facing);
    f.box(-w,-1,-d,2*w,1,2*d,c.normalMat(0xb29978));
    f.box(-w+1,-1,-d,2*w-2,1,d,c.normalMat(s.kind==='station'?0x777677:0xb8a483));
    if (s.kind==='orchard') {
      for (let i=-w+1;i<w-1;i++) for (let k=1-d;k<0;k++) {
        if (Math.abs(i)<3 || (i+k)%2===0) continue;
        f.box(i,-1,k,1,1,1,c.normalMat(0xb19978));
      }
    }
    const palette=livery[s.town.scheme],trim=c.pack(palette.trim);
    for (const side of [-1,1]) {
      const u=side*(w-1);
      f.detail(u-.25,0,-d,.5,.25,2*d,trim);
      f.detail(side<0?u:3,0,-d,w-4,.25,.375,trim);
      if (s.kind==='station'||s.kind==='overlook'||s.kind==='weather') {
        for (let i=0;i<3;i++) f.detail(side*(3+i*2.75)-.125,0,-d+.75,.125,.125,4,trim);
      } else {
        for (let i=0;i<3;i++) {
          const a=side*(w-2);
          f.detail(a-.25,0,-d+1+i*2,.5,.625,.5,c.pack(palette.stone));
          f.detail(a-.375,.5,-d+.875+i*2,.75,.25,.75,c.pack(palette.trim));
          for (let j=0;j<3;j++) f.detail(a-.25+j*.25,.75,-d+1+i*2,.25,.25,.5,c.pack(0x65822b));
          f.detail(a-.125,1,-d+1.125+i*2,.25,.25,.25,c.pack(i%2?0xffb120:0xd72c10));
        }
      }
      if (s.kind!=='overlook') {
        const a=side*(w-3),b=d-2;
        f.box(a-1,-1,b-1,3,1,3,c.normalMat(0x728238));
        publicTree(c,x+f.fz*a-f.fx*b,z-f.fx*a-f.fz*b,s.y,s.kind==='orchard'?2:1,s.id+side*17,.72);
      }
    }
    if (f.fine && s.kind!=='overlook') {
      const guard=c.pack(s.kind==='shelter'||s.kind==='orchard'?0x8b6039:0x61635b);
      for (let u=1-w;u<w;u+=2) f.detail(u-.125,0,d-.25,.25,1.25,.25,guard);
      for (const h of [.5,1]) {
        f.detail(1-w,h,d-.25,2*w-2,.125,.25,guard);
        for (const side of [-1,1]) {
          const u=side*(w-1)-.125;
          f.detail(u,h,0,.25,.125,d,guard);
          if (h===1) for (let j=0;j<d;j+=2) f.detail(u,0,j,.25,1.25,.25,guard);
        }
      }
    }
    switch (s.kind) {
      case 'orchard': fruitStall(f,s);break;
      case 'shelter': pavilion(f,s);break;
      case 'station': charging(f,s);break;
      case 'weather': weather(f,s);break;
      case 'overlook': platform(f,s);break;
    }
  }
}
