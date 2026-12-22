import { telescope } from './AstraObservatory.ts';
import { workshopFittings } from './AstraWorkshops.ts';
import { addressPlate } from './AstraLettering.ts';
import { canopy, fitOut, flowerBox } from './AstraFinishes.ts';
import { furnishings } from './AstraRooms.ts';
import type { AtomicCanvas } from '../atomic/AtomicCanvas.ts';
import { ahash } from '../atomic/AtomicPlan.ts';
import { directions, lotBounds, type AstraPlan, type Lot } from './AstraPlan.ts';
import { Frame, brass, iron, livery, onCanvas, tone } from './AstraKit.ts';

const tau=2*Math.PI;
function materials(c:AtomicCanvas,lot:Lot) {
  const family=livery[lot.town.scheme],variation=(lot.tint%5-2)*7;
  const plaster=lot.tint%7===4?0xefe4ce:family.plaster;
  const roof=lot.tint%9===0?0x5a605f:lot.tint%9===2?family.patina:family.roof;
  const pale=tone(plaster,variation);
  return {
    wall:c.normalMat(pale), stone:c.normalMat(family.stone), trim:c.normalMat(family.trim),
    roof:c.normalMat(roof), panel:c.normalMat(tone(roof,-14)),
    glass:c.normalMat(family.glass), steel:c.metalMat(0x7c8987,35),
    wood:c.normalMat(0x895638),dark:c.normalMat(iron),
    ledge:c.pack(family.trim),render:c.pack(pale), brass:c.pack(brass,'metal',50),
    metal:c.pack(iron,'metal',35), copper:c.pack(family.patina,'metal',42),
    tile:c.pack(roof), seam:c.pack(tone(roof,-24)), plaster:c.pack(family.stone),
    oak:c.pack(0x864931),flag:c.pack(family.flag), lamp:c.pack(0xffdaa3,'emissive',15),
    pane:c.pack(tone(family.glass,34),'translucent',36),
  };
}
export type Palette=ReturnType<typeof materials>;

function rail(f:Frame,p:Palette,x:number,y:number,z:number,w:number) {
  f.detail(x,y+.875,z,w,.125,.125,p.brass);
  f.detail(x,y+.125,z,w,.125,.125,p.metal);
  for (let i=0;i<=w-.125;i+=.5) f.detail(x+i,y,z,.125,.875,.125,p.metal);
}

function door(f:Frame,p:Palette,l:Lot,height:number,awning:boolean) {
  f.box(-1,0,0,2,height,1,0);
  if (!f.fine) return;
  for (const a of [-1.25,1]) {
    f.detail(a,0,-.25,.25,height,.375,p.metal);
    f.detail(a,0,-.375,.25,.25,.5,p.brass);
    f.detail(a,height-.375,-.375,.25,.375,.5,p.brass);
    f.detail(a,height-.875,-.5,.25,.375,.25,p.lamp);
  }
  f.detail(-1.375,height,-.25,2.75,.25,.375,p.brass);
  f.detail(-1,0,-.5,2,.125,1.125,p.plaster);
  if (awning) canopy(f,p,l,height);
}

function windowBay(f:Frame,p:Palette,u:number,y:number,w:number,h:number,shutters:boolean) {
  if (!f.fine) {
    f.box(u,y,0,w,h,1,p.glass);
    return;
  }
  f.box(u,y,0,w,h,1,0);
  f.detail(u,y,.25,w,h,.125,p.pane);
  f.detail(u-.125,y-.125,-.25,w+.25,.125,.75,p.ledge);
  f.detail(u-.125,y+h,-.125,w+.25,.125,.5,p.ledge);
  for (let i=0;i<=w;i++) f.detail(u+i-(i===w?.125:0),y,.125,.125,h,.125,p.metal);
  for (let j=1;j<h;j+=2) f.detail(u,y+j+.125,.125,w,.125,.125,p.brass);
  if (shutters) for (const a of [u-.375,u+w]) {
    f.detail(a,y,-.125,.375,h,.125,p.tile);
    for (let j=.125;j<h;j+=.5) f.detail(a,y+j,-.25,.375,.125,.125,p.seam);
  }
}

