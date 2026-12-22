import type { AtomicCanvas } from '../atomic/AtomicCanvas.ts';
import type { Town } from './AstraPlan.ts';
import { brass, livery, tone } from './AstraKit.ts';

// Sample a continuous strip in polar coordinates. Integer periods close
// the design at the negative X axis as well as on the world seams.
const tau=2*Math.PI;
const Tessera={Ground:0, Gilt:1, Light:2, Dark:3, Glaze:4, Accent:5} as const;
type Tessera=typeof Tessera[keyof typeof Tessera];
const {Gilt,Light,Dark,Glaze,Accent}=Tessera;

// Coordinates run from -1 to 1 around each bay and across its width.
// Distinct silhouettes survive a common material palette and radius.
export function mosaicTile(art:Town['art'],s:number,h:number):Tessera {
  const q=s-Math.floor(s),u=2*q-1,x=Math.abs(u),v=Math.abs(h);
  if (v>.97) return v<1.13?Gilt:v<1.27?Dark:Tessera.Ground;
  if (v>.85) return Light;
  switch (art) {
    case 'stag': {
      // Branching antlers with pale tips and a small lozenge between them.
      if (x+.5*Math.abs(h-.32)<.18) return Accent;
      const beam=.48+.46*h;
      if (Math.abs(x-beam)<.092 && h>-.61 && h<.72) return Light;
      if (Math.abs(h+.57)<.102 && x<.24) return Gilt;
      if (h>-.32 && h<.37 && Math.abs(x-.29+.15*h)<.078) return Gilt;
      if (h>.07 && h<.63 && Math.abs(x-.56+.06*h)<.076) return Light;
      return h<-.62?Glaze:Dark;
    }
    case 'orbits': {
      const a=u*u+5*(h-u*.53)**2,b=u*u+5*(h+u*.53)**2;
      if (x*x+v*v<.043) return Accent;
      if (Math.abs(a-.72)<.28) return u*h>0?Gilt:Light;
      if (Math.abs(b-.72)<.28) return u*h>0?Light:Gilt;
      return a<.8||b<.8?Glaze:Dark;
    }
    case 'crane': {
      // Riveted diagonal webs of a lattice girder.
      if ((x-.06)**2+(.62+h)**2<.026 || (1-x)**2+(h-.62)**2<.032) return Accent;
      if (Math.abs(v-.61)<.09) return Light;
      if (v<.6 && Math.abs(h-1.22*x+.61)<.19) return Gilt;
      return h>1.22*x-.61?Dark:Glaze;
    }
    case 'comet': {
      const r=(u-.47)**2+(h-.31)**2;
      if (r<.06) return Light;
      if (r<.145) return Gilt;
      const trail=h-.045-.57*u;
      if (u<.39 && u>-.97 && Math.abs(trail)<.09) return Light;
      if (u<.21 && u>-.74 && Math.abs(trail+.28)<.1) return Accent;
      return trail<-.47?Glaze:Dark;
    }
    case 'calla': {
      // Fan of three petals on a narrow stem.
      if (x*x+(h+.12)**2<.045) return Gilt;
      if (h<-.12 && x<.08) return Light;
      if ((x-.43)**2/.07+(h-.9*x+.34)**2/.16<1) return Glaze;
      return x*3.2+Math.abs(h-.31)*1.8<.83?Light:Dark;
    }
    case 'rotor': {
      const r=Math.hypot(u,h);
      if (r<.21) return Gilt;
      if (r>.8) return Dark;
      const blade=Math.sin(3*(Math.atan2(h,u)-r));
      return blade>.38?Light:blade>-.12?Glaze:Dark;
    }
    case 'violin': {
      // Paired notes on a sloping beam.
      if ((x-.41)**2+(h+.41-u*.16)**2<.063) return Light;
      if (Math.abs(Math.abs(u-.14)-.41)<.066 && h>-.4+.16*u && h<.56+.16*u) return Light;
      if (u>-.33 && u<.62 && Math.abs(h-.16*u-.48)<.121) return Gilt;
      return v<.067||Math.abs(v-.37)<.052?Glaze:Dark;
    }
    case 'arches': {
      // Three concentric courses meet a central keystone.
      const r=Math.hypot(x,Math.max(0,h+.13));
      if (h>.36 && x<.14+.11*h) return Gilt;
      if (h<-.56 && x>.39) return Light;
      return r<.47?Dark:r<.65?Glaze:r<.79?Light:Dark;
    }
    case 'wings': {
      const bend=h-.79*x;
      if (x<.092 && v<.53) return Gilt;
      if (Math.abs(bend+.27)<.137 && x<.93) return Light;
      if (Math.abs(bend+.65)<.139 && x<.73) return Glaze;
      return Math.abs(bend-.115)<.089 && x<.72?Gilt:Dark;
    }
    case 'prism': {
      const side=x*1.84+h-.65;
      if (Math.abs(side)<.153 && h>-.61 || Math.abs(h+.53)<.09 && x<.7) return Light;
      if (side<0 && h>-.52) return Glaze;
      if (u<0) return v<.09?Light:Dark;
      return Math.abs(h-.65*u+.25)<.12?Accent:Math.abs(h+.55*u-.27)<.109?Gilt:Dark;
    }
    case 'ram': {
      // A curled horn with a gold core. Split the angle at the outer tip.
      const a=(Math.atan2(h,u)+tau)%tau,r=Math.hypot(u,h);
      const spiral=(r-.1)*2-a/tau;
      if (r<.196) return Accent;
      if (Math.abs(spiral)<.216 && r<.73) return Gilt;
      if (Math.abs(spiral-1)<.20 && r<.81) return Light;
      return r<.71?Glaze:Dark;
    }
    case 'spire': {
      const crown=h+x*2.3;
      if (x<.08 && v<.75) return Gilt;
      if (Math.abs(crown-.65)<.21 && h>-.43) return Light;
      if (h<-.43 && h>-.64 && x<.65) return Accent;
      return crown<.46?Glaze:Dark;
    }
    case 'pine': {
      if (x<.096 && h<-.42) return Gilt;
      for (let j=0;j<3;j++) {
        const branch=h+j*.37;
        if (branch>.23 && x<(1+.35*j)*(.77-branch)*.67) {
          return branch<.385?Light:Glaze;
        }
      }
      return Dark;
    }
    case 'lyre': {
      const rim=h+.65-2.35*x*x;
      if ((x-.71)**2+(h-.54)**2<.03) return Accent;
      if (Math.abs(rim)/Math.hypot(1,4.7*x)<.084 && x<.76 && h<.59) return Gilt;
      if (h>.38 && h<.59 && x<.68) return Light;
      if (h<.5 && rim>.02 && (x<.052 || Math.abs(x-.24)<.052)) return Light;
      return rim>0 && h<.55?Glaze:Dark;
    }
    case 'lenses': {
      const edge=.36-.58*v*v;
      if (edge>0 && x<edge) return x>edge-.11?Light:Glaze;
      if (x>.74 && v<.14) return Accent;
      return Math.abs((.82-x)*.71-v)<.083?Gilt:Dark;
    }
    case 'wheat': {
      if (x<.067) return h>.49?Light:Gilt;
      if (x>.64) return Dark;
      const row=h-.56*x+.65;
      if (row<-.16 || row>1) return Dark;
      const kernel=(x-.32)**2/.072+(row-.42*Math.round(row/.42))**2/.026;
      return kernel<1?(u>0?Light:Glaze):Dark;
    }
    case 'heron': {
      // A feather, with a slanted shaft and alternating barbs.
      const d=h-.61*u;
      if (Math.abs(d)<.085 && x<.92) return Gilt;
      if (u*u+.99*d*d*3.25<.79) {
        const cut=(u-.51*Math.abs(d))*2.4;
        return Math.abs(cut-Math.round(cut))<.125?Dark:d>0?Light:Glaze;
      }
      return Dark;
    }
    case 'wave': {
      const r=(u+.13)**2+(h-.015)**2;
      const crest=h+.38+.26*Math.cos(tau*q+.42);
      if ((u-.61)**2+(h-.42)**2<.035) return Gilt;
      if (r<.48 && (u<-.1 || h>.17)) return r<.12?Dark:r>.26?Light:Glaze;
      return crest<0?Glaze:crest<.163?Light:Dark;
    }
    case 'sparks': {
      const r=x*x+v*v;
      if (r<.063) return Light;
      const ray=Math.min(x,v,Math.abs(x-v)*.77);
      if (r<.68 && ray<.157-.146*r) return Gilt;
      if ((x-.75)**2+(v-.31)**2<.018) return Accent;
      return r<.3?Glaze:Dark;
    }
    case 'harvest': {
      // Pointed leaves in pairs with a central vein and a red berry.
      const leaf=(1-x*x)*.72;
      if (x*x+h*h<.057) return Accent;
      if (v<.066) return Gilt;
      if (v<leaf) return v>leaf-.16?Light:Glaze;
      return Dark;
    }
    case 'gears': {
      const tooth=x<.48?.43:-.27;
      if (Math.abs(h-tooth)<.125 || Math.abs(x-.48)<.077 && h<.5 && h>-.36) return Gilt;
      if (x*x+(h+.23)**2<.07) return Light;
      return h<tooth?Glaze:Dark;
    }
    case 'pages': {
      // A continuous Greek key with a return in each bay.
      const line=(h>.5 && u<.63 || h<-.5 && u>-.62 ||
        u<-.8 || u>.42 && u<.63 && h>-.12 ||
        u>-.62 && u<-.42 && h<.12 || v<.12 && x<.57);
      return line?Light:Math.floor(s)%2?Dark:Glaze;
    }
    case 'seed': {
      const d=x+v*1.12;
      if (d<.26 || d>1.74) return Accent;
      return Math.abs(d-1)<.14?Gilt:Math.abs(d-1)<.36?Light:
        d<1?Glaze:Dark;
    }
    case 'sail': {
      const wave=.42*Math.cos(tau*q);
      if (Math.abs(h-wave)<.14) return Light;
      if (Math.abs(h-wave+.35)<.09) return Gilt;
      return h<wave?Glaze:Dark;
    }
    case 'globe': {
      const span=Math.floor(s)%4===0?.9:.46;
      if (x+.5*v<span) return u>0?Gilt:Light;
      return Dark;
    }
    case 'beacon': {
      // Polished rails and cross ties.
      if (Math.abs(v-.425)<.096) return Gilt;
      if (Math.abs(x-.5)<.11 && v<.71) return Light;
      return Dark;
    }
    case 'kite': {
      // A divided circle with a longer witness mark every fourth sector.
      const major=Math.floor(s)%4===0;
      if (x<.08 && h>(major?-.82:-.23)) return major?Gilt:Light;
      if (Math.abs(x-.48)<.085 && h>.32) return Light;
      if (x*x+(h+.54)**2<.05) return Accent;
      return Dark;
    }
  }
}

