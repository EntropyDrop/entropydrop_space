import { metalVoxelMaterialId } from '../../voxel/VoxelMaterials.ts';

export type Vec=[number,number,number];
export type Knot=[number,number,number,number];
export const tau=Math.PI*2;
export const metal=(color:number,polish=48)=>((color<<8)|(1+metalVoxelMaterialId(polish)))>>>0;
export const enamel=(color:number)=>((color<<8)|1)>>>0;

export interface CastingBrick {
  x:number; y:number; z:number;
  /** Alternating packed 5-bit local XYZ indices and construction materials. */
  data:Uint32Array;
}

/** Sparse, sculpture-local integer lattice. A casting is sampled before world
 * placement. All tiles, including four tiles at a corner, see the same cells. */
export class Foundry {
  private readonly bins=new Map<number,Uint32Array>();
  private lastKey=Infinity;
  private last:Uint32Array=new Uint32Array(0);
  readonly scale:number;
  private readonly turn:number;
  constructor(scale:number,turn=0) { this.scale=scale; this.turn=turn; }

  private put(x:number,y:number,z:number,value:number) {
    if (y<0) return;
    const u=x;
    if (this.turn===1) { x=z; z=-u-1; }
    if (this.turn===2) { x=-x-1; z=-z-1; }
    if (this.turn===3) { x=-z-1; z=u; }
    const k=((x>>5)+32)*4096+(y>>5)*64+(z>>5)+32;
    if (this.lastKey!==k) {
      let block=this.bins.get(k);
      if (!block) this.bins.set(k,block=new Uint32Array(32768));
      this.last=block;this.lastKey=k;
    }
    this.last[(x&31)|((y&31)<<5)|((z&31)<<10)]=value;
  }

  finish() {
    const bricks:CastingBrick[]=[];
    for (const [key,block] of this.bins) {
      let count=0;
      for (let i=0;i<block.length;i++) if (block[i]) count++;
      const data=new Uint32Array(count*2);
      for (let i=0,n=0;i<block.length;i++) if (block[i]) {
        data[n++]=i;data[n++]=block[i];
      }
      bricks.push({x:((key>>12)-32)*32,y:((key>>6)&63)*32,z:((key&63)-32)*32,data});
    }
    return bricks;
  }

  egg([x,y,z]:Vec,[a,b,c]:Vec,val:number) {
    const s=this.scale,rx=Math.max(1,a*s),ry=Math.max(1,b*s),rz=Math.max(1,c*s);
    x*=s;y*=s;z*=s;
    const inner=Math.max(0,1-2.125/Math.min(rx,ry,rz))**2;
    for (let k=Math.floor(z-rz);k<=z+rz;k++) for (let j=Math.floor(y-ry);j<=y+ry;j++) {
      const d=((k+.5-z)/rz)**2+((j+.5-y)/ry)**2;
      if (d>=1) continue;
      const w=rx*Math.sqrt(1-d),h=d<inner?rx*Math.sqrt(inner-d):0;
      for (let i=Math.ceil(x-w-.5);i<=x+w-.5;i++) {
        if (Math.abs(i+.5-x)>=h) this.put(i,j,k,val);
      }
    }
  }
  ball(v:Vec,r:number,val:number) { this.egg(v,[r,r,r],val); }

  // Tapered, rounded strokes. Sweep along the longest axis using short
  // spans, so even a long diagonal rod doesn't scan its entire bounding box.
  rod(a:Vec,b:Vec,r:number,val:number,r1=r) {
    const s=this.scale,len=Math.hypot(b[0]-a[0],b[1]-a[1],b[2]-a[2]);
    const n=Math.ceil(len*s/Math.max(9,Math.max(r,r1)*s*3));
    if (n>1) {
      let start=a,prev=r;
      for (let i=1;i<=n;i++) {
        const u=i/n, next:Vec=[a[0]+(b[0]-a[0])*u,a[1]+(b[1]-a[1])*u,a[2]+(b[2]-a[2])*u];
        const radius=r+(r1-r)*u;
        this.stroke(start,next,prev,radius,val);start=next;prev=radius;
      }
    } else this.stroke(a,b,r,r1,val);
  }
  private stroke(a:Vec,b:Vec,r:number,r1:number,val:number) {
    const s=this.scale,ax=a[0]*s,ay=a[1]*s,az=a[2]*s;
    const dx=b[0]*s-ax,dy=b[1]*s-ay,dz=b[2]*s-az;
    const inv=1/Math.max(1e-8,dx*dx+dy*dy+dz*dz);
    const start=Math.max(1.02,r*s),end=Math.max(1.02,r1*s),w=Math.max(start,end);
    const minX=Math.floor(ax+Math.min(dx,0)-w),maxX=ax+Math.max(dx,0)+w;
    const minY=Math.floor(ay+Math.min(dy,0)-w),maxY=ay+Math.max(dy,0)+w;
    const minZ=Math.floor(az+Math.min(dz,0)-w),maxZ=az+Math.max(dz,0)+w;
    for (let k=minZ;k<=maxZ;k++) for (let j=minY;j<=maxY;j++) {
      const y=j+.5-ay,z=k+.5-az,q=y*dy+z*dz;
      for (let i=minX;i<=maxX;i++) {
        const x=i+.5-ax,t=Math.min(1,Math.max(0,(x*dx+q)*inv));
        const u=x-t*dx,v=y-t*dy,h=z-t*dz,rad=start+(end-start)*t;
        if (u*u+v*v+h*h<=rad*rad) this.put(i,j,k,val);
      }
    }
  }

