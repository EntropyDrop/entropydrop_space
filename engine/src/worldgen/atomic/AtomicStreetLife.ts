/** Atomic - street life: the small things that make a town feel inhabited.
 *
 * All of it is static voxel dressing (terrain micro-voxels, not entities), and every placement is a
 * pure function of world-addressed plan data (deck ids and arc lengths, plaza / park / prop records,
 * station positions) and the seed, so every tile redraws exactly the same objects:
 *   - pedestrians on sidewalks, plazas, park promenades, station platforms, bus stops and yards;
 *   - traffic signals at town junctions, trolleybus overhead wiring on ring boulevards and avenues;
 *   - bus / trolleybus stop shelters, newspaper kiosks, kvass barrels, ice-cream carts, phone booths;
 *   - courtyard playgrounds (swings, slides, rocket climbing frames, sandpits with toadstool shades,
 *     roundabouts), sports courts, laundry yards with benches, and town entry steles.
 * Models are voxelised once into 0.125 m templates and stamped with a rigid pose (see AtomicVehicles).
 */

import {
  MODE_ELEV, MODE_TUNNEL, PROP, ahash, mod, wrapAtomicX, wrapAtomicZ,
  type AtomicDeck, type AtomicNodePlan, type AtomicPark, type AtomicProp, type AtomicSpan, type AtomicWorld,
} from './AtomicPlan.ts';
import { AC, M, sdCapsule, type AtomicCanvas } from './AtomicCanvas.ts';
import {
  buildModel, deckLength, deckPoint, microWriter, model, palette, pk, stampModel, strHash, surfaceY,
  type DeckPt, type MicroPut, type SlotFn, type VoxModel,
} from './AtomicVehicles.ts';

const TAU = Math.PI * 2;

/** Mask bits of the raster's plan mask (see AtomicRaster step 1). */
export interface StreetMaskBits { road: number; buffer: number; build: number; plaza: number; rail: number }

// ---------------------------------------------------------------------------
// Palette slots (distinct from the vehicle slots 1..38)
// ---------------------------------------------------------------------------

const S = {
  SKIN: 40, HAIR: 41, TOP: 42, BOTTOM: 43, SHOES: 44, HAT: 45, BAG: 46,
  FRAME: 47, GLASS: 48, ROOF: 49, FASCIA: 50, WOOD: 51, AD: 52, BODY: 53, SIGN: 54, INK: 55,
  LAMP_R: 56, LAMP_A: 57, LAMP_G: 58, METAL: 59, PAINT_A: 60, PAINT_B: 61, SAND: 62, WHITE: 63,
} as const;

const within = (a: number, b: number) => Math.abs(a - b) <= 0.07;

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

interface PersonOpts { s: number; female: boolean; stride: number; hat: boolean; bag: boolean; sit: boolean }

/** A pedestrian (local u forward, v right, w up; feet at w = 0), about 1.75 m tall at s = 1. */
function personSlots(o: PersonOpts): SlotFn {
  return (u0, v0, w0) => {
    const u = u0 / o.s, v = v0 / o.s, w = w0 / o.s;
    const drop = o.sit ? 0.45 : 0;
    const wt = w + drop;
    // Head with hair on the crown and the back, optional hat.
    const hd = Math.hypot(u, v, wt - 1.6);
    if (hd < 0.135) {
      if (o.hat && wt > 1.66) return S.HAT;
      if (wt > 1.65 || u < -0.04) return S.HAIR;
      return S.SKIN;
    }
    if (o.hat && Math.abs(wt - 1.68) < 0.04 && Math.hypot(u, v) < 0.21) return S.HAT;
    if (o.female && !o.hat && u < -0.02 && Math.abs(v) < 0.12 && wt > 1.38 && wt < 1.6) return S.HAIR;
    if (Math.hypot(u, v) < 0.065 && wt > 1.43 && wt < 1.5) return S.SKIN;
    // Torso.
    if (wt > 0.88 && wt < 1.46 && Math.abs(v) < 0.19 + (wt > 1.3 ? 0.02 : 0) && Math.abs(u) < 0.11) return S.TOP;
    // Arms swing against the legs (seated: hands on the lap).
    for (const sg of [-1, 1]) {
      const hu = o.sit ? 0.28 : -sg * o.stride * 0.17, hw = o.sit ? 0.95 : 0.88;
      if (sdCapsule(u, wt, v, 0, 1.4, sg * 0.245, hu, hw, sg * 0.27, 0.065, 0.055) < 0) return wt < 0.97 && !o.sit ? S.SKIN : S.TOP;
    }
    if (o.bag && Math.hypot(u, v - 0.33, wt - 0.78) < 0.11) return S.BAG;
    if (o.sit) {
      // Thighs forward, shins down to the ground.
      for (const sg of [-1, 1]) {
        if (sdCapsule(u, w, v, 0, 0.47, sg * 0.1, 0.42, 0.47, sg * 0.1, 0.08, 0.075) < 0) return o.female ? S.BOTTOM : S.BOTTOM;
        if (sdCapsule(u, w, v, 0.44, 0.45, sg * 0.1, 0.46, 0.06, sg * 0.1, 0.065, 0.06) < 0) return w < 0.12 ? S.SHOES : o.female ? S.SKIN : S.BOTTOM;
      }
      return 0;
    }
    // Skirt or dress.
    if (o.female && w > 0.5 && w <= 0.9) {
      const rr = 0.14 + (0.9 - w) * 0.28;
      if (Math.abs(v) < rr * 1.15 && Math.abs(u) < rr * 0.85) return S.BOTTOM;
    }
    // Striding legs.
    for (const sg of [-1, 1]) {
      const fu = sg * o.stride * 0.21;
      if (sdCapsule(u, w, v, 0, 0.9, sg * 0.095, fu, 0.07, sg * 0.1, 0.08, 0.065) < 0) {
        if (w < 0.13) return S.SHOES;
        return o.female && w < 0.55 ? S.SKIN : S.BOTTOM;
      }
      if (w < 0.1 && Math.abs(v - sg * 0.1) < 0.07 && u > fu - 0.06 && u < fu + 0.14) return S.SHOES;
    }
    return 0;
  };
}

type PersonKind = 'mw' | 'mw2' | 'ms' | 'fw' | 'fs' | 'mh' | 'fb' | 'ch' | 'cs' | 'sit' | 'fsit';
const PERSON_OPTS: Record<PersonKind, PersonOpts> = {
  mw: { s: 1, female: false, stride: 1, hat: false, bag: false, sit: false },
  mw2: { s: 1.03, female: false, stride: 0.55, hat: false, bag: true, sit: false },
  ms: { s: 1, female: false, stride: 0, hat: false, bag: false, sit: false },
  fw: { s: 0.95, female: true, stride: 0.8, hat: false, bag: true, sit: false },
  fs: { s: 0.95, female: true, stride: 0, hat: false, bag: false, sit: false },
  mh: { s: 1, female: false, stride: 0.7, hat: true, bag: false, sit: false },
  fb: { s: 0.93, female: true, stride: 0.4, hat: true, bag: true, sit: false },
  ch: { s: 0.66, female: false, stride: 1, hat: false, bag: false, sit: false },
  cs: { s: 0.62, female: true, stride: 0, hat: false, bag: false, sit: false },
  sit: { s: 1, female: false, stride: 0, hat: true, bag: false, sit: true },
  fsit: { s: 0.95, female: true, stride: 0, hat: false, bag: false, sit: true },
};
const WALKERS: PersonKind[] = ['mw', 'mw2', 'fw', 'mh', 'fb', 'mw', 'fw'];
const STANDERS: PersonKind[] = ['ms', 'fs', 'ms', 'fs', 'mh'];

const personModel = (k: PersonKind) => model(`ped:${k}`, () => buildModel(-0.5, 0.6, -0.5, 0.5, 0, 1.9, personSlots(PERSON_OPTS[k])));

