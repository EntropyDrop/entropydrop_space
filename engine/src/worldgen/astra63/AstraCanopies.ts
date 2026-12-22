import type { Layby } from './AstraPlan.ts';
import { Frame, brass, iron, ivory, livery, tone } from './AstraKit.ts';

/** Heights include the beam. Keep each stepped course resting on the one
 * below it, and project the same outline into the distant metre grid. */
const round=(v:number)=>Math.round(v*8)/8;
function eave(style:number,u:number,v:number) {
  const x=Math.abs(u),z=Math.abs(v-2);
  switch (style) {
    case 0: return (4-z)*.5;
    case 1: return Math.sqrt(Math.max(0,1-z*z/16))*1.875;
    case 2: return Math.max(0,Math.min(6-x,4-z))*.625
      +.5*Math.max(0,x-4.5)*Math.max(0,z-3);
    case 3: return (4-z)*.125+(6+u)*.095;
    case 4: return Math.min(2.5,(6.5-x)*1.25,(4-z)*.625);
    default: return (3-Math.abs(x-3))*.55;
  }
}

export function pavilionRoof(f:Frame,s:Layby) {
  const c=f.c,skin=livery[s.town.scheme],style=s.variant;
  const color=style===3?0xa36a3c:skin.roof,post=c.pack(0x66432d),tile=c.pack(color);
  const edge=c.pack(style===1?iron:ivory),ridge=c.pack(tone(color,18)),rail=c.pack(brass,'metal',39);
  const height=(x:number,z:number)=>4+round(eave(style,x,z));
  if (!f.fine) {
    for (const u of [-5,4]) for (const v of [-1,5]) f.box(u,0,v,1,4,1,c.normalMat(0x624330));
    for (let i=-6;i<6;i++) for (let j=-2;j<6;j++) {
      const h=Math.floor(height(i+.5,j+.5));
      f.box(i,4,j,1,h-3,1,c.normalMat(color));
    }
    return;
  }
  for (const u of [-5,0,5]) {
    for (const v of [-1,5]) {
      f.detail(u-.25,0,v-.25,.5,4,.5,post);
      f.detail(u-.375,0,v-.375,.75,.5,.75,c.pack(skin.stone));
      f.detail(u-.375,3.5,v-.375,.75,.25,.75,rail);
      f.line(u,2.75,v,u,4,2,post,3);
      for (const a of [-1,1]) if (Math.abs(u+a)<=5) f.line(u,2.875,v,u+a*1.125,3.875,v,post,2);
    }
    f.detail(u-.25,3.625,-2,.5,.375,8,post);
    for (let j=-2;j<6;j++) {
      const a=height(u,j),b=height(u,j+1);
      f.line(u,a,j,u,b,j+1,post,3);
      if (j===2 || j===-2 || j===5) f.detail(u-.125,3.875,j,.25,a-3.75,.25,post);
    }
  }
  for (const v of [-1,5]) f.detail(-5.5,3.625,v-.25,11,.375,.5,post);
  for (let i=-24;i<24;i++) for (let j=-8;j<24;j++) {
    const x=i*.25,z=j*.25,y=height(x+.125,z+.125);
    const trim=i===-24||i===23||j===-8||j===23;
    const seam=style===1?i%5===0:style===5?i===-12||i===11:j%4===0;
    const panel=style===1&&!trim&&!seam?c.pack(0x699296,'translucent',58):tile;
    if (style===3 && i%3!==0 && j%7!==0 && !trim) continue;
    const depth=style===1?.625:style===3?.25:.375;
    f.detail(x,y+.25-depth,z,.25,depth,.25,trim?edge:seam?ridge:panel);
  }
  if (style===2||style===5) {
    for (const u of [-5.5,5.5]) {
      const y=height(u,-1.875);
      f.detail(u-.125,y,-2,.25,.625,.25,rail);
      f.detail(u-.25,y+.375,-2.125,.5,.25,.5,rail);
    }
  } else if (style===4) {
    // Station clock suspended between the central rafters.
    f.detail(-1.25,3.875,-2.125,2.5,2.375,.375,post);
    for (let i=-9;i<=9;i++) for (let j=-9;j<=9;j++) {
      const d=i*i+j*j;
      if (d<=81) f.detail(i*.125-.125,5.125+j*.125,-2.25,.125,.125,.125,
        d>60?rail:d>=48&&(i*j===0 || Math.abs(i)===Math.abs(j))?post:edge);
    }
    f.line(0,5.125,-2.25,.625,5.5,-2.25,post,1);
    f.line(0,5.125,-2.25,-.375,5.375,-2.25,post,2);
  } else if (style===3) {
    for (let i=0;i<23;i++) {
      const u=-4.875+i*.4375;
      f.detail(u,0,5,.25,3.75,.25,post);
      for (let j=0;j<4;j++) {
        const y=.25+j*.625+(i%4)*.25;
        f.detail(u-.125,y,4.625,.5,.5,.375,c.pack((i+j)%2?0x597329:0x708337));
        if ((i+j)%4===0) f.detail(u,y+.125,4.5,.25,.25,.125,c.pack(0xbc353d));
      }
    }
  }
}