function staircase(f:Frame,p:Palette,u:number,y:number,v:number) {
  // Two flights and a landing per storey. The upper slab is open above the stairwell.
  f.box(u,y+3,v,3,1,5,0);
  if (!f.fine) return;
  f.detail(u,y+1.75,v+3,3,.25,1.625,p.oak);
  // Tie successive landings together and support each tread with
  // two stepped stringers. Nothing projects into the turning space.
  for (const x of [u+.125,u+2.75]) {
    const foot=y===0?0:y-2;
    f.detail(x,foot,v+4.25,.125,y+1.75-foot,.125,p.metal);
  }
  for (const a of [.125,1.125]) for (let i=0;i<8;i++) {
    if (i) f.detail(u+a,y+(i-1)*.25,v+i*.375,.25,.25,.375,p.oak);
    f.detail(u+a+1.5,y+1.75+.25*i,v+2.625-i*.375,.25,.25,.375,p.oak);
  }
  for (let i=0;i<8;i++) {
    f.detail(u,y+.25*i,v+i*.375,1.5,.25,.375,p.oak);
    f.detail(u+1.5,y+2+.25*i,v+2.625-i*.375,1.5,.25,.375,p.oak);
    if (i%2===0) {
      f.detail(u+1.25,y+.25*i,v+i*.375,.125,1.125,.125,p.metal);
      f.detail(u+1.5,y+2+.25*i,v+2.625-i*.375,.125,1.125,.125,p.metal);
    }
  }
  f.line(u+1.25,y+1,v,u+1.25,y+3,v+3,p.brass);
  f.line(u+1.5,y+3,v+3,u+1.5,y+5,v,p.brass);
  for (let j=0;j<5;j++) f.detail(u+3,y+4,v+j,.125,1,.125,p.metal);
  f.detail(u+3,y+4.875,v,.125,.125,4.875,p.brass);
}

function gable(f:Frame,p:Palette,lot:Lot,y:number) {
  const w=lot.facade*.5,d=lot.depth,half=d/2;
  const pitch=lot.kind==='villa'?.5:lot.tint%3===1?.5:.375;
  for (let j=0;j<d;j++) {
    const h=Math.floor(Math.min(j,d-1-j)*pitch);
    for (const a of [-w,w-1]) f.box(a,y,j,1,h,1,p.wall);
    if (!f.fine) f.box(-w,y+h,j,2*w,1,1,p.roof);
  }
  if (f.fine) {
    for (let i=-5;i<d*8+5;i++) {
      const z=i*.125, r=Math.min(z+.0625,d-z-.0625);
      const h=Math.round((r+.5)*pitch*8)*.125;
      const edge=i<0 || i>=d*8;
      f.detail(-w-.5,y+h,z,2*w+1,.125,.125,(i+16)%4===0?p.seam:p.tile);
      for (const a of [-w,w-.125]) if (!edge) {
        const base=Math.floor(Math.floor(r)*pitch);
        f.detail(a,y+base,z,.125,h-base,.125,p.render);
      }
      for (const a of [-w-.5,w+.375]) f.detail(a,y+h-.125,z,.125,.25,.125,p.seam);
    }
    for (const a of [-.625,d+.5]) f.detail(-w-.5,y-.25,a,2*w+1,.25,.125,p.copper);
    f.detail(-w-.625,y+pitch*(half+.5),half-.125,2*w+1.25,.25,.25,p.seam);
    for (const a of [-w-.25,w+.125]) {
      f.line(a,y+.25,0,a,y+pitch*half,half,p.oak,2);
      f.line(a,y+pitch*half,half,a,y+.25,d,p.oak,2);
      f.detail(a,y,half-.125,.125,pitch*half,.25,p.oak);
    }
  }
  const h=Math.ceil(pitch*half)+1,u=(lot.tint&1)?w-2:1-w;
  f.box(u,y,half+1,1,h,1,p.panel);
  f.detail(u-.125,y+h,half+.875,1.25,.25,1.25,p.plaster);
  f.detail(u+.25,y+h+.25,half+1.25,.5,.5,.5,p.metal);
  f.detail(u+.125,y+h+.75,half+1.125,.75,.125,.75,p.copper);
}