const TOPS = [0xf2f0ea, 0xc8302c, 0x2f6fb8, 0xe8c547, 0x3c9a52, 0xe58aa6, 0x7a5a9e, 0xd9a066, 0x37474f, 0x8fbcd8, 0xf08a3c, 0xffffff];
const BOTTOMS = [0x2b3440, 0x45484d, 0x5b4636, 0x1e1f22, 0xcabf9f, 0x3d5a80, 0x6b2f2f, 0x2f5a3d];
const HAIRS = [0x2a1f17, 0x5a3d22, 0xc9a25a, 0x9a9a9a, 0x1a1a1a, 0x7a4a2a];
const SKINS = [0xf0c8a8, 0xe3b48e, 0xd6a27c];
const HATS = [0xf2ead6, 0xc8302c, 0x2f4a6e, 0xe9e2c8, 0x3c9a52];
const PED_PALS: Uint32Array[] = [];
for (let q = 0; q < 48; q++) {
  const h = (k: number) => ahash(q, k, 977, 1);
  PED_PALS.push(palette([
    [S.SKIN, pk(SKINS[Math.floor(h(1) * SKINS.length)])], [S.HAIR, pk(HAIRS[Math.floor(h(2) * HAIRS.length)])],
    [S.TOP, pk(TOPS[Math.floor(h(3) * TOPS.length)])], [S.BOTTOM, pk(BOTTOMS[Math.floor(h(4) * BOTTOMS.length)])],
    [S.SHOES, pk(h(5) < 0.7 ? 0x2a2522 : h(5) < 0.9 ? 0x6a4428 : 0xf2f2f2)], [S.HAT, pk(HATS[Math.floor(h(6) * HATS.length)])],
    [S.BAG, pk(h(7) < 0.5 ? 0x7a4a24 : h(7) < 0.8 ? 0x2f2f2f : 0xc8302c)],
  ]));
}

interface Person { x: number; z: number; y: number; fx: number; fz: number; kind: PersonKind; pal: number }

function person(x: number, z: number, y: number, ang: number, kind: PersonKind, pal: number): Person {
  return { x, z, y, fx: Math.cos(ang), fz: Math.sin(ang), kind, pal: pal % PED_PALS.length };
}

function drawPeople(c: AtomicCanvas, put: MicroPut, people: Person[], maskAt: (x: number, z: number) => number, avoid: number) {
  for (const p of people) {
    if (!c.near(p.x, p.z, 1)) continue;
    if (avoid && (maskAt(p.x, p.z) & avoid)) continue;
    stampModel(c, put, personModel(p.kind), { x: p.x, z: p.z, fx: p.fx, fz: p.fz, y: p.y, grade: 0 }, PED_PALS[p.pal]);
  }
}

// ---------------------------------------------------------------------------
// Street furniture models
// ---------------------------------------------------------------------------

/** Bus / trolleybus shelter: u along the kerb, v outwards (kerb at v < 0), glass back wall. */
function shelterSlots(): SlotFn {
  return (u, v, w) => {
    const au = Math.abs(u);
    if (w >= 2.5 && w < 2.75 && au < 2.3 && v > -0.9 && v < 0.8) return w >= 2.625 ? S.ROOF : v < -0.78 || au > 2.18 ? S.FASCIA : S.WHITE;
    if (w < 2.5 && Math.abs(au - 2.12) <= 0.07 && (within(v, 0.62) || within(v, -0.55))) return S.FRAME;
    if (w < 2.5 && w > 0.12 && within(v, 0.62) && au < 2.12) return w < 0.26 || w > 2.38 || Math.abs(u) <= 0.07 ? S.FRAME : S.GLASS;
    if (w < 2.5 && w > 0.12 && Math.abs(au - 2.12) <= 0.07 && v > -0.1 && v < 0.62) return u > 0 && w > 0.55 && w < 2.0 ? S.AD : S.GLASS;
    if (w > 0.4 && w < 0.53 && v > 0.12 && v < 0.5 && au < 1.6) return S.WOOD;
    if (w <= 0.4 && Math.abs(au - 1.45) <= 0.07 && v > 0.2 && v < 0.45) return S.FRAME;
    return 0;
  };
}

/** Stop sign post: a disc in the plane facing +-u with a white glyph, timetable box below. */
function stopSignSlots(): SlotFn {
  return (u, v, w) => {
    if (Math.hypot(u, v) < 0.06 && w < 2.7) return S.FRAME;
    const r = Math.hypot(v, w - 2.42);
    if (Math.abs(u) <= 0.07 && r < 0.3) return r > 0.25 ? S.FRAME : Math.abs(v) < 0.05 && Math.abs(w - 2.42) < 0.16 ? S.WHITE : S.SIGN;
    if (Math.abs(u) < 0.08 && Math.abs(v) < 0.18 && w > 1.45 && w < 1.85) return w > 1.78 ? S.FRAME : S.WHITE;
    return 0;
  };
}

/** Newspaper kiosk: glazed front (+u), sign band, flat roof with an overhang. */
function kioskSlots(): SlotFn {
  return (u, v, w) => {
    const av = Math.abs(v);
    if (w >= 2.35 && w < 2.55 && u > -1.15 && u < 1.3 && av < 1.0) return S.ROOF;
    if (w >= 2.05 && w < 2.35 && u > -1.05 && u < 1.2 && av < 0.92) {
      if (u > 1.08 && w > 2.12 && w < 2.28 && Math.floor((v + 1) * 6) % 3 !== 0) return S.INK;
      return S.SIGN;
    }
    if (w < 2.05 && u > -1.0 && u < 1.1 && av < 0.85) {
      if (u > 0.98 && w > 0.95 && w < 1.95 && av < 0.78) return Math.abs(v) < 0.05 ? S.FRAME : S.GLASS;
      if (u > 0.98 && Math.abs(w - 0.9) < 0.07) return S.WHITE;
      return S.BODY;
    }
    if (u >= 1.1 && u < 1.35 && Math.abs(w - 0.92) < 0.06 && av < 0.8) return S.WHITE;
    return 0;
  };
}

/** Kvass barrel on a two-wheel trailer with a tap stand and a sign board. */
function kvassSlots(): SlotFn {
  return (u, v, w) => {
    const av = Math.abs(v);
    if (Math.hypot(u + 0.1, w - 0.32) < 0.32 && Math.abs(av - 0.62) < 0.07) return S.FRAME;
    const e = (u / 0.95) ** 2 + (v / 0.55) ** 2 + ((w - 1.0) / 0.55) ** 2;
    if (e < 1) {
      if (Math.abs(u) > 0.5 && Math.abs(u) < 0.58) return S.FRAME;
      if (u < 0.3 && u > -0.4 && av > 0.38 && w > 1.0 && w < 1.3) return Math.floor((u + 1) * 8) % 3 === 0 ? S.BODY : S.INK;
      return S.BODY;
    }
    if (u > 0.85 && u < 1.6 && av < 0.07 && w > 0.35 && w < 0.6) return S.FRAME;
    if (u > 0.9 && u < 1.0 && av < 0.07 && w > 0.9 && w < 1.15) return S.METAL;
    return 0;
  };
}

/** Ice-cream cart: white box on wheels under a striped parasol. */
function iceSlots(): SlotFn {
  return (u, v, w) => {
    const av = Math.abs(v);
    if (Math.hypot(u, w - 0.22) < 0.22 && Math.abs(av - 0.45) < 0.06) return S.FRAME;
    if (u > -0.65 && u < 0.65 && av < 0.42 && w > 0.3 && w < 1.1) return w > 0.75 && w < 0.95 && u > 0.55 ? S.SIGN : S.WHITE;
    if (Math.hypot(u + 0.5, v) < 0.04 && w >= 1.1 && w < 2.2) return S.FRAME;
    const r = Math.hypot(u + 0.5, v);
    if (r < 1.0 && w > 2.05 && w < 2.2 + (1 - r) * 0.25) return Math.floor((Math.atan2(v, u + 0.5) / TAU + 1) * 8) % 2 ? S.SIGN : S.WHITE;
    return 0;
  };
}