/** Fruit markets use either a slung fabric shade, paired peaks, a kiosk,
 * a lattice arbour, a corrugated shed, or a traditional striped awning. */
export const produce=['APPLE','PEARS','BERRY','CITRUS','CIDER','FRUIT'];
export function stallRoof(f:Frame,s:Layby) {
  const c=f.c,skin=livery[s.town.scheme],style=s.variant;
  const color=[0xb7281c,0x91a235,0x813960,0xd88027,0x356359,skin.flag][style];
  const dark=c.pack(0x714329),cream=c.pack(ivory),cloth=c.pack(color),gold=c.pack(0xe6b964);
  const height=(u:number,v:number)=>{
    const q=Math.abs(u),e=Math.abs(v-2);
    switch(style) {
      case 0:return 3.25+round(.85*(q/6)**2+.27*(e/3)**2);
      case 1:return 3.25+round((3-Math.abs(q-3))*.46);
      case 2:return 3.25+round((5-v)*.18);
      case 3:return 3.625;
      case 4:return 3.25+round(Math.min(6-q,3-e)*.48);
      default:return 3.25+round((3-e)*.175);
    }
  };
  if (!f.fine) {
    for (let i=-6;i<6;i++) for (let j=-1;j<5;j++) {
      const y=Math.floor(height(i+.5,j+.5));
      f.box(i,3,j,1,y-2,1,c.normalMat(color));
    }
    return;
  }
  for (const x of [-5,5]) {
    for (const v of [0,4]) f.detail(x-.125,0,v,.25,height(x,v)+.125,.25,dark);
    f.line(x,height(x,-1),-1,x,height(x,2),2,dark,2);
    f.line(x,height(x,2),2,x,height(x,5),5,dark,2);
  }
  for (const z of [0,4]) f.detail(-5.125,3.125,z,10.25,.25,.25,dark);
  for (let i=0;i<48;i++) {
    const u=-6+i*.25;
    const m=Math.floor(i/(style===1?6:3))%2===0?cloth:cream;
    if (style===3) {
      if (i%4===0) f.detail(u,3.5,-1,.25,.25,6,dark);
      if (i%3===0) {
        const len=1+i*7%6;
        f.detail(u,3.625-len*.125,-1,.25,len*.125,.375,c.pack(i%2?0x709434:0x4e6a28));
        if (i%2) f.detail(u,3.375-len*.125,-1.125,.25,.25,.25,cloth);
      }
    }
    for (let j=0;j<12;j++) {
      const z=-1+.5*j,y=height(u+.125,z+.25);
      if (style===3 && j%2!==0) continue;
      const val=style===2||style===4 ? i%3?cloth:dark : style===3?dark:m;
      f.detail(u,y,z,.25,.25,.5,val);
    }
    if (style!==3) {
      const y=height(u+.125,-.75);
      f.detail(u,y-.25,-1,.25,.375,.125,style===2||style===4?gold:m);
      if ((style===5||style===0) && i%3===1) f.detail(u,y-.375,-1,.25,.125,.125,m);
    }
  }
  // Awning rafters and a suspended row of warm pendant bulbs.
  for (let j=0;j<2;j++) {
    const v=j?4:0;
    for (let i=-6;i<6;i++) {
      const y=height(i+.5,v);
      f.detail(i,3.25,v,1,Math.max(.125,y-3),.25,dark);
    }
  }
  for (let a=-4;a<=4;a+=2) {
    f.detail(a,2.875,0,.125,.375,.125,dark);
    f.detail(a-.125,2.625,-.125,.375,.25,.375,c.pack(0xffdfa5,'emissive',13));
  }
  if (style===2||style===4) {
    for (const x of [-5,4.75]) f.detail(x,0,0,.25,3.375,4,dark);
  }
  if (style===4) {
    for (const x of [-5.75,5.75]) {
      for(let y=0;y<12;y++){
        const r=y===0||y===11?.5:.625;
        f.detail(x-r,y*.125,1-r,r*2,.125,r*2,y===2||y===9?c.pack(iron):c.pack(0x965a2e));
      }
      f.detail(x-.125,1,.125,.25,.25,.375,c.pack(brass,'metal',43));
    }
  }
}

