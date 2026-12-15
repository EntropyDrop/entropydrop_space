use super::{GeneratedChunk, TORUS_GREF};
use crate::world::{Chunk, color, index};

const TUTORIAL_GROUND_COLORS: [u32; 2] = [0xe8e8e8, 0xb8b8b8];

pub fn generate_chunk(cx: i32, cz: i32) -> GeneratedChunk {
    let mut chunk = Chunk::empty();
    let ox = cx * 16;
    let oz = cz * 16;
    for z in 0..16 {
        for x in 0..16 {
            let wx = ox + x;
            let wz = oz + z;
            let val = color(TUTORIAL_GROUND_COLORS[((wx + wz) & 1) as usize], 0);
            for y in 0..=TORUS_GREF as usize {
                chunk.cells[index(x as usize, y, z as usize)] = val;
            }
        }
    }
    GeneratedChunk {
        chunk,
        details: Vec::new(),
        max_y: TORUS_GREF,
    }
}