function civic(f:Frame,p:Palette,lot:Lot,height:number) {
  const w=lot.facade/2,top=Math.min(height,7);
  for (let sign of [-1,1]) {
    for (let i=2;i<w;i+=3) {
      const a=sign*(i+.25);
      if (f.fine) {
        for (const [r,lo,h] of [[.5,0,.375],[.375,.375,.375],[.25,.75,top-1.625],[.375,top-.875,.25],[.5,top-.625,.375]]) {
          f.detail(a-r,lo,-.75-r,2*r,h,2*r,h>1?p.render:p.ledge);
        }
        for (const u of [-.25,.125]) f.detail(a+u,.75,-1.125,.125,top-1.5,.125,p.plaster);
        f.detail(a-.375,top-1,-1.125,.75,.125,.75,p.brass);
      } else f.box(Math.floor(a),0,-1,1,top,1,p.trim);
    }
  }
  f.detail(-w,top-.25,-1.25,2*w,.375,1.25,p.ledge);
  f.detail(-w-.125,top+.125,-1.375,2*w+.25,.125,1.375,p.brass);
  f.box(-2,height,0,4,2,2,p.wall);
  f.box(-1,height+2,0,2,1,1,p.stone);
  if (!f.fine) return;
  // Raised clock medallion, suspended hands and twelve applied indices.
  const y=height+.875;
  for (let i=-10;i<=10;i++) for (let j=-10;j<=10;j++) {
    const r=Math.sqrt(i*i+j*j);
    if (r<=10.4) f.detail(i*.125,y+j*.125,-.375,.125,.125,.375,r<9?p.tile:p.brass);
  }
  for (let i=0;i<12;i++) {
    const a=i*tau/12;
    f.detail(.9375*Math.cos(a),y+.9375*Math.sin(a),-.5,.125,.125,.125,p.ledge);
  }
  f.line(0,y,-.5,-.625,y+.375,-.5,p.ledge,2);
  f.line(0,y,-.5,.5,y+.75,-.5,p.brass,2);
}

function crown(f:Frame,p:Palette,lot:Lot,y:number) {
  const w=lot.facade*.5,d=lot.depth,m=d*.5;
  if (lot.kind==='tower') {
    const a=Math.max(1,w-3),b=Math.max(1,m-3);
    f.box(-a,y,m-b,2*a,2,2*b,p.glass);
    f.box(-a,y+2,m-b,2*a,1,2*b,p.trim);
    f.box(-1,y+3,m-1,2,3,2,p.roof);
    f.box(0,y+6,m,1,3,1,p.steel);
    for (const sign of [-1,1]) {
      f.line(a*sign,y,m,sign*.625,y+7,m,p.ledge,3);
      f.line(0,y,m+b*sign,0,y+7,m+sign*.625,p.copper,3);
    }
    f.detail(.375,y+9,m+.375,.25,4.875,.25,p.metal);
    f.detail(.25,y+13.625,m+.25,.5,.5,.5,p.lamp);
    for (let i=0;i<4;i++) {
      const h=6+i*.875;
      f.detail(-.75,y+h,m+.375,2.5,.125,.25,p.brass);
    }
  } else {
    f.box(1-w,y,d-4,2,1,2,p.roof);
    f.detail(.875-w,y+1,d-4.125,2.25,.125,2.25,p.copper);
    for (let j=0;j<6;j++) f.detail(1.25-w,y+1.125,d-3.75+.25*j,1.5,.125,.125,p.metal);
    if (lot.tint%3===0) {
      f.detail(w-1.5,y,m,.125,3.25,.125,p.metal);
      for (let i=0;i<3;i++) f.detail(w-2.25,y+2.25+.375*i,m,1.75,.125,.125,p.copper);
    }
  }
}

