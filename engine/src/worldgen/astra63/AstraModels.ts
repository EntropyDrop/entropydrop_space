import { Foundry, metal, enamel, tau, type Vec, type Knot } from './AstraFoundry.ts';
import { artTurn, type Art } from './AstraSites.ts';

const gold=metal(0xe8ac4e,61), ochre=metal(0xb97532,36), silver=metal(0xe5e5d9,52);
const steel=metal(0x899799,49), iron=metal(0x484d52,33), teal=metal(0x40817e,36);
const bronze=metal(0x986238,23), dark=metal(0x614439,33), copper=metal(0xc68355,50);
const red=enamel(0xb92e1d), blue=enamel(0x205777), white=enamel(0xffefcd);
const {sin,cos,PI,sqrt}=Math;

function disc(g:Foundry,y:number,r:number,h:number,val:number) {
  g.loft([[0,y,0,r,r],[0,y+h,0,r,r]],val);
}
function pedestal(g:Foundry,y:number,wide=2) {
  g.loft([[0,0,0,wide*1.65,wide*1.65],[0,y*.18,0,wide*1.42,wide*1.42],
    [0,y*.47,0,wide*.7,wide*.7],[0,y*.87,0,wide*.65,wide*.65],[0,y,0,wide,wide]],steel);
  disc(g,0,wide*1.78,.32,iron);disc(g,y-.25,wide*1.08,.34,gold);
}

// A brass celestial globe on an inclined axle. The equator, hour circle,
// graduated meridian and the two satellites occupy different planes.
function armillary(g:Foundry) {
  pedestal(g,4.4,2.55);
  const p:Vec=[0,13.5,0];
  g.ball(p,4.86,teal);
  for (let i=0;i<12;i++) {
    const a=i*PI/12;
    g.bow(p,[4.9*cos(a),0,4.9*sin(a)],[0,4.9,0],.054,steel);
  }
  for (let j=-4;j<=4;j++) {
    const r=sqrt(24-j*j);
    g.bow([0,13.5+j,0],[r,0,0],[0,0,r],j===0?.15:.055,j===0?gold:silver);
  }
  for (const k of [-1,1]) {
    g.curve([[0,2.85,0,1.27],[3*k,4,0,.95],[6.5*k,6.5,0,.56],[8.65*k,13.5,0,.31]],steel,7);
    g.ball([8.65*k,13.5,0],.65,gold);
  }
  g.bow(p,[8.65,0,0],[0,8.65,0],.28,gold);
  g.bow(p,[7.85,0,0],[0,7.85,0],.13,bronze);
  g.rod([-3.6,4.25,0],[3.6,22.75,0],.24,silver);
  g.ball([3.6,22.75,0],.66,gold);
  for (let i=0;i<72;i++) {
    const a=tau*i/72,r=i%6===0?7.3:8.22;
    g.rod([r*cos(a),13.5+r*sin(a),0],[8.75*cos(a),13.5+8.75*sin(a),0],i%6===0?.13:.065,gold);
  }
  for (const s of [-1,1]) {
    g.rod([s*7.95,13.5-3.1*s,0],[9.75*s,13.5-3.78*s,0],.19,bronze);
  }
  g.bow(p,[9.75,-3.78,0],[0,0,10.3],.25,silver);
  g.bow(p,[9.39,-3.62,0],[0,0,9.9],.07,gold);
  g.bow(p,[4.1,6,2.7],[-4.8,1,5.5],.17,copper);
  g.ball([9.75,-3.78+13.5,0],1.08,copper);
  g.ball([-9.75,17.28,0],.85,silver);
  g.ball([-4.8,14.5,5.5],.78,gold);
  for (let i=0;i<4;i++) {
    const a=PI*.25+i*PI*.5;
    g.curve([[2*cos(a),2,2*sin(a),.48],[4*cos(a),5,4*sin(a),.35],[6.5*cos(a),8,6.5*sin(a),.16],[4*cos(a),11,4*sin(a),.06]],gold,6);
  }
}

function atom(g:Foundry) {
  pedestal(g,4.5);
  for (let i=0;i<3;i++) {
    const a=tau*i/3+.35,x=cos(a),z=sin(a),p:Vec=[0,13,0];
    const u:Vec=[9.6*x,4.3,9.6*z],v:Vec=[-3.65*x-4.35*z,7.56,-3.65*z+4.35*x];
    g.bow(p,u,v,.26,i===0?gold:silver);
    g.bow(p,[9.21*x,4.13,9.21*z],[v[0]*.96,v[1]*.96,v[2]*.96],.075,steel);
    g.curve([[0,2,0,.87],[x*3,3,z*3,.6],[x*4,5,z*4,.51],[x*3,9,z*3,.39],[0,13,0,.28]],teal,5);
    g.ball([u[0],13+u[1],u[2]],1.13,copper);
    g.ball([-v[0],13-v[1],-v[2]],.96,gold);
    for (const t of [-1,1]) g.ball([1.48*x,13+t*1.15,1.48*z],1.65,t===1?gold:steel);
  }
  g.ball([0,14,0],1.7,silver);
}

