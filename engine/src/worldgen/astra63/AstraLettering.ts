import type { Frame } from './AstraKit.ts';

// Columns of seven raised construction cells, bottom bit at the top.
const letters:Record<string,number[]>={
  A:[126,9,9,9,126],B:[127,73,73,73,54],C:[62,65,65,65,34],D:[127,65,65,34,28],
  E:[127,73,73,73,65],F:[127,9,9,9,1],G:[62,65,73,73,122],H:[127,8,8,8,127],
  I:[65,65,127,65,65],J:[32,64,65,63,1],K:[127,8,20,34,65],L:[127,64,64,64,64],
  M:[127,2,12,2,127],N:[127,4,8,16,127],O:[62,65,65,65,62],P:[127,9,9,9,6],
  Q:[62,65,81,33,94],R:[127,9,25,41,70],S:[38,73,73,73,50],T:[1,1,127,1,1],
  U:[63,64,64,64,63],V:[31,32,64,32,31],W:[63,64,56,64,63],X:[99,20,8,20,99],
  Y:[7,8,112,8,7],Z:[97,81,73,69,67],
  '<':[8,28,42,8,8],'>':[8,8,42,28,8],
};

export const labelWidth=(text:string)=>(6*text.length-1)/8;
export function lettering(f:Frame,text:string,y:number,v:number,paint:number) {
  if (!f.fine) return;
  const x=Math.round(-labelWidth(text)*4)*.125;
  for (let i=0;i<text.length;i++) {
    const cols=letters[text[i].toUpperCase()];
    if (!cols) continue;
    for (let j=0;j<5;j++) for (let k=0;k<7;k++) {
      if (cols[j]&(1<<k)) f.detail(x+i*.75+j*.125,y+(6-k)*.125,v,.125,.125,.125,paint);
    }
  }
}

export const figures=[0x7b6f,0x2492,0x73e7,0x73cf,0x5bc9,0x79cf,0x79ef,0x7249,0x7bef,0x7bcf];
export function twoDigits(f:Frame,n:number,x:number,y:number,v:number,paint:number) {
  for (let k=0;k<2;k++) {
    const bits=figures[k===0?Math.floor(n/10)%10:n%10];
    for (let i=0;i<15;i++) if (bits&(1<<(14-i))) {
      f.detail(x+(i%3+k*4)*.125,y+(4-Math.floor(i/3))*.125,v,.125,.125,.125,paint);
    }
  }
}

/** Street number on blue like the local lamp plates. The brass half
 * counts towards the next junction, odds and evens on opposite sides. */
export function addressPlate(f:Frame,street:number,door:number,x:number,y:number,v:number) {
  const c=f.c,ink=c.pack(0x153449),border=c.pack(0xe5bb77),pale=c.pack(0xfff1d0);
  for (const a of [-.75,.625]) f.detail(x+a,y+.375,v,.125,.125,-v,ink);
  f.detail(x-1.125,y,v,2.25,.875,.125,border);
  f.detail(x-1.125,y,v-.125,1.125,.875,.125,ink);
  twoDigits(f,street,x-1,y+.125,v-.25,pale);
  twoDigits(f,door,x+.125,y+.125,v-.125,ink);
}

export function streetPlate(f:Frame,index:number) {
  const c=f.c;
  f.detail(-.625,2.125,-.25,1.25,.875,.25,c.pack(0x153449));
  twoDigits(f,index,-.5,2.25,-.375,c.pack(0xfff1d0));
}
