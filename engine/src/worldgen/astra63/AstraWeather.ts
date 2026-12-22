import { Frame, brass, iron, ivory, livery } from './AstraKit.ts';
import type { Layby } from './AstraPlan.ts';

function rooftop(f:Frame,variant:number) {
  const c=f.c,silver=c.pack(0xb8bec3,'metal',37),steel=c.pack(iron,'metal',45),white=c.pack(ivory);
  const red=c.pack(0xc43c20),blue=c.pack(0x295776),gold=c.pack(brass,'metal',40);
  const x=-4,z=3.25;
  f.detail(x-.75,5.25,z-.75,1.5,.25,1.5,steel);
  f.detail(x-.25,5.5,z-.25,.5,1,.5,silver);
  if (variant===1) {
    // A tilted receiving dish. The receiver sits on a tripod at the focus.
    f.detail(x-.25,6,z-1,.5,1.375,1.25,steel);
    for (let i=-13;i<=13;i++) for (let j=-13;j<=13;j++) {
      const rr=i*i+j*j;
      if (rr>169) continue;
      const t=Math.round(.34*j+rr*.038);
      f.detail(x+i*.125,7.375+j*.125,z-t*.125,.125,.125,.375,rr>138?blue:white);
    }
    for (const a of [-1,1]) f.line(x+a*1.375,7.375,z-.625,x,8,z-2.25,steel,2);
    f.line(x,6,z,x,8,z-2.25,steel,2);
    f.detail(x-.25,7.75,z-2.5,.5,.5,.5,red);
  } else if (variant===2) {
    // Enclosed radar, supported by a turntable and a striped skirt.
    f.detail(x-1.125,5.5,z-1.125,2.25,.875,2.25,blue);
    f.detail(x-1.125,6,z-1.125,2.25,.125,2.25,white);
    for (let i=-13;i<=13;i++) for (let j=-13;j<=13;j++) {
      const rr=i*i+j*j;
      if (rr>169) continue;
      const n=Math.round(Math.sqrt(169-rr));
      f.detail(x+i*.125,7.5-n*.125,z+j*.125,.125,.125+2*n*.125,.125,(i+j)%7===0?silver:white);
    }
  } else if (variant===4) {
    // Small wind turbine with a separate shaft and three tapered blades.
    f.detail(x-.125,6,z-.125,.25,3.375,.25,steel);
    f.detail(x-.25,9,z-.625,.5,.5,1.25,white);
    for (let i=0;i<3;i++) {
      const a=i*Math.PI*2/3+.2;
      for (let j=0;j<17;j++) {
        const dx=Math.sin(a)*.125*j,dy=Math.cos(a)*.125*j;
        f.detail(x+dx-.125,9.125+dy,z-.875,.25,j<10?.375:.25,.25,j>13?red:white);
      }
    }
    f.detail(x-.25,9,z-1,.5,.5,.375,red);
  } else {
    f.detail(x-.125,6,z-.125,.25,2.625,.25,steel);
    if (variant===0) {
      for (let i=0;i<3;i++) {
        const a=2*Math.PI*i/3,dx=1.125*Math.cos(a),dz=1.125*Math.sin(a);
        f.line(x,8.125,z,x+dx,8.125,z+dz,steel,2);
        f.detail(x+dx-.25,8,z+dz-.25,.5,.375,.5,red);
        f.detail(x+dx-.125,8.375,z+dz-.125,.25,.125,.25,white);
      }
    } else {
      f.line(x-1.875,8,z,x+1.875,8,z,gold,2);
      for (let i=0;i<7;i++) {
        const h=(i+1)*.125;
        f.detail(x-2.25+i*.125,8-h/2,z-.125,.125,h,.25,red);
        f.detail(x+1.125+i*.125,8-h/2,z-.125,.125,h,.25,blue);
      }
      f.detail(x-.125,8.5,z-.125,.25,1,.25,gold);
      f.detail(x-.25,9.375,z-.25,.5,.25,.5,red);
    }
  }
}

export function weather(f:Frame,s:Layby) {
  const c=f.c,metal=c.pack(0x505a58,'metal',45),red=c.pack(0xcc3621),light=c.pack(ivory);
  const h=10+s.id%4;
  f.box(-7,0,1,6,4,5,c.normalMat(0xe0d2b7));
  f.box(-7,4,1,6,1,5,c.normalMat(livery[s.town.scheme].roof));
  if (!f.fine) {
    f.box(3,0,2,1,h,1,c.normalMat(0x63605d));
    f.box(3,h,2,1,1,1,c.glowMat(0xed2b19,15));
    f.box(3,h-2,2,5,1,1,c.normalMat(0xd86729));
    f.box(-5,5,2,2,2,2,c.normalMat(0x9e9f94));
    return;
  }
  f.detail(-6,0,.875,1.5,2.5,.125,c.pack(0x3c515a));
  f.detail(-5.75,1.375,.75,1,.75,.125,c.pack(0x719caa,'metal',40));
  f.detail(-4.875,.875,.625,.125,.375,.25,metal);
  f.detail(-6.375,2.625,.25,2.25,.125,.75,metal);
  for (let i=0;i<5;i++) f.detail(-4,1.75+i*.25,.75,2,.125,.25,metal);
  for (const a of [-1,1]) for (const b of [-1,1]) {
    const foot=3.5+2*a,v=2.5+2*b;
    f.detail(foot-.375,0,v-.375,.75,.5,.75,c.pack(0x887967));
    f.line(foot,.125,v,3.5,h-2,2.5,metal,3);
  }
  for (let i=1;i<h-2;i+=2) {
    const r=2-2*i/(h-2),m=i%4===1?red:light;
    const next=Math.max(0,r-4/(h-2));
    for (const a of [-1,1]) {
      f.line(3.5-r,i,2.5+r*a,3.5+r,i,2.5+r*a,m,2);
      f.line(3.5+r*a,i,2.5-r,3.5+r*a,i,2.5+r,m,2);
      f.line(3.5-r*a,i,2.5+r*a,3.5+next*a,i+2,2.5+next*a,m,2);
      f.line(3.5+r*a,i,2.5+r*a,3.5+next*a,i+2,2.5-next*a,m,2);
    }
  }
  f.detail(3.25,h-3,2.25,.5,3,.5,metal);
  f.detail(3.125,h,2.125,.75,.5,.75,c.pack(0xff3920,'emissive',23));
  f.line(3.5,h-1,2.5,4,h-1.125,2.5,metal,3);
  // Wind through an open textile cone with five sewn bands.
  for (let i=0;i<32;i++) {
    const r=7-Math.floor(i/7);
    const y=h-2-Math.round(i*.18)*.125;
    for (let j=-r;j<=r;j++) for (let k=-r;k<=r;k++) {
      const d=j*j+k*k;
      if (d>r*r||d<(r-1.6)*(r-1.6)) continue;
      f.detail(4+i*.125,y+j*.125,2.5+k*.125,.125,.125,.125,Math.floor(i/7)%2?light:red);
    }
  }
  for (let i=0;i<4;i++) {
    f.detail(-6.5+1.25*i,5.125,1.625,1.125,.125,3.5,c.pack(0x2d4966,'metal',45));
    f.detail(-6.5+1.25*i,5,1.625,1.125,.125,3.5,metal);
  }
  f.detail(-2.125,0,.875,.125,4,.125,metal);
  rooftop(f,s.variant);
}