function airship(g:Foundry) {
  pedestal(g,2.5);
  // Tapered lattice mooring tower and a suspended observation car.
  for (const a of [-1,1]) for (const b of [-1,1]) {
    g.rod([2.4*a,.5,2.4*b],[.78*a,10,.78*b],.36,steel,.23);
    g.rod([.78*a,10,.78*b],[4.6*a,14,2.1*b],.115,gold);
    g.rod([2.4*a,.5,2.4*b],[8*a,16,1.25*b],.072,iron);
    for (let i=0;i<4;i++) {
      const s=2.4-i*.41,y=.5+i*2.375;
      g.rod([s*a,y,s*b],[-(s-.41)*a,y+2.375,(s-.41)*b],.11,bronze);
      g.rod([s*a,y,s*b],[(s-.41)*a,y+2.375,-(s-.41)*b],.11,steel);
    }
  }
  disc(g,9.7,1.75,.56,red);
  g.egg([.5,17,0],[10.36,4.3,4.3],silver);
  for (let i=-4;i<=4;i++) {
    const x=i*2.23,r=4.31*sqrt(1-(x/10.36)**2);
    g.bow([x+.5,17,0],[0,r,0],[0,0,r],Math.abs(i)===3?.265:.083,Math.abs(i)===3?red:steel);
  }
  for (let i=0;i<12;i++) {
    const a=i*tau/12;
    g.bow([.5,17,0],[10.37,0,0],[0,4.3*sin(a),4.3*cos(a)],i%6===0?.17:.06,i%6===0?red:steel,0,PI);
  }
  for (const s of [-1,1]) {
    g.sheet((u,v)=>[-9.8+4*u-1.45*v,17+s*(1.3+v*(4.6-2.7*u)),0],7,7,red);
    g.sheet((u,v)=>[-9.8+4*u-1.45*v,17,s*(1.3+v*(4.5-2*u))],7,7,steel);
    g.rod([-11.25,17+s*5.9,0],[-7.25,17+s*3.2,0],.15,gold);
    g.rod([3.25,14,s*1.5],[2.5,11.875,s],.15,iron);
    g.egg([1,13.5,s*3],[2.1,.76,.76],teal);
    g.rod([-1.35,12.25,s*3],[-1.35,14.75,s*3],.14,iron);
  }
  g.egg([.75,11.86,0],[3.24,1.15,1.18],steel);
  for (let i=-2;i<=3;i++) g.egg([i+.42,12.125,0],[.37,.41,1.2],blue);
  g.ball([10.79,17,0],.36,red);
}

function meteor(g:Foundry) {
  pedestal(g,3);
  for (let i=0;i<8;i++) {
    const a=i*tau/8,x=cos(a),z=sin(a);
    g.curve([[x*2,0,z*2,.16],[-4+2*x,4,2*z,.39],[-6+3*x,8,z*4,.62],
      [-3+2*x,12,z*3,.49],[4+2*x,17,z*2,.27]],i%2===0?silver:teal,9);
  }
  g.ball([4,17,0],3.5,copper);
  g.bow([4,17,0],[5.3,1.8,0],[-.45,1.32,5.4],.21,gold);
  for (let i=0;i<9;i++) {
    const a=tau*i/9,k=i%3===0?6.75:4.7;
    g.rod([4,17,0],[4+k*cos(a),17+k*sin(a),0],.83,gold,.07);
  }
  for (const [x,y,z,r] of [[-9,12,0,.89],[-6.5,16,2,.58],[-4,20,0,.76]]) {
    g.rod([-9,8,0],[x,y,z],.135,steel);g.ball([x,y,z],r,gold);
  }
}

function gear(g:Foundry,x:number,y:number,z:number,r:number,teeth:number,val:number,phase=0) {
  const p:Vec=[x,y,z];
  g.bow(p,[r,0,0],[0,r,0],.59,val);
  g.bow([x,y,z+.46],[r-.46,0,0],[0,r-.46,0],.155,gold);
  g.bow(p,[r-1,0,0],[0,r-1,0],.28,bronze);
  g.egg(p,[r*.27,r*.27,1.12],iron);
  g.egg([x,y,z+1],[r*.175,r*.175,.4],gold);
  for (let i=0;i<teeth;i++) {
    const a=tau*i/teeth+phase,dx=cos(a),dy=sin(a);
    g.rod([x+dx*r,y+dy*r,z],[x+dx*(r+1),y+dy*(r+1),z],.45,val);
    if (i%3===0) g.rod(p,[x+dx*r,y+dy*r,z],.49,val,.35);
  }
}
function escapement(g:Foundry) {
  pedestal(g,3);
  g.rod([0,1,0],[-3.75,9,-1],1.68,steel,.91);
  g.rod([0,1,0],[5.65,16,-1],1.26,teal,.8);
  g.rod([-3.75,9,-1],[5.65,16,-1],.57,iron);
  gear(g,-3.75,9,0,5.74,24,bronze);
  gear(g,5.65,16,0,4.18,18,steel,.12);
  gear(g,4,5,1,2.82,12,teal);
  g.rod([-3.75,9,-1],[-8.46,11.6,-1],.27,steel);
  g.bow([0,12,-1],[8.5,0,0],[0,10,0],.28,gold,.85,3.42);
  for (let i=0;i<8;i++) {
    const a=.85+i*.27;
    g.rod([8*cos(a),12+9.5*sin(a),-1],[9.3*cos(a),12+10.8*sin(a),-1],.14,bronze);
  }
}

