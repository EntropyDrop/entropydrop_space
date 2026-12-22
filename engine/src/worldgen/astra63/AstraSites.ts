import { ahash, centered, ATOMIC_W, ATOMIC_D } from '../atomic/AtomicPlan.ts';

/** Unfolded survey coordinates. A centre can sit on a seam. The plan and the
 * coarse-mesh reader share these small descriptors, never the raster buffers. */
export const ASTRA_LAYOUT_REVISION = 3;
export type PlanForm = 'terraces' | 'circuit' | 'fork' | 'quay' | 'parade' | 'arc' | 'grove';
export type Industry = 'garden' | 'academy' | 'works' | 'station' | 'resort' | 'market' | 'science';
export type Art = 'globe' | 'kite' | 'stag' | 'orbits' | 'harvest' | 'crane' | 'comet' | 'pages'
 | 'beacon' | 'calla' | 'rotor' | 'violin' | 'arches' | 'wings' | 'prism' | 'ram' | 'spire'
 | 'pine' | 'sail' | 'gears' | 'lyre' | 'lenses' | 'wheat' | 'seed' | 'heron' | 'wave' | 'sparks';
type Descriptor = [key: string, x: number, z: number, rx: number, rz: number, form: PlanForm,
  use: Industry, art: Art, scheme: number, height: number];

// The first route winds along the inhabited valley. The second follows the
// opposite side of the tube. Their irregular links leave quiet mountain gaps.
const stations: Descriptor[] = [
  ['aerostat', -7580,-240, 186,138,'parade',   'science','kite',  0, 34],
  ['cedar',    -6480,  89, 118, 94,'grove',    'resort','stag',   4, 18],
  ['corona',   -5615, 333, 148,116,'circuit',  'academy','orbits',1, 28],
  ['sower',    -4370, -79,  97,137,'quay',     'garden','harvest',3, 20],
  ['foundry',  -3202,-308, 206,155,'fork',     'works','crane',   5, 34],
  ['zenith',   -2100, 100, 139,109,'arc',      'science','comet', 2, 28],
  ['folio',    -1410, 401,  87, 73,'terraces', 'academy','pages', 6, 15],
  ['lantern',   -471, 655, 100, 77,'fork',     'station','beacon',4, 22],
  ['lotus',      332, 155, 163,119,'arc',      'market','calla',  3, 26],
  ['turbine',   1361,-208, 129,148,'quay',     'works','rotor',   1, 27],
  ['overture',  2455, 228, 180,148,'circuit',  'resort','violin', 0, 29],
  ['archway',   3515,  46,  96, 76,'terraces', 'station','arches',5, 17],
  ['albatross', 4567,-288, 169,122,'parade',   'academy','wings', 2, 26],
  ['spectrum',  5880,  17, 141,174,'fork',     'science','prism', 6, 33],
  ['ibex',      7121, 262, 111, 88,'grove',    'resort','ram',    3, 19],

  ['meridian', -8192,-1024,196,166,'circuit',  'station','globe', 0, 34],
  ['needle',   -6965,  813,105, 74,'terraces', 'science','spire', 6, 29],
  ['silva',    -5908, -832,119,128,'grove',    'garden','pine',   1, 19],
  ['regatta',  -4832,  912,181,103,'arc',      'resort','sail',   4, 23],
  ['flywheel', -3523,  639,158,132,'quay',     'works','gears',   5, 25],
  ['cantata',  -2146, -926,119, 92,'parade',   'market','lyre',   3, 22],
  ['parallax', -1096, -774, 84, 79,'circuit',  'science','lenses',1, 20],
  ['thresh',     223, -641,147,101,'grove',    'garden','wheat', 4, 18],
  ['silk',      1243,  736,113, 92,'fork',     'market','seed',   6, 22],
  ['lagoon',    2864, -854,162,123,'arc',      'garden','heron',  2, 24],
  ['surf',      4332,  831,106, 83,'terraces', 'resort','wave',   0, 15],
  ['spark',     6604, -844,174,137,'parade',   'works','sparks',  5, 31],
];

// Quarter turns from a south-facing sculpture. Lighter castings show their
// relief in raking light, while the armillary catches the sun from behind.
const east = new Set<Art>(['beacon','pine','seed','heron','pages','sparks']);
const north = new Set<Art>(['stag','harvest','crane','rotor','violin','ram','wings','lyre','sail','gears']);
const west = new Set<Art>(['orbits','prism','spire','wheat','wave']);
export function artTurn(art:Art) {
  return east.has(art)?1:north.has(art)?2:west.has(art)?3:0;
}

export interface AstraSite {
  id: number; key: string; x: number; z: number; rx: number; rz: number;
  form: PlanForm; use: Industry; art: Art; scheme: number; monumentHeight: number;
}
export const ASTRA_SITE_COUNT = stations.length;
export const wrapX = (x: number) => centered(x,ATOMIC_W);
export const wrapZ = (z: number) => centered(z,ATOMIC_D);
/** Only the 16 m blocks intersecting a monument receive the quarter-metre
 * distant lattice. Clip in zone-local coordinates after taking the shortest
 * displacement to the zone centre. One site can contribute to four zones. */
export function monumentWindows(seed:number,zoneX:number,zoneZ:number) {
  const windows:{id:number;x:number;z:number;x0:number;x1:number;z0:number;z1:number;y1:number}[]=[];
  for (const site of astraSites(seed)) {
    const x=256+wrapX(site.x+ATOMIC_W/2-zoneX*512-256);
    const z=256+wrapZ(site.z+ATOMIC_D/2-zoneZ*512-256);
    const r=Math.ceil(site.monumentHeight*.54);
    if (x+r<=0 || x-r>=512 || z+r<=0 || z-r>=512) continue;
    windows.push({id:site.id,x,z,x0:Math.floor((x-r)/16)*128,x1:Math.ceil((x+r)/16)*128,
      z0:Math.floor((z-r)/16)*128,z1:Math.ceil((z+r)/16)*128,y1:Math.ceil((110+site.monumentHeight)/16)*128});
  }
  return windows;
}

export function withinMonument(windows:ReturnType<typeof monumentWindows>,x:number,y:number,z:number,
  w:number,h:number,axis:number) {
  if (y<128 || !windows.length) return false;
  const endX=x+(axis===0?0:axis===1?h:w);
  const endY=y+(axis===1?0:axis===2?h:w);
  const endZ=z+(axis===2?0:axis===0?h:w);
  for (const window of windows) {
    if (x>=window.x0 && endX<=window.x1 && z>=window.z0 && endZ<=window.z1 && endY<=window.y1) return true;
  }
  return false;
}

export function astraSites(seed: number): AstraSite[] {
  return stations.map(([key, x, z, rx, rz, form, use, art, scheme, height],id) => {
    // Pin the meridian plaza to all four corners. Other sites can drift
    // within their catchments without reordering the mountain passes.
    if (art !== 'globe') {
      x += Math.round((ahash(id,0,807,seed)-.5)*96);
      z += Math.round((ahash(id,0,811,seed)-.5)*78);
    }
    return { id, key, x, z, rx, rz, form, use, art, scheme, monumentHeight: height };
  });
}
