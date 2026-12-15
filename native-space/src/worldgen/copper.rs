use super::{GeneratedChunk, TORUS_SPAWN_X, TORUS_SPAWN_Z, WORLD_X, WORLD_Z, js_round};
use crate::world::{self, Chunk};

const CHUNK_SIZE_X: i32 = 16;
const CHUNK_SIZE_Y: i32 = 256;
const CHUNK_SIZE_Z: i32 = 16;

const METROPOLIS_HEIGHT: i32 = 112;
const METROPOLIS_PARKS: f64 = 0.1;
const METROPOLIS_DETAIL: f64 = 0.7;
const METROPOLIS_BRIDGES: f64 = 0.35;
const MICRO_DIVISIONS: f64 = 8.0;
const REGION_SIZE: i32 = 240;

const C_ROAD: u32 = 0x414c51;
const C_PAVING: u32 = 0xb9aa87;
const C_STONE: u32 = 0xe3d2a2;
const C_IVORY: u32 = 0xf1e3bd;
const C_CLAY: u32 = 0xba6335;
const C_RUST: u32 = 0x8d492f;
const C_TEAL: u32 = 0x376870;
const C_PATINA: u32 = 0x528c8b;
const C_SLATE: u32 = 0x49626d;
const C_DARK: u32 = 0x233d48;
const C_GLASS: u32 = 0x6b9395;
const C_GOLD: u32 = 0xcf993e;
const C_BRASS: u32 = 0xb9894b;
const C_LEAF: u32 = 0x537851;
const C_LEAF_LIGHT: u32 = 0x799453;
const C_GRASS: u32 = 0x66834b;
const C_WOOD: u32 = 0x68543e;

#[derive(Clone, Copy)]
struct Palette {
    wall: u32,
    frame: u32,
    roof: u32,
}