/** Pair of telephone booths: glazed cabins with a coloured frame. */
function phoneSlots(): SlotFn {
  return (u, v, w) => {
    const cv = v > 0 ? v - 0.5 : v + 0.5;
    if (Math.abs(u) > 0.45 || Math.abs(cv) > 0.45 || w > 2.4) return 0;
    if (w > 2.2) return S.BODY;
    const edge = Math.abs(u) > 0.38 || Math.abs(cv) > 0.38;
    if (!edge) return w < 0.12 ? S.BODY : 0;
    if (w < 0.25 || w > 2.05 || Math.abs(Math.abs(u) - 0.42) < 0.05 && Math.abs(Math.abs(cv) - 0.42) < 0.05) return S.BODY;
    if (w > 2.05) return S.SIGN;
    return Math.floor(w * 3) % 2 === 0 && Math.abs(w - Math.round(w * 3) / 3) < 0.05 ? S.BODY : S.GLASS;
  };
}

/** Traffic signal: post with a three-aspect head facing +u. */
function signalSlots(): SlotFn {
  return (u, v, w) => {
    if (Math.hypot(u, v) < 0.065 && w < 3.3) return w < 0.18 ? S.BODY : S.FRAME;
    if (u > 0.06 && u < 0.32 && Math.abs(v) < 0.17 && w > 2.3 && w < 3.28) {
      for (const [lw, slot] of [[3.05, S.LAMP_R], [2.79, S.LAMP_A], [2.53, S.LAMP_G]] as const) {
        if (u > 0.24 && Math.hypot(v, w - lw) < 0.095) return slot;
      }
      return S.BODY;
    }
    // Visors over each aspect.
    if (u >= 0.32 && u < 0.45 && Math.abs(v) < 0.12) {
      for (const lw of [3.05, 2.79, 2.53]) if (w > lw + 0.07 && w < lw + 0.13) return S.BODY;
    }
    return 0;
  };
}

function benchSlots(): SlotFn {
  return (u, v, w) => {
    const au = Math.abs(u);
    if (au > 0.85) return 0;
    if (w > 0.4 && w < 0.5 && v > -0.22 && v < 0.24) return S.WOOD;
    if (v > 0.24 && v < 0.34 && w > 0.55 && w < 0.92) return Math.floor(w * 8) % 2 ? S.WOOD : 0;
    if (Math.abs(au - 0.7) <= 0.07 && w <= 0.4 && v > -0.2 && v < 0.3) return S.FRAME;
    if (Math.abs(au - 0.7) <= 0.07 && v > 0.24 && v < 0.34 && w < 0.92) return S.FRAME;
    return 0;
  };
}

/** Swing set: A-frames at both ends, top bar, two seats on chains. */
function swingSlots(): SlotFn {
  return (u, v, w) => {
    for (const eu of [-1.6, 1.6]) for (const sv of [-0.8, 0.8]) {
      if (sdCapsule(u, w, v, eu, 0, sv, eu, 2.4, 0, 0.06, 0.06) < 0) return S.PAINT_A;
    }
    if (sdCapsule(u, w, v, -1.65, 2.4, 0, 1.65, 2.4, 0, 0.06, 0.06) < 0) return S.PAINT_B;
    for (const su of [-0.6, 0.6]) {
      if (Math.abs(u - su) < 0.32 && Math.abs(v) < 0.18 && w > 0.42 && w < 0.52) return S.WOOD;
      for (const cu of [su - 0.26, su + 0.26]) if (Math.abs(u - cu) <= 0.07 && Math.abs(v) <= 0.07 && w > 0.5 && w < 2.36) return S.METAL;
    }
    return 0;
  };
}

/** Slide: ladder up to a small platform and a metal chute. */
function slideSlots(): SlotFn {
  return (u, v, w) => {
    const av = Math.abs(v);
    if (Math.abs(av - 0.3) <= 0.07 && u > -1.55 && u < -1.4 && w < 1.95) return S.PAINT_A;
    if (av < 0.3 && u > -1.55 && u < -1.4 && w < 1.5 && Math.abs(mod(w, 0.3) - 0.15) < 0.05) return S.PAINT_B;
    if (u >= -1.4 && u < -0.85 && av < 0.36 && w > 1.42 && w < 1.55) return S.PAINT_B;
    if (Math.abs(av - 0.34) <= 0.07 && u >= -1.4 && u < -0.85 && w >= 1.55 && w < 2.0) return S.PAINT_A;
    if (u >= -0.9 && u < 1.6) {
      const t = (u + 0.9) / 2.5;
      const top = 1.5 - 1.3 * (t < 0.85 ? t / 0.85 : 1);
      if (av < 0.3 && w > top - 0.08 && w < top + 0.05) return S.METAL;
      if (Math.abs(av - 0.32) <= 0.07 && w >= top && w < top + 0.25) return S.PAINT_A;
    }
    if (Math.abs(u + 0.85) <= 0.07 && Math.abs(av - 0.3) <= 0.07 && w < 1.45) return S.PAINT_A;
    return 0;
  };
}

/** Rocket climbing frame: hoops and longerons, nose cone, three fins. */
function rocketSlots(): SlotFn {
  return (u, v, w) => {
    const r = Math.hypot(u, v), a = Math.atan2(v, u);
    if (w < 0.35) {
      for (let q = 0; q < 3; q++) {
        const fa = q * TAU / 3, fu = Math.cos(fa), fv = Math.sin(fa);
        const along = u * fu + v * fv, across = -u * fv + v * fu;
        if (Math.abs(across) <= 0.07 && along > 0.4 && along < 1.15 - w) return S.PAINT_A;
      }
    }
    if (w < 3.2) {
      if (Math.abs(r - 0.72) <= 0.07 && Math.abs(mod(w, 0.45) - 0.225) > 0.16) return Math.floor(w / 0.45) % 2 ? S.PAINT_A : S.WHITE;
      if (Math.abs(r - 0.72) <= 0.07 && Math.abs(mod(a / TAU * 6 + 6, 1)) < 0.08) return S.PAINT_B;
      if (w < 1.2 && w > 0.1) {
        for (let q = 0; q < 3; q++) {
          const fa = q * TAU / 3 + TAU / 6, fu = Math.cos(fa), fv = Math.sin(fa);
          const along = u * fu + v * fv, across = -u * fv + v * fu;
          if (Math.abs(across) <= 0.07 && along > 0.72 && along < 0.72 + (1.2 - w) * 0.6) return S.PAINT_A;
        }
      }
      return 0;
    }
    const cone = 0.72 * (1 - (w - 3.2) / 1.1);
    if (w < 4.3 && Math.abs(r - cone) <= 0.08) return w > 4.0 ? S.PAINT_A : S.WHITE;
    if (w >= 4.3 && w < 4.6 && r < 0.05) return S.METAL;
    return 0;
  };
}

/** Sandpit with a wooden kerb and a toadstool shade. */
function sandSlots(): SlotFn {
  return (u, v, w) => {
    const au = Math.abs(u), av = Math.abs(v);
    if (au < 1.3 && av < 1.3 && w < 0.32) return au > 1.12 || av > 1.12 ? S.WOOD : w < 0.18 ? S.SAND : 0;
    if (Math.hypot(u, v) < 0.07 && w < 1.85) return S.WOOD;
    const r = Math.hypot(u, v);
    if (r < 0.95 && w > 1.75 && w < 1.85 + (0.95 - r) * 0.5) {
      return Math.hypot(mod(u * 3 + 0.5, 1) - 0.5, mod(v * 3 + 0.5, 1) - 0.5) < 0.2 ? S.WHITE : S.PAINT_A;
    }
    return 0;
  };
}

/** Hand-pushed playground roundabout. */
function carouselSlots(): SlotFn {
  return (u, v, w) => {
    const r = Math.hypot(u, v);
    if (r < 1.25 && w > 0.18 && w < 0.32) return mod(Math.atan2(v, u) / TAU * 8 + 8, 1) < 0.5 ? S.PAINT_A : S.PAINT_B;
    if (r < 0.1 && w < 1.0) return S.METAL;
    if (Math.abs(r - 1.0) <= 0.07 && Math.abs(w - 0.85) <= 0.07) return S.METAL;
    if (w > 0.32 && w < 0.85 && Math.abs(r - 1.0) <= 0.07 && mod(Math.atan2(v, u) / TAU * 6 + 6, 1) < 0.1) return S.METAL;
    return 0;
  };
}

