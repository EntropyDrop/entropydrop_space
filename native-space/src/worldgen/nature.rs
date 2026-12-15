use super::{
    GeneratedChunk, TORUS_GREF, TORUS_R, TORUS_RHO, TORUS_SPAWN_X, TORUS_SPAWN_Z, WORLD_X, WORLD_Z,
    js_round, simplex,
};
use crate::world::{Chunk, color, index};

const COLOR_DEEP: u32 = 0x66707d;
const COLOR_MIDDLE: u32 = 0x806b5c;
const COLOR_SURFACE: u32 = 0x718f61;

const SPAWN_PAD_RADIUS: f64 = 26.0;
const TERRAIN_BROAD_FREQUENCY: f64 = 0.018;
const TERRAIN_DETAIL_FREQUENCY: f64 = 0.052;
const TERRAIN_BROAD_AMPLITUDE: f64 = 3.4;
const TERRAIN_DETAIL_AMPLITUDE: f64 = 1.2;
const TERRAIN_MIN_HEIGHT: i32 = TORUS_GREF - 5;
const TERRAIN_MAX_HEIGHT: i32 = TORUS_GREF + 5;

pub fn sample_height(perm: &[u8; 512], wx: f64, wz: f64) -> i32 {
    let theta = (wx / f64::from(super::WORLD_X)) * std::f64::consts::TAU;
    let phi = (wz / f64::from(super::WORLD_Z)) * std::f64::consts::TAU;
    let ct = theta.cos();
    let st = theta.sin();
    let cp = phi.cos();
    let sp = phi.sin();

    let px = (TORUS_R + TORUS_RHO * cp) * ct;
    let py = (TORUS_R + TORUS_RHO * cp) * st;
    let pz = TORUS_RHO * sp;

    let broad = simplex::noise3d(
        perm,
        px * TERRAIN_BROAD_FREQUENCY,
        py * TERRAIN_BROAD_FREQUENCY,
        pz * TERRAIN_BROAD_FREQUENCY,
    );
    let detail = simplex::noise3d(
        perm,
        px * TERRAIN_DETAIL_FREQUENCY,
        py * TERRAIN_DETAIL_FREQUENCY,
        pz * TERRAIN_DETAIL_FREQUENCY,
    );
    let mut height = js_round(
        f64::from(TORUS_GREF) + broad * TERRAIN_BROAD_AMPLITUDE + detail * TERRAIN_DETAIL_AMPLITUDE,
    );

    let d_spawn = (wx - TORUS_SPAWN_X).hypot(wz - TORUS_SPAWN_Z);
    if d_spawn < SPAWN_PAD_RADIUS {
        let blend = ((d_spawn - 10.0) / (SPAWN_PAD_RADIUS - 10.0)).clamp(0.0, 1.0);
        height = js_round(f64::from(TORUS_GREF) * (1.0 - blend) + height * blend);
    }

    let _ = (WORLD_X, WORLD_Z);
    (height as i32).clamp(TERRAIN_MIN_HEIGHT, TERRAIN_MAX_HEIGHT)
}

pub fn generate_chunk(perm: &[u8; 512], cx: i32, cz: i32) -> GeneratedChunk {
    let mut chunk = Chunk::empty();
    let ox = cx * 16;
    let oz = cz * 16;
    let mut max_y = -1;
    let c_surface = color(COLOR_SURFACE, 0);
    let c_middle = color(COLOR_MIDDLE, 0);
    let c_deep = color(COLOR_DEEP, 0);
    for lx in 0..16 {
        for lz in 0..16 {
            let wx = f64::from(ox + lx);
            let wz = f64::from(oz + lz);
            let height = sample_height(perm, wx, wz);
            max_y = max_y.max(height);
            for wy in 0..=height {
                let c = if wy == height {
                    c_surface
                } else if wy >= height - 3 {
                    c_middle
                } else {
                    c_deep
                };
                chunk.cells[index(lx as usize, wy as usize, lz as usize)] = c;
            }
        }
    }
    GeneratedChunk {
        chunk,
        details: Vec::new(),
        max_y,
    }
}
