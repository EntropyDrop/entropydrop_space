import type { AtomicCanvas } from '../atomic/AtomicCanvas.ts';
import { directions, unwrap, type Point } from './AstraPlan.ts';

// Limestone, stucco, glazed ceramic, dark glass, copper, banners and inlaid paving.
// The public realm and the surrounding buildings draw from the same quarry.
export interface Livery {
  plaster: number; stone: number; trim: number; roof: number; glass: number;
  patina: number; flag: number; tile: number;
}
export const livery: Livery[] = [
  {plaster:0xe4dac0,stone:0xb2a083,trim:0xffefcd,roof:0x33737d,glass:0x305566,patina:0x428b8a,flag:0xc33122,tile:0x607977},
  {plaster:0xddd8cc,stone:0x919391,trim:0xfff2d2,roof:0x465b71,glass:0x334f5d,patina:0x7a9b9a,flag:0xcb441e,tile:0x465975},
  {plaster:0xefe5cd,stone:0xb4a893,trim:0xfbf2e8,roof:0x396797,glass:0x345576,patina:0x709dbb,flag:0xe89922,tile:0x31608a},
  {plaster:0xecc692,stone:0xba926c,trim:0xffe5b6,roof:0xac4931,glass:0x3c5150,patina:0x447c68,flag:0xc82e1b,tile:0x9d4a2d},
  {plaster:0xe1d6b7,stone:0xa48766,trim:0xffecbc,roof:0x366453,glass:0x224850,patina:0x528575,flag:0xad2827,tile:0x367069},
  {plaster:0xd7b28c,stone:0x927460,trim:0xf6dfb7,roof:0x713f32,glass:0x284451,patina:0x426a68,flag:0xe56724,tile:0x604a45},
  {plaster:0xe4cbc3,stone:0xab8880,trim:0xffe6cc,roof:0x6a5266,glass:0x41435b,patina:0x697f87,flag:0x9b2646,tile:0x88475c},
];

export const brass=0xd79c4b, iron=0x35383a, bronze=0x795634, ivory=0xfbeccf;
export function tone(color:number, amount:number) {
  const channel=(n:number)=>Math.max(0,Math.min(255,n+amount));
  return (channel(color>>16)<<16)|(channel((color>>8)&255)<<8)|channel(color&255);
}
export function onCanvas(c:AtomicCanvas,p:Point) {
  return unwrap(p,{x:c.ox+c.width*.5,z:c.oz+c.depth*.5});
}

/** A local grid for a street frontage. +u goes right, +v goes indoors.
 * Quantise before the translation so wrapping a tile cannot move fine lines. */
export class Frame {
  readonly c:AtomicCanvas;
  readonly x:number; readonly y:number; readonly z:number;
  readonly fx:number; readonly fz:number;
  readonly fine:boolean;

  constructor(c:AtomicCanvas,x:number,y:number,z:number,facing:number) {
    this.c=c; this.x=x; this.y=y; this.z=z; this.fine=c.includeDetails;
    this.fx=directions[facing].x;this.fz=directions[facing].z;
  }

  box(u:number,y:number,v:number,w:number,h:number,d:number,id:number) {
    const x=this.x+this.fz*u-this.fx*v, z=this.z-this.fx*u-this.fz*v;
    const dx=this.fz*w-this.fx*d,dz=-this.fx*w-this.fz*d;
    this.c.boxId(Math.min(x,x+dx),this.y+y,Math.min(z,z+dz),Math.abs(dx),h,Math.abs(dz),id);
  }

  detail(u:number,y:number,v:number,w:number,h:number,d:number,val:number) {
    if (!this.fine) return;
    const x=this.x+this.fz*u-this.fx*v,z=this.z-this.fx*u-this.fz*v;
    const dx=this.fz*w-this.fx*d,dz=-this.fx*w-this.fz*d;
    this.c.microBox(Math.min(x,x+dx),this.y+y,Math.min(z,z+dz),
      Math.max(x,x+dx),this.y+y+h,Math.max(z,z+dz),val);
  }

  line(u:number,y:number,v:number,a:number,b:number,d:number,val:number,thick=1) {
    if (!this.fine) return;
    const c=this.c;
    const x0=Math.round((this.x-c.ox)*8), z0=Math.round((this.z-c.oz)*8),y0=Math.round(this.y*8);
    const dx=a-u,dy=b-y,dz=d-v;
    const n=Math.max(1,Math.ceil(Math.max(Math.abs(dx),Math.abs(dy),Math.abs(dz))*8));
    const shift=(thick-1)*.5;
    for (let i=0;i<=n;i++) {
      const t=i/n,U=8*(u+dx*t),V=8*(v+dz*t);
      const X=x0+Math.floor(U*this.fz-V*this.fx-shift);
      const Y=y0+Math.floor((y+dy*t)*8-shift),Z=z0+Math.floor(-U*this.fx-V*this.fz-shift);
      for (let j=0;j<thick;j++) for (let k=0;k<thick;k++) for (let l=0;l<thick;l++) {
        c.microRaw(X+j,Y+k,Z+l,val);
      }
    }
  }
}
