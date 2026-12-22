import type { Frame } from './AstraKit.ts';
import type { Lot } from './AstraPlan.ts';
import type { Palette } from './AstraBuildings.ts';

// Keep the central four-metre loading aisle and the chimney ladder free.
// Local u is transverse to the rails, v is the direction of crane travel.
export function workshopFittings(f:Frame,p:Palette,l:Lot,height:number) {
  if (!f.fine) return;
  const w=l.facade/2,d=l.depth,mill=l.kind==='mill';
  const ochre=f.c.pack(0xe8a428),rubber=f.c.pack(0x232c30);
  const steel=f.c.pack(0x8797a1,'metal',38),green=f.c.pack(0x48ac69,'emissive',10);
  const enamel=[p.tile,p.flag,p.copper][l.tint%3];
  const span=w-1.625, track=height-1.5;
  const cross=2.75+(d-8)*(.19+(l.tint%17)*.035);
  for (const sign of [-1,1]) {
    const u=sign*span;
    for (const v of [1.75,d-4.875]) {
      f.detail(u-.25,0,v-.25,.5,.375,.5,p.plaster);
      f.detail(u-.25,.375,v-.125,.375,track-.375,.25,p.metal);
      f.line(u,track-1.25,v,u,track,v<2?v+1.25:v-1.25,steel,2);
    }
    f.detail(u-.25,track,1,.5,.375,d-5,p.metal);
    f.detail(u-.125,track+.375,1,.25,.125,d-5,steel);
    f.detail(u-.25,track+.5,cross-.5,.5,.25,1,steel);
    for (let j=0;j<2*(d-2);j++) {
      f.detail(sign*2-.125,0,1+j*.5,.25,.125,.5,j%2?rubber:ochre);
    }
  }
  for (const v of [cross-.5,cross+.25]) {
    f.detail(-span,track+.75,v,2*span,.5,.25,ochre);
    f.detail(-span,track+.75,v-.125,2*span,.125,.5,p.metal);
    for (let i=1;i<2*span-1;i+=2) f.detail(i-span,track+.875,v-.125,.375,.375,.125,rubber);
  }
  const trolley=mill?3.25:-(w-3);
  f.detail(trolley-.625,track+.5,cross-.625,1.25,.75,1.25,enamel);
  f.detail(trolley-.375,track+.25,cross-.375,.75,.25,.75,p.metal);
  const hook=mill?4.875:3.625;
  for (const x of [trolley-.25,trolley+.125]) f.detail(x,hook,cross,.125,track+.25-hook,.125,steel);
  f.detail(trolley-.375,hook-.375,cross-.125,.75,.5,.375,ochre);
  f.detail(trolley-.125,hook-.875,cross,.25,.5,.125,rubber);
  f.detail(trolley,hook-1,cross,.375,.125,.125,steel);
  f.detail(trolley+.375,hook-.875,cross,.125,.25,.125,steel);
  // Suspended task lights and a truss over the back half of the shop.
  const back=d-1.75;
  f.detail(-w+1,height-1,back,2*w-2,.25,.375,p.metal);
  f.detail(-w+1,height-.25,back,2*w-2,.25,.375,p.metal);
  for (let i=1;i<2*w-2;i++) f.line(i-w,height-(i%2?.75:.25),back+.125,i+1-w,height-(i%2?.25:.75),back+.125,steel,2);
  for (const u of [-w*.5,0,w*.5]) {
    f.detail(u-.125,height-1.5,back,.25,.5,.25,p.metal);
    f.detail(u-1,height-1.625,back-.25,2,.125,.75,steel);
    f.detail(u-.875,height-1.75,back-.125,1.75,.125,.5,p.lamp);
  }

  // Iron bands, lids and latches on the three existing shipping crates.
  for (let j=0;j<3;j++) {
    const v=2+j*3;
    for (const a of [v+.25,v+1.625]) {
      f.detail(4-w,0,a,.125,2,.125,steel);
      f.detail(2-w,2.125,a,2,.125,.125,steel);
    }
    f.detail(4-w,1.25,v+.875,.125,.375,.375,p.brass);
    f.detail(4-w,.75,v+.625,.125,.375,.75,p.ledge);
  }
  // Switchboard facing the loading bay.
  f.detail(2.625,0,1.875,1.5,1.75,.625,p.seam);
  f.detail(2.5,.5,1.75,1.75,1.125,.25,steel);
  for (let i=0;i<4;i++) {
    f.detail(2.75+i*.375,1.25,1.625,.25,.25,.125,i===0?green:i===1?p.flag:rubber);
    f.detail(2.75+i*.375,.75,1.625,.125,.375,.125,p.metal);
  }
  if (!mill) {
    const start=3.125,end=d-4.75;
    for (const u of [2.875,5.25]) {
      f.detail(u,.875,start,.25,.375,end-start,ochre);
      for (const v of [start,end-.25]) f.detail(u,0,v,.25,.875,.25,p.metal);
    }
    for (let v=start;v<end-.125;v+=.375) {
      f.detail(3.125,1,v,2.125,.25,.25,steel);
      f.detail(3.125,1.25,v,2.125,.125,.125,p.ledge);
    }
    const box=start+.75+.375*(l.tint%3);
    f.detail(3.5,1.375,box,1.375,.875,1.25,p.oak);
    for (const v of [box+.125,box+1]) {
      f.detail(3.375,1.375,v,.125,.875,.125,p.copper);
      f.detail(3.5,2.25,v,1.375,.125,.125,p.copper);
    }
    return;
  }
  // A shaft-driven mill. Build the flywheel in the vertical yz plane so
  // the hub, spokes, rim and shaft can be read from the aisle.
  const z=Math.min(d-6,5.125+(l.tint%5)*.375),y=1.875,r=1.375;
  f.detail(3.25,0,z-1.375,2.75,.5,2.75,p.plaster);
  f.detail(3.75,.5,z-.875,1.875,2.25,1.75,enamel);
  for (let j=0;j<5;j++) f.detail(3.875,1+j*.25,z-1,1.625,.125,.125,steel);
  f.detail(2.5,y-.25,z-.25,1.75,.5,.5,steel);
  f.detail(2.625,y-.375,z-.375,.625,.75,.75,p.brass);
  const turn=l.tint*.07;
  for (let i=0;i<48;i++) {
    const a=turn+i*Math.PI/24,b=a+Math.PI/24;
    const h=y+r*Math.cos(a),v=z+r*Math.sin(a);
    f.line(3,h,v,3,y+r*Math.cos(b),z+r*Math.sin(b),p.metal,3);
    f.line(2.75,h,v,2.75,y+r*Math.cos(b),z+r*Math.sin(b),ochre,2);
    if (i%6===0) f.line(3,y,z,3,h,v,enamel,2);
  }
  for (const [u,v] of [[4,z+.25],[5,z-.625]]) {
    f.detail(u,2.75,v,.375,2,.375,p.copper);
    for (const h of [3,4.25]) f.detail(u-.125,h,v-.125,.625,.25,.625,steel);
    f.detail(u,4.75,v,.375,.375,d-3-v,p.copper);
    f.detail(u,4.875,d-3,.25,2.375,.25,p.metal);
    f.detail(u,7,d-3,w-u-1,.25,.25,p.metal);
  }
}
