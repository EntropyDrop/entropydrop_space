/**
 * Skyweave Autonomous Construction Fleet (Development Market Only)
 * Six specialized micro-voxel (0.125 m) drone models decomposed from the
 * Skyweave Interchange city generator.
 *
 * Every model strictly satisfies Space Market v8 AND Server-Hosting limits:
 *   - <= 512 blocks per entity
 *   - <= 8 components per entity
 *   - Zero cross-component overlapping micro-voxels
 *   - Exact 0.125-unit construction grid alignment
 *   - Live dev-compatible material IDs: 0 (normal), 1 (emissive), 2..101 (translucent)
 */

export const MAT_NORMAL = 0;
export const MAT_EMISSIVE = 1;
export const MAT_GLASS_CLEAR = 68;
export const MAT_GLASS_TUBE = 74;
export const MAT_GLASS_CABIN = 48;

export interface DroneBlock {
  dx: number;
  dy: number;
  dz: number;
  mx?: number;
  my?: number;
  mz?: number;
  size?: number;
  color: number;
  materialId?: number;
}

export type SkyweaveDroneRoleId =
  | 'terrain'
  | 'road'
  | 'viaduct'
  | 'skytube'
  | 'building'
  | 'ecology';

export interface SkyweaveDroneSpec {
  id: SkyweaveDroneRoleId;
  marketName: string;
  roleLabel: string;
  primaryColor: number;
  accentColor: number;
  beamColor: number;
  cruiseClearance: number;
  summary: string;
}

export const SKYWEAVE_DRONE_SPECS: readonly SkyweaveDroneSpec[] = [
  {
    id: 'terrain',
    marketName: 'Skyweave | Terrain Geoformer Drone',
    roleLabel: 'TERRAIN',
    primaryColor: 0xc88a48,
    accentColor: 0xffe09c,
    beamColor: 0xffd07a,
    cruiseClearance: 10,
    summary: 'Builds and continuously repairs Skyweave stratified limestone terrain, soil, beaches, meadows, and translucent rivers/lakes.',
  },
  {
    id: 'road',
    marketName: 'Skyweave | Avenue Road Drone',
    roleLabel: 'AVENUE',
    primaryColor: 0xd89e3c,
    accentColor: 0xf7cf74,
    beamColor: 0xf4c97e,
    cruiseClearance: 10,
    summary: 'Builds and continuously repairs 128 m urban avenues, 0.125 m smooth sloped ramps, beveled kerbs, crosswalks, lane markings, river bridges, streetlights, and signals.',
  },
  {
    id: 'viaduct',
    marketName: 'Skyweave | Viaduct & Interchange Drone',
    roleLabel: 'VIADUCT',
    primaryColor: 0x5c7c99,
    accentColor: 0xe6c37a,
    beamColor: 0xe8f6ff,
    cruiseClearance: 12,
    summary: 'Builds and continuously repairs 512 m multi-level expressways, cloverleaf/trumpet interchanges, sloped 0.125 m ramps, box girders, piers, curved Jersey barriers, glass noise walls, and truss gantries.',
  },
  {
    id: 'skytube',
    marketName: 'Skyweave | Sky-Tube & Maglev Drone',
    roleLabel: 'SKYTUBE',
    primaryColor: 0x7da4c4,
    accentColor: 0x8ce8ff,
    beamColor: 0x7ce8ff,
    cruiseClearance: 14,
    summary: 'Builds and continuously repairs 0.125 m aerospace crystal-glass sky-tubes with machined collar bulkheads, hollow dual maglev tracks, sculpted pylon cradles, and open twin maglev guideways.',
  },
  {
    id: 'building',
    marketName: 'Skyweave | Eco-Tower Builder Drone',
    roleLabel: 'ARCHITECT',
    primaryColor: 0x3b6991,
    accentColor: 0x9ad8f5,
    beamColor: 0x9ad8f5,
    cruiseClearance: 12,
    summary: 'Builds and continuously repairs Skyweave eco-towers, arch-fin towers, crystal supertalls, geodesic biodomes, twin skybridge towers, garden pavilions, and holographic billboards.',
  },
  {
    id: 'ecology',
    marketName: 'Skyweave | Ecology & Flora Drone',
    roleLabel: 'ECOLOGY',
    primaryColor: 0x3f7a35,
    accentColor: 0x8ce07c,
    beamColor: 0x8fd67c,
    cruiseClearance: 11,
    summary: 'Plants and continuously maintains multi-species 0.125 m micro-voxel forests, civic reflecting-pond parks, benches, avenue street trees, and rooftop eco-gardens.',
  },
] as const;

