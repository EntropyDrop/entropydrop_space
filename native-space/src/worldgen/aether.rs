use super::{GeneratedChunk, TORUS_SPAWN_X, TORUS_SPAWN_Z, WORLD_X, WORLD_Z, js_round};
use crate::world::{self, Chunk};
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

const CHUNK_SIZE_X: i32 = 16;
const CHUNK_SIZE_Y: i32 = 256;
const CHUNK_SIZE_Z: i32 = 16;
const LAYER: i32 = CHUNK_SIZE_X * CHUNK_SIZE_Z;

const M: f64 = 0.125;

const MAT_DEFAULT: u32 = 0;
const MAT_EMISSIVE: u32 = 151;

const C_STONE: u32 = 0x73777c;
const C_STRATA: u32 = 0x555c68;
const C_DEEP: u32 = 0x3b4350;
const C_SOIL: u32 = 0x61523b;
const C_GRASS: u32 = 0x627d36;
const C_MOSS: u32 = 0x435c33;
const C_LEAF: u32 = 0x365426;
const C_LIGHT_LEAF: u32 = 0x627833;
const C_LIMESTONE: u32 = 0xaaa38c;
const C_MASONRY: u32 = 0x757a7f;
const C_SHADOW: u32 = 0x343d4b;
const C_ROOF: u32 = 0x3c4656;
const C_WOOD: u32 = 0x68513b;
const C_BARK: u32 = 0x4d4030;
const C_GOLD: u32 = 0xa38b53;
const C_WATER: u32 = 0x398ea7;
const C_FOAM: u32 = 0x91ccd2;
const C_CYAN: u32 = 0x7ae1ef;
const C_VIOLET: u32 = 0xc091fc;
const C_WARM: u32 = 0xffcf83;
const C_PINK: u32 = 0xd283a7;

const AETHER_SCALE: f64 = 1.0;
const AETHER_DENSITY: f64 = 0.85;
const AETHER_CASTLES: f64 = 0.7;
const AETHER_FOREST: f64 = 0.7;
const AETHER_CRYSTALS: f64 = 0.65;
const AETHER_WATERFALLS: f64 = 0.7;
const AETHER_BRIDGES: f64 = 0.75;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    Citadel,
    Woodland,
    Village,
    Ruins,
    Sanctuary,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Landform {
    Spire,
    Mesa,
    Ridge,
    Cleft,
}

#[derive(Clone)]
struct AetherIsland {
    id: String,
    x: i32,
    z: i32,
    radius: f64,
    stretch: f64,
    angle: f64,
    altitude: i32,
    drop: i32,
    priority: f64,
    major: bool,
    biome: f64,
    role: Role,
    style: i32,
    rotation: i32,
    landform: Landform,
}

#[derive(Clone, Copy)]
struct AetherConfig {
    size_x: f64,
    size_y: f64,
    size_z: f64,
    offset_x: f64,
    offset_z: f64,
    y_cutoff: f64,
    seed: i32,
    aether_scale: f64,
    aether_density: f64,
    aether_castles: f64,
    aether_forest: f64,
    aether_crystals: f64,
    aether_waterfalls: f64,
    aether_bridges: f64,
}

#[derive(Clone, Copy)]
struct IslandSample {
    surface: i32,
    bottom: i32,
    radial: f64,
}

#[derive(Clone, Copy)]
struct Point3 {
    x: f64,
    y: f64,
    z: f64,
}

#[derive(Clone, Copy)]
struct Rect2 {
    x: f64,
    z: f64,
    w: f64,
    d: f64,
}

#[derive(Clone, Copy)]
struct Frame {
    x: f64,
    z: f64,
    rotation: i32,
}

#[inline]
fn hash(x: i32, z: i32, salt: i32, seed: i32) -> f64 {
    let mut h = ((seed as u32) ^ 0x9e37_79b9 ^ (x as u32)).wrapping_mul(0x85eb_ca6b);
    h = (h ^ (h >> 16) ^ (z as u32)).wrapping_mul(0xc2b2_ae35);
    h = (h ^ (h >> 13) ^ (salt as u32)).wrapping_mul(0x27d4_eb2f);
    h = (h ^ (h >> 15)).wrapping_mul(0x85eb_ca6b);
    ((h ^ (h >> 16)) as f64) / 4_294_967_296.0
}

#[inline]
fn noise(x: f64, z: f64, seed: i32, salt: i32) -> f64 {
    let ix_f = x.floor();
    let iz_f = z.floor();
    let ix = ix_f as i32;
    let iz = iz_f as i32;
    let dx = x - ix_f;
    let dz = z - iz_f;
    let u = dx * dx * (3.0 - 2.0 * dx);
    let v = dz * dz * (3.0 - 2.0 * dz);
    let a = hash(ix, iz, salt, seed);
    let b = hash(ix + 1, iz, salt, seed);
    let c = hash(ix, iz + 1, salt, seed);
    let d = hash(ix + 1, iz + 1, salt, seed);
    (a + (b - a) * u) * (1.0 - v) + (c + (d - c) * u) * v
}

#[inline]
fn fbm(x: f64, z: f64, seed: i32, salt: i32) -> f64 {
    noise(x, z, seed, salt) * 0.57
        + noise(x * 2.13 + 41.0, z * 2.13 - 17.0, seed, salt + 1) * 0.28
        + noise(x * 4.37 - 13.0, z * 4.37 + 57.0, seed, salt + 2) * 0.15
}

#[inline]
fn shade(color: u32, factor: f64) -> u32 {
    let channel = |shift: u32| -> u32 {
        js_round((((color >> shift) & 255) as f64 * factor).clamp(0.0, 255.0)) as u32
    };
    (channel(16) << 16) | (channel(8) << 8) | channel(0)
}

#[inline]
fn aether_char_rank(b: u8) -> u32 {
    match b {
        b'-' => 0,
        b':' => 1,
        b'0'..=b'9' => 2 + u32::from(b - b'0'),
        b'L' => 20,
        b'S' => 21,
        other => 100 + u32::from(other),
    }
}

fn compare_aether_id(a: &str, b: &str) -> std::cmp::Ordering {
    for (ba, bb) in a.bytes().zip(b.bytes()) {
        let cmp = aether_char_rank(ba).cmp(&aether_char_rank(bb));
        if cmp != std::cmp::Ordering::Equal {
            return cmp;
        }
    }
    a.len().cmp(&b.len())
}

fn aether_plan_bounds(config: &AetherConfig, margin: f64, major: bool) -> (i32, i32, i32, i32) {
    let pitch = if major { 168.0 } else { 52.0 } * config.aether_scale.clamp(0.75, 1.35);
    (
        ((config.offset_x - config.size_x / 2.0 - margin) / pitch).floor() as i32 - 1,
        ((config.offset_x + config.size_x / 2.0 + margin) / pitch).ceil() as i32 + 1,
        ((config.offset_z - config.size_z / 2.0 - margin) / pitch).floor() as i32 - 1,
        ((config.offset_z + config.size_z / 2.0 + margin) / pitch).ceil() as i32 + 1,
    )
}

struct AetherPlanner<'a> {
    config: &'a AetherConfig,
    scale: f64,
    density: f64,
    major_pitch: f64,
    minor_pitch: f64,
    major_cache: HashMap<(i32, i32), AetherIsland>,
    minor_cache: HashMap<(i32, i32), AetherIsland>,
}

impl<'a> AetherPlanner<'a> {
    fn new(config: &'a AetherConfig) -> Self {
        let scale = config.aether_scale.clamp(0.75, 1.35);
        Self {
            config,
            scale,
            density: config.aether_density.clamp(0.0, 1.0),
            major_pitch: 168.0 * scale,
            minor_pitch: 52.0 * scale,
            major_cache: HashMap::new(),
            minor_cache: HashMap::new(),
        }
    }