/** Basketball post: pole, arm, backboard facing +u and a hoop. */
function hoopSlots(): SlotFn {
  return (u, v, w) => {
    if (Math.hypot(u, v) < 0.08 && w < 3.4) return S.PAINT_A;
    if (u > 0 && u < 0.6 && Math.abs(v) <= 0.07 && Math.abs(w - 3.25) <= 0.07) return S.PAINT_A;
    if (within(u, 0.62) && Math.abs(v) < 0.6 && w > 2.75 && w < 3.65) {
      return (Math.abs(v) > 0.52 || w < 2.83 || w > 3.57 || (Math.abs(v) < 0.2 && Math.abs(w - 3.0) < 0.15 && (Math.abs(v) > 0.13 || w > 3.08))) ? S.PAINT_B : S.WHITE;
    }
    if (Math.abs(Math.hypot(u - 0.88, v) - 0.23) <= 0.06 && Math.abs(w - 3.05) <= 0.06) return S.SIGN;
    return 0;
  };
}

/** T-shaped laundry post (bar along v). */
function laundrySlots(): SlotFn {
  return (u, v, w) => {
    if (Math.hypot(u, v) < 0.06 && w < 2.1) return S.METAL;
    if (Math.abs(u) <= 0.07 && Math.abs(v) < 0.85 && Math.abs(w - 2.0) <= 0.07) return S.METAL;
    return 0;
  };
}

/** Town entry stele: a concrete slab with a red star and a name band, facing +u. */
function steleSlots(): SlotFn {
  return (u, v, w) => {
    const av = Math.abs(v);
    if (w < 0.6) return Math.abs(u) < 1.2 && av < 2.3 ? (w > 0.48 ? S.WHITE : S.BODY) : 0;
    if (Math.abs(u) < 0.45 && av < 1.8 && w < 5.6) {
      if (u > 0.32) {
        const sr = Math.hypot(v, w - 4.55), sa = Math.atan2(w - 4.55, v);
        const t = mod(sa - Math.PI / 2, TAU / 5) / (TAU / 5);
        if (sr < 0.25 + 0.42 * Math.abs(t * 2 - 1)) return S.SIGN;
        if (Math.abs(sr - 0.82) < 0.06) return S.METAL;
        if (w > 2.2 && w < 2.95 && av < 1.55) return w > 2.35 && w < 2.8 && av < 1.35 && Math.floor((v + 2) * 5) % 3 !== 0 ? S.INK : S.FASCIA;
      }
      if (w > 5.45) return S.METAL;
      return av > 1.68 ? S.WHITE : S.BODY;
    }
    return 0;
  };
}

const M_SHELTER = () => model('st:shelter', () => buildModel(-2.35, 2.35, -0.95, 0.85, 0, 2.8, shelterSlots()));
const M_STOPSIGN = () => model('st:stopsign', () => buildModel(-0.2, 0.2, -0.35, 0.35, 0, 2.8, stopSignSlots()));
const M_KIOSK = () => model('st:kiosk', () => buildModel(-1.2, 1.4, -1.05, 1.05, 0, 2.6, kioskSlots()));
const M_KVASS = () => model('st:kvass', () => buildModel(-1.0, 1.65, -0.75, 0.75, 0, 1.6, kvassSlots()));
const M_ICE = () => model('st:ice', () => buildModel(-1.55, 0.7, -1.05, 1.05, 0, 2.5, iceSlots()));
const M_PHONE = () => model('st:phone', () => buildModel(-0.5, 0.5, -1.0, 1.0, 0, 2.45, phoneSlots()));
const M_SIGNAL = () => model('st:signal', () => buildModel(-0.1, 0.5, -0.2, 0.2, 0, 3.35, signalSlots()));
const M_BENCH = () => model('st:bench', () => buildModel(-0.9, 0.9, -0.3, 0.4, 0, 1.0, benchSlots()));
const M_SWING = () => model('pg:swing', () => buildModel(-1.75, 1.75, -0.9, 0.9, 0, 2.5, swingSlots()));
const M_SLIDE = () => model('pg:slide', () => buildModel(-1.6, 1.65, -0.45, 0.45, 0, 2.05, slideSlots()));
const M_ROCKET = () => model('pg:rocket', () => buildModel(-1.2, 1.2, -1.2, 1.2, 0, 4.65, rocketSlots()));
const M_SAND = () => model('pg:sand', () => buildModel(-1.35, 1.35, -1.35, 1.35, 0, 2.4, sandSlots()));
const M_CAROUSEL = () => model('pg:carousel', () => buildModel(-1.3, 1.3, -1.3, 1.3, 0, 1.05, carouselSlots()));
const M_HOOP = () => model('ct:hoop', () => buildModel(-0.15, 1.15, -0.65, 0.65, 0, 3.7, hoopSlots()));
const M_LAUNDRY = () => model('ly:post', () => buildModel(-0.1, 0.1, -0.9, 0.9, 0, 2.15, laundrySlots()));
const M_STELE = () => model('st:stele', () => buildModel(-1.25, 1.25, -2.35, 2.35, 0, 5.65, steleSlots()));

const furniturePal = (over: [number, number][]) => palette([
  [S.FRAME, pk(0x3d4a44)], [S.GLASS, pk(0xa8d4ea, 'translucent', 55)], [S.ROOF, pk(0xdfe2df)], [S.WHITE, pk(0xf4f5f2)],
  [S.WOOD, pk(AC.wood)], [S.AD, pk(0xf6efd8, 'emissive', 18)], [S.BODY, pk(0x8fb8a8)], [S.SIGN, pk(AC.crimson)], [S.INK, pk(0x24303a)],
  [S.METAL, pk(0xc2cad2, 'metal', 70)], [S.PAINT_A, pk(AC.crimson)], [S.PAINT_B, pk(0x2f6fb8)], [S.SAND, pk(0xe2cf96)],
  [S.FASCIA, pk(AC.crimson)], [S.LAMP_R, pk(0x3a1a1a)], [S.LAMP_A, pk(0x3a301a)], [S.LAMP_G, pk(0x1a3a22)],
  ...over,
]);
const ACCENTS = [AC.crimson, 0x2f6fb8, 0x3c9a52, 0xe0a62a];
const SHELTER_PALS = ACCENTS.map(a => furniturePal([[S.FASCIA, pk(a)], [S.ROOF, pk(0xe9ebe8)]]));
const STOP_PALS = [furniturePal([[S.SIGN, pk(0xe8c547)], [S.WHITE, pk(0x2f6fb8)]]), furniturePal([[S.SIGN, pk(0xf4f5f2)], [S.WHITE, pk(0x3c9a52)]])];
const KIOSK_PALS = [
  furniturePal([[S.BODY, pk(0x8fc3b6)], [S.SIGN, pk(0x2f6fb8)]]), furniturePal([[S.BODY, pk(0xe9dfc2)], [S.SIGN, pk(AC.crimson)]]),
  furniturePal([[S.BODY, pk(0xb8d0e2)], [S.SIGN, pk(0x3c9a52)]]),
];
const KVASS_PAL = furniturePal([[S.BODY, pk(0xe8b930)], [S.INK, pk(0x4a2a14)], [S.FRAME, pk(0x2f3438)]]);
const ICE_PALS = [furniturePal([[S.SIGN, pk(0x2f6fb8)]]), furniturePal([[S.SIGN, pk(AC.crimson)]])];
const PHONE_PALS = [furniturePal([[S.BODY, pk(0xc8302c)], [S.SIGN, pk(0xf6efd8, 'emissive', 20)]]), furniturePal([[S.BODY, pk(0xe0a62a)], [S.SIGN, pk(0xf6efd8, 'emissive', 20)]])];
const SIGNAL_PALS = [
  furniturePal([[S.BODY, pk(0x2a2e33)], [S.LAMP_R, pk(0xff3b30, 'emissive', 70)]]),
  furniturePal([[S.BODY, pk(0x2a2e33)], [S.LAMP_A, pk(0xffb020, 'emissive', 70)]]),
  furniturePal([[S.BODY, pk(0x2a2e33)], [S.LAMP_G, pk(0x3cff7a, 'emissive', 70)]]),
];
const BENCH_PAL = furniturePal([[S.FRAME, pk(AC.iron)]]);
const PLAY_PALS = [
  furniturePal([[S.PAINT_A, pk(AC.crimson)], [S.PAINT_B, pk(0x2f6fb8)]]), furniturePal([[S.PAINT_A, pk(0xe0a62a)], [S.PAINT_B, pk(0x3c9a52)]]),
  furniturePal([[S.PAINT_A, pk(0x2f6fb8)], [S.PAINT_B, pk(0xe8c547)]]), furniturePal([[S.PAINT_A, pk(0x3c9a52)], [S.PAINT_B, pk(AC.crimson)]]),
];
const HOOP_PAL = furniturePal([[S.PAINT_A, pk(0x3d4a44)], [S.PAINT_B, pk(AC.crimson)], [S.SIGN, pk(0xf08a3c)]]);
const STELE_PAL = furniturePal([[S.BODY, pk(0xe4e0d4)], [S.WHITE, pk(0xf4f2ea)], [S.SIGN, pk(AC.crimson)], [S.METAL, pk(AC.gold, 'metal', 90)],
  [S.FASCIA, pk(0xf2ecd8)], [S.INK, pk(0x2f4a6e)]]);

