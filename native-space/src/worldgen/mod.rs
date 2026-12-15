pub mod aether;
pub mod copper;
pub mod nature;
pub mod simplex;
pub mod tutorial;

use crate::world::Chunk;
use anyhow::{Result, bail};

pub const WORLD_X: i32 = 16384;
pub const WORLD_Z: i32 = 2048;
pub const TORUS_R: f64 = WORLD_X as f64 / std::f64::consts::TAU;
pub const TORUS_RHO: f64 = WORLD_Z as f64 / std::f64::consts::TAU;
pub const TORUS_GREF: i32 = 16;
pub const TORUS_SPAWN_X: f64 = WORLD_X as f64 / 2.0;
pub const TORUS_SPAWN_Z: f64 = WORLD_Z as f64 / 2.0;

pub const GENERATOR_NATURE: u32 = 1;
pub const GENERATOR_COPPER_METROPOLIS: u32 = 2;
pub const GENERATOR_AETHER_ARCHIPELAGO: u32 = 3;
pub const GENERATOR_TUTORIAL: u32 = 9;
pub const NATIVE_SOURCE_HASH: &str = "native-rust-v1";

#[derive(Clone, Copy, Debug)]
pub struct WorldSpec {
    pub world: &'static str,
    pub seed: i64,
    pub generator: u32,
    pub spawn: [f64; 3],
}

pub const WORLDS: [WorldSpec; 4] = [
    WorldSpec {
        world: "tutorial",
        seed: 42,
        generator: GENERATOR_TUTORIAL,
        spawn: [8190.0, 18.65, 561.0],
    },
    WorldSpec {
        world: "nature",
        seed: 42,
        generator: GENERATOR_NATURE,
        spawn: [8192.5, 24.0, 1024.5],
    },
    WorldSpec {
        world: "copper-metropolis",
        seed: 20260922,
        generator: GENERATOR_COPPER_METROPOLIS,
        spawn: [8200.0, 128.0, 1032.0],
    },
    WorldSpec {
        world: "aether-archipelago",
        seed: 42,
        generator: GENERATOR_AETHER_ARCHIPELAGO,
        spawn: [8192.5, 180.0, 1024.5],
    },
];

pub fn world_spec(name: &str) -> Result<WorldSpec> {
    WORLDS
        .into_iter()
        .find(|spec| spec.world == name)
        .ok_or_else(|| anyhow::anyhow!("Unknown world: {name}"))
}

#[inline]
pub fn js_round(x: f64) -> f64 {
    if !x.is_finite() || x == 0.0 {
        return x;
    }
    if (-0.5..0.0).contains(&x) {
        return 0.0;
    }
    (x + 0.5).floor()
}

pub struct GeneratedChunk {
    pub chunk: Chunk,
    /// Raw terrain details `[mx, my, mz, (material_id << 24) | rgb]` in exact emission order.
    pub details: Vec<[u32; 4]>,
    pub max_y: i32,
}

#[derive(Clone)]
pub struct TerrainGenerator {
    pub seed: i64,
    pub version: u32,
    nature_perm: [u8; 512],
}

impl TerrainGenerator {
    pub fn new(seed: i64, version: u32) -> Self {
        let version = match version {
            GENERATOR_NATURE
            | GENERATOR_COPPER_METROPOLIS
            | GENERATOR_AETHER_ARCHIPELAGO
            | GENERATOR_TUTORIAL => version,
            _ => GENERATOR_NATURE,
        };
        let nature_perm = simplex::build_nature_permutation(seed);
        Self {
            seed,
            version,
            nature_perm,
        }
    }

    pub fn from_spec(spec: WorldSpec) -> Self {
        Self::new(spec.seed, spec.generator)
    }

    pub fn generate_chunk_full(
        &self,
        cx: i32,
        cz: i32,
        include_details: bool,
    ) -> Result<GeneratedChunk> {
        let cx = cx.rem_euclid(1024);
        let cz = cz.rem_euclid(128);
        match self.version {
            GENERATOR_NATURE => Ok(nature::generate_chunk(&self.nature_perm, cx, cz)),
            GENERATOR_COPPER_METROPOLIS => {
                Ok(copper::generate_chunk(self.seed, cx, cz, include_details))
            }
            GENERATOR_AETHER_ARCHIPELAGO => {
                Ok(aether::generate_chunk(self.seed, cx, cz, include_details))
            }
            GENERATOR_TUTORIAL => Ok(tutorial::generate_chunk(cx, cz)),
            other => bail!("Unsupported generator version: {other}"),
        }
    }

    pub fn generate_chunk(&self, cx: i32, cz: i32) -> Result<Chunk> {
        Ok(self.generate_chunk_full(cx, cz, true)?.chunk)
    }
}