function derrick(g:Foundry) {
  for (const a of [-1,1]) for (const b of [-1,1]) {
    g.rod([-2+2.6*a,0,2.6*b],[-2+.95*a,17,.95*b],.38,steel,.26);
    for (let i=0;i<5;i++) {
      const y=i*3.4,k=2.6-i*.33,n=k-.33;
      g.rod([-2+k*a,y,k*b],[-2-n*a,y+3.4,n*b],.145,bronze);
      g.rod([-2+k*a,y,k*b],[-2+n*a,y+3.4,-n*b],.145,bronze);
    }
    g.rod([-2+.95*a,17,.95*b],[-2,23.5,0],.21,copper);
  }
  g.egg([-2,16,0],[2.5,1.57,1.85],red);
  g.egg([-2,16.25,0],[2.62,.62,1.99],blue);
  for (const a of [-1,1]) {
    g.rod([-10,17,a],[11,17,a],.26,gold);
    g.rod([-2,23.5,0],[10.9,17,a],.115,iron);
    g.rod([-2,23.5,0],[-9.8,17,a],.115,iron);
    for (let i=-10;i<11;i+=2) {
      g.rod([i,17,a],[i+1,18.68,0],.14,steel);
      g.rod([i+1,18.68,0],[Math.min(i+2,11),17,a],.14,steel);
    }
    g.rod([8.5,17,a],[8.5,9.75,a*.5],.13,iron);
  }
  g.rod([-9,18.68,0],[11,18.68,0],.23,gold);
  g.egg([-8.5,15.9,0],[2.31,1.13,1.75],teal);
  g.rod([8.5,10,0],[8.5,7.7,0],.47,bronze,.21);
  g.bow([7.3,7.7,0],[1.2,0,0],[0,1.3,0],.25,steel,-PI,0);
  g.ball([7.2,5.42,0],1.63,copper);
}

function turbine(g:Foundry) {
  pedestal(g,3,2.85);
  g.loft([[0,2,-.125,1.75,1.77],[0,9,-1,.7,.76],[0,13,-1,.65,.69]],silver);
  g.rod([0,13,-3.5],[0,13,2.4],.94,steel,1.29);
  g.egg([0,13,2.4],[1.74,1.74,1.75],copper);
  for (let i=0;i<6;i++) {
    const a=tau*i/6+.12;
    const blade=(t:number,v:number):Vec=>{
      const r=1+t*9.66,w=(v-.5)*(.32+3.81*sin(PI*t)**.66),b=a+.65*t*t;
      return [r*cos(b)-w*sin(b),13+r*sin(b)+w*cos(b),1+(v-.5)*(1.86-t)];
    };
    g.sheet(blade,18,5,i%2===0?silver:teal);
    const edge:Knot[]=[];
    for (let j=0;j<=12;j++) edge.push([...blade(j/12,0),.15]);
    g.curve(edge,gold,2);
  }
  g.bow([0,13,-.25],[10.52,0,0],[0,10.52,0],.19,steel);
}

function lighthouse(g:Foundry) {
  g.loft([[0,0,0,4.8,4.8],[0,2,0,3.86,3.86],[0,14,0,2.25,2.25],[0,15,0,3.8,3.8]],silver);
  for (let i=0;i<3;i++) disc(g,3+4*i,3.82-i*.53,1.6,red);
  disc(g,15,4,.44,iron);disc(g,15.44,3.68,.3,gold);
  g.egg([0,17.8,0],[1.93,2.57,1.93],gold);
  for (let i=0;i<16;i++) {
    const a=i*tau/16;
    g.rod([3.65*cos(a),15.6,3.65*sin(a)],[3.65*cos(a),16.77,3.65*sin(a)],.1,steel);
    if (i%2===0) g.rod([2.39*cos(a),15.5,2.39*sin(a)],[2.39*cos(a),20,2.39*sin(a)],.16,iron);
  }
  for (const r of [16.33,16.78]) g.bow([0,r,0],[3.65,0,0],[0,0,3.65],.11,steel);
  for (let i=0;i<5;i++) disc(g,16.5+.59*i,2.05,.125,white);
  g.loft([[0,19.88,0,3.12,3.12],[0,20.5,0,2.75,2.75],[0,22.45,0,.35,.35]],teal);
  g.rod([0,22,0],[0,24,0],.16,gold);g.ball([0,23.82,0],.37,gold);
  for (const a of [-1,1]) {
    g.curve([[3*a,0,0,.56],[8*a,5,0,.27],[7*a,12,0,.14],[2*a,15,0,.07]],teal,9);
    g.egg([6*a,8,0],[1.52,.35,.41],gold);
    g.rod([4.5*a,8,0],[7.98*a,8,0],.13,steel);
  }
}

function arches(g:Foundry) {
  for (let i=0;i<3;i++) {
    const r=9-i*1.62,h=12-i*1.56,z=(1-i)*2.5;
    const tint=i===0?silver:i===1?gold:teal;
    g.bow([0,h,z],[r,0,0],[0,r,0],.9,tint,0,PI);
    for (const a of [-1,1]) {
      g.rod([r*a,0,z],[r*a,h,z],1.02,tint,.88);
      for (let j=0;j<=3;j++) g.egg([r*a,1+j*2.125,z],[1.31,.25,1.32],iron);
      if (i>0) g.rod([r*a,1,z],[(r+1.62)*a,1,z+2.5],.65,steel);
    }
  }
  g.rod([0,22.3,2.5],[0,11,2.5],.19,bronze);
  g.egg([0,11,2.5],[3.5,3.5,1.33],copper);
  g.bow([0,11,2.5],[4.75,0,0],[0,4.75,0],.22,gold);
  for (let i=0;i<16;i++) {
    const a=i*PI/8;
    g.rod([2*cos(a),11+2*sin(a),3.65],[3.8*cos(a),11+3.8*sin(a),2.81],.13,gold);
  }
  g.ball([0,22.5,2.5],1.37,gold);
}

