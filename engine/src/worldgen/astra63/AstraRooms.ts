import { fitOut, floorFinish, innDesk, parlour, pendant, wallPanel } from './AstraFinishes.ts';
import { ahash } from '../atomic/AtomicPlan.ts';
import type { Lot } from './AstraPlan.ts';
import type { Frame } from './AstraKit.ts';
import type { Palette } from './AstraBuildings.ts';
import { addressPlate, labelWidth, lettering } from './AstraLettering.ts';

// The entrance is centred on u=0. Positive v goes inside. Keep a clear
// central aisle and the approach to both flights on the left. In towers
// the last two storeys are set back a metre on all four sides.
function readingDesk(f:Frame,p:Palette,u:number,y:number,v:number,screen:boolean) {
  f.detail(u,y+.875,v,1.5,.125,1,p.oak);
  for (const a of [u+.125,u+1.25]) for (const b of [v+.125,v+.75]) {
    f.detail(a,y,b,.125,.875,.125,p.metal);
  }
  f.detail(u+.375,y+.5,v+1.25,.75,.125,.625,p.oak);
  f.detail(u+.375,y,v+1.75,.75,1.25,.125,p.tile);
  f.detail(u+.375,y,v+1.25,.75,.5,.125,p.metal);
  if (screen) {
    f.detail(u+.625,y+1,v+.125,.25,.375,.125,p.metal);
    f.detail(u+.25,y+1.25,v,.875,.625,.125,p.metal);
    f.detail(u+.375,y+1.375,v+.125,.625,.375,.125,p.copper);
    f.detail(u+.375,y+1,v+.625,.625,.125,.25,p.plaster);
  } else {
    f.detail(u+.25,y+1,v+.375,.875,.125,.5,p.flag);
    f.detail(u+.375,y+1.125,v+.375,.625,.125,.5,p.ledge);
    f.detail(u+.625,y+1.25,v+.375,.125,.125,.5,p.oak);
    f.detail(u+1.25,y+1,v+.25,.125,.625,.125,p.brass);
    f.detail(u+1.125,y+1.5,v+.125,.375,.25,.375,p.lamp);
  }
}

function stacks(f:Frame,p:Palette,lot:Lot,x:number,y:number,length:number,start=2) {
  if (length<.5) return;
  f.detail(x,y,start-.125,.625,2.875,.125,p.oak);
  f.detail(x,y,start+length,.625,2.875,.125,p.oak);
  for (let j=0;j<6;j++) {
    f.detail(x,y+j*.5,start,.625,.125,length,p.oak);
    for (let k=0;k<length*4;k++) {
      const r=ahash(k,j+2*y,lot.id+(x>0?123:0),f.c.seed);
      if (r<.08) continue;
      f.detail(x+.125,y+j*.5+.125,start+k*.25,.375,r>.5?.375:.25,.125,
        r<.35?p.tile:r<.65?p.flag:r<.82?p.copper:p.brass);
    }
  }
}

function bed(f:Frame,p:Palette,x:number,y:number,z:number,paint:number) {
  f.detail(x,y,z+2.25,1.625,1.25,.125,p.oak);
  for (const a of [x,x+1.375]) f.detail(a,y,z+.125,.25,.375,.25,p.oak);
  f.detail(x,y+.375,z,1.625,.125,2.375,p.oak);
  f.detail(x,y+.5,z,1.625,.25,2.25,p.ledge);
  f.detail(x,y+.75,z,1.625,.125,1.625,paint);
  f.detail(x,y+.875,z+.25,1.625,.125,.25,p.copper);
  for (const a of [x+.125,x+.875]) f.detail(a,y+.75,z+1.75,.625,.25,.375,p.render);
  if (x>=2) {
    f.detail(x-.875,y,z+1.5,.75,.75,.75,p.oak);
    for (const h of [.25,.625]) f.detail(x-.625,y+h,z+1.375,.25,.125,.125,p.brass);
    f.detail(x-.625,y+.75,z+1.75,.25,.125,.25,p.brass);
    f.detail(x-.5,y+.875,z+1.875,.125,.5,.125,p.metal);
    f.detail(x-.75,y+1.25,z+1.625,.625,.25,.625,p.lamp);
    f.detail(x-.625,y+1.5,z+1.75,.375,.125,.375,paint);
  }
}