function stamp(c: AtomicCanvas, put: MicroPut, m: VoxModel, x: number, z: number, y: number, ang: number, pal: Uint32Array, reach: number) {
  if (!c.near(x, z, reach)) return;
  stampModel(c, put, m, { x, z, fx: Math.cos(ang), fz: Math.sin(ang), y, grade: 0 }, pal);
}

// ---------------------------------------------------------------------------
// Deck dressing: signals, overhead wiring, stops and sidewalk crowds
// ---------------------------------------------------------------------------

const lampSpacing = (d: AtomicDeck) => (d.kind === 'ring' ? 24 : d.kind === 'plaza' ? 14 : 20);
const hasWires = (d: AtomicDeck) => d.kind === 'ring' || d.kind === 'avenue';
const WIRE_STEP = 30, WIRE_OFF = 14;

function flagsAt(d: AtomicDeck, s: number, margin: number) {
  const n = d.pts.length, ds = d.pts[1].s - d.pts[0].s;
  let jn = false, bad = false;
  for (let k = Math.floor((s - margin) / ds); k <= Math.ceil((s + margin) / ds); k++) {
    let q = k;
    if (d.closed) q = mod(k, n);
    else if (k < 0 || k >= n) { jn = true; continue; }
    if (d.jn[q]) jn = true;
    if (d.mode[q] === MODE_TUNNEL || d.mode[q] === MODE_ELEV) bad = true;
  }
  return { jn, bad };
}

interface Stop { s: number; sg: number; color: number }
interface DeckLife { stops: Stop[]; signals: { s: number; w: number; dir: number; state: number }[]; people: Person[] }
const LIFE_CACHE = new WeakMap<AtomicDeck, DeckLife>();

/** Street life of one town deck (a pure function of the deck and the seed, cached per deck object). */
export function planDeckLife(d: AtomicDeck, seed: number): DeckLife {
  const old = LIFE_CACHE.get(d);
  if (old) return old;
  const life: DeckLife = { stops: [], signals: [], people: [] };
  LIFE_CACHE.set(d, life);
  if (d.kind === 'trunk' || d.kind === 'lane' || d.pts.length < 8 || !d.nodeKey) return life;
  const hash = strHash(d.id);
  const r = (i: number, salt: number) => ahash(hash, i, salt, seed);
  const L = deckLength(d);
  const P: DeckPt = { x: 0, z: 0, h: 0, tx: 1, tz: 0 };
  const spacing = lampSpacing(d);
  const nearPole = (s: number, pad: number) => {
    const ls = mod(s + 4, spacing);
    if (ls < 1 + pad || ls > spacing - pad) return true;
    if (hasWires(d)) { const ws = mod(s - WIRE_OFF, WIRE_STEP); if (ws < pad + 0.4 || ws > WIRE_STEP - pad - 0.4) return true; }
    return false;
  };
  // Bus / trolleybus stops on ring boulevards and avenues.
  if ((d.kind === 'ring' || d.kind === 'avenue') && L > 70) {
    const count = Math.max(1, Math.round(L / 320));
    for (const sg of [-1, 1]) {
      for (let q = 0; q < count; q++) {
        let s = (q + 0.25 + r(q * 2 + (sg > 0 ? 1 : 0), 1101) * 0.5) * L / count;
        let ok = false;
        for (let t = 0; t < 12 && !ok; t++) {
          const f = flagsAt(d, s, 9);
          if (!f.jn && !f.bad && !nearPole(s, 3) && (d.closed || (s > 12 && s < L - 12))) ok = true;
          else s += 3.7;
        }
        if (ok) life.stops.push({ s, sg, color: ACCENTS[Math.floor(r(q, 1102) * ACCENTS.length)] });
      }
    }
  }
  // Traffic signals where a carriageway enters a junction box (right-hand side, facing the traffic).
  if (d.kind !== 'plaza' && !d.innerPlaza) {
    const n = d.pts.length, ds = d.pts[1].s - d.pts[0].s;
    const lim = d.closed ? n : n - 1;
    for (let k = 1; k <= lim; k++) {
      const a = d.jn[(k - 1) % n], b = d.jn[k % n];
      if (a === b) continue;
      const enter = !a && b;
      const s = (enter ? k - 1.5 : k + 0.5) * ds;
      if (!d.closed && (s < 2 || s > L - 2)) continue;
      // Only real junction boxes (at least 6 m long), not glancing contacts.
      let run = 0;
      for (let q = 0; q < 12; q++) { const kk = enter ? k + q : k - 1 - q; if (d.jn[mod(kk, n)]) run++; else break; }
      if (run < 6) continue;
      life.signals.push({ s, w: (enter ? 1 : -1) * (d.road + 0.75), dir: enter ? 1 : -1, state: Math.floor(r(k, 1103) * 3) });
    }
  }
  // Sidewalk crowds.
  const mean = d.kind === 'avenue' ? 6.5 : d.kind === 'ring' ? 9 : d.kind === 'plaza' ? 8 : 12;
  let idx = 0;
  for (const sg of [-1, 1]) {
    if (d.innerPlaza && sg > 0) continue;
    const wIn = d.road + 0.55, wOut = d.hw - 0.45;
    if (wOut - wIn < 0.5) continue;
    let s = r(9000 + sg, 1104) * mean;
    while (s < L - 1 && idx < 4000) {
      idx++;
      const step = mean * (0.3 - Math.log(1 - r(idx, 1105) * 0.95) * 0.75);
      const f = flagsAt(d, s, 2.2);
      const inStop = life.stops.some(st => st.sg === sg && Math.abs(mod(s - st.s + L / 2, L) - L / 2) < 3.2);
      if (f.jn || f.bad || inStop || nearPole(s, 0.7)) { s += step; continue; }
      const w = sg * (wIn + r(idx, 1106) * (wOut - wIn));
      deckPoint(d, s, w, P);
      const y = surfaceY(P.h);
      const along = Math.atan2(P.tz, P.tx);
      const pick = r(idx, 1107);
      const pal = Math.floor(r(idx, 1108) * PED_PALS.length);
      if (pick < 0.14) {
        // Window-shopping or waiting: facing the kerb or the buildings.
        life.people.push(person(P.x, P.z, y, along + (r(idx, 1109) < 0.5 ? Math.PI / 2 : -Math.PI / 2), STANDERS[Math.floor(r(idx, 1110) * STANDERS.length)], pal));
      } else {
        const dir = r(idx, 1111) < 0.5 ? 0 : Math.PI;
        const kind = r(idx, 1112) < 0.08 ? 'ch' : WALKERS[Math.floor(r(idx, 1110) * WALKERS.length)];
        life.people.push(person(P.x, P.z, y, along + dir + (r(idx, 1113) - 0.5) * 0.3, kind, pal));
        // Couples and parents with children walk side by side.
        if (r(idx, 1114) < 0.2) {
          const w2 = w + (Math.abs(w) - wIn > 0.6 ? -sg : sg) * 0.6;
          deckPoint(d, s + 0.2, w2, P);
          life.people.push(person(P.x, P.z, surfaceY(P.h), along + dir, r(idx, 1115) < 0.3 ? 'ch' : WALKERS[Math.floor(r(idx, 1116) * WALKERS.length)], pal + 7));
        }
      }
      s += step;
    }
  }
  // People waiting at the stops.
  for (const [q, st] of life.stops.entries()) {
    const nWait = 1 + Math.floor(r(q, 1117) * 3);
    for (let p = 0; p < nWait; p++) {
      const s = st.s + (r(q * 8 + p, 1118) - 0.5) * 4.6;
      const w = st.sg * (d.road + 0.7 + r(q * 8 + p, 1119) * 0.4);
      deckPoint(d, s, w, P);
      const facing = Math.atan2(P.tz, P.tx) + (st.sg > 0 ? -Math.PI / 2 : Math.PI / 2);
      life.people.push(person(P.x, P.z, surfaceY(P.h), facing + (r(q * 8 + p, 1120) - 0.5) * 0.8, STANDERS[p % STANDERS.length], Math.floor(r(q * 8 + p, 1121) * PED_PALS.length)));
    }
  }
  return life;
}