function lenses(g:Foundry) {
  pedestal(g,3,2.2);
  for (let i=0;i<3;i++) {
    const x=(i-1)*5,y=i===1?16.7:10.9,r=i===1?6.25:4.85;
    const axis:Vec=[r*.87,0,(i-1)*r*.49];
    g.curve([[0,1,0,.92],[x*.75,3,0,.66],[x,y-r,0,.4]],steel);
    for (const z of [-.5,.5]) g.bow([x,y,z],axis,[0,r,0],.32,z<0?bronze:gold);
    g.bow([x,y,0],[axis[0]*.89,0,axis[2]*.89],[0,r*.89,0],.21,teal);
    g.rod([x,y-r,0],[x,y+r,0],.087,steel);
    g.rod([x-axis[0],y,-axis[2]],[x+axis[0],y,axis[2]],.087,steel);
    g.egg([x,y,0],[r*.32,r*.32,.89],i===1?copper:teal);
  }
}

function needle(g:Foundry) {
  pedestal(g,3,2.8);
  g.loft([[0,1,0,1.45,1.45],[0,13,0,.61,.61],[0,22,0,.18,.18]],silver);
  for (let i=0;i<4;i++) {
    const a=i*tau/4+.52,x=cos(a),z=sin(a);
    g.curve([[3.12*x,0,3.12*z,.65],[1.33*x,7,1.33*z,.49],[2.5*x,12,2.5*z,.29],[5*x,13.77,5*z,.18]],teal,7);
    g.rod([5*x,14,5*z],[0,19,0],.095,steel);
  }
  g.loft([[0,12,0,1.25,1.25],[0,13.5,0,5.07,5.07],[0,14,0,5.54,5.54]],steel);
  disc(g,14,5.56,.36,gold); disc(g,14.36,4.38,1.57,blue);
  for (let i=0;i<24;i++) {
    const a=tau*i/24;
    g.rod([4.39*cos(a),14,4.39*sin(a)],[4.39*cos(a),16,4.39*sin(a)],.11,silver);
  }
  disc(g,15.9,5.39,.5,silver);
  for (let i=0;i<4;i++) disc(g,18+i*.75,1.97-i*.33,.16,gold);
  g.rod([0,21,0],[0,24,0],.14,copper);
  g.ball([0,23.67,0],.42,red);
}

function vertical(g:Foundry,kind:'prism'|'sparks') {
  pedestal(g,3);
  const spark=kind==='sparks';
  const count=spark?11:5;
  for (let i=0;i<count;i++) {
    const a=i*tau/count,x=cos(a),z=sin(a);
    const h=(spark?12:13)+((i*13)%7),r=spark?7+i%4:6;
    const mat=[teal,bronze,silver,gold,steel][i%5];
    if (spark) {
      g.curve([[x,1,z,.77],[x*3,5,z*3,.45],[x*r,9+i%5,z*r,.225],
        [x*(r-2),h+1,z*(r-2),.16]],mat,4);
      g.egg([x*(r-2),h+1,z*(r-2)],[.62,1.05,.62],i%2?gold:copper);
    } else {
      const b=1.71;
      g.loft([[x,1,z,b,b],[r*x*.74,h*.61,r*z*.74,b,b],
        [x*r,h,r*z,.075,.075]],mat,true);
      g.rod([x,1,z],[x*r,h,r*z],.16,silver,.07);
    }
  }
  if (spark) g.curve([[0,2,0,1.5],[-2,11,2,.85],[2,10,1,.7],[-1,16,1,.87],[.5,22,0,.1]],gold,1);
  else {
    g.loft([[0,1,0,2.2,2.2],[0,15,0,1.3,1.3],[0,23.75,0,.03,.03]],silver,true);
    for (let i=0;i<3;i++) g.bow([0,10+i*2,0],[6-i,.85,0],[0,0,6-i],.145,teal);
  }
  g.ball([0,22.2,0],1.19,gold);
}