const PEARL_WHITE = 0xeef3f7;
const BRUSHED_SILVER = 0xd7dfe6;
const TITANIUM = 0xb0bcc8;
const GUNMETAL = 0x263849;
const DEEP_STEEL = 0x1b2936;
const COOL_WHITE = 0xe8f7ff;
const ICE_BLUE = 0x9be2ff;
const WARM_GOLD = 0xf5cb7a;
const PAUSE_RUBY = 0xde4b58;
const SCOPE_CYAN = 0x4fd6ff;
const LEAF_DARK = 0x275722;
const LEAF_MID = 0x3e7732;
const LEAF_LIGHT = 0x5c9640;

class MicroBuilder {
  private readonly cells = new Map<string, DroneBlock>();

  cell(gx: number, gy: number, gz: number, color: number, materialId = MAT_NORMAL): void {
    const dx = Math.floor(gx / 8);
    const dy = Math.floor(gy / 8);
    const dz = Math.floor(gz / 8);
    const mx = ((gx % 8) + 8) % 8;
    const my = ((gy % 8) + 8) % 8;
    const mz = ((gz % 8) + 8) % 8;
    this.cells.set(`${gx},${gy},${gz}`, {
      dx,
      dy,
      dz,
      mx,
      my,
      mz,
      size: 0.125,
      color,
      materialId,
    });
  }

  rect(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    color: number,
    materialId = MAT_NORMAL,
  ): void {
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        for (let z = z0; z <= z1; z++) {
          this.cell(x, y, z, color, materialId);
        }
      }
    }
  }

  shell(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    color: number,
    materialId = MAT_NORMAL,
  ): void {
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        for (let z = z0; z <= z1; z++) {
          if (x === x0 || x === x1 || y === y0 || y === y1 || z === z0 || z === z1) {
            this.cell(x, y, z, color, materialId);
          }
        }
      }
    }
  }

  clear(gx: number, gy: number, gz: number): void {
    this.cells.delete(`${gx},${gy},${gz}`);
  }

  blocks(): DroneBlock[] {
    return [...this.cells.values()];
  }
}

function makePart(
  id: string,
  name: string,
  grid: MicroBuilder,
  opts: {
    localPosition?: [number, number, number];
    script?: string;
    mass?: number;
    collisionEnabled?: boolean;
  } = {},
) {
  const node: Record<string, any> = {
    id,
    name,
    pivot: [0, 0, 0],
    body: {
      type: 'kinematic',
      mass: opts.mass ?? 12,
      useGravity: false,
      collisionEnabled: opts.collisionEnabled ?? false,
    },
    blocks: grid.blocks(),
    children: [],
  };
  if (opts.localPosition) {
    node.localPosition = opts.localPosition;
  }
  if (opts.script && opts.script.length > 0) {
    node.scriptLanguage = 'assemblyscript';
    node.script = opts.script;
  }
  return node;
}

function makeRotor(id: string, pos: [number, number, number], rpm: number, accent: number) {
  const g = new MicroBuilder();
  g.rect(-3, 0, 0, 3, 0, 0, DEEP_STEEL);
  g.rect(0, 0, -3, 0, 0, 3, DEEP_STEEL);
  g.cell(0, 1, 0, accent, MAT_EMISSIVE);
  g.cell(-3, 0, 0, COOL_WHITE, MAT_EMISSIVE);
  g.cell(3, 0, 0, COOL_WHITE, MAT_EMISSIVE);
  return makePart(id, 'Coaxial lift rotor', g, {
    localPosition: pos,
    script: `self.setSpinYAxisRPM(${rpm});`,
    mass: 6,
  });
}