function block(f:Frame,p:Palette,l:Lot) {
  const c=f.c,w=l.facade*.5,d=l.depth;
  const tower=l.kind==='tower',home=l.kind==='house'||l.kind==='villa';
  const portico=l.kind==='library'||l.kind==='hall', hotel=l.kind==='inn'||l.kind==='arcade';
  const step=l.kind==='hall'?7:4, height=step*l.floors;
  for (let k=0;k<l.floors;k++) {
    const y=k*step, rise=step-1;
    const inset=tower && k>=l.floors-2 ? 1:0;
    const hw=w-inset,depth=d-2*inset;
    f.box(-hw,y+rise,inset,2*hw,1,depth,home||k%2===1?p.wall:p.trim);
    for (let side=0;side<4;side++) {
      const facing=(l.facing+side)%4,normal=directions[facing];
      const a=side%2?depth/2:hw,b=side%2?hw:depth/2;
      const frame=new Frame(c,f.x-f.fx*d*.5+normal.x*b,f.y+y,f.z-f.fz*d*.5+normal.z*b,facing);
      frame.box(-a,0,0,2*a,rise,1,k===0 && portico?p.stone:p.wall);
      frame.detail(-a-.125,rise+.625,-.25,2*a+.25,.25,.375,p.ledge);
      const front=side===0 && k===0, continuous=tower||hotel||portico;
      const balcony=k>0 && (hotel || l.kind==='villa') && (side===0 || side===2 && !!(l.tint&1));
      const start=continuous?0:1;
      if (continuous) {
        const span=tower?4:hotel?3:2;
        for (const dir of [-1,1]) {
          for (let j=front?2:balcony && f.fine?1:0;j<a-1;j+=span+1) {
            const n=Math.min(a-j-1,span);
            windowBay(frame,p,dir===1?j:-j-n,start,n,rise-start,false);
          }
        }
      } else {
        for (const dir of [-1,1]) for (let j=1;j<a-1;j+=3) {
          const n=Math.min(2,a-j-1);
          windowBay(frame,p,dir===1?j:-j-n,start,n,rise-start,l.tint%2===1);
        }
      }
      if (tower) {
        for (const j of [-a+.25,a-.75]) {
          frame.detail(j,0,-.5,.5,step,.5,p.ledge);
          frame.detail(j+.125,0,-.625,.25,step,.125,p.copper);
        }
      }
      if (front) {
        door(frame,p,l,l.kind==='house'?2:3,!portico && !tower);
        if (home && f.fine && a>=5 && fitOut(l).canopy%2===1) {
          const left=(l.tint&1)===0;
          flowerBox(frame,p,l,0,left?-2.875:1.625,-.5);
        }
      }
      if (balcony && f.fine) {
        // The opening is aligned with the central runner on every floor.
        // Keep the rail at the outer edge, away from the door swing.
        frame.box(-1,0,0,2,3,1,0);
        for (const x of [-1,.75]) {
          frame.detail(x,0,-.125,.25,2.75,.5,p.oak);
          frame.detail(x+.0625,0,-.25,.125,2.75,.125,p.brass);
        }
        frame.detail(-1,2.75,-.125,2,.25,.5,p.oak);
        frame.detail(-.75,2.25,.125,1.5,.5,.125,p.pane);
        frame.detail(-.75,2.125,.125,1.5,.125,.125,p.brass);
        const u=Math.min(a-1,2+(l.tint%4));
        frame.detail(-u,-.25,-1.25,2*u,.25,1.25,p.ledge);
        rail(frame,p,-u,0,-1.25,u*2);
        if (u>=2.5 && (l.tint+k+side)%3!==0) {
          flowerBox(frame,p,l,k,(k+l.doorNumber)%2?u-1.25:.125-u,-1.25);
        }
        for (const j of [-u,u-.125]) {
          frame.detail(j,.875,-1.25,.125,.125,1.25,p.brass);
          frame.line(j,-.875,-.125,j,-.25,-1.125,p.copper,2);
        }
      }
      if (side===0 && !tower) frame.detail(-a+.25,0,-.25,.125,step,.25,p.copper);
    }
    if (k+1<l.floors) staircase(f,p,-w+(tower?2:1),y,d-(tower?7:6));
  }
  furnishings(f,p,l);
  if (home) gable(f,p,l,height);
  else crown(f,p,l,height);
  if (portico) civic(f,p,l,height);
}