function deer(g:Foundry,ram:boolean) {
  const coat=ram?metal(0x96a1a1,22):metal(0x935c31,17), breast=ram?metal(0xcfcbb4,31):copper;
  const horn=ram?bronze:gold;
  g.egg([-.4,9.3,0],[6.35,ram?3.37:2.72,2.05],coat);
  g.egg([-4.35,9.55,0],[2.78,2.95,2.32],coat);
  g.egg([3.35,9.71,0],[2.57,3.01,2.18],coat);
  g.curve([[-5,10,0,.55],[-7,11.4,.2,.8],[-7.7,12,.3,.15]],breast);
  for (const s of [-1,1]) {
    const rear=s===1?-5.4:-3.7,front=s===1?4:5.6;
    g.curve([[-4.11,10,s*1.1,1.37],[-3.42,7.46,s*1.48,1.09],[rear-.52,4.22,s*1.56,.65],
      [rear,1.65,s*1.49,.36],[rear-.32,.93,s*1.45,.42],[rear+.14,.33,s*1.45,.38]],coat);
    g.curve([[3.43,10,s*1.25,1.05],[3.52,6.88,s*1.38,.83],[front-.37,4.45,s*1.34,.54],
      [front-.62,1.46,s*1.43,.33],[front-.43,.8,s*1.44,.41],[front,.33,s*1.46,.36]],coat);
    for (const x of [rear,front]) g.egg([x+.14,.31,s*1.46],[.79,.44,.51],dark);
    g.curve([[3.87,8,s*1.51,.36],[4.92,11.25,s*1.26,.58],[5.6,13.5,s*1.06,.19]],breast);
  }
  g.curve([[3.25,10,0,2.15],[4.74,12.4,0,1.87],[5.38,14.46,.16,1.3],[5.41,15.27,.4,1.2]],coat);
  g.curve([[5.41,10,0,.33],[6.22,12.4,.1,.57],[6.33,14,.36,.41],[6.12,15,.4,.22]],breast);
  g.egg([5.77,15.74,.59],[1.78,1.86,1.41],coat);
  g.rod([6.21,15.76,.71],[8.07,15.16,1.26],1.25,breast,.74);
  g.egg([8.34,15.26,1.3],[.54,.54,.7],iron);
  g.rod([6.45,14.65,.6],[8.08,14.63,1.31],.41,coat,.27);
  for (const s of [-1,1]) {
    const z=.55+1.16*s;
    g.rod([5.38,16.44,z],[4.12,17.76,z+1.58*s],.65,coat,.15);
    g.rod([5.21,16.76,z+.2*s],[4.28,17.75,z+1.44*s],.29,breast,.075);
    g.ball([6.52,16.11,z],.32,iron);
    g.ball([6.61,16.22,z+.23*s],.115,silver);
    g.rod([6,16.51,z],[6.78,16.5,z+.06*s],.15,copper,.12);
    if (ram) {
      const spiral:Knot[]=[];
      for (let i=0;i<=48;i++) {
        const t=i/48,a=tau*1.22*t+.33,r=3.64-2.35*t;
        const p:Knot=[2.66+r*cos(a),16.33+r*sin(a),z+s*(1.7*t+.21),1.01-.79*t];
        spiral.push(p);
        if (i%3===0) g.ball([p[0],p[1],p[2]],p[3]+.105,gold);
      }
      g.curve(spiral,horn,1);
    } else {
      const a=(k:number)=>z+k*s;
      g.curve([[5.75,16.8,z,.46],[5.09,18.67,a(.9),.41],[3.69,19.51,a(2.09),.33],
        [1.23,20.25,a(3.37),.27],[-1.16,21.72,a(3.75),.21],[-2.4,23.99,a(3),.07]],horn);
      g.curve([[5.09,18.67,a(.88),.31],[6.64,19.47,a(1.04),.19],[7.26,21.16,a(.91),.06]],horn);
      g.curve([[3.69,19.51,a(2.09),.29],[4.07,21.7,a(2.72),.15],[4.57,22.86,a(2.51),.06]],horn);
      g.curve([[1.23,20.25,a(3.37),.23],[.86,21.71,a(3.84),.19],[1.6,23.82,a(4.18),.055]],horn);
      g.rod([-1.16,21.72,a(3.75)],[-3.95,22.51,a(4.27)],.21,horn,.04);
    }
  }
}

function wader(g:Foundry) {
  g.egg([-.7,11.7,0],[5.1,2.42,2.06],silver);
  g.curve([[-5,11.74,0,1.38],[-6.61,12.57,0,.86],[-8.66,12.45,0,.17]],iron);
  for (const i of [-1,1]) {
    const z=.78*i, k=i===1?-1:1;
    g.curve([[k,11,z,.55],[k-1.28,7,z,.28],[k-.25,1,z,.17],[k+.51,.27,z,.22]],bronze,2);
    for (const j of [-1,0,1]) g.rod([k+.51,.27,z],[k+2.57,.1,z+j],.15,gold,.1);
    for (let j=0;j<7;j++) {
      g.curve([[2,12.85,.88*i,.33],[-.4,13.6-j*.29,(1.22+.125*j)*i,.58],
        [-4.86-j*.48,13.65-.37*j,(1.13+.08*j)*i,.095]],j%2?silver:steel,6);
    }
  }
  g.curve([[2.35,11.2,0,1.57],[4.96,13,0,1.17],[3.37,15.73,0,.91],
    [1.12,18,0,.83],[2.41,20.57,0,.84],[4.2,21.43,0,1.04]],silver,9);
  g.egg([4.47,21.52,.12],[1.86,1.24,1.1],silver);
  g.rod([5.46,21.38,0],[11.59,20.28,1.12],.57,gold,.045);
  for (const a of [-1,1]) {
    g.ball([5,21.85,.99*a],.25,iron);
    g.curve([[4.45,22.12,.77*a,.25],[1.37,22.85,.51*a,.19],[-1.89,21.31,.49*a,.04]],iron,7);
    for (let j=0;j<3;j++) {
      const x=4.4+j*1.3,z=(j-1)*1.7;
      g.curve([[3*a,0,z,.24],[x*a,3.3,z,.17],[(x+.55)*a,5.1+j*.73,z,.08]],teal);
      g.egg([(x+.55)*a,5.1+j*.73,z],[.35,1.1,.34],copper);
    }
  }
}

function flight(g:Foundry) {
  pedestal(g,2);
  for (const s of [-1,1]) {
    g.curve([[s,1,0,.85],[4*s,5,-.7,.66],[3.72*s,8,-2,.43],[0,12,-2,.43]],teal,7);
    for (let i=0;i<10;i++) {
      const k=i/9;
      g.curve([[.7*s,13,-2.4+4*k,.71],[4.7*s,16.4-1.97*k,-3+3.8*k,.63],
        [(8.25+1.65*k)*s,17.4+2*k,-3.5+k*4.5,.44],[(10+1.95*k)*s,18.1+k*5.32,-6+7*k,.058]],
        i===0||i===9?gold:i<4?steel:silver,6);
    }
    for (let i=0;i<4;i++) g.rod([0,12,-2],[s*(1+i*.74),12.5,-7.75+i*.37],.62,steel,.19);
  }
  g.egg([0,12.75,0],[1.7,1.86,5.15],silver);
  g.curve([[0,13,3,1.39],[0,14.2,4.98,.97],[.6,14.75,5.88,.96]],silver);
  g.rod([.69,14.86,6.21],[2.68,14.46,8],.58,gold,.123);
  for (const a of [-1,1]) g.ball([.55+.77*a,15,6.11],.185,iron);
}