  curve(nodes:Knot[],val:number,smooth=3) {
    let a:Vec=[nodes[0][0],nodes[0][1],nodes[0][2]],r=nodes[0][3];
    for (let i=1;i<nodes.length;i++) {
      const p=nodes[Math.max(0,i-2)],q=nodes[i-1],b=nodes[i],d=nodes[Math.min(nodes.length-1,i+1)];
      for (let j=1;j<=smooth;j++) {
        const t=j/smooth;
        const component=(k:number)=>q[k]+.5*t*((b[k]-p[k])+t*((2*p[k]-5*q[k]+4*b[k]-d[k])
          +t*(3*(q[k]-b[k])+d[k]-p[k])));
        const next:Vec=[component(0),component(1),component(2)],radius=component(3);
        this.rod(a,next,r,val,radius);a=next;r=radius;
      }
    }
  }

  bow(origin:Vec,u:Vec,v:Vec,r:number,val:number,start=0,end=tau) {
    const n=Math.max(4,Math.round(14*Math.abs(end-start)));
    const path:Knot[]=[];
    for (let i=0;i<=n;i++) {
      const a=start+(end-start)*i/n,t=Math.cos(a),k=Math.sin(a);
      path.push([origin[0]+u[0]*t+v[0]*k,origin[1]+u[1]*t+v[1]*k,origin[2]+u[2]*t+v[2]*k,r]);
    }
    this.curve(path,val,1);
  }

  /** A ruled surface with natural folds. Each section spans at most half a
   * voxel along either parameter, retaining thin sheets and feather tips. */
  sheet(fn:(u:number,v:number)=>Vec,length:number,width:number,val:number) {
    const s=this.scale,m=Math.ceil(length*1.65*s),n=Math.ceil(width*1.65*s);
    for (let j=0;j<=m;j++) for (let i=0;i<=n;i++) {
      const p=fn(j/m,i/n);
      const x=Math.floor(p[0]*s),y=Math.floor(p[1]*s),z=Math.floor(p[2]*s);
      this.put(x,y,z,val);
      this.put(x,y,z-1,val);
    }
  }

  /** Horizontal radii and centreline, given in ascending elevation order. */
  loft(sections:[number,number,number,number,number][],val:number,hollow=false) {
    const s=this.scale;
    for (let n=1;n<sections.length;n++) {
      const a=sections[n-1],b=sections[n];
      for (let y=Math.round(a[1]*s);y<Math.round(b[1]*s);y++) {
        const t=((y+.5)/s-a[1])/(b[1]-a[1]);
        const x=s*(a[0]+(b[0]-a[0])*t),z=s*(a[2]+(b[2]-a[2])*t);
        const u=Math.max(.8,s*(a[3]+t*(b[3]-a[3]))),v=Math.max(.8,s*(a[4]+t*(b[4]-a[4])));
        for (let k=Math.floor(z-v);k<=z+v;k++) {
          const r=(k+.5-z)/v;
          if (Math.abs(r)>1) continue;
          const w=u*Math.sqrt(1-r*r);
          const shell=hollow && y>sections[0][1]*s+1 && y<sections[sections.length-1][1]*s-2;
          const q=shell?Math.max(0,1-2.6/Math.min(u,v)):0;
          const inside=q>Math.abs(r)?u*Math.sqrt(q*q-r*r):0;
          for (let i=Math.ceil(x-w-.5);i<=x+w-.5;i++) if (Math.abs(i+.5-x)>=inside) this.put(i,y,k,val);
        }
      }
    }
  }
}