function counter(f:Frame,p:Palette,x:number,y:number,z:number,display:boolean) {
  f.detail(x,y,z,1.75,1,.125,p.tile);
  for (const a of [x,x+1.625]) f.detail(a,y,z,.125,1,.75,p.oak);
  f.detail(x-.125,y+1,z-.125,2,.125,1,p.ledge);
  f.detail(x,y+.75,z-.125,1.75,.125,.125,p.brass);
  if (display) {
    for (let i=0;i<3;i++) {
      const a=x+.125+.5*i;
      f.detail(a,y+1.125,z+.125,.375,.5,.375,i===1?p.copper:p.flag);
      f.detail(a+.125,y+1.625,z+.25,.125,.25,.125,p.brass);
    }
  } else {
    f.detail(x+.875,y+1.125,z+.125,.625,.25,.5,p.metal);
    f.detail(x+1,y+1.375,z+.375,.5,.25,.125,p.brass);
    f.detail(x+.125,y+1.125,z+.25,.375,.125,.375,p.copper);
    f.detail(x+.25,y+1.25,z+.375,.125,.125,.125,p.brass);
  }
}

function seats(f:Frame,p:Palette,x:number,y:number,z:number,length:number,colour:number) {
  for (const a of [x+.125,x+length-.375]) f.detail(a,y,z,.25,.5,.75,p.oak);
  f.detail(x,y+.5,z,length,.25,.75,colour);
  f.detail(x,y+.75,z+.625,length,.625,.125,colour);
  f.detail(x,y+1.375,z+.625,length,.125,.125,p.brass);
  for (const a of [x,x+length-.125]) f.detail(a,y+.75,z,.125,.25,.625,p.oak);
}

function plant(f:Frame,p:Palette,x:number,y:number,z:number) {
  const green=f.c.pack(0x305935),leaf=f.c.pack(0x789640);
  f.detail(x-.25,y,z-.25,.5,.5,.5,p.tile);
  f.detail(x-.375,y+.5,z-.375,.75,.125,.75,p.copper);
  f.detail(x-.125,y+.625,z-.125,.25,1,.25,green);
  for (let j=0;j<4;j++) {
    const a=(j%2?1:-1),b=(j>1?1:-1);
    f.line(x,y+.75+j*.125,z,x+a*.375,y+1.25+j*.125,z+b*.375,green,2);
    f.detail(x+a*.375-.125,y+1.25+j*.125,z+b*.375-.125,.25,.375,.25,leaf);
  }
}

const shops=['BAKERY','BOOKS','CAFE','FLORA','DELI','MARKET'];
const names=['ASPEN','IRIS','CEDAR','AURORA','OLIVE','CLOUD','AMBER','WREN'];
function fascia(f:Frame,p:Palette,l:Lot) {
  const i=l.tint+l.id;
  const name=l.kind==='inn'?names[i%names.length]+' INN':
    l.kind==='arcade'?shops[i%shops.length]:
    l.kind==='library'?'LIBRARY':l.kind==='hall'?'HALL':
    l.kind==='tower'?(l.town.use==='science'?'LAB':'OFFICE'):'';
  if (name) {
    const w=labelWidth(name)+.625, y=l.kind==='hall'||l.kind==='library'?3.625:3.375;
    const v=l.kind==='hall'||l.kind==='library'?-1.625:l.kind==='tower'?-.625:-1.5;
    for (const sign of [-1,1]) f.detail(sign*(w*.5-.5)-.125,y+.375,v,.25,.25,-v,p.metal);
    f.detail(-w*.5,y,v,w,1.25,.25,p.seam);
    f.detail(-w*.5,y-.125,v-.125,w,.125,.375,p.brass);
    f.detail(-w*.5,y+1.25,v-.125,w,.125,.375,p.brass);
    lettering(f,name,y+.25,v-.125,p.ledge);
  }
  const h=l.kind==='house'?2.5:l.kind==='villa'?3.5:1.125;
  const civic=l.kind==='hall'||l.kind==='library';
  addressPlate(f,l.streetNumber,l.doorNumber,civic?3.75:name?2.625:0,h,name?-.75:-1.25);
}