function observatory(f:Frame,p:Palette,lot:Lot) {
  const r=lot.depth*.5;
  for (let x=-r;x<r;x++) for (let z=-r;z<r;z++) {
    const a=x+.5,b=z+.5, len=Math.sqrt(a*a+b*b);
    if (len>r) continue;
    const vent=Math.abs(a)<1.125 && b<0;
    const pier=Math.abs(Math.sin(8*Math.atan2(b,a)))<.32;
    if (len>r-1.15) {
      if (!f.fine || pier) {
        if (!vent) f.box(x,0,z+r,1,3,1,pier?p.trim:p.glass);
        f.box(x,4,z+r,1,2,1,pier?p.trim:p.glass);
      } else {
        if (!vent) f.box(x,0,z+r,1,1,1,p.stone);
      }
      f.box(x,3,z+r,1,1,1,p.stone);
    }
    if (!f.fine || len>r-1.5) f.box(x,6,z+r,1,1,1,p.trim);
    if (!f.fine) {
      const h=Math.floor(Math.sqrt(r*r-len*len)*.68);
      f.box(x,7+h,z+r,1,1,1,p.roof);
    }
  }
  if (!f.fine) return;
  // Continuous glazing across diagonal wall joints. The two bands share
  // mullions with the meridians on the roof.
  const panes=r*64;
  for (let j=0;j<panes;j++) {
    const a=tau*j/panes,x=(r-.625)*Math.cos(a),z=(r-.625)*Math.sin(a);
    const mullion=j%r===0;
    for (const y of [1,4]) {
      if (y===1 && z<0 && Math.abs(x)<1.125) continue;
      f.detail(x-.125,y,r+z-.125,.25,2,.25,mullion?p.copper:p.pane);
      f.detail(x-.25,y,r+z-.25,.5,.125,.5,p.brass);
      f.detail(x-.25,y+1.875,r+z-.25,.5,.125,.5,p.copper);
    }
  }
  // Radial gores, horizontal panel joints and a pair of open shutter tracks.
  for (let i=-r*8;i<r*8;i++) for (let j=-r*8;j<r*8;j++) {
    const x=i/8+.0625,z=j/8+.0625,len=Math.sqrt(x*x+z*z);
    if (len>r || Math.abs(x)<.75 && z*(lot.tint%2?1:-1)>-.625) continue;
    const h=.68*Math.sqrt(r*r-len*len);
    const next=.68*Math.sqrt(Math.max(0,r*r-(len+.135)**2));
    const y=Math.round(next*8)*.125,t=Math.round(h*8)*.125;
    const rib=Math.abs(Math.sin(Math.atan2(z,x)*8))*len<.69;
    const rim=Math.abs(Math.abs(x)-.875)<.125, joint=t%1===0;
    const val=rim?p.brass:Math.abs(x)<.875?p.pane:rib?p.ledge:joint?p.seam:p.tile;
    f.detail(i*.125,7+y,r+j*.125,.125,t-y+(rib||rim?.25:.125),.125,val);
  }
  for (let i=0;i<16;i++) {
    const a=i*tau/16, x=r*Math.cos(a),z=r+r*Math.sin(a);
    if (i===12) continue;
    f.detail(x-.25,0,z-.25,.5,6.875,.5,p.ledge);
    f.detail(x-.125,.5,z-.375,.25,5.625,.25,p.copper);
  }
  for (let i=0;i<r*8;i++) {
    const a=i*tau/(r*8),b=(i+1)*tau/(r*8),R=r+.125;
    for (const y of [3.625,6.375,7]) f.line(R*Math.cos(a),y,r+R*Math.sin(a),R*Math.cos(b),y,r+R*Math.sin(b),p.brass,2);
  }
  telescope(f,p,lot);
}