function makeControlButton(
  id: string,
  name: string,
  pos: [number, number, number],
  color: number,
) {
  const g = new MicroBuilder();
  g.rect(0, 0, 0, 1, 0, 1, color, MAT_EMISSIVE);
  // Picking/click raycasts query rendered voxels (queryIndexedVoxels(false)), so keeping
  // collisionEnabled: false keeps buttons clickable without triggering Rapier kinematic sweeps.
  return makePart(id, name, g, { localPosition: pos, mass: 2, collisionEnabled: false });
}

function deduplicateTree(root: any): number {
  const occupied = new Set<string>();
  let removed = 0;
  const order: Array<{ node: any; ox: number; oy: number; oz: number }> = [];
  const walk = (node: any, px: number, py: number, pz: number) => {
    const lp = node.localPosition || [0, 0, 0];
    const ox = px + Math.round(lp[0] * 8);
    const oy = py + Math.round(lp[1] * 8);
    const oz = pz + Math.round(lp[2] * 8);
    for (const ch of node.children || []) walk(ch, ox, oy, oz);
    order.push({ node, ox, oy, oz });
  };
  walk(root, 0, 0, 0);
  for (const { node, ox, oy, oz } of order) {
    const kept: DroneBlock[] = [];
    for (const b of node.blocks) {
      const k = `${b.dx * 8 + (b.mx ?? 0) + ox},${b.dy * 8 + (b.my ?? 0) + oy},${b.dz * 8 + (b.mz ?? 0) + oz}`;
      if (occupied.has(k)) {
        removed++;
        continue;
      }
      occupied.add(k);
      kept.push(b);
    }
    node.blocks = kept;
  }
  return removed;
}

export function inspectDroneBudget(entity: any) {
  let blocks = 0;
  let components = 0;
  let overlaps = 0;
  let scripts = 0;
  let maxScriptBytes = 0;
  let totalScriptBytes = 0;
  const seen = new Set<string>();

  const walk = (node: any, px: number, py: number, pz: number) => {
    components++;
    const lp = node.localPosition || [0, 0, 0];
    const ox = px + Math.round(lp[0] * 8);
    const oy = py + Math.round(lp[1] * 8);
    const oz = pz + Math.round(lp[2] * 8);
    blocks += node.blocks.length;
    if (node.script) {
      scripts++;
      const bytes = Buffer.byteLength(node.script, 'utf8');
      totalScriptBytes += bytes;
      if (bytes > maxScriptBytes) maxScriptBytes = bytes;
    }
    for (const b of node.blocks) {
      const k = `${b.dx * 8 + (b.mx ?? 0) + ox},${b.dy * 8 + (b.my ?? 0) + oy},${b.dz * 8 + (b.mz ?? 0) + oz}`;
      if (seen.has(k)) overlaps++;
      else seen.add(k);
    }
    for (const ch of node.children || []) walk(ch, ox, oy, oz);
  };
  walk(entity.root, 0, 0, 0);

  return {
    blocks,
    components,
    scripts,
    overlaps,
    maxScriptBytes,
    totalScriptBytes,
    hostingCompliant:
      blocks >= 1
      && blocks <= 512
      && components <= 8
      && overlaps === 0
      && maxScriptBytes <= 65536
      && totalScriptBytes <= 524288,
  };
}