// The same shop name controls the lettering outside and the stock inside.
function shopFloor(f:Frame,p:Palette,l:Lot,right:number,rear:number) {
  const name=shops[(l.tint+l.id)%shops.length];
  const x=right-2.125;
  counter(f,p,x,0,3.375,name==='DELI'||name==='MARKET');
  if (name==='BOOKS') {
    stacks(f,p,l,right-.625,0,rear-4.75,4.75);
    for (const a of [x+.5,x+.875]) {
      for (let j=0;j<3;j++) f.detail(a,1.125+j*.125,3.875,.375,.125,.375,j%2?p.ledge:p.flag);
    }
    if (right>4) readingDesk(f,p,1,0,rear-2.75,false);
  } else if (name==='CAFE') {
    for (let v=5.5;v<rear-1.75;v+=2.625) {
      f.detail(x+.75,0,v,.25,.75,.25,p.metal);
      f.detail(x+.25,.75,v-.5,1.25,.125,1.25,p.oak);
      f.detail(x+.75,.875,v,.25,.25,.25,p.ledge);
      seats(f,p,x+.25,0,v+1,1.25,p.tile);
    }
  } else if (name==='FLORA') {
    for (let v=5;v<rear-.5;v+=1.5) {
      plant(f,p,right-.625,0,v);
      f.detail(right-.625,1.5,v-.375,.375,.25,.375,p.flag);
    }
  } else {
    const bread=name==='BAKERY', n=Math.floor(rear-4.75);
    const colours=bread?[0xe4b469,0xd99646,0xb1733a]:[0xc3472b,0xdeac45,0x699138];
    for (const v of [4.625,4.75+n]) f.detail(right-1.125,0,v,1.125,2,.125,p.metal);
    for (let i=0;i<3;i++) {
      const h=.375+.75*i;
      f.detail(right-1.125,h,4.75,1.125,.125,n,p.oak);
      f.detail(right-1.125,h+.125,4.75,.125,.125,n,p.brass);
      for (let j=0;j<n*2;j++) {
        const val=f.c.pack(colours[(i+Math.floor(j/3)+l.tint)%3]);
        f.detail(right-.875,h+.125,4.75+.5*j,bread?.75:.375,.375,.375,val);
        if (bread) f.detail(right-.75,h+.5,4.875+.5*j,.5,.125,.125,p.ledge);
        else f.detail(right-.375,h+.125,4.75+.5*j,.375,.375,.375,val);
      }
    }
  }
  if (name!=='CAFE' && right>4 && name!=='BOOKS') plant(f,p,1.625,0,rear-.875);
}

function fittings(f:Frame,p:Palette,l:Lot,k:number,y:number,inset:number,stair:number) {
  const w=l.facade*.5-inset-1, rear=l.depth-inset-1, h=l.kind==='hall'?6:3;
  const timber=l.kind==='house'||l.kind==='villa'||l.kind==='inn';
  const trim=timber?p.oak:p.ledge;
  const style=fitOut(l),edge=f.c.pack(style.piping);
  for (let z=2.875+inset;z<rear;z+=3) {
    const start=k<l.floors-1 && z+.25>stair ? 0 : -w;
    f.detail(start,y+h-.25,z,w-start,.25,.25,trim);
    f.detail(start,y+h-.375,z+.125,w-start,.125,.125,p.brass);
  }
  // Borders on either side of the floor runner leave the walking axis
  // flush. Stop the left border before the stair hall.
  for (const side of [-1,1]) {
    const limit=side<0 && l.floors>1?stair-1.25:rear-.125;
    const end=k===0?Math.min(style.runner,limit):limit;
    const a=side<0?-1:.875;
    for (let i=1+inset;i<=end-.5;i+=.5) {
      const accent=(i*2+style.light+k)%(style.art+3)===0;
      f.detail(a,y,i,.125,.125,.5,accent?p.brass:edge);
      if (accent) {
        f.detail(a-side*.125,y,i+.125,.125,.125,.25,p.brass);
        if (style.art===1) f.detail(a-side*.25,y,i+.125,.125,.125,.25,edge);
      }
    }
  }
}