function sower(g:Foundry) {
  const robe=metal(0x407874,12),skin=metal(0xa26b49,18);
  for (const a of [-1,1]) {
    const x=a>0?2.2:-2.96,z=a>0?1:-1.25;
    g.egg([x,.52,z+.58],[.98,.64,1.75],dark);
    g.curve([[a,9.3,0,1.41],[a*1.98,5.2,z+.86,.93],[x,1,z,.68]],robe);
  }
  g.loft([[0,4.25,-.52,4.13,2.53],[0,9.65,0,2.32,1.65],[0,11.25,.25,1.66,1.35],
    [.4,14.75,.45,2.8,1.68],[.62,15.6,.46,1.6,1.24],[.62,16.51,.31,1.02,.92]],robe);
  for (let i=0;i<15;i++) {
    const a=tau*i/15;
    g.curve([[4.13*cos(a),4.25,-.52+2.53*sin(a),.24],[2.3*cos(a-.2),9.65,1.67*sin(a-.2),.18],
      [1.68*cos(a-.3),11.31,.25+1.38*sin(a-.3),.08]],i%3?teal:gold,4);
  }
  g.bow([0,11,.24],[1.95,.22,0],[0,0,1.47],.24,bronze);
  g.rod([.71,15,.54],[.73,17.76,.61],.85,skin);
  g.egg([.72,18.31,.68],[1.49,1.91,1.47],skin);
  g.egg([.71,19.42,.34],[1.67,1.32,1.65],dark);
  g.egg([-.48,19.4,-.85],[1.2,1.13,1.21],dark);
  g.rod([1.21,18.94,1.69],[1.59,18.07,2.12],.23,copper,.29);
  for (const i of [-1,1]) g.rod([1.1+i*.56,18.79,1.85-i*.21],[1.38+i*.56,18.74,1.85-i*.21],.115,dark);
  g.rod([1.11,17.56,1.95],[1.7,17.6,1.68],.106,dark);
  g.curve([[-1.56,14.42,.35,1.1],[-4.24,11.68,1.19,.85],[-3.35,10,3,.72]],robe);
  g.egg([-2.72,9.65,3.2],[1,.67,.69],skin);
  g.egg([-.68,9.17,2.69],[2.67,1.75,1.57],copper);
  g.bow([-.68,10.2,2.69],[2.24,0,0],[0,0,1.45],.145,gold);
  for (let i=0;i<11;i++) g.ball([1.52*cos(i*2.4)-.68,10.44+.25*sin(i),2.66+.76*sin(i*2.4)],.58,i%3?gold:red);
  g.curve([[2.42,14.55,.53,1.18],[4.68,15.39,1,.93],[5.7,16.35,1.25,.85]],robe);
  g.rod([5.6,16.27,1.19],[8.16,18.6,1.41],.72,skin,.44);
  g.egg([8.49,18.91,1.52],[.81,.44,.52],skin);
  for (let i=0;i<4;i++) g.rod([8.63,19,1.23+i*.19],[9.54,19.47-i*.12,1.08+i*.28],.16,skin,.11);
  for (let i=0;i<5;i++) {
    const x=-7+i*.95;
    g.curve([[-2,8,2.1,.105],[-4,15,2.7,.1],[x,21+i*.51,2,.092]],gold,6);
    for (let k=0;k<5;k++) g.rod([x,20.5+i*.51-k*.44,2],[x+(k%2?.46:-.46),21.2+i*.51-k*.44,2],.22,gold,.08);
  }
}

function lily(g:Foundry) {
  for (let i=0;i<3;i++) {
    const x=i===0?0:i===1?-6.3:6.6,y=i===0?14:i===1?10:8,z=i===0?-1:i===1?1:2;
    g.curve([[0,0,0,.65],[x*.71,y*.53,z,.49],[x,y,z,.35]],teal,8);
    const petal=(u:number,v:number):Vec=>{
      const a=(v-.5)*(tau-.17+.76*(1-u)),r=.36+u*3.97;
      return [x+r*sin(a),y+u*(6.5+2.31*cos(a)+1.37*cos(2*a)),z-r*cos(a)];
    };
    g.sheet(petal,13,31,silver);
    const edge:Knot[]=[];
    for (let j=0;j<=50;j++) edge.push([...petal(1,j/50),.114]);
    g.curve(edge,gold,1);
    g.rod([x,y,z],[x+.74,y+8.5,z+.46],.54,gold,.21);
    for (const a of [-1,1]) g.curve([[0,0,0,.32],[x*.52+2.7*a,y*.45,z+1,.95],[x+3*a,y+.5,z+2,.075]],teal,7);
  }
}