export function buildSkyweaveDroneEntity(role: SkyweaveDroneRoleId, rootScript: string) {
  const spec = SKYWEAVE_DRONE_SPECS.find((s) => s.id === role);
  if (!spec) throw new Error(`Unknown Skyweave drone role: ${role}`);

  const c = spec.primaryColor;
  const accent = spec.accentColor;
  const rootGrid = new MicroBuilder();

  // Compact aerodynamic pearl-silver core hull with role color trim & gunmetal skids
  rootGrid.shell(-3, 0, -4, 3, 2, 4, BRUSHED_SILVER);
  for (let z = -3; z <= 3; z++) {
    rootGrid.cell(-3, 1, z, c);
    rootGrid.cell(3, 1, z, c);
  }
  rootGrid.rect(-2, 2, -2, 2, 2, 2, c);
  // Front optical visor & rear beacon
  rootGrid.rect(-2, 1, -5, 2, 1, -5, accent, MAT_EMISSIVE);
  rootGrid.rect(-1, 1, 5, 1, 1, 5, COOL_WHITE, MAT_EMISSIVE);
  // Landing skids
  for (const sx of [-3, 3]) {
    rootGrid.rect(sx, -2, -3, sx, -2, 3, GUNMETAL);
    rootGrid.cell(sx, -1, -2, TITANIUM);
    rootGrid.cell(sx, -1, 2, TITANIUM);
  }
  // Four diagonal carbon-titanium rotor struts (sparse to stay lean on voxel budget)
  for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    rootGrid.cell(sx * 4, 1, sz * 4, TITANIUM);
    rootGrid.cell(sx * 5, 1, sz * 5, GUNMETAL);
    rootGrid.cell(sx * 5, 2, sz * 5, TITANIUM);
  }

  // Clickable control pads on upper rear deck:
  //   work_button  (left, ruby): pause / resume construction
  //   scope_button (right, cyan): toggle WORLD (16384x2048 torus) vs HOSTING (+/-28m) patrol
  const children: any[] = [
    makeControlButton('work_button', 'Pause or resume work', [-0.25, 0.375, 0.25], PAUSE_RUBY),
    makeControlButton('scope_button', 'Toggle world vs 64m hosting patrol', [0.125, 0.375, 0.25], SCOPE_CYAN),
  ];

  let rotorY = 0.375;
  let rotorX = 0.75;
  let rotorZ = 0.625;

  if (role === 'terrain') {
    // Seismic lidar pod + translucent topo visor
    rootGrid.rect(-2, 2, -4, 2, 2, -3, ICE_BLUE, MAT_GLASS_CABIN);
    const scanner = new MicroBuilder();
    scanner.rect(-1, 0, -1, 1, 0, 1, GUNMETAL);
    scanner.cell(0, -1, 0, WARM_GOLD, MAT_EMISSIVE);
    scanner.cell(-2, 0, 0, accent, MAT_EMISSIVE);
    scanner.cell(2, 0, 0, accent, MAT_EMISSIVE);
    scanner.cell(0, 0, -2, TITANIUM);
    scanner.cell(0, 0, 2, TITANIUM);
    children.push(
      makePart('tool', 'Seismic terrain scanner', scanner, {
        localPosition: [0, -0.375, 0],
        script: 'self.setSpinYAxisRPM(110);',
      }),
    );
  } else if (role === 'road') {
    // Wide urban paving gantry + rotating compaction drum
    rootGrid.rect(-5, 0, -1, 5, 0, 1, GUNMETAL);
    rootGrid.rect(-5, 1, 0, 5, 1, 0, c);
    const roller = new MicroBuilder();
    roller.rect(-4, 0, 0, 4, 0, 0, BRUSHED_SILVER);
    roller.rect(-4, 1, 0, 4, 1, 0, DEEP_STEEL);
    roller.rect(-4, -1, 0, 4, -1, 0, WARM_GOLD, MAT_EMISSIVE);
    children.push(
      makePart('tool', 'Asphalt compaction drum', roller, {
        localPosition: [0, -0.375, -0.375],
        script: 'self.setSpinXAxisRPM(180);',
      }),
    );
    rotorX = 0.875;
  } else if (role === 'viaduct') {
    // Cantilevered twin steel truss booms + magnetic girder hoist
    for (const sx of [-2, 2]) {
      rootGrid.rect(sx, 3, -6, sx, 3, 6, c);
      rootGrid.cell(sx, 3, -6, COOL_WHITE, MAT_EMISSIVE);
      rootGrid.cell(sx, 3, 6, WARM_GOLD, MAT_EMISSIVE);
    }
    const hoist = new MicroBuilder();
    hoist.rect(-2, 0, -1, 2, 0, 1, PEARL_WHITE);
    hoist.rect(-2, -1, 0, 2, -1, 0, ICE_BLUE, MAT_GLASS_CLEAR);
    hoist.cell(-1, -2, 0, WARM_GOLD, MAT_EMISSIVE);
    hoist.cell(1, -2, 0, WARM_GOLD, MAT_EMISSIVE);
    children.push(
      makePart('tool', 'Box-girder magnetic hoist', hoist, {
        localPosition: [0, -0.375, 0],
      }),
    );
    rotorY = 0.5;
    rotorZ = 0.75;
  } else if (role === 'skytube') {
    // Aerospace crystal-glass tube extrusion ring
    rootGrid.rect(-2, 2, -4, 2, 2, -3, ICE_BLUE, MAT_GLASS_TUBE);
    const ring = new MicroBuilder();
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      const rx = Math.round(Math.cos(a) * 3);
      const ry = Math.round(Math.sin(a) * 3);
      ring.cell(rx, ry, 0, i % 3 === 0 ? COOL_WHITE : TITANIUM, i % 3 === 0 ? MAT_EMISSIVE : MAT_NORMAL);
      ring.cell(rx, ry, -1, ICE_BLUE, MAT_GLASS_TUBE);
    }
    children.push(
      makePart('tool', 'Crystal sky-tube extruder ring', ring, {
        localPosition: [0, -0.5, 0],
        script: 'self.setSpinZAxisRPM(54);',
      }),
    );
  } else if (role === 'building') {
    // Aerial skyscraper tower-crane mast + slewing jib
    rootGrid.rect(-1, 2, -1, 1, 4, 1, TITANIUM);
    rootGrid.rect(-2, 1, -4, 2, 2, -4, 0x2c5c82, MAT_GLASS_CABIN);
    const jib = new MicroBuilder();
    jib.rect(0, 0, -6, 0, 0, 4, c);
    jib.rect(0, 1, -4, 0, 1, 2, PEARL_WHITE);
    jib.cell(0, 0, -7, COOL_WHITE, MAT_EMISSIVE);
    jib.cell(0, 0, 5, WARM_GOLD, MAT_EMISSIVE);
    children.push(
      makePart('tool', 'Slewing eco-tower crane jib', jib, {
        localPosition: [0, 0.75, 0],
        script: 'self.setSpinYAxisRPM(22);',
      }),
    );
  } else {
    // Biophilic crystal glass greenhouse dome carrying emerald saplings
    const dome = new MicroBuilder();
    dome.shell(-2, 0, -2, 2, 2, 2, 0xd4f4e4, MAT_GLASS_CLEAR);
    dome.rect(-1, 0, -1, 1, 0, 1, LEAF_DARK);
    dome.cell(0, 1, 0, LEAF_LIGHT);
    dome.cell(-1, 1, 0, LEAF_MID);
    dome.cell(1, 1, 0, LEAF_MID);
    children.push(
      makePart('tool', 'Biophilic sapling greenhouse', dome, {
        localPosition: [0, 0.375, -0.125],
      }),
    );
  }

  children.push(makeRotor('rotor0', [-rotorX, rotorY, -rotorZ], 540, accent));
  children.push(makeRotor('rotor1', [rotorX, rotorY, -rotorZ], -540, accent));
  children.push(makeRotor('rotor2', [-rotorX, rotorY, rotorZ], -540, accent));
  children.push(makeRotor('rotor3', [rotorX, rotorY, rotorZ], 540, accent));

  // Autonomous construction drones disable physical collisions so they never snag on
  // floating islands, bridges, or towers while patrolling, and skip Rapier kinematic sweeps.
  // Aim picking, clicking work_button/scope_button, and editing still hit all rendered voxels.
  const root = makePart('root', spec.marketName, rootGrid, {
    script: rootScript,
    mass: 160,
    collisionEnabled: false,
  });
  root.anchorRotation = [0, 0, 0, 1];
  root.children = children;
  deduplicateTree(root);

  const entity = {
    type: 'space-entity',
    version: 8,
    root,
    constraints: [],
  };

  const budget = inspectDroneBudget(entity);
  if (!budget.hostingCompliant) {
    throw new Error(
      `Skyweave drone ${role} exceeds entity budget: ${JSON.stringify(budget)}`,
    );
  }
  return { entity, spec, budget };
}