function drawDeckLife(c: AtomicCanvas, put: MicroPut, d: AtomicDeck, maskAt: (x: number, z: number) => number, bits: StreetMaskBits) {
  if (!c.near((d.minX + d.maxX) / 2, (d.minZ + d.maxZ) / 2, (d.maxX - d.minX) / 2 + 4, (d.maxZ - d.minZ) / 2 + 4)) return;
  const life = planDeckLife(d, c.seed);
  const P: DeckPt = { x: 0, z: 0, h: 0, tx: 1, tz: 0 };
  const L = deckLength(d);
  // Overhead trolleybus wiring: span wires between kerbside poles, two contact wires per direction.
  if (hasWires(d) && d.pts.length > 8) {
    const pole = pk(0x56605a), cap = pk(0x3d4a44), wire = pk(0x2b2f33), insul = pk(0xb98a5a);
    const laneW = d.kind === 'ring' ? 4.45 : 5.15;
    for (let s = WIRE_OFF; s < L - (d.closed ? 0 : 4); s += WIRE_STEP) {
      const f = flagsAt(d, s, 1.5);
      if (f.jn || f.bad) continue;
      const ends: { x: number; z: number; y: number }[] = [];
      for (const sg of [-1, 1]) {
        if (d.innerPlaza && sg > 0) continue;
        deckPoint(d, s, sg * (d.hw - 0.3), P);
        const y = surfaceY(P.h);
        ends.push({ x: P.x, z: P.z, y });
        if (!c.near(P.x, P.z, 1)) continue;
        if (maskAt(P.x, P.z) & bits.build) continue;
        c.microBox(P.x - 0.125, y, P.z - 0.125, P.x + 0.125, y + 7.0, P.z + 0.125, pole);
        c.microBox(P.x - 0.19, y, P.z - 0.19, P.x + 0.19, y + 0.5, P.z + 0.19, cap);
        c.micro(P.x, y + 7.0, P.z, cap);
      }
      if (ends.length === 2) {
        const [a, b] = ends;
        c.microLine(a.x, a.y + 6.6, a.z, b.x, b.y + 6.6, b.z, wire);
        for (const t of [0.12, 0.88]) c.micro(a.x + (b.x - a.x) * t, a.y + 6.6, a.z + (b.z - a.z) * t, insul);
      }
    }
    const segs = d.closed ? d.pts.length : d.pts.length - 1;
    const A: DeckPt = { x: 0, z: 0, h: 0, tx: 1, tz: 0 }, B: DeckPt = { x: 0, z: 0, h: 0, tx: 1, tz: 0 };
    for (let k = 0; k < segs; k += 2) {
      const p = d.pts[k];
      if (!c.near(p.x, p.z, d.hw + 3)) continue;
      const s0 = p.s, s1 = Math.min(L, s0 + 2);
      for (const w of [laneW - 0.3, laneW + 0.3, -laneW + 0.3, -laneW - 0.3]) {
        deckPoint(d, s0, w, A);
        deckPoint(d, s1, w, B);
        c.microLine(A.x, surfaceY(A.h) + 5.9, A.z, B.x, surfaceY(B.h) + 5.9, B.z, wire);
      }
    }
  }
  for (const sig of life.signals) {
    deckPoint(d, sig.s, sig.w, P);
    if (!c.near(P.x, P.z, 1)) continue;
    if (maskAt(P.x, P.z) & bits.build) continue;
    // Faces the approaching traffic.
    const ang = Math.atan2(P.tz, P.tx) + (sig.dir > 0 ? Math.PI : 0);
    stamp(c, put, M_SIGNAL(), P.x, P.z, surfaceY(P.h), ang, SIGNAL_PALS[sig.state], 1);
  }
  for (const st of life.stops) {
    deckPoint(d, st.s, st.sg * (d.hw - 0.95), P);
    if (!c.near(P.x, P.z, 3)) continue;
    const y = surfaceY(P.h);
    const fwd = Math.atan2(P.tz, P.tx) + (st.sg > 0 ? 0 : Math.PI);
    stamp(c, put, M_SHELTER(), P.x, P.z, y, fwd, SHELTER_PALS[ACCENTS.indexOf(st.color)], 3);
    deckPoint(d, st.s + 3.2 * st.sg, st.sg * (d.road + 0.45), P);
    stamp(c, put, M_STOPSIGN(), P.x, P.z, surfaceY(P.h), fwd, STOP_PALS[d.kind === 'ring' ? 1 : 0], 1);
  }
  drawPeople(c, put, life.people, maskAt, bits.build);
}

// ---------------------------------------------------------------------------
// Plazas, parks, stations
// ---------------------------------------------------------------------------

// Cached poses live in the requesting tile's coordinates. Only the random
// stream must be identical in every translated copy of the same location.
function locationKey(x: number, z: number, scale = 8) {
  return `${Math.round(wrapAtomicX(x) * scale)}:${Math.round(wrapAtomicZ(z) * scale)}`;
}

interface PlazaLife { items: { x: number; z: number; ang: number; kind: number; pal: number }[]; people: Person[] }
const PLAZA_CACHE = new Map<string, PlazaLife>();

function planPlazaLife(p: { x: number; z: number; r: number; square: number; H: number }, seed: number): PlazaLife {
  const key = `${seed}:${Math.round(p.x * 8)}:${Math.round(p.z * 8)}:${p.r}`;
  const old = PLAZA_CACHE.get(key);
  if (old) return old;
  const out: PlazaLife = { items: [], people: [] };
  PLAZA_CACHE.set(key, out);
  if (p.square === 2 || p.r < 9) return out;
  const h = strHash(`${seed}:${locationKey(p.x, p.z)}:${p.r}`);
  const r = (i: number, salt: number) => ahash(h, i, salt, seed);
  const y = p.H + 1;
  // Kiosks between the rim benches, facing the centre.
  const nb = Math.max(4, Math.round(p.r * 0.5));
  for (let b = 0; b < nb; b++) {
    if (r(b, 1201) > 0.42) continue;
    const a = b / nb * TAU;
    const rr = p.r - 2.4;
    out.items.push({ x: p.x + Math.cos(a) * rr, z: p.z + Math.sin(a) * rr, ang: a + Math.PI, kind: Math.floor(r(b, 1202) * 4), pal: Math.floor(r(b, 1203) * 6) });
  }
  // Strollers on the paved rim walk and on the radial paths.
  const count = Math.round(p.r * 0.7);
  for (let q = 0; q < count; q++) {
    const a = r(q, 1204) * TAU;
    const onPath = r(q, 1205) < 0.35;
    const rr = onPath ? p.r * (0.5 + r(q, 1206) * 0.3) : p.r * (0.82 + r(q, 1206) * 0.12);
    const aa = onPath ? Math.round(a / (TAU / 8)) * TAU / 8 : a;
    const x = p.x + Math.cos(aa) * rr, z = p.z + Math.sin(aa) * rr;
    if (out.items.some(it => Math.hypot(it.x - x, it.z - z) < 2.2)) continue;
    const heading = onPath ? aa + (r(q, 1207) < 0.5 ? 0 : Math.PI) : aa + (r(q, 1207) < 0.5 ? Math.PI / 2 : -Math.PI / 2);
    const kind = r(q, 1208) < 0.2 ? STANDERS[q % STANDERS.length] : r(q, 1209) < 0.1 ? 'ch' : WALKERS[q % WALKERS.length];
    out.people.push(person(x, z, y, heading, kind, Math.floor(r(q, 1210) * PED_PALS.length)));
  }
  return out;
}