    fn make(&mut self, ix: i32, iz: i32, major: bool) -> AetherIsland {
        let key = (ix, iz);
        if let Some(found) = if major {
            self.major_cache.get(&key)
        } else {
            self.minor_cache.get(&key)
        } {
            return found.clone();
        }
        let seed = self.config.seed;
        let r = |salt: i32| hash(ix, iz, salt + if major { 0 } else { 500 }, seed);
        let pitch = if major {
            self.major_pitch
        } else {
            self.minor_pitch
        };
        let x = js_round((ix as f64 + (r(1) - 0.5) * 0.84) * pitch) as i32;
        let z = js_round((iz as f64 + (r(2) - 0.5) * 0.84) * pitch) as i32;
        let biome = fbm(x as f64 / 850.0, z as f64 / 850.0, seed, 40);
        let population = fbm(x as f64 / 530.0 + 21.0, z as f64 / 530.0 - 37.0, seed, 70);
        let role = if major && r(4) < self.config.aether_castles {
            Role::Citadel
        } else if population > 0.58 && r(5) < 0.6 {
            Role::Village
        } else if r(6) < 0.26 {
            Role::Ruins
        } else if r(7) < 0.3 {
            Role::Sanctuary
        } else {
            Role::Woodland
        };
        let landform = match (r(16) * 4.0).floor() as i32 {
            0 => Landform::Spire,
            1 => Landform::Mesa,
            2 => Landform::Ridge,
            _ => Landform::Cleft,
        };
        let island = AetherIsland {
            id: format!("{}:{}:{}", if major { 'L' } else { 'S' }, ix, iz),
            x,
            z,
            radius: (if major {
                40.0 + r(8) * 15.0
            } else {
                10.0 + r(8) * 10.0
            }) * self.scale,
            stretch: 0.75 + r(9) * 0.35,
            angle: r(10) * std::f64::consts::PI * 2.0,
            altitude: (if major { 69.0 } else { 49.0 }
                + r(11) * if major { 13.0 } else { 25.0 }
                + (biome - 0.5) * 12.0)
                .floor() as i32,
            drop: (if major { 39.0 } else { 23.0 } + r(12) * if major { 19.0 } else { 14.0 })
                .floor() as i32,
            priority: r(13),
            major,
            biome,
            role,
            style: (r(14) * 4.0).floor() as i32,
            rotation: (r(15) * 4.0).floor() as i32,
            landform,
        };
        if major {
            self.major_cache.insert(key, island.clone());
        } else {
            self.minor_cache.insert(key, island.clone());
        }
        island
    }

    fn major_present(&mut self, ix: i32, iz: i32) -> bool {
        let a = self.make(ix, iz, true);
        if a.priority
            > self.density
                * (0.6
                    + fbm(
                        a.x as f64 / 1100.0,
                        a.z as f64 / 1100.0,
                        self.config.seed,
                        101,
                    ) * 0.45)
        {
            return false;
        }
        for j in (iz - 1)..=(iz + 1) {
            for i in (ix - 1)..=(ix + 1) {
                let b = self.make(i, j, true);
                if b.priority < a.priority
                    && ((b.x - a.x) as f64).hypot((b.z - a.z) as f64)
                        < a.radius + b.radius + 20.0 * self.scale
                {
                    return false;
                }
            }
        }
        true
    }

    fn minor_present(&mut self, ix: i32, iz: i32) -> bool {
        let a = self.make(ix, iz, false);
        if a.priority
            > self.density
                * (0.48
                    + fbm(
                        a.x as f64 / 330.0,
                        a.z as f64 / 330.0,
                        self.config.seed,
                        110,
                    ) * 0.62)
        {
            return false;
        }
        let mx = js_round(a.x as f64 / self.major_pitch) as i32;
        let mz = js_round(a.z as f64 / self.major_pitch) as i32;
        for j in (mz - 1)..=(mz + 1) {
            for i in (mx - 1)..=(mx + 1) {
                let b = self.make(i, j, true);
                if self.major_present(i, j)
                    && ((a.x - b.x) as f64).hypot((a.z - b.z) as f64)
                        < a.radius + b.radius + 8.0 * self.scale
                {
                    return false;
                }
            }
        }
        for j in (iz - 1)..=(iz + 1) {
            for i in (ix - 1)..=(ix + 1) {
                let b = self.make(i, j, false);
                if b.priority < a.priority
                    && ((b.x - a.x) as f64).hypot((b.z - a.z) as f64)
                        < a.radius + b.radius + 7.0 * self.scale
                {
                    return false;
                }
            }
        }
        true
    }
}

fn plan_aether_world(config: &AetherConfig, margin: f64) -> Vec<AetherIsland> {
    let mut planner = AetherPlanner::new(config);
    let mut islands = Vec::new();
    for major in [true, false] {
        let (x0, x1, z0, z1) = aether_plan_bounds(config, margin, major);
        for z in z0..=z1 {
            for x in x0..=x1 {
                let present = if major {
                    planner.major_present(x, z)
                } else {
                    planner.minor_present(x, z)
                };
                if present {
                    islands.push(planner.make(x, z, major));
                }
            }
        }
    }
    islands.sort_by(|a, b| compare_aether_id(&a.id, &b.id));
    islands
}

fn sample_aether_island(island: &AetherIsland, x: f64, z: f64, seed: i32) -> Option<IslandSample> {
    let wx = x + (fbm(x / 31.0, z / 31.0, seed, 150) - 0.5) * 7.0;
    let wz = z + (fbm(x / 27.0 + 17.0, z / 27.0, seed, 160) - 0.5) * 7.0;
    let dx = wx - island.x as f64;
    let dz = wz - island.z as f64;
    let ca = island.angle.cos();
    let sa = island.angle.sin();
    let u = (dx * ca + dz * sa) / island.radius;
    let v = (-dx * sa + dz * ca) / (island.radius * island.stretch);
    let radial = u.hypot(v);
    let lobes = 3.0 + (hash(island.x, island.z, 175, seed) * 4.0).floor();
    let phase = hash(island.x, island.z, 176, seed) * std::f64::consts::PI * 2.0;
    let outline = 0.92
        + (fbm(x / 12.0, z / 12.0, seed, 170) - 0.5) * 0.24
        + (v.atan2(u) * lobes + phase).sin() * 0.055;
    if radial > outline {
        return None;
    }
    if !island.major && island.landform == Landform::Cleft && (u + 0.13).abs() < 0.12 && v > 0.22 {
        return None;
    }
    let inner = if island.role == Role::Citadel {
        0.6
    } else {
        0.22
    };
    let terraces = ((fbm(x / 17.0, z / 17.0, seed, 180) - 0.4) * 8.0).floor();
    let surface =
        island.altitude + js_round(terraces * ((radial - inner) / 0.3).clamp(0.0, 1.0)) as i32;
    let root1 = (1.0 - (u + 0.18).hypot(v - 0.13)).clamp(0.0, 1.0);
    let root2 = (1.0 - ((u - 0.32) * 1.7).hypot((v + 0.18) * 1.8)).clamp(0.0, 1.0);
    let keel = match island.landform {
        Landform::Mesa => (1.0 - radial).clamp(0.0, 1.0).powf(0.22) * 0.72,
        Landform::Ridge => {
            (1.0 - v.abs() * 1.2).clamp(0.0, 1.0) * (1.0 - u.abs()).clamp(0.0, 1.0).powf(0.4)
        }
        Landform::Cleft => (1.0 - (u + 0.38).hypot(v) * 1.45)
            .clamp(0.0, 1.0)
            .max((1.0 - (u - 0.35).hypot(v - 0.15) * 1.6).clamp(0.0, 1.0))
            .powf(0.6),
        Landform::Spire => root1.powf(0.65).max(root2.powf(0.8) * 0.92),
    };
    let fracture = fbm(x / 6.0, z / 6.0, seed, 190);
    let bottom =
        3.max((surface as f64 - 4.0 - island.drop as f64 * keel - fracture * 6.0).floor() as i32);
    Some(IslandSample {
        surface,
        bottom,
        radial,
    })
}

fn aether_bridge_shore(a: &AetherIsland, b: &AetherIsland, seed: i32) -> Point3 {
    let length = ((b.x - a.x) as f64).hypot((b.z - a.z) as f64);
    let dx = (b.x - a.x) as f64 / length;
    let dz = (b.z - a.z) as f64 / length;
    let mut result = Point3 {
        x: a.x as f64,
        y: a.altitude as f64,
        z: a.z as f64,
    };
    let mut t = 0.0_f64;
    while t < a.radius * 1.3 {
        let x = js_round(a.x as f64 + dx * t);
        let z = js_round(a.z as f64 + dz * t);
        if sample_aether_island(a, x + dx * 3.0, z + dz * 3.0, seed).is_none() {
            break;
        }
        let y = sample_aether_island(a, x, z, seed).map_or(a.altitude, |s| s.surface) as f64;
        result = Point3 { x, y, z };
        t += 1.0;
    }
    result
}