export const chargerName=['VOLT','ARC','CELL','AMP'];

export function chargerRoof(f:Frame,s:Layby) {
  const style=s.variant,c=f.c,skin=livery[s.town.scheme];
  const y=(x:number,z:number)=>{
    const a=Math.abs(x);
    if (style===1) return 5+round((8-a)*(8+a)*.027);
    if (style===2) return 5+round(a*.19);
    if (style===3) return 5+round((5-z)*.16);
    return 5;
  };
  const steel=c.pack(iron,'metal',37),red=c.pack(skin.flag),white=c.pack(ivory);
  const panel=c.pack(0x254e6c,'metal',45),rim=c.pack(skin.roof);
  if (!f.fine) {
    for (let i=-8;i<8;i++) for (let j=-2;j<5;j++) {
      const top=Math.floor(y(i+.5,j+.5));
      f.box(i,5,j,1,top-4,1,c.normalMat(skin.roof));
    }
    for (const u of [-6,5]) f.box(u,4,1,1,Math.floor(y(u+.5,1.5))-4,1,c.normalMat(0xe6dbc2));
    return;
  }
  for (let i=-32;i<32;i++) {
    const x=i/4;
    for (let j=-4;j<10;j++) {
      const v=j*.5,h=y(x+.125,v+.25);
      f.detail(x,h,v,.25,.375,.5,rim);
      if (style===3 || style===0 && i>=-24 && i<24) {
        const joint=(i+32)%6===0||j%4===0;
        f.detail(x,h+.375,v,.25,.125,.5,joint?steel:panel);
      }
      if (j===-4 || j===9) {
        f.detail(x,h-.125,j===-4?-2.25:5,.25,.375,.25,red);
        f.detail(x,h+.25,j===-4?-2.125:5,.25,.125,.125,white);
      }
    }
  }
  for (const a of [-5.5,5.5]) {
    f.detail(a-.25,5,1.25,.5,y(a,1.5)-4.875,.5,steel);
    for (const h of [-1.75,1.75]) f.line(a,4.25,1.5,a+h,y(a+h,1.5),1.5,steel,3);
    for (const z of [-1.75,4.75]) f.line(a,4.5,1.5,a,y(a,z),z,steel,3);
  }
  for (const x of [-3,3]) {
    const h=y(x,.25);
    for (const a of [-1.25,1.25]) f.detail(x+a-.125,4.875,-.5,.25,h-4.5,.25,steel);
    f.detail(x-1.5,4.75,-.75,3,.25,.5,c.pack(0xffedd8,'emissive',31));
  }
  const maxHeight=y(0,-2);
  for (const x of [-1.5,1.5]) f.detail(x-.125,5.625,-2.25,.25,Math.max(.375,maxHeight-5.25),.25,steel);
}