function harvest(g:Foundry,pine:boolean) {
  if (pine) {
    g.loft([[0,0,0,2,2],[0,4,0,1.32,1.32],[0,22,0,.25,.25]],bronze);
    for (let i=0;i<7;i++) {
      const y=4+i*2.54,r=9.88-i*1.16;
      for (let j=0;j<11;j++) {
        const a=tau*(j/11+i*.08), x=cos(a),z=sin(a);
        g.curve([[0,y+1,0,.74],[x*.52*r,y+1.86,z*.52*r,1.24-.11*i],[x*r,y+.21,z*r,.14]],j%3?teal:steel);
        g.rod([.53*r*x,y+1.93,.53*r*z],[.86*r*x,y+2.77,.86*r*z],.35,silver,.08);
        if (j%5===2) g.ball([r*.87*x,y+.49,r*.87*z],.57,gold);
      }
    }
    g.egg([0,22,0],[.92,1.88,.92],gold);
    return;
  }
  for (let i=-3;i<=3;i++) {
    const x=i*2.76,y=16.2-Math.abs(i)*1.83,z=2.3*sin(i*1.87);
    g.curve([[-i*.68,0,0,.45],[i*.34,7,0,.34],[x,y,z,.21],[x+.8,y+6,z,.09]],ochre,7);
    for (let j=0;j<11;j++) {
      const a=j*PI*.81,k=(y+j*.51);
      g.rod([x+.06*j,k,z],[x+.06*j+.82*cos(a),k+1.18,z+.82*sin(a)],.39,j%2?gold:ochre,.16);
    }
    g.rod([x+.61,y+5.6,z],[x+1,y+7.67,z],.091,gold,.046);
    for (const s of [-1,1]) g.curve([[i*.34,4,0,.14],[i*.76+3*s,7,z,.65],[x+s*2,11,z+2,.045]],teal);
  }
  for (let i=0;i<3;i++) g.bow([0,5+i*.41,0],[2.45,0,0],[0,0,1.56],.19,bronze);
}

function germ(g:Foundry) {
  pedestal(g,2);
  g.egg([0,10,0],[5.86,8.56,4.86],copper);
  for (let i=0;i<8;i++) {
    const a=i*tau/8,curve:Knot[]=[];
    for (let j=0;j<=28;j++) {
      const t=j/28,b=a+t*PI,r=sin(PI*t);
      curve.push([6.16*r*cos(b),10-8.66*cos(t*PI),5.07*r*sin(b),.1+.16*r]);
    }
    g.curve(curve,i%2?bronze:gold,1);
  }
  for (const a of [-1,1]) {
    g.curve([[0,13,0,.62],[0,18,0,.5],[a*4,21,.61,.32],[a*8,22.76,2,.05]],teal);
    g.sheet((t,v)=>[a*(1.15+8*t),18.6+4.5*t+1.21*sin(t*PI-v),.7+2*t+6*(v-.5)*sin(PI*t)],14,8,teal);
    g.curve([[0,2,0,.52],[6*a,4,1,.42],[8.54*a,10,0,.28],[5.62*a,16,-1,.17],[0,18,0,.11]],silver,10);
  }
}

function sea(g:Foundry,sail:boolean) {
  if (sail) {
    g.loft([[0,0,0,3.61,1.56],[0,2,0,7.11,2.11],[0,4.25,0,10.12,2.85]],teal);
    g.bow([0,4.16,0],[10.12,0,0],[0,0,2.85],.24,gold);
    g.rod([0,2,0],[0,23.74,0],.29,bronze,.15);
    for (const a of [-1,1]) {
      const h=a<0?21.81:17.65;
      const fn=(u:number,v:number):Vec=>[a*(.46+8.32*(1-u)*v),5+(h-5)*u+.49*v,3.64*(1-u)*sin(PI*v)];
      g.sheet(fn,24,19,a<0?silver:white);
      for (let j=0;j<4;j++) {
        const edge:Knot[]=[];
        for (let i=0;i<=22;i++) edge.push([...fn(j/4,i/22),.089]);
        g.curve(edge,gold,1);
      }
      g.rod([0,h,0],[a*8.91,4,0],.105,bronze);
      g.rod([0,5,0],[a*8.8,5.49,0],.155,gold);
      g.rod([a*.46,5,0],[a*.46,h,0],.142,gold);
    }
    g.sheet((u,v)=>[u*4.12,23.63-2.12*(1-u)*v,.42*sin(u*tau)],6,3,red);
  } else {
    for (let i=0;i<14;i++) {
      const z=i*.57-3.65,a=sin(i*1.01);
      g.curve([[-3,0,z,.66],[4,5+a,z,1.01],[6.71,13,z,1.05],[3,18+a,z,.86],
        [-3,19+a,z,.65],[-7.41,16+a,z,.45],[-6.65,13+a,z,.085]],i%4?teal:steel,8);
      g.egg([-6.61,14+a,z],[.64,1.12,.63],silver);
      if (i%2) g.curve([[2,17,z,.23],[-4,21.1+a,z,.29],[-9,18+a,z,.065]],silver,8);
    }
    for (let i=0;i<7;i++) g.ball([-7+1.26*i,21.2+1.86*sin(i*.58),.82*i-2.1],.29+i*.041,silver);
    g.rod([-1.35,9,0],[6.7,10,0],.29,bronze);
    for (let i=0;i<7;i++) g.rod([-7+1.26*i,21.2+1.86*sin(i*.58),.82*i-2.1],[-3,18.5,.82*i-2.1],.097,silver);
    g.ball([-1.35,9,0],4.56,gold);
    g.bow([-1.35,9,0],[5.32,0,0],[0,5.32,0],.14,copper);
  }
}

