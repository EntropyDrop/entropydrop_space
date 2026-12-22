import type { Palette } from './AstraBuildings.ts';
import type { Frame } from './AstraKit.ts';
import type { Lot } from './AstraPlan.ts';

const tau=2*Math.PI;

// The flagstones and track are concentric with the dome. Each control station
// faces the mount. Keep the walking path on the entrance side of the circle.
export function telescope(f:Frame,p:Palette,lot:Lot) {
  const r=lot.depth*.5;
  const enamel=[p.tile,p.flag,p.copper][lot.tint%3];
  const steel=f.c.pack(0x7e93a1,'metal',41),screen=f.c.pack(0x88dadd,'emissive',12);
  const lacquer=f.c.pack(0xece9db);
  const sign=lot.tint%2?1:-1;
  const pitch=sign*(.39+.03*(lot.tint%5));
  const axis=5.25;
  const circle=(radius:number,h:number,value:number,t=1)=>{
    const n=Math.ceil(6*radius)*2;
    for (let i=0;i<n;i++) {
      const a=tau*i/n,b=tau*(i+1)/n;
      f.line(radius*Math.cos(a),h,r+radius*Math.sin(a),
        radius*Math.cos(b),h,r+radius*Math.sin(b),value,t);
    }
  };
  circle(3.375,.0625,p.brass);
  circle(3.625,.0625,p.tile);
  for (let i=0;i<64;i++) {
    const a=tau*i/64,c=Math.cos(a),s=Math.sin(a),d=i%4?3.875:4.25;
    f.line(c*3.625,.0625,r+s*3.625,c*d,.0625,r+s*d,i%4?p.copper:p.brass);
    if (i%4) continue;
    const u=(r-1.25)*c,v=r+(r-1.25)*s;
    f.line(u,6.625,v,u,5.75,v,p.metal,2);
    f.detail(u-.375,5.5,v-.375,.75,.25,.75,p.brass);
    f.detail(u-.25,5.375,v-.25,.5,.125,.5,p.lamp);
  }
  circle(r-1.125,6.5,p.metal,3);
  circle(r-1.25,6.375,p.brass,2);
  // Turntable and fork. The two altitude bearings support a single axle.
  for (let i=-16;i<16;i++) {
    const x=i*.125,n=Math.round(Math.sqrt(256-(i+.5)**2))*.125;
    f.detail(x,0,r-n,.125,.375,n*2,p.plaster);
    f.detail(x,.375,r-n,.125,.125,n*2,p.metal);
  }
  circle(1.75,.5625,p.brass,2);
  f.detail(-1.5,.5,r-.875,3,.5,1.75,enamel);
  f.detail(-1.375,1,r-.625,2.75,.25,1.25,steel);
  for (const side of [-1,1]) {
    const x=side*1.125;
    f.detail(x-.25,1.25,r-.5,.5,axis-1.25,1,enamel);
    f.detail(x-.125,1.5,r-.625,.25,axis-2,.125,p.brass);
    for (const v of [-1,1]) {
      f.line(x,1.125,r+v*.75,x,3.5,r+v*.375,steel,3);
    }
    for (let j=-6;j<6;j++) {
      const n=Math.round(Math.sqrt(36-(j+.5)**2))*.125;
      f.detail(x-.375,axis+j*.125,r-n,.75,.125,n*2,p.brass);
      if (Math.abs(j+.5)<3) f.detail(x-.5,axis+j*.125,r-.25,1,.125,.5,p.metal);
    }
    const z=r+(lot.tint%3-1)*1.125,desk=side*(r-2.625);
    for (const v of [-1.25,1]) f.detail(desk-.5,0,z+v,1,.875,.25,p.metal);
    f.detail(desk-.625,.875,z-1.5,1.25,.25,3,p.copper);
    f.detail(desk-.125,1.125,z-1,.25,1,2,p.metal);
    f.detail(desk-.0625-side*.1875,1.25,z-.875,.125,.75,1.75,screen);
    for (let k=0;k<10;k++) f.detail(desk-.0625-side*.375,1.125,z-1.125+k*.25,.25,.125,.125,k%4?p.ledge:p.flag);
  }
  f.detail(-1.5,axis-.125,r-.125,3,.25,.25,steel);
  // A hollow optical tube inclined through the meridian slit. Horizontal
  // slices keep both rims connected to the tube on the eighth-metre grid.
  const top=7+.68*r+1,low=2.625;
  for (let j=0;j<Math.ceil((top-low)*8);j++) {
    const h=low+j*.125,z=r+pitch*(h+.0625-axis);
    const collar=j<3||j%16<2||h>top-.625;
    const rad=collar?.8125:.6875;
    const body=h>top-.625?p.metal:collar?p.brass:h<axis-.625?enamel:
      j%16===2||j%16===15?p.metal:lacquer;
    for (let i=-7;i<7;i++) {
      const u=i*.125+.0625;
      for (let k=Math.floor(z*8)-8;k<=Math.floor(z*8)+8;k++) {
        const v=k*.125+.0625-z,l=u*u+v*v/(1+pitch*pitch);
        if (l>rad*rad || l<.21 && j>2 && h<top-.5) continue;
        const val=l<.21?screen:body;
        f.detail(i*.125,h,k*.125,.125,.125,.125,val);
      }
    }
  }
  const eye=r+pitch*(low-axis);
  f.line(0,low,eye,0,low-.75,eye-pitch*.75,p.metal,4);
  f.line(0,low-.75,eye-pitch*.75,.625,low-.75,eye-pitch*.75,p.brass,3);
  f.line(.625,low-.75,eye-pitch*.75,.875,low-.75,eye-pitch*.75,p.metal,4);
  for (const h of [6.125,7.875]) f.line(.375,h,r+(h-axis)*pitch,1,h,r+(h-axis)*pitch,steel,2);
  f.line(1,5.875,r+.625*pitch,1,8.25,r+3*pitch,enamel,3);
}