function drawPlazaLife(c: AtomicCanvas, put: MicroPut, p: { x: number; z: number; r: number; square: number; H: number }, maskAt: (x: number, z: number) => number, bits: StreetMaskBits) {
  if (!c.near(p.x, p.z, p.r + 3)) return;
  const life = planPlazaLife(p, c.seed);
  const y = p.H + 1;
  for (const it of life.items) {
    if (!c.near(it.x, it.z, 2.5)) continue;
    if (maskAt(it.x, it.z) & bits.road) continue;
    if (it.kind === 0) stamp(c, put, M_KIOSK(), it.x, it.z, y, it.ang, KIOSK_PALS[it.pal % KIOSK_PALS.length], 2);
    else if (it.kind === 1) stamp(c, put, M_KVASS(), it.x, it.z, y, it.ang + Math.PI / 2, KVASS_PAL, 2);
    else if (it.kind === 2) stamp(c, put, M_ICE(), it.x, it.z, y, it.ang + Math.PI / 2, ICE_PALS[it.pal % ICE_PALS.length], 2);
    else stamp(c, put, M_PHONE(), it.x, it.z, y, it.ang, PHONE_PALS[it.pal % PHONE_PALS.length], 2);
  }
  drawPeople(c, put, life.people, maskAt, bits.road);
}

const PARK_CACHE = new Map<string, Person[]>();

function planParkPeople(pk0: AtomicPark, seed: number): Person[] {
  const key = `${seed}:${Math.round(pk0.x * 8)}:${Math.round(pk0.z * 8)}`;
  const old = PARK_CACHE.get(key);
  if (old) return old;
  const out: Person[] = [];
  PARK_CACHE.set(key, out);
  const h = strHash(`${seed}:${locationKey(pk0.x, pk0.z)}`);
  const r = (i: number, salt: number) => ahash(h, i, salt, seed);
  const promenade = Math.min(7, pk0.d * 0.45);
  const vx = -pk0.uz, vz = pk0.ux;
  const count = Math.round(pk0.L * 0.45);
  for (let q = 0; q < count; q++) {
    const axis = r(q, 1301) < 0.25;
    const u = axis ? -pk0.d + 4 + r(q, 1302) * (pk0.d * 2 - promenade - 6) : pk0.d - promenade + 0.8 + r(q, 1302) * Math.max(0.5, promenade - 3.2);
    const v = axis ? (r(q, 1303) - 0.5) * 2.4 : (r(q, 1303) - 0.5) * 2 * (pk0.L - 3);
    if (!axis && Math.abs(mod(v + pk0.L - 6, 12) - 6) > 5.2) continue; // keep off the lamp standards
    const x = pk0.x + pk0.ux * u + vx * v, z = pk0.z + pk0.uz * u + vz * v;
    const along = axis ? Math.atan2(pk0.uz, pk0.ux) : Math.atan2(vz, vx);
    const lookLake = !axis && r(q, 1304) < 0.25;
    const ang = lookLake ? Math.atan2(pk0.uz, pk0.ux) : along + (r(q, 1305) < 0.5 ? 0 : Math.PI);
    const kind = lookLake ? STANDERS[q % STANDERS.length] : r(q, 1306) < 0.12 ? 'ch' : WALKERS[q % WALKERS.length];
    out.push(person(x, z, pk0.H + 1, ang, kind, Math.floor(r(q, 1307) * PED_PALS.length)));
  }
  return out;
}