struct RegionCtx {
    width: i32,
    depth: i32,
    ceiling: i32,
    ox: i32,
    oz: i32,
    seed: i32,
    include_details: bool,
    cells: Vec<u32>,
    micros: Vec<(i64, u32)>,
    micro_indices: HashMap<i64, usize>,
    frame: Option<Frame>,
    architectural_colors: Option<[(u32, u32); 3]>,
}

impl RegionCtx {
    fn new(ox: i32, oz: i32, seed: i32, include_details: bool) -> Self {
        Self {
            width: CHUNK_SIZE_X,
            depth: CHUNK_SIZE_Z,
            ceiling: CHUNK_SIZE_Y,
            ox,
            oz,
            seed,
            include_details,
            cells: vec![0; (LAYER * CHUNK_SIZE_Y) as usize],
            micros: Vec::new(),
            micro_indices: HashMap::new(),
            frame: None,
            architectural_colors: None,
        }
    }

    #[inline]
    fn map_color(&self, color: u32) -> u32 {
        if let Some(map) = self.architectural_colors {
            for (k, v) in map {
                if k == color {
                    return v;
                }
            }
        }
        color
    }

    #[inline]
    fn encode_cell(&self, color: u32, emission: f64) -> u32 {
        let c = self.map_color(color);
        if c == 0 {
            0
        } else {
            let mat = if emission > 0.0 {
                MAT_EMISSIVE
            } else {
                MAT_DEFAULT
            };
            world::color(c, mat)
        }
    }

    #[inline]
    fn transform(&self, x: f64, z: f64, w: f64, d: f64) -> Rect2 {
        let Some(frame) = self.frame else {
            return Rect2 { x, z, w, d };
        };
        let cx = frame.x;
        let cz = frame.z;
        match frame.rotation {
            1 => Rect2 {
                x: cx - z - d,
                z: cz + x,
                w: d,
                d: w,
            },
            2 => Rect2 {
                x: cx - x - w,
                z: cz - z - d,
                w,
                d,
            },
            3 => Rect2 {
                x: cx + z,
                z: cz - x - w,
                w: d,
                d: w,
            },
            _ => Rect2 {
                x: cx + x,
                z: cz + z,
                w,
                d,
            },
        }
    }

    #[inline]
    fn near(&self, x: f64, z: f64, w: f64, d: f64) -> bool {
        let ox = self.ox as f64;
        let oz = self.oz as f64;
        x < ox + self.width as f64 && x + w > ox && z < oz + self.depth as f64 && z + d > oz
    }

    #[allow(clippy::too_many_arguments)]
    fn fill_box(
        &mut self,
        x: f64,
        y: f64,
        z: f64,
        w: f64,
        h: f64,
        d: f64,
        color: u32,
        emission: f64,
    ) {
        let r = self.transform(x, z, w, d);
        let ox = self.ox as f64;
        let oz = self.oz as f64;
        let x0 = ((r.x - ox).floor() as i32).max(0);
        let x1 = ((r.x + r.w - ox).floor() as i32).min(self.width);
        let z0 = ((r.z - oz).floor() as i32).max(0);
        let z1 = ((r.z + r.d - oz).floor() as i32).min(self.depth);
        let y0 = (y.floor() as i32).max(0);
        let y1 = ((y + h).floor() as i32).min(self.ceiling);
        if x0 >= x1 || z0 >= z1 || y0 >= y1 {
            return;
        }
        let val = self.encode_cell(color, emission);
        for iy in y0..y1 {
            for iz in z0..z1 {
                let start = (x0 + iz * self.width + iy * LAYER) as usize;
                let end = (x1 + iz * self.width + iy * LAYER) as usize;
                self.cells[start..end].fill(val);
            }
        }
    }