// Multi-storey homes keep cooking and dining downstairs. A shallow galley
// fits the small cottages, while villas add a sink, shelves and a breakfast
// table. Nothing along the window wall projects into the stair landing.
function kitchen(f:Frame,p:Palette,l:Lot,right:number,rear:number) {
  const n=Math.floor((right-1)/.75);
  const a=right-.75*n,paint=[p.tile,p.copper,p.oak][l.tint%3];
  for (let i=0;i<n;i++) {
    const x=a+i*.75;
    f.detail(x,0,rear-.75,.75,1,.75,paint);
    f.detail(x+.125,.125,rear-.875,.5,.75,.125,i===0?p.metal:p.render);
    f.detail(x+.25,.75,rear-1,.25,.125,.125,p.brass);
  }
  f.detail(a-.125,1,rear-1,n*.75+.25,.125,1.125,p.ledge);
  for (const x of [a,a+.5]) {
    f.detail(x,1.125,rear-.625,.375,.125,.375,p.metal);
    f.detail(x+.125,1.25,rear-.5,.125,.125,.125,p.flag);
  }
  if (n>=3) {
    f.detail(right-.875,1.125,rear-.75,.75,.125,.5,p.metal);
    f.detail(right-.75,1.25,rear-.625,.5,.125,.25,p.pane);
    f.detail(right-.625,1.125,rear-.125,.125,.625,.125,p.copper);
    f.detail(right-.625,1.625,rear-.375,.125,.125,.25,p.copper);
  }
  if (n>=4) {
    f.detail(a+1,1.125,rear-.875,.875,.125,.5,p.oak);
    for (let i=0;i<3;i++) f.detail(a+1.125+i*.25,1.25,rear-.75,.25,.25,.25,i===1?p.flag:p.brass);
  }
  if (rear<8.5) return;
  const x=right-1.5,z=rear-3.5;
  if (l.tint%3===0) {
    seats(f,p,right-2,0,z+.75,2,p.tile);
    f.detail(x-.5,0,z-.625,1.875,.5,.875,p.oak);
    f.detail(x,.5,z-.5,.625,.125,.5,p.ledge);
    f.detail(x+1,.5,z-.375,.25,.375,.25,p.tile);
    f.detail(x+1,.875,z-.375,.125,.375,.125,p.copper);
    f.detail(x+1,1.25,z-.375,.25,.25,.25,p.flag);
    return;
  }
  for (const v of [z-.625,z+1]) {
    f.detail(x+.125,0,v,.875,.5,.5,p.copper);
    f.detail(x+.125,.5,v,.875,.125,.5,p.oak);
    f.detail(x+.125,.625,v+(v<z?0:.375),.875,.625,.125,p.oak);
  }
  f.detail(x+.375,0,z+.25,.375,.875,.5,p.metal);
  f.detail(x-.125,.875,z,1.375,.125,1,p.oak);
  for (const v of [z+.125,z+.625]) f.detail(x+.25,1,v,.625,.125,.25,p.ledge);
  f.detail(x+.875,1,z+.375,.25,.25,.25,p.flag);
}

function wardrobe(f:Frame,p:Palette,right:number,y:number,rear:number,paint:number) {
  const x=right-.625,z=4.25,w=Math.min(2,rear-2.875-z);
  if (w<1) return;
  f.detail(x,y,z,.75,2.25,w,p.oak);
  for (const a of [z,z+w/2]) {
    f.detail(x-.125,y+.125,a+.125,.125,2,w/2-.125,paint);
    f.detail(x-.25,y+.875,a+(a===z?w/2-.25:.125),.125,.375,.125,p.brass);
  }
  f.detail(x-.25,y+2.25,z,1,.125,w,p.oak);
  f.detail(x,y+2.375,z+.125,.5,.25,.75,p.copper);
  f.detail(x+.125,y+2.625,z+.375,.25,.125,.25,p.metal);
}