function workshop(f:Frame,p:Palette,lot:Lot,glass:boolean) {
  const w=lot.facade*.5,d=lot.depth;
  const height=glass?4:lot.kind==='mill'?8:6;
  for (let j=0;j<4;j++) {
    const facing=(lot.facing+j)%4,dir=directions[facing],a=j%2?d/2:w,b=j%2?w:d/2;
    const frame=new Frame(f.c,f.x-f.fx*d*.5+b*dir.x,f.y,f.z-f.fz*d*.5+b*dir.z,facing);
    frame.box(-a,0,0,2*a,height,1,glass?p.stone:p.wall);
    for (const sign of [-1,1]) for (let k=j===0?glass?1:3:0;k<a-1;k+=4) {
      const n=Math.min(3,a-k-1),x=sign>0?k:-k-n;
      windowBay(frame,p,x,glass?1:height-3,n,glass?3:2,false);
      frame.detail(x-.125,0,-.25,.25,height,.375,p.copper);
    }
    frame.detail(-a,height-.25,-.25,2*a,.25,.375,p.copper);
    if (!j) {
      if (glass) door(frame,p,lot,3,false);
      else {
        frame.box(-2,0,0,4,4,1,0);
        for (const x of [-2.25,2]) frame.detail(x,0,-.25,.25,4,.25,p.metal);
        frame.detail(-2.5,4,-.5,5,.25,.5,p.metal);
        for (let k=0;k<16;k++) frame.detail(k*.25-2,4.25,-.25,.25,.25,.25,k%2?p.metal:p.brass);
        frame.detail(-.75,4.625,-.375,1.5,.25,.25,p.lamp);
      }
    }
  }
  const bays=glass?1:Math.round(d/5),span=d/bays;
  for (let i=0;i<d;i++) {
    const s=(i+.5)%span;
    const h=glass?Math.min(s,span-s)*.5:s*.5;
    if (!f.fine) f.box(-w,height+Math.floor(h),i,2*w,1,1,glass?p.glass:p.roof);
  }
  if (f.fine) for (let i=0;i<8*d;i++) {
    const z=i*.125,t=(z+.0625)%span;
    const h=Math.round((glass?Math.min(t,span-t):t)*4)*.125;
    f.detail(-w,height+h,z,w*2,.125,.125,glass?p.pane:p.tile);
    if (!glass && t>span-.125) f.detail(-w,height,z,2*w,h,.125,p.pane);
    for (const a of [-w,w-.125]) {
      f.detail(a,height,z,.125,h,.125,glass?p.pane:p.render);
      f.detail(a,height+h+.125,z,.125,.125,.125,p.brass);
    }
    if (i%8===0) f.detail(-w,height+h+.125,z,2*w,.125,.125,p.seam);
    for (let x=-w;x<w;x+=2) f.detail(x,height+h+.125,z,.125,.125,.125,p.copper);
  }
  if (glass) crops(f,p,lot,true);
  else {
    workshopFittings(f,p,lot,height);
    const k=lot.kind==='mill'?height+Math.floor(lot.tint/45)+4:3;
    f.box(w-3,0,d-4,2,height+k,2,p.panel);
    for (let i=0;i<k-1;i+=3) f.box(w-3,height+i,d-4,2,1,2,p.trim);
    f.detail(w-3.125,height+k,d-4.125,2.25,.25,2.25,p.metal);
    for (const a of [w-2.5,w-1.5]) f.detail(a,0,d-4.25,.125,height+k,.125,p.metal);
    for (let y=.5;y<height+k;y+=.5) f.detail(w-2.5,y,d-4.25,1,.125,.125,p.brass);
    for (let i=0;i<3;i++) {
      f.box(2-w,0,2+i*3,2,2,2,i%2?p.wood:p.panel);
      f.detail(2-w,2,2+i*3,2,.125,2,p.oak);
    }
  }
}

function crops(f:Frame,p:Palette,l:Lot,inside:boolean) {
  const w=l.facade/2,d=l.depth,c=f.c;
  const fruit=[0xb7331f,0xe3992e,0xe7c747,0xe4e1b7][l.tint%4];
  const leaf=c.pack(0x4a6931),light=c.pack(0x809135),flower=c.pack(fruit);
  const gap=inside?2:1;
  for (const sign of [-1,1]) for (let i=2;i<=w-gap;i+=2) {
    const a=i*sign;
    if (!f.fine) {
      f.box(a,0,gap,1,1,d-2*gap,c.normalMat(i%4?0x688130:0x526128));
      continue;
    }
    f.detail(a-.625,0,gap,1.25,.125,d-2*gap,c.pack(0x5a432e));
    for (const u of [a-.75,a+.625]) f.detail(u,0,gap,.125,.25,d-2*gap,p.oak);
    for (let j=gap;j<d-gap;j++) {
      const h=.75+.125*Math.floor(ahash(i*sign,j,l.id,c.seed)*6);
      f.detail(a,.125,j+.5,.125,h,.125,leaf);
      for (let k=0;k<4;k++) {
        const x=(k%2?-.375:.25),v=k>1?.25:.625;
        f.line(a,h*.375,j+.5,a+x,h*(.5+k*.125),j+v,k%2?leaf:light,2);
        f.detail(a+x,h*(.5+k*.125),j+v,.25,.25,.25,k===1||k===2?flower:light);
      }
    }
    for (const j of [gap,d-gap]) f.detail(a,0,j,.125,1.75,.125,p.oak);
    f.detail(a,1.625,gap,.125,.125,d-2*gap,p.metal);
  }
}