    fn micro(&mut self, x: f64, y: f64, z: f64, color: u32, intensity: f64) {
        if !self.include_details {
            return;
        }
        let r = self.transform(x, z, M, M);
        let x = js_round(r.x * 8.0) / 8.0;
        let z = js_round(r.z * 8.0) / 8.0;
        let y = js_round(y * 8.0) / 8.0;
        let ox = self.ox as f64;
        let oz = self.oz as f64;
        let wf = self.width as f64;
        let df = self.depth as f64;
        let cf = self.ceiling as f64;
        if !self.near(x, z, M, M)
            || x < ox
            || z < oz
            || x + M > ox + wf
            || z + M > oz + df
            || y < 0.0
            || y + M > cf
        {
            return;
        }
        let key = js_round(
            (x - ox) * 8.0
                + (z - oz) * 8.0 * (self.width * 8) as f64
                + y * 8.0 * (LAYER * 64) as f64,
        ) as i64;
        let rgb = self.map_color(color) & 0xff_ffff;
        let mat = if intensity > 0.0 {
            MAT_EMISSIVE
        } else {
            MAT_DEFAULT
        };
        let encoded = rgb | (mat << 24);
        if let Some(&idx) = self.micro_indices.get(&key) {
            self.micros[idx].1 = encoded;
        } else {
            let idx = self.micros.len();
            self.micros.push((key, encoded));
            self.micro_indices.insert(key, idx);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn detail(
        &mut self,
        x: f64,
        y: f64,
        z: f64,
        w: f64,
        h: f64,
        d: f64,
        color: u32,
        emission: f64,
    ) {
        if !self.include_details {
            return;
        }
        let r = self.transform(x, z, w, d);
        if !self.near(r.x, r.z, r.w, r.d) || y >= self.ceiling as f64 || y + h <= 0.0 {
            return;
        }
        let mut iy = 0.0_f64;
        while iy < h {
            let mut iz = 0.0_f64;
            while iz < d {
                let mut ix = 0.0_f64;
                while ix < w {
                    if ix != 0.0 && iy != 0.0 && iz != 0.0 && ix + M < w && iy + M < h && iz + M < d
                    {
                        ix += M;
                        continue;
                    }
                    self.micro(x + ix, y + iy, z + iz, color, emission);
                    ix += M;
                }
                iz += M;
            }
            iy += M;
        }
    }

    fn stroke(&mut self, a: Point3, b: Point3, color: u32, emission: f64) {
        if !self.include_details
            || !self.near(
                a.x.min(b.x) - M,
                a.z.min(b.z) - M,
                (b.x - a.x).abs() + M * 2.0,
                (b.z - a.z).abs() + M * 2.0,
            )
        {
            return;
        }
        let length = (b.x - a.x)
            .abs()
            .max((b.y - a.y).abs())
            .max((b.z - a.z).abs());
        let mut t = 0.0_f64;
        while t <= length {
            let f = if length != 0.0 { t / length } else { 0.0 };
            self.micro(
                a.x + (b.x - a.x) * f,
                a.y + (b.y - a.y) * f,
                a.z + (b.z - a.z) * f,
                color,
                emission,
            );
            t += M;
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn cylinder(
        &mut self,
        x: f64,
        y: f64,
        z: f64,
        radius: i32,
        height: i32,
        color: u32,
        hollow: bool,
    ) {
        for dz in -radius..=radius {
            for dx in -radius..=radius {
                let distance = (dx as f64).hypot(dz as f64);
                if distance > radius as f64 + 0.3 || (hollow && distance < radius as f64 - 1.5) {
                    continue;
                }
                self.fill_box(
                    x + dx as f64,
                    y,
                    z + dz as f64,
                    1.0,
                    height as f64,
                    1.0,
                    color,
                    0.0,
                );
            }
        }
    }

    fn crystal(&mut self, x: f64, y: f64, z: f64, height: f64, radius: f64, violet: bool) {
        let color = if violet { C_VIOLET } else { C_CYAN };
        let r = self.transform(
            x - radius * 1.5,
            z - radius * 1.5,
            radius * 3.0 + 1.0,
            radius * 3.0 + 1.0,
        );
        if !self.near(r.x, r.z, r.w, r.d) {
            return;
        }
        self.fill_box(x, y, z, 1.0, (height * 0.4).floor(), 1.0, color, 1.1);
        if !self.include_details {
            return;
        }
        let extent = (radius * 1.5 * 8.0).ceil() / 8.0;
        let cross_section = |dy: f64| -> f64 {
            (radius * ((height - dy) / (height * 0.52)).min(1.0) * 1.35).max(0.0)
        };
        let mut dy = 0.0_f64;
        while dy < height {
            let limit = cross_section(dy);
            let next = cross_section(dy + M);
            let mut dz = -extent;
            while dz <= extent {
                let mut dx = -extent;
                while dx <= extent {
                    let distance = (dx + M / 2.0).abs() + (dz + M / 2.0).abs();
                    if distance > limit || (dy > 0.0 && distance + M < limit && distance < next) {
                        dx += M;
                        continue;
                    }
                    let lit = dx + dz > 0.0;
                    self.micro(
                        x + 0.5 + dx,
                        y + dy,
                        z + 0.5 + dz,
                        shade(color, if lit { 0.85 } else { 0.48 }),
                        if lit { 1.25 } else { 0.0 },
                    );
                    dx += M;
                }
                dz += M;
            }
            dy += M;
        }
        self.stroke(
            Point3 {
                x: x + 0.5,
                y: y + height * 0.48,
                z: z + radius * 1.35 + 0.5,
            },
            Point3 {
                x: x + 0.5,
                y: y + height - M,
                z: z + 0.5,
            },
            color,
            1.8,
        );
    }

    fn tree(&mut self, x: i32, y: i32, z: i32, tall: bool, salt: i32) {
        let seed = self.seed;
        let random = |s: i32| hash(x, z, salt + s, seed);
        let h = 5 + (random(1) * 5.0).floor() as i32;
        let radius = 2 + (random(2) * 2.0).floor() as i32;
        self.fill_box(
            x as f64, y as f64, z as f64, 1.0, h as f64, 1.0, C_BARK, 0.0,
        );
        if tall {
            for dy in 2..(h + 4) {
                let r = (((h + 4 - dy) as f64 * 0.42).floor() as i32).max(0);
                for dz in -r..=r {
                    for dx in -r..=r {
                        if ((dx.abs() + dz.abs()) as f64) <= r as f64 * 1.5 {
                            self.fill_box(
                                (x + dx) as f64,
                                (y + dy) as f64,
                                (z + dz) as f64,
                                1.0,
                                1.0,
                                1.0,
                                if dy % 3 != 0 { C_LEAF } else { C_LIGHT_LEAF },
                                0.0,
                            );
                        }
                    }
                }
            }
        } else {
            for branch in 0..3 {
                let bx = x + js_round((random(10 + branch) - 0.5) * 5.0) as i32;
                let bz = z + js_round((random(20 + branch) - 0.5) * 5.0) as i32;
                let by = y + h - 2 + branch;
                self.fill_box(
                    x.min(bx) as f64,
                    by as f64,
                    z.min(bz) as f64,
                    ((x - bx).abs() + 1) as f64,
                    1.0,
                    ((z - bz).abs() + 1) as f64,
                    C_BARK,
                    0.0,
                );
                for dy in -1..=2 {
                    for dz in -radius..=radius {
                        for dx in -radius..=radius {
                            if ((dx * dx + dz * dz) as f64) / ((radius * radius) as f64)
                                + ((dy * dy) as f64) / 5.0
                                > 1.3 + random(30 + dx + dz * 11) * 0.3
                            {
                                continue;
                            }
                            self.fill_box(
                                (bx + dx) as f64,
                                (by + dy) as f64,
                                (bz + dz) as f64,
                                1.0,
                                1.0,
                                1.0,
                                shade(
                                    if dy > 0 { C_LIGHT_LEAF } else { C_LEAF },
                                    0.85 + random(dx + dz * 7 + dy * 13 + 50) * 0.3,
                                ),
                                0.0,
                            );
                        }
                    }
                }
            }
        }
    }

    fn cottage(&mut self, x: i32, y: i32, z: i32, salt: i32) {
        let w = 5 + salt % 3;
        let d = 6 + salt % 2;
        self.fill_box(
            x as f64,
            (y - 3) as f64,
            z as f64,
            w as f64,
            3.0,
            d as f64,
            C_MASONRY,
            0.0,
        );
        self.fill_box(
            x as f64,
            y as f64,
            z as f64,
            w as f64,
            5.0,
            d as f64,
            C_LIMESTONE,
            0.0,
        );
        self.fill_box(
            (x + 1) as f64,
            (y + 1) as f64,
            (z + 1) as f64,
            (w - 2) as f64,
            3.0,
            (d - 2) as f64,
            0,
            0.0,
        );
        self.fill_box(
            (x + 2) as f64,
            y as f64,
            (z + d - 1) as f64,
            1.0,
            3.0,
            1.0,
            C_WOOD,
            0.0,
        );
        let mut u = 1;
        while u < w - 1 {
            self.fill_box(
                (x + u) as f64,
                (y + 2) as f64,
                (z + d - 1) as f64,
                1.0,
                1.0,
                1.0,
                C_WARM,
                0.8,
            );
            u += 3;
        }
        for dy in 0..5 {
            let inset = (dy as f64 * 0.7).floor() as i32;
            if w + 2 - inset * 2 > 0 {
                self.fill_box(
                    (x - 1 + inset) as f64,
                    (y + 5 + dy) as f64,
                    (z - 1) as f64,
                    (w + 2 - inset * 2) as f64,
                    1.0,
                    (d + 2) as f64,
                    if salt % 2 != 0 { C_ROOF } else { C_WOOD },
                    0.0,
                );
            }
        }
        self.fill_box(
            (x + w - 2) as f64,
            (y + 5) as f64,
            (z + 1) as f64,
            1.0,
            5.0,
            1.0,
            C_MASONRY,
            0.0,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn arch_window(&mut self, x: f64, y: f64, z: f64, w: i32, h: i32, glow: f64, color: u32) {
        for dy in 0..h {
            let inset = 0.max(dy - h + 3);
            let span = w - inset * 2;
            if span <= 0 {
                continue;
            }
            self.fill_box(
                x + inset as f64,
                y + dy as f64,
                z,
                span as f64,
                1.0,
                1.0,
                C_SHADOW,
                0.0,
            );
            self.detail(
                x + inset as f64 + 0.25,
                y + dy as f64 + 0.125,
                z + 1.0,
                (span as f64 - 0.5).max(0.125),
                0.75,
                M,
                color,
                glow,
            );
        }
        let step = 1.max((w as f64 / 2.0).floor() as i32);
        let mut u = 0;
        while u <= w {
            let sub = 0.max(if (u as f64) == (w as f64 / 2.0) { 1 } else { 2 });
            self.detail(
                x + u as f64 - M,
                y,
                z + 1.125,
                M,
                (h - sub) as f64,
                M,
                C_LIMESTONE,
                0.0,
            );
            u += step;
        }
    }

    fn tower(&mut self, x: i32, y: i32, z: i32, radius: i32, height: i32, salt: i32) {
        let xf = x as f64;
        let yf = y as f64;
        let zf = z as f64;
        self.cylinder(xf, yf - 4.0, zf, radius + 1, 6, C_MASONRY, false);
        self.cylinder(xf, yf + 2.0, zf, radius, height - 2, C_MASONRY, true);
        let mut dy = 6;
        while dy < height - 3 {
            self.cylinder(xf, (y + dy) as f64, zf, radius + 1, 1, C_LIMESTONE, true);
            self.arch_window(
                (x - 1) as f64,
                (y + dy + 1) as f64,
                (z + radius) as f64,
                3,
                5,
                0.7,
                if (dy + salt) % 3 != 0 { C_WARM } else { C_CYAN },
            );
            self.fill_box(
                (x + radius) as f64,
                (y + dy + 2) as f64,
                zf,
                1.0,
                3.0,
                1.0,
                C_SHADOW,
                0.0,
            );
            self.detail(
                (x + radius + 1) as f64,
                (y + dy) as f64 + 2.25,
                zf + 0.25,
                M,
                1.5,
                0.5,
                C_WARM,
                0.8,
            );
            self.fill_box(
                (x - radius) as f64,
                (y + dy + 2) as f64,
                zf,
                1.0,
                3.0,
                1.0,
                C_SHADOW,
                0.0,
            );
            self.detail(
                (x - radius) as f64 - M,
                (y + dy) as f64 + 2.25,
                zf + 0.25,
                M,
                1.5,
                0.5,
                C_WARM,
                0.8,
            );
            dy += 7;
        }
        self.cylinder(
            xf,
            (y + height) as f64,
            zf,
            radius + 1,
            2,
            C_LIMESTONE,
            false,
        );
        let spire = 10 + radius * 2 + salt % 6;
        for dy in 0..spire {
            let r = 0.max(((radius + 1) as f64 * (1.0 - dy as f64 / spire as f64)).floor() as i32);
            self.cylinder(
                xf,
                (y + height + 2 + dy) as f64,
                zf,
                r,
                1,
                if dy % 6 != 0 { C_ROOF } else { C_GOLD },
                false,
            );
        }
        self.detail(
            xf + 0.375,
            (y + height + spire + 2) as f64,
            zf + 0.375,
            0.25,
            3.0,
            0.25,
            C_GOLD,
            0.0,
        );
        for (dx, dz) in [(radius, 0), (-radius, 0), (0, radius), (0, -radius)] {
            self.fill_box(
                (x + dx) as f64,
                (y + height - 1) as f64,
                (z + dz) as f64,
                1.0,
                4.0,
                1.0,
                C_LIMESTONE,
                0.0,
            );
        }
    }

    fn castle(&mut self, island: &AetherIsland) {
        self.frame = Some(Frame {
            x: island.x as f64,
            z: island.z as f64,
            rotation: island.rotation,
        });
        let b = island.altitude;
        let bf = b as f64;
        let seed = self.seed;
        let rand = |s: i32| hash(island.x, island.z, s, seed);
        const PALETTES: [[u32; 3]; 4] = [
            [0x757a7f, 0xaaa38c, 0x3c4656],
            [0x8b806d, 0xb8a582, 0x445458],
            [0x69717b, 0x969dac, 0x494158],
            [0x807b70, 0xb4b095, 0x5e4940],
        ];
        let stone_palette = PALETTES[(rand(309) * 4.0).floor() as usize];
        self.architectural_colors = Some([
            (C_MASONRY, stone_palette[0]),
            (C_LIMESTONE, stone_palette[1]),
            (C_ROOF, stone_palette[2]),
        ]);
        let w = if island.style == 0 {
            22
        } else if island.style == 1 {
            12
        } else {
            16
        };
        let d = if island.style == 0 {
            18
        } else if island.style == 1 {
            28
        } else {
            22 + (rand(308) * 3.0).floor() as i32 * 2
        };
        let wall_height =
            if island.style == 0 { 17 } else { 23 } + (rand(310) * 10.0).floor() as i32;
        self.fill_box(
            (-w / 2 - 2) as f64,
            (b - 2) as f64,
            (-d / 2 - 3) as f64,
            (w + 4) as f64,
            6.0,
            (d + 6) as f64,
            C_MASONRY,
            0.0,
        );
        self.fill_box(
            (-w / 2) as f64,
            (b + 4) as f64,
            (-d / 2) as f64,
            w as f64,
            wall_height as f64,
            d as f64,
            C_MASONRY,
            0.0,
        );
        self.fill_box(
            (-w / 2 + 2) as f64,
            (b + 5) as f64,
            (-d / 2 + 2) as f64,
            (w - 4) as f64,
            (wall_height - 2) as f64,
            (d - 4) as f64,
            0,
            0.0,
        );
        for dy in 0..8 {
            let cut = 0.max(dy - 5);
            self.fill_box(
                (-2 + cut) as f64,
                (b + 4 + dy) as f64,
                (d / 2 - 2) as f64,
                (4 - cut * 2) as f64,
                1.0,
                2.0,
                0,
                0.0,
            );
        }
        let mut x = -w / 2 + 1;
        while x < w / 2 {
            self.arch_window(
                x as f64,
                (b + 15) as f64,
                (d / 2 - 1) as f64,
                3,
                8,
                1.0,
                C_CYAN,
            );
            x += 5;
        }
        let mut z = -d / 2;
        while z < d / 2 {
            self.fill_box(
                (-w / 2 - 2) as f64,
                bf,
                z as f64,
                2.0,
                (wall_height + 5) as f64,
                2.0,
                C_LIMESTONE,
                0.0,
            );
            self.fill_box(
                (w / 2) as f64,
                bf,
                z as f64,
                2.0,
                (wall_height + 5) as f64,
                2.0,
                C_LIMESTONE,
                0.0,
            );
            self.fill_box(
                (w / 2 - 1) as f64,
                (b + 9) as f64,
                (z + 2) as f64,
                1.0,
                8.0,
                2.0,
                C_SHADOW,
                0.0,
            );
            self.detail(
                (w / 2) as f64,
                bf + 9.25,
                z as f64 + 2.25,
                M,
                6.0,
                1.25,
                C_CYAN,
                0.75,
            );
            for j in 0..5 {
                self.fill_box(
                    (w / 2 + j) as f64,
                    (b + 15 - j) as f64,
                    z as f64,
                    1.0,
                    2.0,
                    2.0,
                    C_LIMESTONE,
                    0.0,
                );
                self.fill_box(
                    (-w / 2 - j - 1) as f64,
                    (b + 15 - j) as f64,
                    z as f64,
                    1.0,
                    2.0,
                    2.0,
                    C_LIMESTONE,
                    0.0,
                );
            }
            self.fill_box(
                (w / 2 + 4) as f64,
                bf,
                z as f64,
                2.0,
                13.0,
                2.0,
                C_MASONRY,
                0.0,
            );
            self.fill_box(
                (-w / 2 - 6) as f64,
                bf,
                z as f64,
                2.0,
                13.0,
                2.0,
                C_MASONRY,
                0.0,
            );
            z += 6;
        }
        let roof_rows = if island.style == 0 { 2 } else { 11 };
        for dy in 0..roof_rows {
            let inset = (dy as f64 * 0.7).floor() as i32;
            if w + 2 > inset * 2 {
                self.fill_box(
                    (-w / 2 - 1 + inset) as f64,
                    (b + wall_height + 4 + dy) as f64,
                    (-d / 2 - 1) as f64,
                    (w + 2 - inset * 2) as f64,
                    1.0,
                    (d + 2) as f64,
                    if dy % 4 != 0 { C_ROOF } else { C_GOLD },
                    0.0,
                );
            }
        }
        if island.style == 0 {
            let mut x = -w / 2;
            while x < w / 2 {
                self.fill_box(
                    x as f64,
                    (b + wall_height + 6) as f64,
                    (-d / 2) as f64,
                    1.0,
                    2.0,
                    1.0,
                    C_LIMESTONE,
                    0.0,
                );
                self.fill_box(
                    x as f64,
                    (b + wall_height + 6) as f64,
                    (d / 2) as f64,
                    1.0,
                    2.0,
                    1.0,
                    C_LIMESTONE,
                    0.0,
                );
                x += 3;
            }
        }
        let rose_y = (b + wall_height - 1) as f64;
        if self.include_details {
            let mut v = -2.5_f64;
            while v <= 2.5 {
                let mut u = -2.5_f64;
                while u <= 2.5 {
                    let r = u.hypot(v);
                    if r > 2.5 {
                        u += M;
                        continue;
                    }
                    let spoke = (v.atan2(u) * 4.0).sin().abs() < 0.18;
                    let border = r > 2.2 || spoke;
                    self.micro(
                        u,
                        rose_y + v,
                        (d / 2) as f64 + M,
                        if border {
                            C_LIMESTONE
                        } else if u * v > 0.0 {
                            C_CYAN
                        } else {
                            C_VIOLET
                        },
                        if border { 0.0 } else { 1.2 },
                    );
                    u += M;
                }
                v += M;
            }
        }
        let towers = (4 + island.style) as usize;
        const POSITIONS: [(i32, i32, i32); 7] = [
            (-11, -11, 4),
            (11, -9, 4),
            (-11, 11, 3),
            (11, 12, 3),
            (0, -7, 4),
            (-18, 0, 3),
            (18, -2, 3),
        ];
        for (i, &(px, pz, radius)) in POSITIONS.iter().take(towers).enumerate() {
            let ii = i as i32;
            let x = px + (rand(335 + ii) * 3.0).floor() as i32 - 1;
            let z = pz + (rand(345 + ii) * 3.0).floor() as i32 - 1;
            let height = if i == 0 {
                45 + (rand(330) * 10.0).floor() as i32
            } else {
                25 + (rand(331 + ii) * 17.0).floor() as i32
            };
            self.tower(x, b, z, radius, height, ii + island.style);
        }
        struct Wing {
            x: i32,
            z: i32,
            w: i32,
            d: i32,
            h: i32,
        }
        let mut wings = vec![
            Wing {
                x: w / 2 + 5,
                z: -13,
                w: 9 + (rand(390) * 5.0).floor() as i32,
                d: 18,
                h: 13 + (rand(391) * 5.0).floor() as i32,
            },
            Wing {
                x: -w / 2 - 16,
                z: 1,
                w: 12,
                d: 13 + (rand(392) * 6.0).floor() as i32,
                h: 10 + (rand(393) * 5.0).floor() as i32,
            },
        ];
        if island.style > 1 {
            wings.push(Wing {
                x: -12,
                z: -27,
                w: 25,
                d: 9,
                h: 12,
            });
        }
        for wing in wings {
            self.fill_box(
                (wing.x - 1) as f64,
                (b - 5) as f64,
                (wing.z - 1) as f64,
                (wing.w + 2) as f64,
                7.0,
                (wing.d + 2) as f64,
                C_MASONRY,
                0.0,
            );
            self.fill_box(
                wing.x as f64,
                (b + 2) as f64,
                wing.z as f64,
                wing.w as f64,
                wing.h as f64,
                wing.d as f64,
                C_MASONRY,
                0.0,
            );
            self.fill_box(
                (wing.x + 2) as f64,
                (b + 3) as f64,
                (wing.z + 2) as f64,
                (wing.w - 4) as f64,
                (wing.h - 2) as f64,
                (wing.d - 4) as f64,
                0,
                0.0,
            );
            let mut u = 1;
            while u < wing.w - 2 {
                self.arch_window(
                    (wing.x + u) as f64,
                    (b + 5) as f64,
                    (wing.z + wing.d - 1) as f64,
                    3,
                    6,
                    0.65,
                    C_WARM,
                );
                u += 4;
            }
            for dy in 0..7 {
                let inset = (dy as f64 * 0.7).floor() as i32;
                if wing.w + 2 > inset * 2 {
                    self.fill_box(
                        (wing.x - 1 + inset) as f64,
                        (b + wing.h + 2 + dy) as f64,
                        (wing.z - 1) as f64,
                        (wing.w + 2 - inset * 2) as f64,
                        1.0,
                        (wing.d + 2) as f64,
                        C_ROOF,
                        0.0,
                    );
                }
            }
            self.fill_box(
                (wing.x - 1) as f64,
                (b + wing.h + 1) as f64,
                (wing.z - 1) as f64,
                (wing.w + 2) as f64,
                1.0,
                (wing.d + 2) as f64,
                C_LIMESTONE,
                0.0,
            );
        }
        let terrace_z = 22 + island.style % 2;
        let mut u = -19;
        while u <= 17 {
            self.fill_box(
                u as f64,
                (b - 3) as f64,
                terrace_z as f64,
                2.0,
                10.0,
                3.0,
                C_MASONRY,
                0.0,
            );
            for step in 0..3 {
                self.fill_box(
                    (u + 2 + step) as f64,
                    (b + 3 + step) as f64,
                    terrace_z as f64,
                    1.0,
                    1.0,
                    3.0,
                    C_LIMESTONE,
                    0.0,
                );
                self.fill_box(
                    (u + 5 - step) as f64,
                    (b + 3 + step) as f64,
                    terrace_z as f64,
                    1.0,
                    1.0,
                    3.0,
                    C_LIMESTONE,
                    0.0,
                );
            }
            u += 6;
        }
        self.fill_box(
            -19.0,
            (b + 7) as f64,
            terrace_z as f64,
            40.0,
            2.0,
            3.0,
            C_LIMESTONE,
            0.0,
        );
        let mut u = -19;
        while u < 21 {
            self.fill_box(
                u as f64,
                (b + 9) as f64,
                (terrace_z + 2) as f64,
                1.0,
                1.0,
                1.0,
                C_MASONRY,
                0.0,
            );
            u += 3;
        }
        self.tower(-20, b, terrace_z, 2, 17 + island.style, 5);
        self.tower(
            20,
            b,
            terrace_z,
            2,
            22 + (rand(398) * 7.0).floor() as i32,
            7,
        );
        self.cylinder(0.0, (b - 1) as f64, 22.0, 7, 1, C_LIMESTONE, false);
        let mut a = 0.0_f64;
        while a < std::f64::consts::PI * 2.0 {
            for r in [4.0_f64, 5.5_f64] {
                self.micro(a.cos() * r, bf, 22.0 + a.sin() * r, C_VIOLET, 0.8);
            }
            a += 0.025;
        }
        for i in 0..5 {
            self.fill_box(
                -3.0,
                (b + 3 - i) as f64,
                (d / 2 + i) as f64,
                6.0,
                1.0,
                1.0,
                C_LIMESTONE,
                0.0,
            );
        }
        self.frame = None;
        self.architectural_colors = None;
    }
}

fn generate_aether_region(config: &AetherConfig, include_details: bool) -> GeneratedChunk {
    let width = config.size_x.floor().max(1.0) as i32;
    let depth = config.size_z.floor().max(1.0) as i32;
    let ceiling = config.size_y.min(config.y_cutoff).floor().max(1.0) as i32;
    let ox = (config.offset_x - width as f64 / 2.0).floor() as i32;
    let oz = (config.offset_z - depth as f64 / 2.0).floor() as i32;
    let seed = config.seed;

    let mut ctx = RegionCtx::new(ox, oz, seed, include_details);
    let islands = plan_aether_world(config, 170.0);
    let visible_islands: Vec<AetherIsland> = islands
        .iter()
        .filter(|i| {
            ctx.near(
                i.x as f64 - i.radius - 8.0,
                i.z as f64 - i.radius - 8.0,
                i.radius * 2.0 + 16.0,
                i.radius * 2.0 + 16.0,
            )
        })
        .cloned()
        .collect();

    for island in &visible_islands {
        let radius = (island.radius + 6.0).ceil() as i32;
        for z in oz.max(island.z - radius)..(oz + depth).min(island.z + radius) {
            for x in ox.max(island.x - radius)..(ox + width).min(island.x + radius) {
                let Some(sample) = sample_aether_island(island, x as f64, z as f64, seed) else {
                    continue;
                };
                for y in sample.bottom..ceiling.min(sample.surface) {
                    let strata =
                        ((y as f64 + fbm(x as f64 / 21.0, z as f64 / 21.0, seed, 205) * 5.0) / 4.0)
                            .floor() as i32;
                    let fracture = noise(
                        x as f64 / 5.0 + y as f64 * 0.09,
                        z as f64 / 6.0 - y as f64 * 0.07,
                        seed,
                        208,
                    );
                    if y < sample.surface - 7 && y > sample.bottom + 3 && fracture > 0.83 {
                        continue;
                    }
                    let base = if y == sample.surface - 1 {
                        if island.biome > 0.53 { C_MOSS } else { C_GRASS }
                    } else if y > sample.surface - 4 {
                        C_SOIL
                    } else if strata % 6 == 0 {
                        C_STRATA
                    } else if y < sample.bottom + 4 {
                        C_DEEP
                    } else {
                        C_STONE
                    };
                    let factor = js_round(
                        (0.82
                            + hash(x, z, y + 200, seed) * 0.16
                            + noise(x as f64 / 7.0, z as f64 / 7.0, seed, strata) * 0.14)
                            * 16.0,
                    ) / 16.0;
                    let idx = ((x - ox) + (z - oz) * width + y * LAYER) as usize;
                    ctx.cells[idx] = world::color(shade(base, factor), MAT_DEFAULT);
                }
            }
        }
    }

    for island in &visible_islands {
        let rand = |s: i32| hash(island.x, island.z, s, seed);
        if island.role == Role::Citadel {
            ctx.castle(island);
        }
        let r = (island.radius + 5.0).ceil() as i32;
        let gz0 = ((island.z - r) as f64 / 7.0).floor() as i32;
        let gz1 = ((island.z + r) as f64 / 7.0).ceil() as i32;
        let gx0 = ((island.x - r) as f64 / 7.0).floor() as i32;
        let gx1 = ((island.x + r) as f64 / 7.0).ceil() as i32;
        for gz in gz0..=gz1 {
            for gx in gx0..=gx1 {
                let x = gx * 7 + (hash(gx, gz, 350, seed) * 5.0).floor() as i32;
                let z = gz * 7 + (hash(gx, gz, 351, seed) * 5.0).floor() as i32;
                let Some(s) = sample_aether_island(island, x as f64, z as f64, seed) else {
                    continue;
                };
                if s.radial > 0.8 || (island.role == Role::Citadel && s.radial < 0.76) {
                    continue;
                }
                let choice = hash(gx, gz, 352, seed);
                if island.role == Role::Village && choice < 0.2 && s.radial < 0.55 {
                    ctx.cottage(x - 2, s.surface, z - 2, gx + gz + 10000);
                } else if choice
                    < config.aether_forest
                        * if island.role == Role::Woodland {
                            0.95
                        } else {
                            0.6
                        }
                {
                    ctx.tree(x, s.surface, z, island.biome > 0.55, 360);
                }
            }
        }
        if island.role == Role::Ruins {
            let b = island.altitude as f64;
            for j in 0..5 {
                let a = j as f64 * std::f64::consts::PI * 0.4;
                let x = js_round(island.x as f64 + a.cos() * 5.0);
                let z = js_round(island.z as f64 + a.sin() * 5.0);
                ctx.cylinder(
                    x,
                    b,
                    z,
                    1,
                    4 + (rand(370 + j) * 6.0).floor() as i32,
                    C_LIMESTONE,
                    false,
                );
            }
            ctx.fill_box(
                (island.x - 5) as f64,
                b,
                (island.z - 1) as f64,
                10.0,
                2.0,
                3.0,
                C_MASONRY,
                0.0,
            );
            ctx.fill_box(
                (island.x - 5) as f64,
                b + 7.0,
                (island.z - 1) as f64,
                4.0,
                2.0,
                3.0,
                C_LIMESTONE,
                0.0,
            );
        } else if island.role == Role::Sanctuary {
            for z in -6..=6 {
                for x in -6..=6 {
                    if (x as f64).hypot(z as f64) < 6.0 {
                        ctx.fill_box(
                            (island.x + x) as f64,
                            (island.altitude - 1) as f64,
                            (island.z + z) as f64,
                            1.0,
                            1.0,
                            1.0,
                            C_MASONRY,
                            0.0,
                        );
                    }
                }
            }
            let mut a = 0.0_f64;
            while a < std::f64::consts::PI * 2.0 {
                for radius in [3.5_f64, 5.0_f64] {
                    ctx.micro(
                        island.x as f64 + a.cos() * radius,
                        island.altitude as f64,
                        island.z as f64 + a.sin() * radius,
                        C_VIOLET,
                        1.1,
                    );
                }
                a += 0.025;
            }
            ctx.crystal(
                island.x as f64,
                island.altitude as f64,
                island.z as f64,
                8.0,
                1.5,
                true,
            );
        }
        if rand(380) < config.aether_crystals {
            let a = rand(381) * std::f64::consts::PI * 2.0;
            let x = js_round(island.x as f64 + a.cos() * island.radius * 0.66);
            let z = js_round(island.z as f64 + a.sin() * island.radius * 0.5);
            if let Some(s) = sample_aether_island(island, x, z, seed) {
                ctx.crystal(
                    x,
                    s.surface as f64,
                    z,
                    7.0 + (rand(382) * 7.0).floor(),
                    1.5,
                    rand(383) > 0.5,
                );
                ctx.crystal(
                    x + 2.0,
                    s.surface as f64,
                    z + 2.0,
                    5.0,
                    1.0,
                    rand(383) > 0.5,
                );
            }
        }
        let mut j = 0_i32;
        while (j as f64) < island.radius * 4.0 {
            let x = js_round(island.x as f64 + (rand(410 + j) - 0.5) * island.radius * 2.0);
            let z = js_round(island.z as f64 + (rand(610 + j) - 0.5) * island.radius * 2.0);
            let Some(s) = sample_aether_island(island, x, z, seed) else {
                j += 1;
                continue;
            };
            if island.role != Role::Citadel || s.radial >= 0.72 {
                ctx.detail(x, s.surface as f64, z, 0.25, 0.5, 0.25, C_MOSS, 0.0);
                ctx.detail(
                    x - M,
                    s.surface as f64 + 0.5,
                    z - M,
                    0.5,
                    0.125,
                    0.5,
                    if j % 3 != 0 { C_WARM } else { C_PINK },
                    0.0,
                );
            }
            j += 1;
        }
        if rand(800) < config.aether_waterfalls {
            let a = rand(801) * std::f64::consts::PI * 2.0;
            let dx = a.cos();
            let dz = a.sin();
            let mut last: Option<(i32, i32, i32)> = None;
            let mut t = island.radius * 0.55;
            while t < island.radius * 1.3 {
                let x = js_round(island.x as f64 + dx * t) as i32;
                let z = js_round(island.z as f64 + dz * t) as i32;
                let Some(s) = sample_aether_island(island, x as f64, z as f64, seed) else {
                    break;
                };
                last = Some((x, z, s.surface));
                ctx.fill_box(
                    x as f64,
                    (s.surface - 1) as f64,
                    z as f64,
                    2.0,
                    1.0,
                    2.0,
                    C_WATER,
                    0.0,
                );
                if (t.floor() as i32) % 3 == 0 {
                    ctx.detail(x as f64, s.surface as f64, z as f64, 1.5, M, M, C_FOAM, 0.0);
                }
                t += 0.75;
            }
            if let Some((lx, lz, lsurface)) = last {
                let x = lx + js_round(dx) as i32;
                let z = lz + js_round(dz) as i32;
                let bottom = 2.max(lsurface - island.drop - 13);
                ctx.fill_box(
                    x as f64,
                    bottom as f64,
                    z as f64,
                    2.0,
                    (lsurface - bottom) as f64,
                    1.0,
                    C_WATER,
                    0.0,
                );
                for j in 0..6 {
                    let xf = x as f64 + j as f64 * 0.375;
                    ctx.stroke(
                        Point3 {
                            x: xf,
                            y: bottom as f64 + j as f64 * 0.25,
                            z: (z + 1) as f64,
                        },
                        Point3 {
                            x: xf,
                            y: lsurface as f64,
                            z: (z + 1) as f64,
                        },
                        if j % 2 != 0 { C_FOAM } else { C_CYAN },
                        if j % 3 != 0 { 0.0 } else { 0.45 },
                    );
                }
            }
        }
    }

    let mut edge_ids = HashSet::new();
    for (ai, a) in islands.iter().enumerate() {
        let mut neighbours: Vec<&AetherIsland> = islands
            .iter()
            .enumerate()
            .filter(|&(bi, b)| {
                bi != ai
                    && (b.altitude - a.altitude).abs() < 19
                    && ((b.x - a.x) as f64).hypot((b.z - a.z) as f64) < 108.0
            })
            .map(|(_, b)| b)
            .collect();
        neighbours.sort_by(|b, c| {
            let db = ((b.x - a.x) as f64).hypot((b.z - a.z) as f64);
            let dc = ((c.x - a.x) as f64).hypot((c.z - a.z) as f64);
            db.total_cmp(&dc)
        });
        neighbours.truncate(2);
        for b in neighbours {
            let (first, second) = if a.id < b.id { (a, b) } else { (b, a) };
            let key = format!("{}/{}", first.id, second.id);
            if !edge_ids.insert(key) {
                continue;
            }
            if hash(first.x, second.z, 850, seed) > config.aether_bridges {
                continue;
            }
            let start = aether_bridge_shore(first, second, seed);
            let end = aether_bridge_shore(second, first, seed);
            if !ctx.near(
                start.x.min(end.x) - 2.0,
                start.z.min(end.z) - 2.0,
                (end.x - start.x).abs() + 4.0,
                (end.z - start.z).abs() + 4.0,
            ) {
                continue;
            }
            let length = (end.x - start.x).hypot(end.z - start.z);
            if !(4.0..=65.0).contains(&length) {
                continue;
            }
            let nx = -(end.z - start.z) / length;
            let nz = (end.x - start.x) / length;
            let stone = (first.major && second.major) || hash(first.x, second.x, 851, seed) < 0.3;
            let mut previous: Option<[Point3; 2]> = None;
            let steps = length.ceil() as i32;
            for i in 0..=steps {
                let t = (i as f64 / length).min(1.0);
                let x = start.x + (end.x - start.x) * t;
                let z = start.z + (end.z - start.z) * t;
                let y = (start.y + (end.y - start.y) * t
                    - if stone {
                        0.0
                    } else {
                        (t * std::f64::consts::PI).sin() * 2.0
                    })
                .floor();
                for side in -1..=1 {
                    let sf = side as f64;
                    ctx.fill_box(
                        js_round(x + nx * sf),
                        y - 1.0,
                        js_round(z + nz * sf),
                        1.0,
                        1.0,
                        1.0,
                        if stone { C_LIMESTONE } else { C_WOOD },
                        0.0,
                    );
                }
                let rails = [-1.6_f64, 1.6_f64].map(|side| Point3 {
                    x: x + nx * side + 0.5,
                    y: y + 1.25,
                    z: z + nz * side + 0.5,
                });
                for (index, &p) in rails.iter().enumerate() {
                    if let Some(prev) = previous {
                        ctx.stroke(prev[index], p, if stone { C_GOLD } else { C_WOOD }, 0.0);
                    }
                    if i % 3 == 0 {
                        ctx.stroke(
                            Point3 {
                                x: p.x,
                                y: y - 1.0,
                                z: p.z,
                            },
                            p,
                            if stone { C_MASONRY } else { C_WOOD },
                            0.0,
                        );
                    }
                }
                previous = Some(rails);
                if stone && (t < 0.14 || t > 0.86) {
                    ctx.fill_box(
                        js_round(x),
                        y - 5.0,
                        js_round(z),
                        2.0,
                        4.0,
                        2.0,
                        C_MASONRY,
                        0.0,
                    );
                }
            }
        }
    }

    let gz0 = ((oz - 20) as f64 / 140.0).floor() as i32;
    let gz1 = ((oz + depth + 20) as f64 / 140.0).ceil() as i32;
    let gx0 = ((ox - 20) as f64 / 140.0).floor() as i32;
    let gx1 = ((ox + width + 20) as f64 / 140.0).ceil() as i32;
    for gz in gz0..=gz1 {
        for gx in gx0..=gx1 {
            if hash(gx, gz, 901, seed) > config.aether_density * 0.42 {
                continue;
            }
            let x = gx * 140 + (hash(gx, gz, 902, seed) * 90.0).floor() as i32;
            let z = gz * 140 + (hash(gx, gz, 903, seed) * 90.0).floor() as i32;
            let y = 100 + (hash(gx, gz, 904, seed) * 33.0).floor() as i32;
            if !ctx.near((x - 11) as f64, (z - 5) as f64, 23.0, 11.0)
                || islands.iter().any(|i| {
                    i.major && ((x - i.x) as f64).hypot((z - i.z) as f64) < i.radius + 18.0
                })
            {
                continue;
            }
            for dz in -4..=4 {
                for dy in -4..=4 {
                    for dx in -10..=10 {
                        if (dx * dx) as f64 / 100.0
                            + (dy * dy) as f64 / 16.0
                            + (dz * dz) as f64 / 16.0
                            > 1.0
                        {
                            continue;
                        }
                        ctx.fill_box(
                            (x + dx) as f64,
                            (y + dy) as f64,
                            (z + dz) as f64,
                            1.0,
                            1.0,
                            1.0,
                            if dx % 4 == 0 { C_WOOD } else { 0xc6b59c },
                            0.0,
                        );
                    }
                }
            }
            ctx.fill_box(
                (x - 6) as f64,
                (y - 9) as f64,
                (z - 1) as f64,
                12.0,
                2.0,
                3.0,
                C_WOOD,
                0.0,
            );
            ctx.fill_box(
                (x - 3) as f64,
                (y - 7) as f64,
                z as f64,
                5.0,
                2.0,
                2.0,
                C_LIMESTONE,
                0.0,
            );
            for dx in [-5, 5] {
                for dz in [-1, 2] {
                    ctx.stroke(
                        Point3 {
                            x: (x + dx) as f64,
                            y: (y - 7) as f64,
                            z: (z + dz) as f64,
                        },
                        Point3 {
                            x: (x + dx) as f64,
                            y: (y - 2) as f64,
                            z: z as f64 + dz as f64 * 1.5,
                        },
                        C_WOOD,
                        0.0,
                    );
                }
            }
            ctx.detail(
                (x + 3) as f64,
                y as f64 - 6.5,
                (z + 2) as f64,
                0.5,
                0.5,
                0.25,
                C_WARM,
                0.8,
            );
        }
    }

    let mut chunk = Chunk::empty();
    chunk.cells = ctx.cells;

    let mut max_y = -1_i32;
    for y in (0..CHUNK_SIZE_Y).rev() {
        let base = (y * LAYER) as usize;
        if chunk.cells[base..base + LAYER as usize]
            .iter()
            .any(|&c| c != 0)
        {
            max_y = y;
            break;
        }
    }

    let mut details = Vec::new();
    for (key, color_material) in ctx.micros {
        let mx = (key % i64::from(width * 8)) as u32;
        let mz = ((key / i64::from(width * 8)) % i64::from(depth * 8)) as u32;
        let my = (key / i64::from(LAYER * 64)) as u32;
        let cx_cell = (mx / 8) as usize;
        let cy_cell = (my / 8) as usize;
        let cz_cell = (mz / 8) as usize;
        if chunk.cells[world::index(cx_cell, cy_cell, cz_cell)] == 0 {
            details.push([mx, my, mz, color_material]);
            let rgb = color_material & 0xff_ffff;
            let mat = color_material >> 24;
            chunk
                .micro
                .insert([mx as i32, my as i32, mz as i32], world::color(rgb, mat));
        }
    }

    GeneratedChunk {
        chunk,
        details,
        max_y,
    }
}

static SPAWN_ANCHORS: OnceLock<Mutex<HashMap<i64, (f64, f64)>>> = OnceLock::new();

pub fn aether_spawn_anchor(seed: i64) -> (f64, f64) {
    let cache = SPAWN_ANCHORS.get_or_init(|| Mutex::new(HashMap::new()));
    let cached = cache
        .lock()
        .ok()
        .and_then(|guard| guard.get(&seed).copied());
    if let Some(anchor) = cached {
        return anchor;
    }

    let config = AetherConfig {
        size_x: 16.0,
        size_y: CHUNK_SIZE_Y as f64,
        size_z: 16.0,
        offset_x: 0.0,
        offset_z: 0.0,
        y_cutoff: CHUNK_SIZE_Y as f64,
        seed: seed as i32,
        aether_scale: AETHER_SCALE,
        aether_density: AETHER_DENSITY,
        aether_castles: AETHER_CASTLES,
        aether_forest: AETHER_FOREST,
        aether_crystals: AETHER_CRYSTALS,
        aether_waterfalls: AETHER_WATERFALLS,
        aether_bridges: AETHER_BRIDGES,
    };
    let sites = plan_aether_world(&config, 512.0);
    let mut candidates: Vec<AetherIsland> = sites.into_iter().filter(|site| site.major).collect();
    candidates.sort_by(|a, b| {
        let da = (a.x as f64).hypot(a.z as f64);
        let db = (b.x as f64).hypot(b.z as f64);
        da.total_cmp(&db)
            .then_with(|| compare_aether_id(&a.id, &b.id))
    });
    let first = candidates.first().expect("Aether spawn island not found");
    let anchor = (first.x as f64, first.z as f64);

    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= 16 {
            guard.clear();
        }
        guard.insert(seed, anchor);
    }
    anchor
}

#[inline]
fn centered(value: f64, spawn: f64, period: f64) -> f64 {
    (value - spawn + period / 2.0).rem_euclid(period) - period / 2.0
}

pub fn generate_chunk(seed: i64, cx: i32, cz: i32, include_details: bool) -> GeneratedChunk {
    let anchor = aether_spawn_anchor(seed);
    let origin_x = (cx * CHUNK_SIZE_X) as f64;
    let origin_z = (cz * CHUNK_SIZE_Z) as f64;
    let torus_size_x = WORLD_X as f64;
    let torus_size_z = WORLD_Z as f64;
    let config = AetherConfig {
        size_x: CHUNK_SIZE_X as f64,
        size_y: CHUNK_SIZE_Y as f64,
        size_z: CHUNK_SIZE_Z as f64,
        offset_x: centered(origin_x, TORUS_SPAWN_X, torus_size_x)
            + anchor.0
            + CHUNK_SIZE_X as f64 / 2.0,
        offset_z: centered(origin_z, TORUS_SPAWN_Z, torus_size_z)
            + anchor.1
            + CHUNK_SIZE_Z as f64 / 2.0,
        y_cutoff: CHUNK_SIZE_Y as f64,
        seed: seed as i32,
        aether_scale: AETHER_SCALE,
        aether_density: AETHER_DENSITY,
        aether_castles: AETHER_CASTLES,
        aether_forest: AETHER_FOREST,
        aether_crystals: AETHER_CRYSTALS,
        aether_waterfalls: AETHER_WATERFALLS,
        aether_bridges: AETHER_BRIDGES,
    };
    generate_aether_region(&config, include_details)
}