// Houses without a stair have room for a galley along the back left
// wall. The front desk or sofa ends at v=4, well before the worktop.
function cottage(f:Frame,p:Palette,l:Lot,right:number,rear:number,paint:number) {
  const w=Math.min(4.5,right-1.125),x=-right,v=rear-.75;
  f.detail(x,0,v,w,1,.75,p.oak);
  const bays=Math.floor(w/.75);
  for(let j=0;j<bays;j++) {
    const left=x+.0625+.75*j;
    f.detail(left,.125,v-.125,.625,.75,.125,j===0?p.metal:paint);
    f.detail(left+.125,.625,v-.25,.375,.125,.125,p.brass);
  }
  f.detail(x-.125,1,v-.125,w+.25,.125,1,p.ledge);
  for(const u of [x,x+.5]) {
    f.detail(u,1.125,v+.125,.375,.125,.375,p.metal);
    f.detail(u+.125,1.25,v+.25,.125,.125,.125,p.brass);
  }
  if(bays>=3) {
    f.detail(x+w-1,1.125,v,.875,.125,.625,p.metal);
    f.detail(x+w-.875,1.25,v+.125,.625,.125,.375,p.pane);
    f.detail(x+w-.625,1.125,v+.625,.125,.625,.125,p.copper);
    f.detail(x+w-.625,1.625,v+.375,.125,.125,.25,p.copper);
  }
  // Support a plate shelf on the back of the units, including at windows.
  for(const a of [x,x+w-.125])f.detail(a,1.125,v+.625,.125,1.25,.125,p.oak);
  f.detail(x,2.25,v+.25,w,.125,.625,p.oak);
  for(let i=0;i<bays;i++){
    const a=x+.125+.75*i;
    f.detail(a,2.375,v+.375,.375,.25,.375,i%2?p.copper:p.ledge);
    f.detail(a+.125,2.625,v+.5,.125,.125,.125,p.brass);
  }
  if(rear<9 || right<4.5)return;
  const a=x+1,b=rear-3.375;
  f.detail(a+.625,0,b+.5,.25,.75,.25,p.metal);
  f.detail(a,.75,b,1.5,.125,1.25,p.oak);
  for (const u of [a+.125,a+.875])f.detail(u,.875,b+.25,.5,.125,.625,p.ledge);
  f.detail(a+.625,.875,b+.375,.25,.375,.25,p.copper);
  f.detail(a+.625,1.25,b+.375,.25,.375,.25,p.flag);
  for(const u of [a-.625,a+1.625]){
    f.detail(u+.125,0,b+.375,.25,.5,.5,p.metal);
    f.detail(u,.5,b+.25,.5,.125,.75,paint);
    f.detail(u+(u<a?0:.375),.625,b+.25,.125,.625,.75,p.oak);
  }
}

function waitingArea(f:Frame,p:Palette,l:Lot,right:number,rear:number) {
  const t=fitOut(l);
  if(right<4.5 || rear<9.5)return;
  const fabric=f.c.pack(t.cloth),edge=f.c.pack(t.piping);
  const x=Math.max(2.25,right-3.25),z=rear-1.75,w=right-x;
  if(t.lobby%2===0) {
    seats(f,p,x,0,z,w,fabric);
    for(const a of [x+.25,x+w-.75]){
      f.detail(a,.75,z+.375,.5,.375,.25,edge);
      f.detail(a+.125,1.125,z+.5,.25,.125,.125,p.ledge);
    }
    const a=x+w*.5-.75;
    f.detail(a+.375,0,z-1,.75,.5,.375,p.oak);
    f.detail(a,.5,z-1.125,1.5,.125,.75,p.ledge);
    f.detail(a+.375,.625,z-1,.5,.125,.5,p.flag);
    f.detail(a+1,.625,z-.875,.25,.25,.25,p.copper);
  } else {
    readingDesk(f,p,right-1.625,0,z-.75,false);
    if(w>=3) {
      f.detail(x,0,z-.25,.75,1.875,.875,p.oak);
      for(let j=0;j<3;j++){
        f.detail(x+.125,.125+j*.625,z-.375,.5,.375,.125,fabric);
        f.detail(x+.25,.375+j*.625,z-.5,.25,.125,.125,p.brass);
      }
      f.detail(x+.25,1.875,z,.25,.375,.25,p.copper);
    }
  }
}

