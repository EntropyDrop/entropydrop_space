import type { AtomicCanvas } from '../atomic/AtomicCanvas.ts';
import type { RoadSample } from './AstraPlan.ts';

/** Limestone gallery, glazed tile and brickwork. Each tunnel uses the same
 * bore in both directions. Its fittings follow distance along the road. */
export function vaultFinishes(c: AtomicCanvas) {
  const pack=c.pack;
  const linings=[
    [0xbda98e,0xd1bc9f,0xf1d9b1,0xb45b32,0xffd580],
    [0x95a8ac,0xb1c1be,0xe0e3d7,0x267882,0x98edd0],
    [0x96705c,0xa17c68,0xdec79f,0x526581,0xffd89c],
  ];
  return linings.map(([tile,block,trim,accent,light],style)=>({
    style, joint:pack(0x675f58), tile:pack(tile), block:pack(block), trim:pack(trim),
    accent:pack(accent), sill:pack(0x646365), inset:pack(0x283438), brass:pack(0xd69839,'metal',46),
    rail:pack(0x758185,'metal',55), marker:pack(light,'emissive',17),
    lamp:pack(style===1?0xe1f7f9:0xffe4b2,'emissive',37),
    box:pack(0xb43928), label:pack(0xffe9c6), socket:pack(0x444b4b,'metal',29),
  }));
}
export type VaultFinish = ReturnType<typeof vaultFinishes>[number];

export function vaultBays(s: RoadSample,finishes: VaultFinish[]) {
  const span=s.span!, road=s.road!;
  const kit=finishes[(road.id+Math.floor(span.start/53))%finishes.length];
  const length=span.end-span.start;
  // Symmetric terminal arches. Distribute the small remainder over the bays.
  const pitch=length/Math.max(1,Math.round(length/[12,10.5,14][kit.style]));
  const radius=road.radius+road.verge-.5;
  return {kit,pitch,radius,start:span.start,end:span.end,cap:(Math.round(s.height)+8)*8};
}

type Vault = ReturnType<typeof vaultBays>;

/** Fill downwards from the continuous stone cap. The wall starts at the
 * precise exposed surface of the ramp. This also works on a bend at z=0. */
export function lineVault(c: AtomicCanvas,v: Vault,x:number,z:number,floor:number,
    arc:number,lateral:number) {
  const {kit:k,radius:r,pitch}=v;
  const u=arc-v.start, d=Math.abs(lateral);
  const entrance=Math.min(u,v.end-arc);
  const arch=Math.abs(u-Math.round(u/pitch)*pitch);
  const bay=Math.abs(arch-pitch*.5);
  const rib=entrance<1.5||arch<.5;
  const rim=entrance<.625||arch<.19;
  const recess=r-(rim?.25:rib?.125:0);
  const style=k.style;
  // A round arch, an elliptical section and a flatter segmental span.
  const fall=style===0?3.25:style===1?2.75:2.375;
  const rot=Math.max(0,1-(d/r)**2);
  const crown=7.55-fall*(1-Math.sqrt(rot));
  const archY=Math.min(v.cap,floor+Math.round(8*crown)-(rim?3:rib?2:0));
  if (d>=recess) {
    // Fire cabinets alternate sides. Recesses and horizontal bands follow
    // the local floor so their height never jumps by a full course.
    const period=4*pitch;
    const cabinet=Math.abs(u-(Math.floor(u/period)*4+(lateral>0?1.5:3.5))*pitch);
    const stripe=style===1?16:style===0?10:13;
    const spacing=style===2?3:style===1?4:6;
    const panel=style===2?1.125:style===1?1.5:2.5;
    const salt=Math.floor(u/panel);
    for (let y=floor;y<v.cap;y++) {
      const h=y-floor;
      const row=Math.floor(h/spacing);
      const a=u/panel+(row%2)*.5;
      let m=salient(salt,row)?k.block:k.tile;
      if (Math.abs(a-Math.round(a))*panel<.0625 || h%spacing===0) m=k.joint;
      if (h<4) m=k.sill;
      else if (h===5 || h===stripe+4) m=k.trim;
      else if (h>=stripe && h<stripe+4) m=k.accent;
      else if (h===29 || h===31) m=k.rail;
      if (rib) {
        m=rim?k.trim:k.block;
        if (h<4) m=k.sill;
        else if (h<23 && entrance<1.5) m=((h+Math.floor(8*entrance))&7)<4?k.inset:k.brass;
        if ((h>=stripe && h<stripe+2) || h===27 || h===32) m=k.brass;
        if (h>=15 && h<=22 && arch<.25) m=k.marker;
      } else if (cabinet<.6875 && h>=6 && h<22) {
        m=h===6||h===21||cabinet>.53?k.socket:k.box;
        if (h>8 && h<19 && (cabinet<.125 || h===13 || h===14)) m=k.label;
      }
      c.microRaw(x,y,z,m);
    }
    return;
  }
  // Shoulder, paired reflectors and the lamps under each rib. Do not
  // hollow the roof at the junction of the ceiling and either upright.
  if (d>recess-.25) {
    c.microRaw(x,floor,z,k.sill);
    c.microRaw(x,floor+1,z,bay<.45?k.marker:k.trim);
  }
  const distance=Math.abs(d-r*(style===1?.49:.64));
  const lamp=distance<.36 && (arch<.81 || style===1 && bay<.56);
  const conduit=Math.abs(d-.875)<.125;
  const ceiling=archY-(lamp?3:conduit?1:0);
  const block=style===0?1.5:style===1?2:1;
  const mortar=Math.abs(d-Math.round(d/block)*block)<.055;
  let material=rim?k.trim:rib?k.block:mortar?k.joint:k.tile;
  if (rib&&d<.375) material=k.brass;
  for (let y=ceiling;y<v.cap;y++) {
    let m=material;
    if (y<archY && lamp) m=y===ceiling && distance<.25?k.lamp:k.socket;
    else if (y<archY && conduit) m=k.rail;
    c.microRaw(x,y,z,m);
  }
}

function salient(col:number,row:number) {
  return ((col*7+row*5)&7)<3;
}