function books(g:Foundry) {
  pedestal(g,6.5,2.55);
  for (const a of [-1,1]) {
    for (let i=0;i<5;i++) {
      const angle=i*.26+.17;
      const page=(t:number,v:number):Vec=>{
        const w=t*10.76,edge=sin(t*PI)*1.25;
        return [a*(.24+w*cos(angle)),3.61+w*sin(angle)+edge+v*10.1,-2.5+4*v+edge-.25*i];
      };
      g.sheet(page,17,13,i===0?teal:i===4?silver:white);
      for (const v of [0,1]) {
        const line:Knot[]=[];
        for (let n=0;n<=20;n++) line.push([...page(n/20,v),.12]);
        g.curve(line,i===0?bronze:gold,1);
      }
      g.rod(page(1,0),page(1,1),i===0?.32:.13,gold);
    }
  }
  g.rod([0,3,-2.5],[0,14,1.6],.56,bronze);
  for (let i=0;i<3;i++) {
    const x=(i-1)*5.56,y=20+(i%2)*3;
    g.rod([0,13,1.3],[x,y,1],.07,gold);
    for (const a of [-1,1]) g.curve([[x,y,1,.145],[x+1.36*a,y+.87,1,.27],[x+2.45*a,y+1.14,1.32,.06]],gold);
  }
}

function harp(g:Foundry) {
  pedestal(g,4,2.45);
  for (const a of [-1,1]) {
    g.curve([[0,3,0,1.44],[5.78*a,5.77,0,1.36],[7.29*a,11.5,0,.83],
      [5.88*a,18,0,.66],[7.6*a,21.87,0,.52],[9.26*a,19.83,0,.47],[7.77*a,19.15,0,.23]],gold,9);
    g.curve([[0,3,0,.89],[3.57*a,6.12,0,.63],[5.56*a,13,0,.49],[5.88*a,18,0,.25]],teal,5);
    g.rod([0,16.83,0],[6*a,18,0],.41,bronze);
  }
  g.egg([0,4.88,0],[5.83,2.51,1.74],copper);
  g.egg([0,5,1.69],[1.25,1.25,.24],dark);
  for (let i=-6;i<=6;i++) {
    const x=.74*i;
    g.rod([x,5.75,1],[x,16.83+.19*Math.abs(x),0],.077,silver);
    g.ball([x,16.83+.19*Math.abs(x),0],.29,gold);
  }
  g.rod([0,17,0],[0,21,0],.16,bronze);
  for (let i=0;i<5;i++) g.rod([0,20,0],[3*cos(i*PI/4),20+3*sin(i*PI/4),0],.36,gold,.084);
}

function strings(g:Foundry) {
  pedestal(g,2.2);
  const shape:[number,number,number,number,number][]=[
    [0,1,0,1.6,.75],[0,1.45,0,3.6,1.21],[0,2.7,0,4.75,1.59],[0,4.6,0,5.15,1.68],
    [0,6.55,0,4.33,1.53],[0,7.37,0,3.55,1.45],[0,7.91,0,4.38,1.13],
    [0,8.21,0,2.67,1.39],[0,9.1,0,2.22,1.32],[0,10.18,0,2.72,1.36],
    [0,10.41,0,3.93,1.07],[0,10.85,0,3.39,1.33],[0,12.5,0,3.85,1.59],
    [0,13.79,0,3.21,1.25],[0,14.69,0,1.19,.86],
  ];
  g.loft(shape,copper);
  for (const a of [-1,1]) {
    g.curve(shape.map(([,y,,r])=>[a*r,y,.29,.14]),gold,1);
    g.curve([[2.76*a,10,.74,.19],[1.73*a,10.19,1.16,.16],[2.03*a,8.33,1.12,.18],
      [2.45*a,6.55,1.26,.15],[1.83*a,6.47,1.53,.21]],dark,7);
    for (let j=0;j<2;j++) g.rod([0,20+j*1.2,0],[a*1.53,20+j*1.2,0],.22,iron,.38);
  }
  g.rod([0,11.21,.69],[0,21.23,0],.87,dark,.47);
  g.bow([0,22,0],[1.21,0,0],[0,1.24,0],.5,bronze,-PI*.46,PI*1.41);
  g.rod([0,1.6,1],[0,5.8,1.63],.47,dark,.96);
  g.rod([-1.33,7.54,1.56],[1.33,7.54,1.56],.34,gold);
  for (let i=0;i<4;i++) {
    const x=(i-1.5)*.31;
    g.rod([x,4,2.31],[x,7.54,2],.067,silver);
    g.rod([x,7.54,2],[x*.62,21.35,.49],.069,silver);
  }
  g.rod([0,8.88,1.43],[0,8.88,2.5],.21,bronze);
  g.curve([[-7.7,3.34,2.6,.19],[-7.35,4.12,2.51,.13],[7.49,14.89,2.45,.13],[7.81,14.73,2.53,.18]],bronze,1);
  g.rod([-7.71,3.34,2.31],[7.81,14.73,2.31],.13,silver);
}

const models:Record<Art,(g:Foundry)=>void>={
  globe:armillary, orbits:atom, kite:airship, comet:meteor, gears:escapement, crane:derrick,
  rotor:turbine, beacon:lighthouse, arches, lenses, prism:g=>vertical(g,'prism'), spire:needle,
  sparks:g=>vertical(g,'sparks'), stag:g=>deer(g,false), ram:g=>deer(g,true), heron:wader, wings:flight,
  harvest:sower, calla:lily, pine:g=>harvest(g,true), wheat:g=>harvest(g,false), seed:germ,
  sail:g=>sea(g,true), wave:g=>sea(g,false), pages:books, lyre:harp, violin:strings,
};

export function castSculpture(art:Art,height:number,units:number) {
  const g=new Foundry(height*units/24,artTurn(art));
  models[art](g);
  return g.finish();
}