export function furnishings(f:Frame,p:Palette,l:Lot) {
  if (!f.fine) return;
  fascia(f,p,l);
  const style=fitOut(l);
  floorFinish(f,l,style);
  const tower=l.kind==='tower', w=l.facade*.5, d=l.depth;
  const hall=l.kind==='hall', shop=l.kind==='arcade', library=l.kind==='library';
  const stairStart=d-(tower?7:6);
  const height=hall?7:4;
  for (let k=0;k<l.floors;k++) {
    const inset=tower && k>=l.floors-2?1:0;
    const y=k*height, right=w-inset-1.25, rear=d-inset-1.25;
    const paint=[f.c.pack(style.cloth),p.copper,f.c.pack(style.piping),p.seam][(k+l.tint)%4];
    const leftEnd=l.floors>1?stairStart-1.25:rear;
    fittings(f,p,l,k,y,inset,stairStart);
    if (library || hall) {
      stacks(f,p,l,-w+1.25,y,leftEnd-2);
      stacks(f,p,l,w-1.875,y,d-4);
    }
    if (hall) {
      for (let z=3;z<rear-2;z+=2.25) for (const x of [2,1-right+2]) {
        seats(f,p,x,y,z,right-5,paint);
      }
      counter(f,p,1,y,rear-1.5,false);
    } else if (library) {
      for (let z=2;z+2<=rear;z+=3.25) {
        readingDesk(f,p,right-3.5,y,z,false);
        if (z+2<=leftEnd) readingDesk(f,p,2-w+1,y,z,false);
      }
    } else {
      const reception=k===0 && (l.kind==='inn'||shop||tower);
      if (shop && k===0) shopFloor(f,p,l,right,rear);
      else if (reception) {
        counter(f,p,right-2.125,y,3.375,false);
        if(l.kind==='inn') {
          innDesk(f,p,l,style,right,rear);
          waitingArea(f,p,l,right,rear);
        }
      }
      else if (tower||shop) readingDesk(f,p,right-1.625,y,2+inset,tower);
      else if (k===0 && l.floors>1) kitchen(f,p,l,right,rear);
      else {
        bed(f,p,right-1.625,y,rear-2.5,paint);
        if ((k+l.tint)%3!==1) wardrobe(f,p,right,y,rear,paint);
      }
      if (tower||shop) {
        if (rear>=7.5 && (!shop || k>0)) readingDesk(f,p,right-1.625,y,rear-2,true);
      } else if (!reception && rear>=6.5) {
        if ((k+l.tint)%2) seats(f,p,right-1.75,y,2.25,1.75,paint);
        else readingDesk(f,p,right-1.625,y,1.875,false);
      }
      if (leftEnd>=4+inset) {
        if (tower || l.tint%3===0) readingDesk(f,p,-right+.125,y,2+inset,tower);
        else seats(f,p,-right+.125,y,2.375,Math.min(3,right-1.25),paint);
      }
      if(l.kind==='house' && l.floors===1)cottage(f,p,l,right,rear,paint);
      parlour(f,p,l,style,k,right,rear);
      if (!shop && !tower && (!reception || rear>=8)) {
        wallPanel(f,p,l,style,k,right,rear);
      }
      if ((reception && !shop) || (k>0 && right>=5.75 && rear>=7)) plant(f,p,1.5,y,rear-1);
    }
    // Pendants over the central aisle attach to the slab. In compact
    // houses the left edge of the aisle adjoins the open stairwell.
    for (let z=2+inset;z<d-2-inset;z+=4) {
      const x=l.floors>1 && w<=5 && z>=stairStart-.5?.625:0;
      pendant(f,p,style,k,x,y+height-1,z);
    }
  }
}