const PALETTES: [Palette; 6] = [
    Palette {
        wall: C_CLAY,
        frame: C_IVORY,
        roof: C_TEAL,
    },
    Palette {
        wall: C_SLATE,
        frame: C_STONE,
        roof: C_PATINA,
    },
    Palette {
        wall: 0xc39159,
        frame: C_IVORY,
        roof: C_SLATE,
    },
    Palette {
        wall: C_RUST,
        frame: C_STONE,
        roof: C_TEAL,
    },
    Palette {
        wall: 0x74908b,
        frame: C_IVORY,
        roof: C_CLAY,
    },
    Palette {
        wall: 0xceb582,
        frame: C_STONE,
        roof: C_TEAL,
    },
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum DistrictKind {
    OldTown,
    Gardens,
    Works,
    Terraces,
    Civic,
    Business,
}

impl DistrictKind {
    fn lot_size(self) -> f64 {
        match self {
            Self::OldTown => 19.0,
            Self::Gardens => 30.0,
            Self::Works => 54.0,
            Self::Terraces => 38.0,
            Self::Civic => 44.0,
            Self::Business => 38.0,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LandmarkKind {
    Park,
    Hall,
    Court,
    Terraces,
    Gateway,
}

#[derive(Clone, Copy)]
struct District {
    kind: DistrictKind,
    lot_size: f64,
    palette: usize,
    centre_x: f64,
    centre_z: f64,
    radius_x: f64,
    radius_z: f64,
    landmark: Option<LandmarkKind>,
    landmark_id: i32,
}

#[derive(Clone, Copy)]
struct Parcel {
    x: i32,
    z: i32,
    w: i32,
    d: i32,
    id: i32,
    district: District,
    landmark: bool,
}

#[derive(Clone, Copy)]
struct Section {
    x: i32,
    z: i32,
    w: i32,
    d: i32,
    bottom: i32,
    top: i32,
}

struct Building {
    x: i32,
    z: i32,
    w: i32,
    d: i32,
    height: i32,
    sections: Vec<Section>,
}

struct BoxOp {
    x0: i32,
    y0: i32,
    z0: i32,
    x1: i32,
    y1: i32,
    z1: i32,
    color: u32,
}

fn hash(x: i32, z: i32, salt: i32, seed: i64) -> f64 {
    let mut h = x.wrapping_mul(374_761_393)
        ^ z.wrapping_mul(668_265_263)
        ^ salt.wrapping_mul(1_442_695_041)
        ^ (seed as i32);
    h = (h ^ (((h as u32) >> 13) as i32)).wrapping_mul(1_274_126_177);
    ((h ^ (((h as u32) >> 16) as i32)) as u32) as f64 / 4_294_967_296.0
}

fn smooth_field(x: f64, z: f64, scale: f64, salt: i32, seed: i64) -> f64 {
    let ix = (x / scale).floor() as i32;
    let iz = (z / scale).floor() as i32;
    let fx = x / scale - f64::from(ix);
    let fz = z / scale - f64::from(iz);
    let tx = fx * fx * (3.0 - 2.0 * fx);
    let tz = fz * fz * (3.0 - 2.0 * fz);
    let a = hash(ix, iz, salt, seed) * (1.0 - tx) + hash(ix + 1, iz, salt, seed) * tx;
    let b = hash(ix, iz + 1, salt, seed) * (1.0 - tx) + hash(ix + 1, iz + 1, salt, seed) * tx;
    a * (1.0 - tz) + b * tz
}

fn make_district(rx: i32, rz: i32, x: i32, z: i32, w: i32, d: i32, seed: i64) -> District {
    const KINDS: [DistrictKind; 9] = [
        DistrictKind::OldTown,
        DistrictKind::OldTown,
        DistrictKind::Gardens,
        DistrictKind::Works,
        DistrictKind::Terraces,
        DistrictKind::Terraces,
        DistrictKind::Civic,
        DistrictKind::Business,
        DistrictKind::Business,
    ];
    const LANDMARKS: [LandmarkKind; 4] = [
        LandmarkKind::Hall,
        LandmarkKind::Court,
        LandmarkKind::Terraces,
        LandmarkKind::Gateway,
    ];
    let random = |salt: i32| hash(rx, rz, 200 + salt, seed);
    let kind = if rx == 0 && rz == 0 {
        DistrictKind::Business
    } else {
        KINDS[(random(0) * KINDS.len() as f64).floor() as usize]
    };
    let candidate_landmark = match kind {
        DistrictKind::Gardens => LandmarkKind::Park,
        DistrictKind::Works => LandmarkKind::Hall,
        DistrictKind::Civic => LandmarkKind::Court,
        _ => LANDMARKS[(random(4) * LANDMARKS.len() as f64).floor() as usize],
    };
    let landmark = if rx == 0 && rz == 0 {
        Some(LandmarkKind::Gateway)
    } else {
        let threshold = if matches!(kind, DistrictKind::Gardens | DistrictKind::Civic) {
            0.85
        } else {
            0.48
        };
        if random(8) < threshold {
            Some(candidate_landmark)
        } else {
            None
        }
    };
    let xf = f64::from(x);
    let zf = f64::from(z);
    let wf = f64::from(w);
    let df = f64::from(d);
    District {
        kind,
        lot_size: kind.lot_size() * (0.88 + random(1) * 0.26),
        palette: (random(2) * PALETTES.len() as f64).floor() as usize,
        centre_x: xf + wf * (0.36 + random(3) * 0.28),
        centre_z: zf + df * (0.36 + random(5) * 0.28),
        radius_x: wf * (0.3 + random(6) * 0.12),
        radius_z: df * (0.3 + random(7) * 0.12),
        landmark,
        landmark_id: 7 + (random(9) * 4.0).floor() as i32,
    }
}

fn centered_coordinate(value: f64, center: f64, period: f64) -> f64 {
    let mut delta = value - center;
    if delta < -period / 2.0 {
        delta += period;
    }
    if delta >= period / 2.0 {
        delta -= period;
    }
    delta
}

struct CopperBuilder {
    seed: i64,
    origin_x: i32,
    origin_z: i32,
    include_details: bool,
    parcels: Vec<Parcel>,
    buildings: Vec<Building>,
    solid_ops: Vec<BoxOp>,
    micro_ops: Vec<BoxOp>,
}

impl CopperBuilder {
    #[allow(clippy::too_many_arguments)]
    fn box_op(&mut self, x: i32, y: i32, z: i32, w: i32, h: i32, d: i32, color: u32) {
        let x0 = (x - self.origin_x).max(0);
        let x1 = CHUNK_SIZE_X.min(x + w - self.origin_x);
        let z0 = (z - self.origin_z).max(0);
        let z1 = CHUNK_SIZE_Z.min(z + d - self.origin_z);
        let y0 = y.max(0);
        let y1 = CHUNK_SIZE_Y.min(y + h);
        if x0 >= x1 || z0 >= z1 || y0 >= y1 {
            return;
        }
        self.solid_ops.push(BoxOp {
            x0,
            y0,
            z0,
            x1,
            y1,
            z1,
            color,
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn micro_box(&mut self, x: f64, y: f64, z: f64, w: f64, h: f64, d: f64, color: u32) {
        if !self.include_details {
            return;
        }
        let ox = f64::from(self.origin_x);
        let oz = f64::from(self.origin_z);
        if x >= ox + f64::from(CHUNK_SIZE_X)
            || x + w <= ox
            || z >= oz + f64::from(CHUNK_SIZE_Z)
            || z + d <= oz
            || y >= f64::from(CHUNK_SIZE_Y)
            || y + h <= 0.0
        {
            return;
        }
        self.micro_ops.push(BoxOp {
            x0: js_round((x - ox) * MICRO_DIVISIONS) as i32,
            y0: js_round(y * MICRO_DIVISIONS) as i32,
            z0: js_round((z - oz) * MICRO_DIVISIONS) as i32,
            x1: js_round((x + w - ox) * MICRO_DIVISIONS) as i32,
            y1: js_round((y + h) * MICRO_DIVISIONS) as i32,
            z1: js_round((z + d - oz) * MICRO_DIVISIONS) as i32,
            color,
        });
    }

    fn rim(&mut self, x: i32, y: i32, z: i32, w: i32, d: i32, color: u32) {
        self.box_op(x, y, z, w, 1, 1, color);
        self.box_op(x, y, z + d - 1, w, 1, 1, color);
        self.box_op(x, y, z, 1, 1, d, color);
        self.box_op(x + w - 1, y, z, 1, 1, d, color);
    }

    fn tree(&mut self, x: i32, y: i32, z: i32, id: i32) {
        self.box_op(x, y, z, 1, 3, 1, C_WOOD);
        let green = if id % 2 != 0 { C_LEAF } else { C_LEAF_LIGHT };
        self.box_op(x - 1, y + 2, z, 3, 2, 1, green);
        self.box_op(x, y + 2, z - 1, 1, 2, 3, green);
        self.box_op(x, y + 4, z, 1, 1, 1, green);
    }

    fn park(&mut self, parcel: &Parcel) {
        let (px, pz, pw, pd) = (parcel.x, parcel.z, parcel.w, parcel.d);
        let path_x = px + pw.div_euclid(2) - 1;
        let path_z = pz + pd.div_euclid(2) - 1;
        let large = pw.min(pd) >= 40;
        let path_w = if large { 4 } else { 2 };
        self.box_op(px, 1, pz, pw, 1, pd, C_PAVING);
        self.box_op(px + 1, 1, pz + 1, pw - 2, 1, pd - 2, C_GRASS);
        self.rim(px + 2, 1, pz + 2, pw - 4, pd - 4, C_STONE);
        self.box_op(path_x, 1, pz + 1, path_w, 1, pd - 2, C_STONE);
        self.box_op(px + 1, 1, path_z, pw - 2, 1, path_w, C_STONE);
        let spacing = if large { 9 } else { 5 };
        for tx in (px + 4..px + pw - 3).step_by(spacing) {
            for tz in (pz + 4..pz + pd - 3).step_by(spacing) {
                let tree_x = tx + (hash(tx, tz, 19, self.seed) * 3.0).floor() as i32;
                let tree_z = tz + (hash(tx, tz, 20, self.seed) * 3.0).floor() as i32;
                if (tree_x >= path_x - 1 && tree_x <= path_x + path_w)
                    || (tree_z >= path_z - 1 && tree_z <= path_z + path_w)
                {
                    continue;
                }
                let id = (hash(tx, tz, 21, self.seed) * 2.0).floor() as i32;
                self.tree(tree_x, 2, tree_z, id);
            }
        }
        let bench_w = if large { 3 } else { 2 };
        let bench_x = (px + pw - bench_w - 2).min(path_x + if large { 6 } else { 3 });
        for bench_z in [pz + 2, pz + pd - 3] {
            self.box_op(bench_x, 2, bench_z, bench_w, 1, 1, C_WOOD);
            self.micro_box(
                f64::from(bench_x),
                3.0,
                f64::from(bench_z) + 0.75,
                f64::from(bench_w),
                0.5,
                0.25,
                C_BRASS,
            );
        }
        if large {
            let pool_w = (f64::from(pw) * 0.28).floor() as i32;
            let pool_d = (f64::from(pd) * 0.48).floor() as i32;
            let pool_x = px + (f64::from(pw) * 0.16).floor() as i32;
            let pool_z = pz + (f64::from(pd) * 0.26).floor() as i32;
            self.box_op(pool_x, 1, pool_z, pool_w, 1, pool_d, C_GLASS);
            self.rim(pool_x, 2, pool_z, pool_w, pool_d, C_TEAL);
            self.box_op(pool_x, 2, path_z, pool_w, 1, 4, C_STONE);
        } else if pw >= 16 && pd >= 16 && hash(px, pz, 22, self.seed) < 0.4 {
            self.box_op(path_x - 1, 2, path_z - 1, 4, 1, 4, C_TEAL);
            self.box_op(path_x, 2, path_z, 2, 1, 2, C_GLASS);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn mass(&mut self, x: i32, z: i32, w: i32, d: i32, bottom: i32, top: i32, colors: Palette) {
        self.box_op(x, bottom, z, w, top - bottom, d, colors.wall);
        for y in (bottom + 3..top - 2).step_by(6) {
            for far in [false, true] {
                for u in (3..w - 3).step_by(5) {
                    let wz = z + if far { d - 1 } else { 0 };
                    self.box_op(x + u, y, wz, 2, 2, 1, C_GLASS);
                }
                for u in (3..d - 3).step_by(5) {
                    let wx = x + if far { w - 1 } else { 0 };
                    self.box_op(wx, y, z + u, 1, 2, 2, C_GLASS);
                }
            }
        }
        for y in (bottom + 9..top).step_by(12) {
            self.rim(x, y, z, w, d, colors.frame);
        }
        self.box_op(x, top, z, w, 2, d, colors.roof);
        self.rim(x, top + 2, z, w, d, colors.frame);
    }

    fn landmark(&mut self, parcel: &Parcel) {
        if parcel.district.landmark == Some(LandmarkKind::Park) {
            self.park(parcel);
            return;
        }
        let (px, pz, pw, pd) = (parcel.x, parcel.z, parcel.w, parcel.d);
        let (x, z, w, d) = (px + 5, pz + 5, pw - 10, pd - 10);
        let colors = PALETTES[parcel.district.palette];
        let seed = self.seed;
        let random = move |salt: i32| hash(px, pz, 300 + salt, seed);
        self.box_op(px, 1, pz, pw, 1, pd, C_PAVING);
        self.box_op(x - 2, 2, z - 2, w + 4, 2, d + 4, colors.frame);
        match parcel.district.landmark {
            Some(LandmarkKind::Hall) => {
                let along_x = w > d;
                let high = 17 + (random(0) * 10.0).floor() as i32;
                self.mass(x, z, w, d, 4, high, colors);
                let narrow = w.min(d);
                for step in 0..9 {
                    let inset = (step * narrow).div_euclid(20);
                    self.box_op(
                        x + if along_x { 0 } else { inset },
                        high + 2 + step,
                        z + if along_x { inset } else { 0 },
                        if along_x { w } else { w - inset * 2 },
                        1,
                        if along_x { d - inset * 2 } else { d },
                        if step % 3 != 0 { colors.roof } else { C_BRASS },
                    );
                }
                let span = if along_x { w } else { d };
                for t in (6..span - 6).step_by(12) {
                    self.box_op(
                        x + if along_x { t } else { 2 },
                        high + 11,
                        z + if along_x { 2 } else { t },
                        if along_x { 3 } else { w - 4 },
                        1,
                        if along_x { d - 4 } else { 3 },
                        C_GLASS,
                    );
                }
            }
            Some(LandmarkKind::Court) => {
                let wing = ((f64::from(w.min(d)) * 0.2).floor() as i32).max(10);
                let high = 28 + (random(0) * 18.0).floor() as i32;
                self.mass(x, z, w, wing, 4, high, colors);
                self.mass(x, z + d - wing, w, wing, 4, high, colors);
                self.mass(x, z + wing, wing, d - wing * 2, 4, high - 6, colors);
                self.mass(
                    x + w - wing,
                    z + wing,
                    wing,
                    d - wing * 2,
                    4,
                    high - 6,
                    colors,
                );
                self.box_op(
                    x + wing,
                    4,
                    z + wing,
                    w - wing * 2,
                    1,
                    d - wing * 2,
                    C_GRASS,
                );
                self.box_op(
                    x + w.div_euclid(2) - 3,
                    4,
                    z + wing,
                    6,
                    1,
                    d - wing * 2,
                    C_STONE,
                );
                for gate_z in [z, z + d - wing] {
                    self.box_op(x + w.div_euclid(2) - 4, 4, gate_z, 8, 9, wing, 0);
                    self.box_op(
                        x + w.div_euclid(2) - 5,
                        13,
                        gate_z,
                        10,
                        2,
                        wing,
                        colors.frame,
                    );
                }
                let cx = x + w.div_euclid(2);
                let cz = z + d.div_euclid(2);
                let pool_w = (w - wing * 2 - 4).min(18);
                let pool_d = (d - wing * 2 - 4).min(12);
                let pool_x = cx - pool_w.div_euclid(2);
                let pool_z = cz - pool_d.div_euclid(2);
                self.box_op(pool_x, 5, pool_z, pool_w, 1, pool_d, C_TEAL);
                self.box_op(
                    pool_x + 1,
                    5,
                    pool_z + 1,
                    pool_w - 2,
                    1,
                    pool_d - 2,
                    C_GLASS,
                );
                for tx in [x + wing + 3, x + w - wing - 4] {
                    for tz in (z + wing + 4..z + d - wing - 3).step_by(9) {
                        self.tree(tx, 5, tz, tz);
                    }
                }
            }
            Some(LandmarkKind::Gateway) if w >= 48 => {
                let tower_w = (f64::from(w) * 0.31).floor() as i32;
                let high = 82 + (random(0) * 24.0).floor() as i32;
                self.mass(x, z, tower_w, d, 4, high, colors);
                self.mass(x + w - tower_w, z, tower_w, d, 4, high, colors);
                let deck = (f64::from(high) * 0.64).floor() as i32;
                let deck_d = ((f64::from(d) * 0.34).floor() as i32).max(10);
                self.mass(
                    x + tower_w,
                    z + (d - deck_d).div_euclid(2),
                    w - tower_w * 2,
                    deck_d,
                    deck,
                    deck + 12,
                    colors,
                );
                self.box_op(
                    x + tower_w + 1,
                    deck + 13,
                    z + (d - deck_d).div_euclid(2) + 1,
                    w - tower_w * 2 - 2,
                    1,
                    deck_d - 2,
                    C_GRASS,
                );
                self.box_op(x + tower_w, 4, z, w - tower_w * 2, 1, d, C_STONE);
            }
            _ => {
                let high = 68 + (random(0) * 24.0).floor() as i32;
                for tier in 0..4 {
                    let inset_x = tier * ((f64::from(w) * 0.065).floor() as i32).max(4);
                    let inset_z = tier * ((f64::from(d) * 0.065).floor() as i32).max(4);
                    let bottom = if tier == 0 {
                        4
                    } else {
                        4 + ((high - 4) * tier).div_euclid(4) + 2
                    };
                    let top = 4 + ((high - 4) * (tier + 1)).div_euclid(4);
                    self.mass(
                        x + inset_x,
                        z + inset_z,
                        w - inset_x * 2,
                        d - inset_z * 2,
                        bottom,
                        top,
                        colors,
                    );
                    self.box_op(
                        x + inset_x + 2,
                        top + 1,
                        z + inset_z + 2,
                        w - inset_x * 2 - 4,
                        1,
                        3,
                        C_GRASS,
                    );
                    for tx in (x + inset_x + 5..x + w - inset_x - 5).step_by(12) {
                        self.tree(tx, top + 2, z + inset_z + 3, tx);
                    }
                }
            }
        }
    }

    fn split(&mut self, parcel: Parcel, level: i32) {
        let seed = self.seed;
        let random = move |salt: i32| hash(parcel.x, parcel.z, parcel.id + salt, seed);
        if level == 2
            && parcel.id == parcel.district.landmark_id
            && parcel.district.landmark.is_some()
            && parcel.w.min(parcel.d) >= 44
        {
            self.parcels.push(Parcel {
                landmark: true,
                ..parcel
            });
            return;
        }
        let ratio = f64::from(parcel.w) / f64::from(parcel.d);
        let along_x = ratio > 1.3 || (ratio > 0.77 && random(5) > 0.5);
        let length = if along_x { parcel.w } else { parcel.d };
        let stop = parcel.district.lot_size * (1.0 + random(6) * 0.35);
        let road = if level < 2 {
            5 + (random(7) * 3.0).floor() as i32
        } else if level < 4 {
            4
        } else {
            2 + (random(8) * 2.0).floor() as i32
        };
        if (f64::from(parcel.w) <= stop && f64::from(parcel.d) <= stop) || length < 23 || level > 8
        {
            self.parcels.push(parcel);
            return;
        }
        let cut = (length - road - 10)
            .min((f64::from(length) * (0.34 + random(9) * 0.32)).floor() as i32)
            .max(10);
        let remainder = length - cut - road;
        if remainder < 10 {
            self.parcels.push(parcel);
            return;
        }
        if road >= 4 {
            let run = if along_x { parcel.d } else { parcel.w };
            for t in (2..run - 2).step_by(6) {
                let x = if along_x {
                    parcel.x + cut + road.div_euclid(2)
                } else {
                    parcel.x + t
                };
                let z = if along_x {
                    parcel.z + t
                } else {
                    parcel.z + cut + road.div_euclid(2)
                };
                self.micro_box(
                    f64::from(x),
                    1.0,
                    f64::from(z),
                    if along_x { 0.5 } else { 2.0 },
                    0.25,
                    if along_x { 2.0 } else { 0.5 },
                    C_STONE,
                );
            }
        }
        self.split(
            Parcel {
                w: if along_x { cut } else { parcel.w },
                d: if along_x { parcel.d } else { cut },
                id: parcel.id * 2 + 1,
                ..parcel
            },
            level + 1,
        );
        self.split(
            Parcel {
                x: if along_x {
                    parcel.x + cut + road
                } else {
                    parcel.x
                },
                z: if along_x {
                    parcel.z
                } else {
                    parcel.z + cut + road
                },
                w: if along_x { remainder } else { parcel.w },
                d: if along_x { parcel.d } else { remainder },
                id: parcel.id * 2 + 2,
                ..parcel
            },
            level + 1,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn put_facade(
        &mut self,
        sx: i32,
        sz: i32,
        sw: i32,
        sd: i32,
        side: bool,
        far: bool,
        u: i32,
        y: i32,
        span: i32,
        high: i32,
        color: u32,
    ) {
        self.box_op(
            if side {
                sx + if far { sw - 1 } else { 0 }
            } else {
                sx + u
            },
            y,
            if side {
                sz + u
            } else {
                sz + if far { sd - 1 } else { 0 }
            },
            if side { 1 } else { span },
            high,
            if side { span } else { 1 },
            color,
        );
    }

    fn build_parcel(&mut self, parcel: &Parcel) {
        if parcel.x > self.origin_x + CHUNK_SIZE_X + 24
            || parcel.x + parcel.w < self.origin_x - 24
            || parcel.z > self.origin_z + CHUNK_SIZE_Z + 24
            || parcel.z + parcel.d < self.origin_z - 24
        {
            return;
        }
        let seed = self.seed;
        let random = move |salt: i32| hash(parcel.x, parcel.z, salt, seed);
        let (px, pz, pw, pd) = (parcel.x, parcel.z, parcel.w, parcel.d);
        let district = parcel.district;
        if parcel.landmark {
            self.landmark(parcel);
            return;
        }
        self.box_op(px, 1, pz, pw, 1, pd, C_PAVING);

        let park_chance = if district.kind == DistrictKind::Gardens {
            0.28
        } else {
            METROPOLIS_PARKS
        };
        if random(18) < park_chance {
            self.park(parcel);
            return;
        }

        if random(10) < 0.065 && pw > 12 && pd > 12 {
            self.box_op(px + 3, 2, pz + 3, pw - 6, 1, pd - 6, C_STONE);
            self.rim(px + 4, 3, pz + 4, pw - 8, pd - 8, C_TEAL);
            self.box_op(px + 5, 3, pz + 5, pw - 10, 1, pd - 10, C_GLASS);
            for dx in [2, pw - 3] {
                for dz in [2, pd - 3] {
                    self.tree(px + dx, 2, pz + dz, dx);
                }
            }
            return;
        }

        let family = match district.kind {
            DistrictKind::Business => 1,
            DistrictKind::Works => 3,
            _ => (random(11) * 6.0).floor() as i32,
        };
        let crown = match district.kind {
            DistrictKind::OldTown | DistrictKind::Works => 7,
            DistrictKind::Business => 1,
            DistrictKind::Civic if random(17) < 0.12 => (random(24) * 7.0).floor() as i32,
            _ => 5,
        };
        let palette_idx = if random(12) < 0.18 {
            (random(23) * PALETTES.len() as f64).floor() as usize
        } else {
            district.palette
        };
        let colors = PALETTES[palette_idx];
        let yard = if district.kind == DistrictKind::Gardens {
            ((f64::from(pw.min(pd)) * 0.16).floor() as i32).max(2)
        } else {
            1
        };
        let (x, z, w, d) = (px + yard, pz + yard, pw - yard * 2, pd - yard * 2);
        if yard > 1 {
            self.box_op(px + 1, 1, pz + 1, pw - 2, 1, pd - 2, C_GRASS);
            self.box_op(x, 1, z, w, 1, d, C_PAVING);
            self.tree(px + 2, 2, pz + 2, parcel.id);
        }

        let cx = f64::from(x) + f64::from(w) / 2.0;
        let cz = f64::from(z) + f64::from(d) / 2.0;
        let variation = smooth_field(cx, cz, 96.0, 240, self.seed);
        let dx = cx - district.centre_x;
        let dz = cz - district.centre_z;
        let centre = (-((dx * dx) / (district.radius_x * district.radius_x)
            + (dz * dz) / (district.radius_z * district.radius_z)))
            .exp();
        let cluster = ((centre - 0.18) / 0.7).clamp(0.0, 1.0);
        let base_height = match district.kind {
            DistrictKind::OldTown => 10.0 + variation * 12.0,
            DistrictKind::Gardens => 12.0 + variation * 10.0,
            DistrictKind::Works => 14.0 + variation * 14.0,
            DistrictKind::Terraces => 30.0 + variation * 28.0,
            DistrictKind::Civic => 25.0 + variation * 18.0,
            DistrictKind::Business => 24.0 + variation * 9.0 + cluster * 76.0,
        };
        let height =
            (js_round(base_height + (random(13) - 0.5) * 4.0) as i32).clamp(12, METROPOLIS_HEIGHT);
        let floor_height = 3 + (random(14) * 2.0).floor() as i32;
        let bay = 2 + (random(15) * 3.0).floor() as i32;
        let tiers = match district.kind {
            DistrictKind::OldTown | DistrictKind::Works | DistrictKind::Gardens => 1,
            _ => (1 + height.div_euclid(38)).min(3),
        };

        let mut sections = Vec::with_capacity(tiers as usize);
        let (mut sx, mut sz, mut sw, mut sd) = (x, z, w, d);
        let mut bottom = 5;

        self.box_op(x, 2, z, w, 3, d, colors.wall);
        for a in (2..w - 2).step_by(4) {
            self.box_op(x + a, 2, z, 2, 2, 1, C_DARK);
            self.box_op(x + a, 2, z + d - 1, 2, 2, 1, C_DARK);
            if family == 4 {
                self.box_op(x + a, 2, z + d - 2, 2, 2, 2, 0);
            }
        }
        self.box_op(x - 1, 5, z - 1, w + 2, 1, d + 2, colors.frame);

        for tier in 0..tiers {
            let top = if tier == tiers - 1 {
                height
            } else {
                (6.0 + f64::from(height - 6)
                    * (f64::from(tier + 1) / f64::from(tiers) + (random(80 + tier) - 0.5) * 0.15))
                    .floor() as i32
            };
            sections.push(Section {
                x: sx,
                z: sz,
                w: sw,
                d: sd,
                bottom,
                top: top + 2,
            });
            self.box_op(sx, bottom, sz, sw, top - bottom, sd, colors.wall);
            for face in 0..4 {
                let side = face >= 2;
                let far = face % 2 == 1;
                let length = if side { sd } else { sw };
                for y in (bottom + 1..top - 1).step_by(floor_height as usize) {
                    for u in 1..length - 1 {
                        let rib = (u + if family == 3 { tier } else { 0 }) % bay == 0;
                        if rib && family != 1 {
                            self.put_facade(
                                sx,
                                sz,
                                sw,
                                sd,
                                side,
                                far,
                                u,
                                y,
                                1,
                                floor_height.min(top - y),
                                colors.frame,
                            );
                            continue;
                        }
                        let lit = hash(px + u, pz + face, y, self.seed);
                        let glass_color = if lit < 0.12 {
                            C_BRASS
                        } else if lit < 0.32 {
                            C_GLASS
                        } else {
                            C_DARK
                        };
                        self.put_facade(
                            sx,
                            sz,
                            sw,
                            sd,
                            side,
                            far,
                            u,
                            y,
                            1,
                            (floor_height - 1).min(top - 1 - y),
                            glass_color,
                        );
                        if METROPOLIS_DETAIL > 0.0 && lit < METROPOLIS_DETAIL * 0.38 {
                            let mx = if side {
                                f64::from(sx) + if far { f64::from(sw) } else { -0.25 }
                            } else {
                                f64::from(sx + u)
                            };
                            let mz = if side {
                                f64::from(sz + u)
                            } else {
                                f64::from(sz) + if far { f64::from(sd) } else { -0.25 }
                            };
                            self.micro_box(
                                mx,
                                f64::from(y),
                                mz,
                                if side { 0.25 } else { 1.0 },
                                0.25,
                                if side { 1.0 } else { 0.25 },
                                colors.frame,
                            );
                        }
                    }
                    if family == 1 || family == 5 || (y - bottom - 1) % (floor_height * 3) == 0 {
                        self.put_facade(
                            sx,
                            sz,
                            sw,
                            sd,
                            side,
                            far,
                            0,
                            y - 1,
                            length,
                            1,
                            if family == 1 { colors.frame } else { C_CLAY },
                        );
                    }
                }
                for u in [0, length - 1] {
                    self.put_facade(
                        sx,
                        sz,
                        sw,
                        sd,
                        side,
                        far,
                        u,
                        bottom,
                        1,
                        top - bottom,
                        colors.frame,
                    );
                }
            }
            self.box_op(sx - 1, top, sz - 1, sw + 2, 1, sd + 2, C_CLAY);
            self.box_op(sx, top + 1, sz, sw, 1, sd, colors.roof);
            self.rim(sx, top + 2, sz, sw, sd, colors.frame);
            if METROPOLIS_DETAIL > 0.25 {
                let vent_count = 1 + (random(25 + tier) * 3.0).floor() as i32;
                for vent in 0..vent_count {
                    self.micro_box(
                        f64::from(sx + 1 + vent * 2),
                        f64::from(top + 2),
                        f64::from(sz + 1),
                        1.0,
                        0.5,
                        1.0,
                        C_SLATE,
                    );
                }
            }
            if tier < tiers - 1 {
                let shrink_x = if sw > 8 {
                    2 + (random(30 + tier) * 2.0).floor() as i32
                } else {
                    0
                };
                let shrink_z = if sd > 8 {
                    2 + (random(40 + tier) * 2.0).floor() as i32
                } else {
                    0
                };
                sx += (f64::from(shrink_x) * (0.25 + random(50 + tier) * 0.5)).floor() as i32;
                sz += (f64::from(shrink_z) * (0.25 + random(60 + tier) * 0.5)).floor() as i32;
                sw -= shrink_x;
                sd -= shrink_z;
                bottom = top + 2;
            }
        }

        let roof_y = height + 3;
        let rw = (sw - 4).max(3);
        let rd = (sd - 4).max(3);
        let roof_x = sx + (sw - rw).div_euclid(2);
        let roof_z = sz + (sd - rd).div_euclid(2);
        if crown == 0 || crown == 3 {
            let radius = (sw.min(sd).div_euclid(2) - 1).max(2);
            let centre_x = sx + sw.div_euclid(2);
            let centre_z = sz + sd.div_euclid(2);
            self.box_op(
                centre_x - radius,
                roof_y,
                centre_z - radius,
                radius * 2 + 1,
                2,
                radius * 2 + 1,
                colors.frame,
            );
            for dy in 0..=radius {
                let r_sq = (radius * radius - dy * dy).max(0);
                let radius_at_y = (f64::from(r_sq).sqrt().ceil() as i32
                    - if dy == radius { 0 } else { 1 })
                .max(0);
                for dx in -radius_at_y..=radius_at_y {
                    for dz in -radius_at_y..=radius_at_y {
                        if f64::from(dx.abs() + dz.abs()) <= f64::from(radius_at_y) * 1.55 {
                            self.box_op(
                                centre_x + dx,
                                roof_y + 2 + dy,
                                centre_z + dz,
                                1,
                                1,
                                1,
                                if crown == 3 { C_GOLD } else { colors.roof },
                            );
                        }
                    }
                }
            }
            self.box_op(centre_x, roof_y + radius + 3, centre_z, 1, 3, 1, C_BRASS);
            self.micro_box(
                f64::from(centre_x) + 0.25,
                f64::from(roof_y + radius + 6),
                f64::from(centre_z) + 0.25,
                0.5,
                2.0,
                0.5,
                colors.frame,
            );
        } else if crown == 2 || crown == 4 {
            let crown_height = if crown == 4 { 6 } else { 3 };
            self.box_op(roof_x, roof_y, roof_z, rw, crown_height, rd, C_DARK);
            for dx in [0, rw - 1] {
                for dz in [0, rd - 1] {
                    self.box_op(
                        roof_x + dx,
                        roof_y,
                        roof_z + dz,
                        1,
                        crown_height,
                        1,
                        colors.frame,
                    );
                }
            }
            for tier in 0..if crown == 2 { 3 } else { 1 } {
                let inset = tier.min(rw.min(rd).div_euclid(2) - 1);
                self.box_op(
                    roof_x - 1 + inset,
                    roof_y + crown_height + tier * 2,
                    roof_z - 1 + inset,
                    rw + 2 - inset * 2,
                    1,
                    rd + 2 - inset * 2,
                    colors.roof,
                );
                self.box_op(
                    roof_x + inset,
                    roof_y + crown_height + tier * 2 + 1,
                    roof_z + inset,
                    rw - inset * 2,
                    1,
                    rd - inset * 2,
                    colors.roof,
                );
            }
            self.box_op(
                roof_x + rw.div_euclid(2),
                roof_y + crown_height + if crown == 2 { 6 } else { 2 },
                roof_z + rd.div_euclid(2),
                1,
                3,
                1,
                C_BRASS,
            );
        } else if crown == 6 {
            let tw = ((f64::from(rw) * 0.6).floor() as i32).max(3);
            let td = ((f64::from(rd) * 0.55).floor() as i32).max(3);
            let th = 5 + (random(74) * 5.0).floor() as i32;
            self.box_op(roof_x, roof_y, roof_z, tw, th, td, colors.frame);
            for y in (roof_y + 1..roof_y + th - 1).step_by(2) {
                self.box_op(roof_x + 1, y, roof_z, tw - 2, 1, 1, C_DARK);
                self.box_op(roof_x + 1, y, roof_z + td - 1, tw - 2, 1, 1, C_DARK);
                self.box_op(roof_x + tw - 1, y, roof_z + 1, 1, 1, td - 2, C_DARK);
            }
            self.box_op(roof_x, roof_y + th, roof_z, tw, 1, td, colors.roof);
            self.box_op(roof_x + rw - 1, roof_y, roof_z + rd - 1, 1, 3, 1, C_BRASS);
            if METROPOLIS_DETAIL > 0.2 {
                self.micro_box(
                    f64::from(roof_x + rw) - 1.5,
                    f64::from(roof_y),
                    f64::from(roof_z),
                    0.5,
                    4.0,
                    0.5,
                    C_SLATE,
                );
            }
        } else if crown == 7 {
            let along_x = rw > rd;
            let narrow = rw.min(rd);
            for t in 0..=narrow.div_euclid(2) {
                self.box_op(
                    roof_x + if along_x { 0 } else { t },
                    roof_y + t,
                    roof_z + if along_x { t } else { 0 },
                    if along_x { rw } else { (rw - t * 2).max(1) },
                    1,
                    if along_x { (rd - t * 2).max(1) } else { rd },
                    colors.roof,
                );
            }
        } else {
            self.box_op(roof_x, roof_y, roof_z, rw, 2, rd, colors.frame);
            self.box_op(roof_x, roof_y + 2, roof_z, rw, 1, rd, colors.roof);
            if crown == 5 {
                self.box_op(roof_x, roof_y + 3, roof_z, rw, 1, 1, C_LEAF);
                self.box_op(roof_x, roof_y + 3, roof_z, 1, 1, rd, C_LEAF_LIGHT);
                self.box_op(
                    roof_x + rw - 1,
                    roof_y + 3,
                    roof_z + rd - 1,
                    1,
                    2,
                    1,
                    C_BRASS,
                );
            } else if METROPOLIS_DETAIL > 0.15 {
                self.micro_box(
                    f64::from(roof_x) + 0.5,
                    f64::from(roof_y + 3),
                    f64::from(roof_z) + 0.5,
                    1.5,
                    1.0,
                    1.0,
                    C_SLATE,
                );
                self.micro_box(
                    f64::from(roof_x + rw - 1),
                    f64::from(roof_y + 3),
                    f64::from(roof_z + rd - 1),
                    0.5,
                    f64::from(3 + (random(71) * 3.0).floor() as i32),
                    0.5,
                    C_BRASS,
                );
            }
        }

        if METROPOLIS_DETAIL > 0.3 && random(72) < 0.45 {
            for a in 1..w - 1 {
                self.micro_box(
                    f64::from(x + a),
                    4.0,
                    f64::from(z + d),
                    1.0,
                    0.5,
                    1.0,
                    if a % 3 != 0 {
                        colors.roof
                    } else {
                        colors.frame
                    },
                );
            }
        }
        if random(73) < 0.23 && pw > 14 {
            self.tree(px + pw - 2, 2, pz + 1, parcel.id);
        }
        self.buildings.push(Building {
            x,
            z,
            w,
            d,
            height,
            sections,
        });
    }

    fn build_bridges(&mut self) {
        let mut bridge_boxes = Vec::new();
        for a in &self.buildings {
            if hash(a.x, a.z, 90, self.seed) >= METROPOLIS_BRIDGES {
                continue;
            }
            let along_x = hash(a.x, a.z, 91, self.seed) > 0.5;
            let mut best: Option<&Building> = None;
            let mut distance = 16;
            for b in &self.buildings {
                let gap = if along_x {
                    b.x - a.x - a.w
                } else {
                    b.z - a.z - a.d
                };
                let overlap = if along_x {
                    (a.z + a.d).min(b.z + b.d) - a.z.max(b.z)
                } else {
                    (a.x + a.w).min(b.x + b.w) - a.x.max(b.x)
                };
                if gap >= 2 && gap < distance && overlap >= 5 {
                    best = Some(b);
                    distance = gap;
                }
            }
            let Some(best) = best else {
                continue;
            };
            let level = ((f64::from(a.height.min(best.height))
                * (0.4 + hash(a.x, a.z, 92, self.seed) * 0.3))
                .floor() as i32)
                .max(7);
            let Some(from) = a
                .sections
                .iter()
                .find(|s| level >= s.bottom && level < s.top)
            else {
                continue;
            };
            let Some(to) = best
                .sections
                .iter()
                .find(|s| level >= s.bottom && level < s.top)
            else {
                continue;
            };
            let low = if along_x {
                from.z.max(to.z)
            } else {
                from.x.max(to.x)
            };
            let high = if along_x {
                (from.z + from.d).min(to.z + to.d)
            } else {
                (from.x + from.w).min(to.x + to.w)
            };
            if high - low < 3 {
                continue;
            }
            let cross = (low + high - 3).div_euclid(2);
            distance = if along_x {
                to.x - from.x - from.w
            } else {
                to.z - from.z - from.d
            };
            let bridge_x = if along_x { from.x + from.w } else { cross };
            let bridge_z = if along_x { cross } else { from.z + from.d };
            let bridge_w = if along_x { distance } else { 3 };
            let bridge_d = if along_x { 3 } else { distance };
            bridge_boxes.push((bridge_x, level, bridge_z, bridge_w, 1, bridge_d, C_STONE));
            bridge_boxes.push((bridge_x, level + 3, bridge_z, bridge_w, 1, bridge_d, C_TEAL));
            for t in (0..distance).step_by(3) {
                for side in [0, 2] {
                    bridge_boxes.push((
                        bridge_x + if along_x { t } else { side },
                        level + 1,
                        bridge_z + if along_x { side } else { t },
                        1,
                        2,
                        1,
                        C_STONE,
                    ));
                }
            }
        }
        for (x, y, z, w, h, d, color) in bridge_boxes {
            self.box_op(x, y, z, w, h, d, color);
        }
    }
}

pub fn generate_chunk(seed: i64, cx: i32, cz: i32, include_details: bool) -> GeneratedChunk {
    let origin_x = centered_coordinate(
        f64::from(cx * CHUNK_SIZE_X),
        TORUS_SPAWN_X,
        f64::from(WORLD_X),
    ) as i32;
    let origin_z = centered_coordinate(
        f64::from(cz * CHUNK_SIZE_Z),
        TORUS_SPAWN_Z,
        f64::from(WORLD_Z),
    ) as i32;

    let mut builder = CopperBuilder {
        seed,
        origin_x,
        origin_z,
        include_details,
        parcels: Vec::new(),
        buildings: Vec::new(),
        solid_ops: Vec::new(),
        micro_ops: Vec::new(),
    };

    builder.box_op(origin_x, 0, origin_z, CHUNK_SIZE_X, 1, CHUNK_SIZE_Z, C_ROAD);

    let edge =
        |i: i32, axis: i32| i * REGION_SIZE - 120 + (hash(i, axis, 8, seed) * 44.0).floor() as i32;

    let rx_start = (origin_x + 120).div_euclid(REGION_SIZE) - 1;
    let rx_end = (origin_x + CHUNK_SIZE_X + 120).div_euclid(REGION_SIZE) + 1;
    let rz_start = (origin_z + 120).div_euclid(REGION_SIZE) - 1;
    let rz_end = (origin_z + CHUNK_SIZE_Z + 120).div_euclid(REGION_SIZE) + 1;

    for rx in rx_start..=rx_end {
        for rz in rz_start..=rz_end {
            let x = edge(rx, 0);
            let z = edge(rz, 1);
            let w = edge(rx + 1, 0) - x - 6;
            let d = edge(rz + 1, 1) - z - 6;
            if x > origin_x + CHUNK_SIZE_X + 32
                || x + w < origin_x - 32
                || z > origin_z + CHUNK_SIZE_Z + 32
                || z + d < origin_z - 32
            {
                continue;
            }
            builder.split(
                Parcel {
                    x,
                    z,
                    w,
                    d,
                    id: 1,
                    district: make_district(rx, rz, x, z, w, d, seed),
                    landmark: false,
                },
                0,
            );
        }
    }

    let parcels = std::mem::take(&mut builder.parcels);
    for parcel in &parcels {
        builder.build_parcel(parcel);
    }
    builder.build_bridges();

    let mut chunk = Chunk::empty();
    for op in &builder.solid_ops {
        let val = if op.color == 0 {
            0
        } else {
            world::color(op.color, 0)
        };
        for y in op.y0 as usize..op.y1 as usize {
            for z in op.z0 as usize..op.z1 as usize {
                for x in op.x0 as usize..op.x1 as usize {
                    chunk.cells[world::index(x, y, z)] = val;
                }
            }
        }
    }

    let mut details = Vec::new();
    for op in &builder.micro_ops {
        let micro_val = world::color(op.color, 0);
        for y in op.y0.max(0)..op.y1.min(2048) {
            for z in op.z0.max(0)..op.z1.min(128) {
                for x in op.x0.max(0)..op.x1.min(128) {
                    if x > op.x0
                        && x + 1 < op.x1
                        && y > op.y0
                        && y + 1 < op.y1
                        && z > op.z0
                        && z + 1 < op.z1
                    {
                        continue;
                    }
                    if chunk.cells
                        [world::index((x >> 3) as usize, (y >> 3) as usize, (z >> 3) as usize)]
                        != 0
                    {
                        continue;
                    }
                    details.push([x as u32, y as u32, z as u32, op.color]);
                    chunk.micro.insert([x, y, z], micro_val);
                }
            }
        }
    }

    let max_y = chunk
        .cells
        .as_chunks::<256>()
        .0
        .iter()
        .enumerate()
        .rev()
        .find(|(_, layer)| layer.iter().any(|&c| c != 0))
        .map_or(-1, |(y, _)| y as i32);

    GeneratedChunk {
        chunk,
        details,
        max_y,
    }
}