/** The pool lips, rock aprons and portal shoes need different clear circles.
 * Reserve both edges of the 2.54 m band inside the pedestrian promenade. */
export function mosaicRadius(t:Town,edge=Math.min(t.courtX,t.courtZ)-6) {
  switch (t.art) {
    case 'ram': case 'stag': return 10.75;
    case 'arches': return 10.625;
    case 'pages': case 'wave': return 9.375;
    case 'heron': return 13.25;
    case 'beacon': return 12.125;
    default: return edge*.77;
  }
}

export function mosaicPeriods(t:Town,radius:number) {
  return t.art==='globe'?32:4*(Math.round(radius*.44)+t.id%3);
}

export function inlay(c:AtomicCanvas,t:Town,u:number,v:number,x:number,z:number,y:number,
  edge:number,base:number) {
  const radius=mosaicRadius(t,edge),skin=livery[t.scheme];
  const colors=[c.pack(base),c.pack(brass,'metal',42),c.pack(skin.trim),c.pack(tone(skin.tile,-33)),
    c.pack(skin.patina),c.pack(skin.flag)];
  const periods=mosaicPeriods(t,radius);
  const mx=8*(x-c.ox),mz=8*(z-c.oz);
  let split=false;
  for (let i=0;i<8;i++) for (let j=0;j<8;j++) {
    const a=u-.4375+i*.125,b=v-.4375+j*.125;
    const r=Math.sqrt(a*a+b*b),offset=r-radius;
    let id:Tessera=Tessera.Ground;
    if (Math.abs(offset)<1.27) {
      id=mosaicTile(t.art,(Math.atan2(b,a)/tau+1)*periods+.5,offset);
    } else if (r<edge-.625) {
      const d=Math.min(Math.abs(a),Math.abs(b));
      const cross=Math.abs(Math.abs(a)-Math.abs(b))*.7071;
      const line=Math.min(d,cross);
      if (line<.1) id=Gilt;
      else if (line<.25) id=Light;
      else if (line<.40 && (t.use==='station'||t.use==='works')) id=Dark;
    }
    if (id===Tessera.Ground) continue;
    // Split only touched stones. Set the inlay into the last course so no
    // raised ornament changes the walk height or occludes a plinth step.
    if (!split) {
      c.clear(x,y-1,z);
      c.microBox(x,y-1,z,x+1,y,z+1,colors[0]);
      split=true;
    }
    c.microRaw(mx+i,y*8-1,mz+j,colors[id]);
  }
}