function pergola(f:Frame,p:Palette,lot:Lot) {
  const w=lot.facade/2,d=lot.depth,c=f.c;
  for (const a of [-w,w-1]) {
    f.box(a,0,1,1,1,d-2,c.normalMat(0x5a752c));
    for (let j=1;j<d-1;j++) for (let k=0;k<4;k++) {
      const z=j+k*.25,h=1+.125*Math.floor(ahash(k,j,lot.id,c.seed)*4);
      f.detail(a+.125,1,z,.75,h-1,.25,c.pack(0x496826));
      f.detail(a+.375,h,z,.25,.125,.25,p.flag);
    }
  }
  const x=w-2;
  for (const a of [-x,x]) {
    for (const b of [d-6,d-2]) {
      if (!f.fine) f.box(a,0,b,1,4,1,p.stone);
      f.detail(a-.25,0,b-.25,.5,3.375,.5,p.ledge);
      f.detail(a-.375,3.125,b-.375,.75,.25,.75,p.brass);
    }
    f.detail(a-.25,3.375,d-6.75,.5,.25,5.5,p.oak);
  }
  if (!f.fine) f.box(-x,4,d-6,2*x+1,1,5,p.wood);
  for (let i=0;i<10;i++) f.detail(-x-.625,3.625,d-6.5+.5*i,2*x+1.25,.125,.25,p.oak);
  rail(f,p,-x,0,d-2,x*2);
  f.detail(-x,.5,d-2.75,x*2,.125,.75,p.oak);
  f.detail(-x,0,d-2.625,.25,.5,.5,p.metal);
  f.detail(x-.25,0,d-2.625,.25,.5,.5,p.metal);
}

export function buildings(c:AtomicCanvas,plan:AstraPlan) {
  const lots=plan.lotsAt.region(c.ox,c.oz,c.width,c.depth).sort((a,b)=>a.id-b.id);
  for (const l of lots) {
    const q=onCanvas(c,l),{rx,rz}=lotBounds(l),n=directions[l.facing];
    if (!c.near(q.x,q.z,rx+2+Math.abs(n.x)*l.access,rz+2+Math.abs(n.z)*l.access)) continue;
    const p=materials(c,l),w=l.facade/2,d=l.depth,h=l.town.y;
    const f=new Frame(c,q.x+n.x*d*.5,h,q.z+n.z*d*.5,l.facing);
    const open=l.kind==='garden'||l.kind==='farm';
    f.box(-1,-1,-l.access,2,1,l.access+(open?d:0),p.stone);
    for (const x of [-1,1]) f.detail(x-.125,0,-l.access,.25,.125,l.access,p.plaster);
    if (!open) {
      f.box(-w,-2,0,l.facade,2,d,p.stone);
      f.box(1-w,-1,1,l.facade-2,1,d-2,p.trim);
      f.box(-1,-1,0,2,1,d-1,p.panel);
    }
    if (f.fine) {
      if (open || l.kind==='rotunda') {
        for (const u of [1.625,3.125]) f.detail(u,0,-.625,.125,1.75,.125,p.metal);
        addressPlate(f,l.streetNumber,l.doorNumber,2.375,1.125,-.75);
      } else if (l.kind==='mill'||l.kind==='hangar'||l.kind==='greenhouse') {
        addressPlate(f,l.streetNumber,l.doorNumber,l.kind==='greenhouse'?2.625:3.875,1.25,-.625);
      }
    }
    switch (l.kind) {
      case 'rotunda': observatory(f,p,l); break;
      case 'greenhouse': case 'mill': case 'hangar': workshop(f,p,l,l.kind==='greenhouse');break;
      case 'farm': crops(f,p,l,false);break;
      case 'garden': pergola(f,p,l);break;
      default: block(f,p,l);
    }
  }
}