function stationPeople(st: AtomicSpan['stations'][number], seed: number): Person[] {
  const h = strHash(`${locationKey(st.x, st.z, 1)}:${st.nodeKey}`);
  const r = (i: number, salt: number) => ahash(h, i, salt, seed);
  const out: Person[] = [];
  const n = 3 + Math.floor(r(0, 1401) * 5);
  const y = Math.floor(st.y) + 1;
  for (let q = 0; q < n; q++) {
    const a = (r(q, 1402) - 0.5) * 36, sg = r(q, 1403) < 0.5 ? -1 : 1, w = sg * (2.3 + r(q, 1404) * 1.1);
    const x = st.x + st.tx * a - st.tz * w, z = st.z + st.tz * a + st.tx * w;
    const facing = r(q, 1405) < 0.6 ? Math.atan2(st.tx * -sg, -st.tz * -sg) : Math.atan2(st.tz, st.tx) + (r(q, 1406) < 0.5 ? 0 : Math.PI);
    out.push(person(x, z, y, facing, r(q, 1407) < 0.6 ? STANDERS[q % STANDERS.length] : WALKERS[q % WALKERS.length], Math.floor(r(q, 1408) * PED_PALS.length)));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Yards and steles
// ---------------------------------------------------------------------------

function drawProp(c: AtomicCanvas, put: MicroPut, o: AtomicProp) {
  if (!c.near(o.x, o.z, o.r + 3)) return;
  const r = (i: number, salt: number) => ahash(o.salt, i, salt, c.seed);
  const y = o.base + 1;
  const ux = Math.cos(o.angle), uz = Math.sin(o.angle), vx = -uz, vz = ux;
  const at = (u: number, v: number) => ({ x: o.x + ux * u + vx * v, z: o.z + uz * u + vz * v });
  const people: Person[] = [];
  if (o.kind === PROP.STELE) {
    stamp(c, put, M_STELE(), o.x, o.z, y, o.angle, STELE_PAL, 3);
    // A strip of red bedding in front of the stele.
    const red = pk(AC.poppy), leaf = pk(0x4f8a33);
    for (let v = -2.0; v <= 2.0; v += M) for (let u = 1.35; u <= 2.1; u += M) {
      const p = at(u, v);
      const top = c.terrainAt(p.x, p.z) + 1;
      c.micro(p.x, top, p.z, leaf);
      if (ahash(Math.floor(wrapAtomicX(p.x) * 8), Math.floor(wrapAtomicZ(p.z) * 8), 1501, c.seed) < 0.45) c.micro(p.x, top + M, p.z, red);
    }
    return;
  }
  // Ground surface of the yard (1 m cells replace the lawn top).
  const half = o.kind === PROP.COURT ? [6.5, 3.8] : o.kind === PROP.PLAYGROUND ? [5.5, 5.5] : [4.5, 3.5];
  const grid = o.kind === PROP.COURT || o.kind === PROP.LAUNDRY;
  const surf = o.kind === PROP.COURT ? c.normalMat((o.salt & 1) ? 0x5d8f6a : 0xb5694f) : o.kind === PROP.PLAYGROUND ? c.normalMat(0xd9caa0) : c.normalMat(AC.pavingAlt);
  const edgeId = c.normalMat(AC.kerb);
  const R = Math.ceil(Math.hypot(half[0], half[1])) + 1;
  for (let dz = -R; dz <= R; dz++) for (let dx = -R; dx <= R; dx++) {
    const x = Math.floor(o.x) + dx, z = Math.floor(o.z) + dz;
    if (!c.inCrop(x, z)) continue;
    const fx = x + 0.5 - o.x, fz = z + 0.5 - o.z;
    let lu: number, lv: number;
    if (grid) { lu = Math.abs(ux) > Math.abs(uz) ? fx : fz; lv = Math.abs(ux) > Math.abs(uz) ? fz : fx; }
    else { lu = fx * ux + fz * uz; lv = fx * vx + fz * vz; }
    const ou = Math.abs(lu) - half[0], ov = Math.abs(lv) - half[1];
    if (ou > 0.5 || ov > 0.5) continue;
    const t = c.terrainAt(x, z);
    if (t !== o.base) continue;
    c.put(x, t, z, ou > -0.5 || ov > -0.5 ? edgeId : surf);
  }
  const pal = PLAY_PALS[o.salt % PLAY_PALS.length];
  if (o.kind === PROP.PLAYGROUND) {
    const slots = [[-2.7, -2.6], [2.5, -2.8], [2.6, 2.6], [-2.6, 2.6]];
    const items = [M_SWING(), M_SLIDE(), M_ROCKET(), M_SAND()];
    const order = Math.floor(r(0, 1601) * 4);
    for (let q = 0; q < 4; q++) {
      const [u, v] = slots[(q + order) % 4];
      const p = at(u, v);
      stamp(c, put, items[q], p.x, p.z, y, o.angle + (q === 1 ? Math.PI / 2 : 0), PLAY_PALS[(o.salt + q) % PLAY_PALS.length], 5);
    }
    const ctr = at(0, 0);
    if (r(0, 1602) < 0.7) stamp(c, put, M_CAROUSEL(), ctr.x, ctr.z, y, o.angle, pal, 2);
    for (const sv of [-1, 1]) { const b = at(0, sv * 4.7); stamp(c, put, M_BENCH(), b.x, b.z, y, o.angle + (sv > 0 ? 0 : Math.PI), BENCH_PAL, 2); }
    const nKids = 3 + Math.floor(r(1, 1603) * 4);
    for (let q = 0; q < nKids; q++) {
      const p = at((r(q, 1604) - 0.5) * 8, (r(q, 1605) - 0.5) * 8);
      if (Math.hypot(p.x - ctr.x, p.z - ctr.z) < 1.6 || slots.some(([u, v]) => { const s = at(u, v); return Math.hypot(s.x - p.x, s.z - p.z) < 2.0; })) continue;
      people.push(person(p.x, p.z, y, r(q, 1606) * TAU, r(q, 1607) < 0.5 ? 'ch' : 'cs', Math.floor(r(q, 1608) * PED_PALS.length)));
    }
    for (const sv of [-1, 1]) {
      if (r(sv + 3, 1609) < 0.4) continue;
      const b = at(0.3 * sv, sv * 4.76);
      people.push(person(b.x, b.z, y, o.angle + (sv > 0 ? -Math.PI / 2 : Math.PI / 2), sv > 0 ? 'fsit' : 'sit', Math.floor(r(sv + 5, 1610) * PED_PALS.length)));
    }
  } else if (o.kind === PROP.COURT) {
    const lu = Math.abs(ux) > Math.abs(uz) ? 0 : Math.PI / 2;
    const cu = Math.cos(lu), cv = Math.sin(lu);
    const line = pk(0xf4f5f2);
    for (let a = -5.8; a <= 5.8; a += M) for (const b of [-3.1, 3.1]) c.micro(o.x + cu * a - cv * b, y, o.z + cv * a + cu * b, line);
    for (let b = -3.1; b <= 3.1; b += M) for (const a of [-5.8, 0, 5.8]) c.micro(o.x + cu * a - cv * b, y, o.z + cv * a + cu * b, line);
    if (o.salt & 2) {
      for (const sg of [-1, 1]) stamp(c, put, M_HOOP(), o.x + cu * sg * 6.3, o.z + cv * sg * 6.3, y, lu + (sg > 0 ? Math.PI : 0), HOOP_PAL, 2);
    } else {
      // Volleyball net across the centre line.
      const post = pk(0x3d4a44), net = pk(0xf4f5f2);
      for (const sg of [-1, 1]) c.microBox(o.x - cv * sg * 3.5 - 0.07, y, o.z + cu * sg * 3.5 - 0.07, o.x - cv * sg * 3.5 + 0.07, y + 2.5, o.z + cu * sg * 3.5 + 0.07, post);
      for (let b = -3.4; b <= 3.4; b += M) for (let hh = 1.6; hh <= 2.45; hh += M) {
        if (hh > 2.3 || Math.round((b + 4) * 8) % 2 === 0 || Math.round(hh * 8) % 2 === 0) c.micro(o.x - cv * b, y + hh, o.z + cu * b, net);
      }
    }
    const nPlay = 4 + Math.floor(r(0, 1611) * 6);
    for (let q = 0; q < nPlay; q++) {
      const a = (r(q, 1612) - 0.5) * 10.5, b = (r(q, 1613) - 0.5) * 5.4;
      if (Math.abs(a) < 0.6) continue;
      people.push(person(o.x + cu * a - cv * b, o.z + cv * a + cu * b, y, lu + (a > 0 ? Math.PI : 0) + (r(q, 1614) - 0.5), q % 3 ? 'mw' : 'ms', Math.floor(r(q, 1615) * PED_PALS.length)));
    }
  } else {
    // Laundry yard: two T-posts, three lines of washing, benches and a gossiping pair.
    const lu = Math.abs(ux) > Math.abs(uz) ? 0 : Math.PI / 2;
    const cu = Math.cos(lu), cv = Math.sin(lu);
    for (const sg of [-1, 1]) stamp(c, put, M_LAUNDRY(), o.x + cu * sg * 3.4, o.z + cv * sg * 3.4, y, lu, furniturePal([]), 2);
    const cloth = [0xf4f5f2, 0xf4f5f2, 0xe58aa6, 0x8fbcd8, 0xe8c547, 0xc8302c, 0xf0ead8, 0x3c9a52];
    const rope = pk(0xd8d4c8);
    for (const b of [-0.7, 0, 0.7]) {
      const ax = o.x - cu * 3.4 - cv * b, az = o.z - cv * 3.4 + cu * b, bx = o.x + cu * 3.4 - cv * b, bz = o.z + cv * 3.4 + cu * b;
      c.microLine(ax, y + 1.97, az, bx, y + 1.97, bz, rope);
      let t = 0.06, q = 0;
      while (t < 0.94) {
        const len = 0.06 + r(q + Math.round(b * 10) * 31, 1616) * 0.12;
        const hang = 0.4 + r(q + Math.round(b * 10) * 31, 1617) * 0.6;
        const col = pk(cloth[Math.floor(r(q + Math.round(b * 10) * 31, 1618) * cloth.length)]);
        if (r(q + Math.round(b * 10) * 31, 1619) < 0.8) {
          for (let tt = t; tt < Math.min(0.94, t + len); tt += 1 / 54) for (let hh = 0; hh < hang; hh += M) {
            c.micro(ax + (bx - ax) * tt, y + 1.9 - hh, az + (bz - az) * tt, col);
          }
        }
        t += len + 0.03 + r(q, 1620) * 0.05;
        q++;
      }
    }
    for (const sg of [-1, 1]) {
      const bx = o.x - cv * sg * 2.8, bz = o.z + cu * sg * 2.8;
      stamp(c, put, M_BENCH(), bx, bz, y, lu + (sg > 0 ? 0 : Math.PI), BENCH_PAL, 2);
      if (r(sg + 2, 1621) < 0.6) people.push(person(bx - cv * sg * 0.05, bz + cu * sg * 0.05, y, lu + (sg > 0 ? -Math.PI / 2 : Math.PI / 2), 'fsit', Math.floor(r(sg + 4, 1622) * PED_PALS.length)));
    }
  }
  drawPeople(c, put, people, () => 0, 0);
}

// ---------------------------------------------------------------------------
// Entry point (called once per tile from rasterizeAtomic, after the vehicles)
// ---------------------------------------------------------------------------

export function drawStreetLife(c: AtomicCanvas, _world: AtomicWorld, decks: AtomicDeck[], plans: AtomicNodePlan[], spans: AtomicSpan[],
  maskAt: (x: number, z: number) => number, bits: StreetMaskBits) {
  if (!c.includeDetails) return;
  const put = microWriter(c);
  const sorted = [...decks].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const d of sorted) drawDeckLife(c, put, d, maskAt, bits);
  for (const pl of plans) {
    for (const p of pl.plazas) drawPlazaLife(c, put, { ...p, H: pl.node.H }, maskAt, bits);
    for (const pk0 of pl.parks) if (c.near(pk0.x, pk0.z, pk0.L + pk0.d + 2)) drawPeople(c, put, planParkPeople(pk0, c.seed), maskAt, bits.road | bits.build);
    for (const o of pl.props) drawProp(c, put, o);
  }
  for (const sp of spans) for (const st of sp.stations) if (c.near(st.x, st.z, 24)) drawPeople(c, put, stationPeople(st, c.seed), () => 0, 0);
}
