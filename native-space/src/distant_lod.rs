//! Pure Rust volumetric distant terrain generator, coverage cache, and LOD planner.
//! Mirrors `VoxelSurfaceGenerator.ts`, `VoxelLodPlanner.ts`, `VoxelFaceVisibility.ts`,
//! `SurfaceSubdivision.ts`, `distant-cache.ts`, `distant-edits.ts`, and `distant-packing.ts`.

use crate::{
    geometry::{PackedFace, bend},
    visibility::VisibilityBlock,
    world::{Cell, Chunk, Manifest, WorldSource, index as world_index},
    worldgen::{TORUS_GREF, TORUS_R, TORUS_RHO, TerrainGenerator},
};
use anyhow::{Result, ensure};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use glam::DVec3;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

pub const VOXEL_LOD_SIZES: [usize; 7] = [1, 2, 4, 8, 16, 32, 64];
pub const VOXEL_FACE_BYTES: usize = 16;
pub const VOXEL_FACE_BLOCK: usize = 16;
pub const VOXEL_VISIBILITY_STRIDE: usize = 12;
pub const SURFACE_AREA_HYSTERESIS: f64 = 0.65;
pub const MAX_OVERVIEW_BYTES: usize = 1024 * 1024;
pub const MAX_SOURCE_BYTES: usize = 256 * 1024 * 1024;
const OCCUPIED_BIT: u32 = 0x8000_0000;
const SPLIT_FACES: usize = 4096;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VoxelSurfaceMip {
    pub cell_size: usize,
    pub faces: Arc<Vec<u8>>,
}

#[derive(Clone, Debug)]
pub struct VoxelLodSource {
    pub key: String,
    pub x: i32,
    pub z: i32,
    pub token: u64,
    pub mips: Vec<VoxelSurfaceMip>,
}

#[derive(Clone, Debug)]
pub struct VoxelLodView {
    pub camera: [f64; 3],
    pub focal: f64,
    pub area: f64,
    pub distance: f64,
    pub face_budget: usize,
    pub has_view: bool,
    pub torus: bool,
}

#[derive(Clone, Debug)]
pub struct BuiltTile {
    pub key: String,
    pub origin: [f32; 3],
    pub bounds: [f32; 4],
    pub faces: usize,
    pub data: Vec<PackedFace>,
    pub visibility: Vec<VisibilityBlock>,
}

fn serialize_js_number<S: serde::Serializer>(
    value: &f64,
    s: S,
) -> std::result::Result<S::Ok, S::Error> {
    if value.is_finite() && value.fract() == 0.0 && *value >= 0.0 && *value <= u64::MAX as f64 {
        s.serialize_u64(*value as u64)
    } else {
        s.serialize_f64(*value)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoxelLodStats {
    pub faces: usize,
    pub budget: usize,
    #[serde(serialize_with = "serialize_js_number")]
    pub requested_area_px2: f64,
    #[serde(serialize_with = "serialize_js_number")]
    pub effective_area_px2: f64,
}

#[inline]
pub fn linear_srgb_byte(n: u8) -> u8 {
    let f = f64::from(n) / 255.0;
    let lin = if f <= 0.04045 {
        f / 12.92
    } else {
        ((f + 0.055) / 1.055).powf(2.4)
    };
    (lin * 255.0).round() as u8
}

#[inline]
fn surface_material_code(material_id: u32) -> u32 {
    if material_id == 1 {
        return 50;
    }
    if (102..=212).contains(&material_id) {
        return material_id - 101;
    }
    0
}

pub fn apply_distant_edits(chunk: &mut Chunk, details: &mut Vec<[u32; 4]>, edits: &[(Cell, u32)]) {
    let mut map: Vec<(u32, u32, u32, u32)> = Vec::with_capacity(details.len());
    let mut pos: HashMap<(u32, u32, u32), usize> = HashMap::with_capacity(details.len());
    for d in details.iter() {
        let key = (d[0], d[1], d[2]);
        if let Some(&idx) = pos.get(&key) {
            map[idx].3 = d[3];
        } else {
            pos.insert(key, map.len());
            map.push((d[0], d[1], d[2], d[3]));
        }
    }
    for &(cell, value) in edits {
        if cell.micro {
            let x = cell.x.rem_euclid(128) as u32;
            let z = cell.z.rem_euclid(128) as u32;
            let y = cell.y as u32;
            let key = (x, y, z);
            if value != 0 {
                let packed = (value & 0x00ff_ffff) | (((value >> 24).saturating_sub(1)) << 24);
                if let Some(&idx) = pos.get(&key) {
                    map[idx].3 = packed;
                } else {
                    pos.insert(key, map.len());
                    map.push((x, y, z, packed));
                }
            } else if let Some(idx) = pos.remove(&key) {
                map.remove(idx);
                for (i, item) in map.iter().enumerate().skip(idx) {
                    pos.insert((item.0, item.1, item.2), i);
                }
            }
        } else if (0..256).contains(&cell.y) {
            let lx = cell.x.rem_euclid(16) as usize;
            let lz = cell.z.rem_euclid(16) as usize;
            chunk.cells[world_index(lx, cell.y as usize, lz)] = value;
        }
    }
    details.clear();
    for (x, y, z, v) in map {
        details.push([x, y, z, v]);
    }
}

pub fn reduce_voxel_brick(data: &[u32], axis: usize) -> Vec<u32> {
    let n = axis / 2;
    let mut result = vec![0_u32; n * n * n];
    let s2 = axis * axis;
    for z in 0..n {
        for y in 0..n {
            for x in 0..n {
                let mut count = 0_u32;
                let mut red = 0_u32;
                let mut green = 0_u32;
                let mut blue = 0_u32;
                let mut emissive = 0_u32;
                let mut emission_sum = 0_u32;
                let mut metal = 0_u32;
                let mut metal_sum = 0_u32;
                for dz in 0..2 {
                    for dy in 0..2 {
                        for dx in 0..2 {
                            let val = data[(x * 2 + dx) + (y * 2 + dy) * axis + (z * 2 + dz) * s2];
                            if val == 0 {
                                continue;
                            }
                            count += 1;
                            red += (val >> 16) & 255;
                            green += (val >> 8) & 255;
                            blue += val & 255;
                            let code = (val >> 24) & 127;
                            if (1..=100).contains(&code) {
                                emissive += 1;
                                emission_sum += code;
                            } else if (101..=111).contains(&code) {
                                metal += 1;
                                metal_sum += code;
                            }
                        }
                    }
                }
                if count > 0 {
                    let reduced_code = if emissive > 0 && emissive * 2 >= count {
                        (emission_sum * 2 + emissive) / (emissive * 2)
                    } else if metal > 0 && metal * 2 >= count {
                        (metal_sum * 2 + metal) / (metal * 2)
                    } else {
                        0
                    };
                    let r = (red * 2 + count) / (count * 2);
                    let g = (green * 2 + count) / (count * 2);
                    let b = (blue * 2 + count) / (count * 2);
                    result[x + y * n + z * n * n] =
                        OCCUPIED_BIT | (reduced_code << 24) | (r << 16) | (g << 8) | b;
                }
            }
        }
    }
    result
}

#[allow(clippy::too_many_arguments)]
fn emit_face(
    out: &mut Vec<u8>,
    x: usize,
    y: usize,
    z: usize,
    w: usize,
    h: usize,
    dir: usize,
    value: u32,
) {
    let level = (value >> 24) & 127;
    out.extend_from_slice(&((x * 8) as u16).to_le_bytes());
    out.extend_from_slice(&((y * 8) as u16).to_le_bytes());
    out.extend_from_slice(&((z * 8) as u16).to_le_bytes());
    out.extend_from_slice(&((w * 8) as u16).to_le_bytes());
    out.extend_from_slice(&((h * 8) as u16).to_le_bytes());
    out.push(dir as u8);
    out.push(if level > 0 { (level + 101) as u8 } else { 0 });
    out.push(((value >> 16) & 255) as u8);
    out.push(((value >> 8) & 255) as u8);
    out.push((value & 255) as u8);
    out.push(0);
}

pub fn mesh_voxel_brick(
    data: &[u32],
    axis: usize,
    size: usize,
    origin: [usize; 3],
    out: &mut Vec<u8>,
) {
    let strides = [1_usize, axis, axis * axis];
    let mut mask = vec![0_u32; axis * axis];
    let limit = (8 / size).max(1);
    for dim in 0..3 {
        let u = (dim + 1) % 3;
        let v = (dim + 2) % 3;
        for positive in 0..2 {
            for plane in 0..axis {
                for j in 0..axis {
                    for i in 0..axis {
                        let idx = plane * strides[dim] + i * strides[u] + j * strides[v];
                        let val = data[idx];
                        let empty_neighbor = if positive == 1 {
                            plane + 1 >= axis || data[idx + strides[dim]] == 0
                        } else {
                            plane == 0 || data[idx - strides[dim]] == 0
                        };
                        mask[i + j * axis] = if val != 0 && empty_neighbor { val } else { 0 };
                    }
                }
                for j in 0..axis {
                    let mut i = 0;
                    while i < axis {
                        let val = mask[i + j * axis];
                        if val == 0 {
                            i += 1;
                            continue;
                        }
                        let mut width = 1;
                        while width < limit && i + width < axis && mask[i + width + j * axis] == val
                        {
                            width += 1;
                        }
                        let mut height = 1;
                        'outer: while height < limit && j + height < axis {
                            for k in 0..width {
                                if mask[i + k + (j + height) * axis] != val {
                                    break 'outer;
                                }
                            }
                            height += 1;
                        }
                        let mut p = origin;
                        p[dim] += (plane + positive) * size;
                        p[u] += i * size;
                        p[v] += j * size;
                        emit_face(
                            out,
                            p[0],
                            p[1],
                            p[2],
                            width * size,
                            height * size,
                            dim * 2 + positive,
                            val,
                        );
                        for y in 0..height {
                            let row = i + (j + y) * axis;
                            mask[row..row + width].fill(0);
                        }
                        i += width;
                    }
                }
            }
        }
    }
}

pub fn generate_voxel_surface_zone(
    generator: &TerrainGenerator,
    zone_x: i32,
    zone_z: i32,
    edits_by_chunk: &HashMap<(i32, i32), Vec<(Cell, u32)>>,
) -> Result<Vec<VoxelSurfaceMip>> {
    let columns: Vec<(usize, usize)> = (0..8)
        .flat_map(|bx| (0..8).map(move |bz| (bx, bz)))
        .collect();
    let per_column: Vec<Result<[Vec<u8>; 7]>> = columns
        .par_iter()
        .map(|&(bx, bz)| {
            let mut bricks = vec![vec![0_u32; 64 * 64 * 64]; 4];
            let mut occupied = [false; 4];
            for cx in 0..4 {
                for cz in 0..4 {
                    let world_cx = zone_x * 32 + bx as i32 * 4 + cx as i32;
                    let world_cz = zone_z * 32 + bz as i32 * 4 + cz as i32;
                    let mut generated = generator.generate_chunk_full(world_cx, world_cz, true)?;
                    if let Some(edits) = edits_by_chunk.get(&(world_cx, world_cz)) {
                        apply_distant_edits(&mut generated.chunk, &mut generated.details, edits);
                    }
                    let top = generated
                        .chunk
                        .cells
                        .as_chunks::<256>()
                        .0
                        .iter()
                        .enumerate()
                        .rev()
                        .find(|(_, layer)| layer.iter().any(|&c| c != 0))
                        .map_or(-1_i32, |(y, _)| y as i32);
                    for y in 0..=top {
                        let by = (y >> 6) as usize;
                        let ly = (y & 63) as usize;
                        for z in 0..16 {
                            for x in 0..16 {
                                let packed = generated.chunk.cells[world_index(x, y as usize, z)];
                                if packed == 0 {
                                    continue;
                                }
                                let mat = (packed >> 24).saturating_sub(1);
                                let level = surface_material_code(mat);
                                let lx = cx * 16 + x;
                                let lz = cz * 16 + z;
                                bricks[by][lx + ly * 64 + lz * 4096] =
                                    OCCUPIED_BIT | (packed & 0x00ff_ffff) | (level << 24);
                                occupied[by] = true;
                            }
                        }
                    }
                    for [mx, my, mz, value] in generated.details {
                        let x = cx * 16 + (mx as usize >> 3);
                        let y = my as usize >> 3;
                        let z = cz * 16 + (mz as usize >> 3);
                        let by = y >> 6;
                        let idx = x + (y & 63) * 64 + z * 4096;
                        if bricks[by][idx] == 0 {
                            let level = surface_material_code(value >> 24);
                            bricks[by][idx] = OCCUPIED_BIT | (value & 0x00ff_ffff) | (level << 24);
                        }
                        occupied[by] = true;
                    }
                }
            }
            let mut levels: [Vec<u8>; 7] = std::array::from_fn(|_| Vec::new());
            for (by, brick) in bricks.into_iter().enumerate() {
                if !occupied[by] {
                    continue;
                }
                let mut data = brick;
                let mut axis = 64_usize;
                for (level, size) in VOXEL_LOD_SIZES.iter().copied().enumerate() {
                    mesh_voxel_brick(
                        &data,
                        axis,
                        size,
                        [bx * 64, by * 64, bz * 64],
                        &mut levels[level],
                    );
                    if axis > 1 {
                        data = reduce_voxel_brick(&data, axis);
                    }
                    axis /= 2;
                }
            }
            Ok(levels)
        })
        .collect();

    let mut combined: [Vec<u8>; 7] = std::array::from_fn(|_| Vec::new());
    for col in per_column {
        let levels = col?;
        for (i, bytes) in levels.into_iter().enumerate() {
            combined[i].extend_from_slice(&bytes);
        }
    }
    Ok(VOXEL_LOD_SIZES
        .into_iter()
        .zip(combined)
        .map(|(cell_size, faces)| VoxelSurfaceMip {
            cell_size,
            faces: Arc::new(faces),
        })
        .collect())
}

pub fn encode_voxel_levels(levels: &[VoxelSurfaceMip]) -> Vec<u8> {
    let total: usize = 8 + levels.iter().map(|l| 8 + l.faces.len()).sum::<usize>();
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&[b'V', b'X', b'L', b'7', levels.len() as u8, 0, 0, 0]);
    for level in levels {
        out.push(level.cell_size as u8);
        out.extend_from_slice(&[0, 0, 0]);
        out.extend_from_slice(&((level.faces.len() / 16) as u32).to_le_bytes());
        out.extend_from_slice(&level.faces);
    }
    out
}

pub fn decode_voxel_cache(bytes: &[u8]) -> Result<Vec<VoxelSurfaceMip>> {
    ensure!(
        bytes.len() >= 8
            && bytes.len() <= MAX_SOURCE_BYTES
            && &bytes[..4] == b"VXL7"
            && (1..=7).contains(&bytes[4]),
        "Invalid voxel surface cache"
    );
    let count = bytes[4] as usize;
    let mut levels = Vec::with_capacity(count);
    let mut at = 8_usize;
    let mut previous = 0_usize;
    for _ in 0..count {
        ensure!(at + 8 <= bytes.len(), "Truncated voxel mip header");
        let cell_size = bytes[at] as usize;
        let faces_len = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize * 16;
        at += 8;
        ensure!(
            VOXEL_LOD_SIZES.contains(&cell_size)
                && cell_size > previous
                && at
                    .checked_add(faces_len)
                    .is_some_and(|end| end <= bytes.len()),
            "Invalid voxel mip length or order"
        );
        levels.push(VoxelSurfaceMip {
            cell_size,
            faces: Arc::new(bytes[at..at + faces_len].to_vec()),
        });
        at += faces_len;
        previous = cell_size;
    }
    ensure!(
        at == bytes.len() && previous == 64,
        "Incomplete voxel cache"
    );
    Ok(levels)
}

#[derive(Clone, Serialize, Deserialize)]
struct CoverageEntry {
    x: i32,
    z: i32,
    digest: String,
    #[serde(rename = "rawBytes")]
    raw_bytes: usize,
}

#[derive(Serialize, Deserialize)]
struct CoverageIndex {
    schema: u32,
    identity: String,
    complete: bool,
    zones: Vec<CoverageEntry>,
}

fn hex_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut s = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(s, "{b:02x}");
    }
    s
}

fn identity_key(m: &Manifest) -> String {
    serde_json::to_string(&(&m.world, m.seed, m.generator, &m.source_hash)).unwrap_or_default()
}

fn write_atomic_fast(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    if let Err(err) = fs::write(&tmp, bytes).and_then(|()| fs::rename(&tmp, path)) {
        let _ = fs::remove_file(&tmp);
        return Err(err.into());
    }
    Ok(())
}

pub struct DistantCoverageCache {
    dir: PathBuf,
    key: String,
    index_path: PathBuf,
    entries: HashMap<(i32, i32), CoverageEntry>,
}

impl DistantCoverageCache {
    pub fn open(dir: impl Into<PathBuf>, manifest: &Manifest) -> Self {
        let dir = dir.into();
        let key = identity_key(manifest);
        let index_path = dir.join("coverage-v1.json");
        let mut entries = HashMap::new();
        if let Ok(bytes) = fs::read(&index_path)
            && bytes.len() <= 128 * 1024
            && let Ok(index) = serde_json::from_slice::<CoverageIndex>(&bytes)
            && index.schema == 1
            && index.identity == key
            && index.zones.len() <= 128
        {
            let mut valid = true;
            let mut parsed = HashMap::new();
            for e in index.zones {
                if !(0..32).contains(&e.x)
                    || !(0..4).contains(&e.z)
                    || e.digest.len() != 64
                    || !e
                        .digest
                        .bytes()
                        .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                    || !(16..=MAX_OVERVIEW_BYTES).contains(&e.raw_bytes)
                    || parsed.contains_key(&(e.x, e.z))
                {
                    valid = false;
                    break;
                }
                parsed.insert((e.x, e.z), e);
            }
            if valid {
                entries = parsed;
            }
        }
        Self {
            dir,
            key,
            index_path,
            entries,
        }
    }

    pub fn read(&self, x: i32, z: i32) -> Option<Vec<VoxelSurfaceMip>> {
        let entry = self.entries.get(&(x, z))?;
        let bytes = fs::read(self.dir.join(format!("{x}_{z}.overview.vxl.gz"))).ok()?;
        if bytes.len() > MAX_OVERVIEW_BYTES || hex_sha256(&bytes) != entry.digest {
            return None;
        }
        let mut raw = Vec::new();
        GzDecoder::new(&bytes[..])
            .take((MAX_OVERVIEW_BYTES + 1) as u64)
            .read_to_end(&mut raw)
            .ok()?;
        if raw.len() != entry.raw_bytes {
            return None;
        }
        let mips = decode_voxel_cache(&raw).ok()?;
        (mips.len() == 1 && mips[0].cell_size == 64).then_some(mips)
    }

    pub fn store(&mut self, x: i32, z: i32, mips: &[VoxelSurfaceMip]) -> bool {
        let Some(overview) = mips.iter().find(|m| m.cell_size == 64) else {
            return false;
        };
        let raw = encode_voxel_levels(std::slice::from_ref(overview));
        if raw.len() > MAX_OVERVIEW_BYTES {
            return false;
        }
        let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
        if gz.write_all(&raw).is_err() {
            return false;
        }
        let Ok(bytes) = gz.finish() else {
            return false;
        };
        let entry = CoverageEntry {
            x,
            z,
            digest: hex_sha256(&bytes),
            raw_bytes: raw.len(),
        };
        if self
            .entries
            .get(&(x, z))
            .is_some_and(|prev| prev.digest == entry.digest)
            && self.read(x, z).is_some()
        {
            return true;
        }
        if fs::create_dir_all(&self.dir).is_err() {
            return false;
        }
        if write_atomic_fast(&self.dir.join(format!("{x}_{z}.overview.vxl.gz")), &bytes).is_err() {
            return false;
        }
        let mut next = self.entries.clone();
        next.insert((x, z), entry);
        let mut zones: Vec<CoverageEntry> = next.values().cloned().collect();
        zones.sort_by_key(|z| (z.x, z.z));
        let index = CoverageIndex {
            schema: 1,
            identity: self.key.clone(),
            complete: next.len() == 128,
            zones,
        };
        let Ok(index_bytes) = serde_json::to_vec(&index) else {
            return false;
        };
        if write_atomic_fast(&self.index_path, &index_bytes).is_err() {
            return false;
        }
        self.entries = next;
        true
    }
}

fn project(x: f64, y: f64, z: f64, torus: bool) -> DVec3 {
    if torus {
        bend(DVec3::new(x, y, z))
    } else {
        DVec3::new(x, y, z)
    }
}

pub fn compute_bent_bounds_sphere(
    min_x: f64,
    max_x: f64,
    min_y: f64,
    max_y: f64,
    min_z: f64,
    max_z: f64,
    torus: bool,
) -> (DVec3, f64) {
    if !torus {
        let center = DVec3::new(
            (min_x + max_x) * 0.5,
            (min_y + max_y) * 0.5,
            (min_z + max_z) * 0.5,
        );
        let dx = max_x - min_x;
        let dy = max_y - min_y;
        let dz = max_z - min_z;
        let radius = (dx * dx + dy * dy + dz * dz).sqrt() * 0.5 + 1e-6;
        return (center, radius);
    }
    let center = bend(DVec3::new(
        (min_x + max_x) * 0.5,
        (min_y + max_y) * 0.5,
        (min_z + max_z) * 0.5,
    ));
    let max_height_offset = (min_y - f64::from(TORUS_GREF))
        .abs()
        .max((max_y - f64::from(TORUS_GREF)).abs());
    let rho = (TORUS_RHO + max_height_offset * (1.0 + TORUS_RHO / TORUS_R)).min(TORUS_R - 1.0);
    let scale = 1.0_f64
        .max((TORUS_R + rho) / TORUS_R)
        .max(rho / TORUS_RHO * 1.15 + max_height_offset * 0.0005);
    let dx = max_x - min_x;
    let dy = max_y - min_y;
    let dz = max_z - min_z;
    let radius = (dx * dx + dy * dy + dz * dz).sqrt() * 0.5 * scale + 1e-6;
    (center, radius)
}

fn voxel_subdivision_world_area(size: usize, height: f64, minimum: f64) -> f64 {
    let max_rho = TORUS_R - 1.0;
    let bound_rho = (TORUS_RHO + minimum - 16.0)
        .min(max_rho)
        .abs()
        .max((TORUS_RHO + height - 16.0).min(max_rho).abs());
    let stretch = 1.0_f64
        .max((TORUS_R + bound_rho) / TORUS_R)
        .max(bound_rho / TORUS_RHO);
    let s = size as f64;
    1.2 * s * s * stretch * stretch
}

#[derive(Clone)]
struct Brick {
    id: i32,
    pixel_scale: f64,
    x: i32,
    y: i32,
    z: i32,
    size: usize,
    candidate: usize,
    bounds_center: DVec3,
    bounds_radius: f64,
}

#[derive(Clone)]
struct LevelData {
    size: usize,
    area: [f64; 4],
    faces: Arc<Vec<u8>>,
    ranges: HashMap<i32, (usize, usize)>,
}

struct ZoneData {
    source: VoxelLodSource,
    levels: Vec<LevelData>,
    mips_by_size: HashMap<usize, usize>,
    bricks: BTreeMap<i32, Brick>,
    tiles: [Vec<i32>; 16],
    signatures: [Option<String>; 16],
}

pub struct VoxelLodPlanner {
    torus: bool,
    zones: HashMap<String, ZoneData>,
}

impl VoxelLodPlanner {
    pub fn new() -> Self {
        Self {
            torus: true,
            zones: HashMap::new(),
        }
    }

    pub fn install(&mut self, source: VoxelLodSource) {
        let previous = self.zones.get(&source.key);
        let mut levels = Vec::with_capacity(source.mips.len());
        let mut mips_by_size = HashMap::new();
        let mut bricks: BTreeMap<i32, Brick> = BTreeMap::new();
        let mut brick_order: Vec<i32> = Vec::new();

        for mip in &source.mips {
            let mut ranges: HashMap<i32, (usize, usize)> = HashMap::new();
            for (at, chunk) in mip.faces.as_chunks::<16>().0.iter().enumerate() {
                let off = at * 16;
                let dir = chunk[10];
                let axis = dir >> 1;
                let adjust = if (dir & 1) != 0 { -0.5 } else { 0.5 };
                let ox = f64::from(u16::from_le_bytes([chunk[0], chunk[1]]))
                    + if axis == 0 { adjust } else { 0.0 };
                let oy = f64::from(u16::from_le_bytes([chunk[2], chunk[3]]))
                    + if axis == 1 { adjust } else { 0.0 };
                let oz = f64::from(u16::from_le_bytes([chunk[4], chunk[5]]))
                    + if axis == 2 { adjust } else { 0.0 };
                let bx = (ox / 512.0).floor() as i32;
                let by = (oy / 512.0).floor() as i32;
                let bz = (oz / 512.0).floor() as i32;
                let id = bx * 32 + by * 8 + bz;
                ranges
                    .entry(id)
                    .and_modify(|r| r.1 = off + 16)
                    .or_insert((off, off + 16));
                if let std::collections::btree_map::Entry::Vacant(entry) = bricks.entry(id) {
                    brick_order.push(id);
                    let (center, radius) = compute_bent_bounds_sphere(
                        f64::from(source.x * 512 + bx * 64),
                        f64::from(source.x * 512 + (bx + 1) * 64),
                        f64::from(by * 64),
                        f64::from((by + 1) * 64),
                        f64::from(source.z * 512 + bz * 64),
                        f64::from(source.z * 512 + (bz + 1) * 64),
                        self.torus,
                    );
                    entry.insert(Brick {
                        id,
                        pixel_scale: 0.0,
                        x: bx,
                        y: by,
                        z: bz,
                        size: previous
                            .and_then(|z| z.bricks.get(&id))
                            .map_or(64, |b| b.size),
                        candidate: 64,
                        bounds_center: center,
                        bounds_radius: radius,
                    });
                }
            }
            let area = [0_usize, 64, 128, 192].map(|y| {
                voxel_subdivision_world_area(mip.cell_size, (y + mip.cell_size) as f64, y as f64)
            });
            levels.push(LevelData {
                size: mip.cell_size,
                area,
                faces: mip.faces.clone(),
                ranges,
            });
        }
        levels.sort_by_key(|a| std::cmp::Reverse(a.size));
        for (idx, level) in levels.iter().enumerate() {
            mips_by_size.insert(level.size, idx);
        }

        let mut tiles: [Vec<i32>; 16] = std::array::from_fn(|_| Vec::new());
        for id in brick_order {
            let brick = &bricks[&id];
            let tx = brick.x >> 1;
            let tz = brick.z >> 1;
            if (0..4).contains(&tx) && (0..4).contains(&tz) {
                tiles[(tx * 4 + tz) as usize].push(id);
            }
        }

        self.zones.insert(
            source.key.clone(),
            ZoneData {
                source,
                levels,
                mips_by_size,
                bricks,
                tiles,
                signatures: std::array::from_fn(|_| None),
            },
        );
    }

    fn measure(&mut self, view: &VoxelLodView, scale: f64) -> usize {
        let mut count = 0_usize;
        let target = view.area * scale;
        for zone in self.zones.values_mut() {
            for brick in zone.bricks.values_mut() {
                if scale == 1.0 {
                    let dx = view.camera[0] - brick.bounds_center.x;
                    let dy = view.camera[1] - brick.bounds_center.y;
                    let dz = view.camera[2] - brick.bounds_center.z;
                    let d = 1.0_f64.max((dx * dx + dy * dy + dz * dz).sqrt() - brick.bounds_radius);
                    brick.pixel_scale = if view.has_view && d <= view.distance {
                        (view.focal / d).powi(2)
                    } else {
                        0.0
                    };
                }
                for i in 0..zone.levels.len() {
                    let level = &zone.levels[i];
                    let threshold = if level.size > brick.size {
                        target * SURFACE_AREA_HYSTERESIS
                    } else {
                        target
                    };
                    let y_idx = brick.y.clamp(0, 3) as usize;
                    if i + 1 < zone.levels.len()
                        && level.area[y_idx] * brick.pixel_scale > threshold
                    {
                        continue;
                    }
                    brick.candidate = level.size;
                    if let Some(&(start, end)) = level.ranges.get(&brick.id) {
                        count += (end - start) / 16;
                    }
                    break;
                }
            }
        }
        count
    }

    pub fn build(&mut self, view: &VoxelLodView) -> (Vec<BuiltTile>, VoxelLodStats) {
        if self.torus != view.torus {
            self.torus = view.torus;
            for zone in self.zones.values_mut() {
                zone.signatures = std::array::from_fn(|_| None);
                for brick in zone.bricks.values_mut() {
                    let (center, radius) = compute_bent_bounds_sphere(
                        f64::from(zone.source.x * 512 + brick.x * 64),
                        f64::from(zone.source.x * 512 + (brick.x + 1) * 64),
                        f64::from(brick.y * 64),
                        f64::from((brick.y + 1) * 64),
                        f64::from(zone.source.z * 512 + brick.z * 64),
                        f64::from(zone.source.z * 512 + (brick.z + 1) * 64),
                        self.torus,
                    );
                    brick.bounds_center = center;
                    brick.bounds_radius = radius;
                }
            }
        }

        let mut scale = 1.0_f64;
        let mut lower = 1.0_f64;
        let mut faces = self.measure(view, scale);
        while faces > view.face_budget && scale < 65536.0 {
            lower = scale;
            scale *= 2.0;
            faces = self.measure(view, scale);
        }
        if scale > 1.0 {
            let mut upper = scale;
            for _ in 0..8 {
                scale = (lower + upper) * 0.5;
                if self.measure(view, scale) > view.face_budget {
                    lower = scale;
                } else {
                    upper = scale;
                }
            }
            scale = upper;
            faces = self.measure(view, scale);
        }

        let mut out_tiles = Vec::new();
        let mut zone_keys: Vec<String> = self.zones.keys().cloned().collect();
        zone_keys.sort();

        for zone_key in zone_keys {
            let zone = self.zones.get_mut(&zone_key).unwrap();
            for brick in zone.bricks.values_mut() {
                brick.size = brick.candidate;
            }
            let origin_x = f64::from(zone.source.x * 512);
            let origin_z = f64::from(zone.source.z * 512);
            let origin = [origin_x as f32, 0.0, origin_z as f32];
            for tile_idx in 0..16 {
                let tx = (tile_idx / 4) as i32;
                let tz = (tile_idx % 4) as i32;
                let mut sig = String::from("0:0:0");
                let mut count = 0_usize;
                for &id in &zone.tiles[tile_idx] {
                    let size = zone.bricks[&id].size;
                    use std::fmt::Write;
                    let _ = write!(sig, "/{id}:{size}");
                    let level_idx = zone.mips_by_size[&size];
                    if let Some(&(start, end)) = zone.levels[level_idx].ranges.get(&id) {
                        count += (end - start) / 16;
                    }
                }
                if zone.signatures[tile_idx].as_deref() == Some(sig.as_str()) {
                    continue;
                }
                zone.signatures[tile_idx] = Some(sig);

                let mut packed_faces = Vec::with_capacity(count);
                let mut visibility = Vec::with_capacity(count.div_ceil(VOXEL_FACE_BLOCK));
                let mut min_x = f64::INFINITY;
                let mut min_y = f64::INFINITY;
                let mut min_z = f64::INFINITY;
                let mut max_x = f64::NEG_INFINITY;
                let mut max_y = f64::NEG_INFINITY;
                let mut max_z = f64::NEG_INFINITY;

                // Collect selected face slices in tile brick order.
                let mut selected: Vec<(&[u8], usize, usize)> = Vec::new();
                for &id in &zone.tiles[tile_idx] {
                    let size = zone.bricks[&id].size;
                    let level = &zone.levels[zone.mips_by_size[&size]];
                    if let Some(&(start, end)) = level.ranges.get(&id) {
                        selected.push((&level.faces, start, end));
                    }
                }

                // Pack 16-byte faces & compute visibility per 16-face block.
                let mut block_corners = [[DVec3::ZERO; 4]; VOXEL_FACE_BLOCK];
                let mut block_dirs = [0_u8; VOXEL_FACE_BLOCK];
                let mut block_dims =
                    [(0.0_f64, 0.0_f64, 0.0_f64, 0.0_f64, 0.0_f64); VOXEL_FACE_BLOCK];
                let mut block_len = 0_usize;

                let flush_block =
                    |len: usize,
                     block_dirs: &[u8; VOXEL_FACE_BLOCK],
                     block_dims: &[(f64, f64, f64, f64, f64); VOXEL_FACE_BLOCK],
                     block_corners: &[[DVec3; 4]; VOXEL_FACE_BLOCK],
                     visibility: &mut Vec<VisibilityBlock>| {
                        if len == 0 {
                            return;
                        }
                        let mut b_min_x = f64::INFINITY;
                        let mut b_min_y = f64::INFINITY;
                        let mut b_min_z = f64::INFINITY;
                        let mut b_max_x = f64::NEG_INFINITY;
                        let mut b_max_y = f64::NEG_INFINITY;
                        let mut b_max_z = f64::NEG_INFINITY;
                        let mut flat_min_x = f64::INFINITY;
                        let mut flat_max_x = f64::NEG_INFINITY;
                        let mut flat_min_z = f64::INFINITY;
                        let mut flat_max_z = f64::NEG_INFINITY;
                        let mut normals = [[0.0_f32; 3]; VOXEL_FACE_BLOCK * 2];
                        let mut normal_count = 0_usize;
                        let mut sum = DVec3::ZERO;
                        let mut degenerate = false;

                        for i in 0..len {
                            let dir = block_dirs[i] & 7;
                            let axis = dir >> 1;
                            let (fx, _fy, fz, w, h) = block_dims[i];
                            for (c, corner) in block_corners[i].iter().enumerate() {
                                let mut u = if c == 1 || c == 2 { 1.0 } else { 0.0 };
                                let v = if c >= 2 { 1.0 } else { 0.0 };
                                if (dir & 1) == 0 {
                                    u = 1.0 - u;
                                }
                                let px = fx
                                    + if axis == 0 {
                                        0.0
                                    } else if axis == 1 {
                                        v * h
                                    } else {
                                        u * w
                                    };
                                let pz = fz
                                    + if axis == 2 {
                                        0.0
                                    } else if axis == 0 {
                                        v * h
                                    } else {
                                        u * w
                                    };
                                let p = *corner;
                                b_min_x = b_min_x.min(p.x);
                                b_max_x = b_max_x.max(p.x);
                                b_min_y = b_min_y.min(p.y);
                                b_max_y = b_max_y.max(p.y);
                                b_min_z = b_min_z.min(p.z);
                                b_max_z = b_max_z.max(p.z);
                                flat_min_x = flat_min_x.min(px);
                                flat_max_x = flat_max_x.max(px);
                                flat_min_z = flat_min_z.min(pz);
                                flat_max_z = flat_max_z.max(pz);
                            }
                            for b in 1..=2 {
                                let n = (block_corners[i][b] - block_corners[i][0])
                                    .cross(block_corners[i][b + 1] - block_corners[i][0]);
                                if n.length_squared() < 1e-12 {
                                    degenerate = true;
                                    continue;
                                }
                                let n = n.normalize();
                                normals[normal_count] = [n.x as f32, n.y as f32, n.z as f32];
                                normal_count += 1;
                                sum += n;
                            }
                        }

                        let (reference, deviation) = if degenerate || normal_count == 0 {
                            let r = if normal_count > 0 {
                                DVec3::new(
                                    f64::from(normals[0][0]),
                                    f64::from(normals[0][1]),
                                    f64::from(normals[0][2]),
                                )
                            } else {
                                DVec3::ZERO
                            };
                            (r, 2.0_f64)
                        } else {
                            let mean_len = sum.length();
                            if mean_len < 1e-6 {
                                (
                                    DVec3::new(
                                        f64::from(normals[0][0]),
                                        f64::from(normals[0][1]),
                                        f64::from(normals[0][2]),
                                    ),
                                    2.0_f64,
                                )
                            } else {
                                let r = sum / mean_len;
                                let mut dev = 0.0_f64;
                                for n in &normals[..normal_count] {
                                    let nv = DVec3::new(
                                        f64::from(n[0]),
                                        f64::from(n[1]),
                                        f64::from(n[2]),
                                    );
                                    dev = dev.max((nv - r).length());
                                }
                                (r, dev)
                            }
                        };
                        let dx = b_max_x - b_min_x;
                        let dy = b_max_y - b_min_y;
                        let dz = b_max_z - b_min_z;
                        visibility.push(VisibilityBlock {
                            sphere: [
                                ((b_min_x + b_max_x) * 0.5) as f32,
                                ((b_min_y + b_max_y) * 0.5) as f32,
                                ((b_min_z + b_max_z) * 0.5) as f32,
                                ((dx * dx + dy * dy + dz * dz).sqrt() * 0.5 + 0.01) as f32,
                            ],
                            cone: [
                                reference.x as f32,
                                reference.y as f32,
                                reference.z as f32,
                                (deviation + 0.00001) as f32,
                            ],
                            flat: [
                                flat_min_x as f32,
                                flat_max_x as f32,
                                flat_min_z as f32,
                                flat_max_z as f32,
                            ],
                        });
                    };

                for (faces_bytes, start, end) in selected {
                    for chunk in faces_bytes[start..end].as_chunks::<16>().0 {
                        let ox = u16::from_le_bytes([chunk[0], chunk[1]]);
                        let oy = u16::from_le_bytes([chunk[2], chunk[3]]);
                        let oz = u16::from_le_bytes([chunk[4], chunk[5]]);
                        let su = u16::from_le_bytes([chunk[6], chunk[7]]);
                        let sv = u16::from_le_bytes([chunk[8], chunk[9]]);
                        let dir = chunk[10];
                        let em = chunk[11];
                        let r = if em != 0 {
                            chunk[12]
                        } else {
                            linear_srgb_byte(chunk[12])
                        };
                        let g = if em != 0 {
                            chunk[13]
                        } else {
                            linear_srgb_byte(chunk[13])
                        };
                        let b = if em != 0 {
                            chunk[14]
                        } else {
                            linear_srgb_byte(chunk[14])
                        };

                        let a_word = u32::from(ox) | (u32::from(oy) << 16);
                        let b_word = u32::from(oz) | (u32::from(su) << 16);
                        let c_word = u32::from(sv) | (u32::from(dir) << 16) | (3 << 19);
                        let d_word = (if em != 0 { 2_u32 } else { 1_u32 } << 24)
                            | (u32::from(r) << 16)
                            | (u32::from(g) << 8)
                            | u32::from(b);
                        packed_faces.push(PackedFace {
                            words: [a_word, b_word, c_word, d_word],
                        });

                        let x = f64::from(ox) / 8.0;
                        let y = f64::from(oy) / 8.0;
                        let z = f64::from(oz) / 8.0;
                        let w = f64::from(su) / 8.0;
                        let h = f64::from(sv) / 8.0;
                        let axis = (dir & 7) >> 1;

                        min_x = min_x.min(x);
                        min_y = min_y.min(y);
                        min_z = min_z.min(z);
                        max_x = max_x.max(
                            x + if axis == 0 {
                                0.0
                            } else if axis == 1 {
                                h
                            } else {
                                w
                            },
                        );
                        max_y = max_y.max(
                            y + if axis == 1 {
                                0.0
                            } else if axis == 0 {
                                w
                            } else {
                                h
                            },
                        );
                        max_z = max_z.max(
                            z + if axis == 2 {
                                0.0
                            } else if axis == 0 {
                                h
                            } else {
                                w
                            },
                        );

                        let fx = x + origin_x;
                        let fz = z + origin_z;
                        block_dirs[block_len] = dir;
                        block_dims[block_len] = (fx, y, fz, w, h);
                        for (c, corner) in block_corners[block_len].iter_mut().enumerate() {
                            let mut u = if c == 1 || c == 2 { 1.0 } else { 0.0 };
                            let v = if c >= 2 { 1.0 } else { 0.0 };
                            if (dir & 1) == 0 {
                                u = 1.0 - u;
                            }
                            let px = fx
                                + if axis == 0 {
                                    0.0
                                } else if axis == 1 {
                                    v * h
                                } else {
                                    u * w
                                };
                            let py = y + if axis == 1 {
                                0.0
                            } else if axis == 0 {
                                u * w
                            } else {
                                v * h
                            };
                            let pz = fz
                                + if axis == 2 {
                                    0.0
                                } else if axis == 0 {
                                    v * h
                                } else {
                                    u * w
                                };
                            *corner = project(px, py, pz, self.torus);
                        }
                        block_len += 1;
                        if block_len == VOXEL_FACE_BLOCK {
                            flush_block(
                                block_len,
                                &block_dirs,
                                &block_dims,
                                &block_corners,
                                &mut visibility,
                            );
                            block_len = 0;
                        }
                    }
                }
                if block_len > 0 {
                    flush_block(
                        block_len,
                        &block_dirs,
                        &block_dims,
                        &block_corners,
                        &mut visibility,
                    );
                }

                if count == 0 {
                    min_x = f64::from(tx * 128);
                    max_x = min_x;
                    min_y = 0.0;
                    max_y = 0.0;
                    min_z = f64::from(tz * 128);
                    max_z = min_z;
                }
                min_x += origin_x;
                max_x += origin_x;
                min_z += origin_z;
                max_z += origin_z;
                let (b_center, b_radius) = compute_bent_bounds_sphere(
                    min_x, max_x, min_y, max_y, min_z, max_z, self.torus,
                );
                let _ = _unused_split_hint();
                out_tiles.push(BuiltTile {
                    key: format!("far:{}:{tile_idx}", zone.source.key),
                    origin,
                    bounds: [
                        b_center.x as f32,
                        b_center.y as f32,
                        b_center.z as f32,
                        b_radius as f32,
                    ],
                    faces: count,
                    data: packed_faces,
                    visibility,
                });
            }
        }

        let stats = VoxelLodStats {
            faces,
            budget: view.face_budget,
            requested_area_px2: view.area,
            effective_area_px2: view.area * scale,
        };
        (out_tiles, stats)
    }
}

impl Default for VoxelLodPlanner {
    fn default() -> Self {
        Self::new()
    }
}

#[inline]
const fn _unused_split_hint() -> usize {
    SPLIT_FACES
}

pub struct DistantWorker {
    dir: PathBuf,
    generator: TerrainGenerator,
    planner: VoxelLodPlanner,
    coverage: DistantCoverageCache,
    restored: HashSet<(i32, i32)>,
    restored_once: bool,
    edits_by_chunk: HashMap<(i32, i32), Vec<(Cell, u32)>>,
    edits_by_zone: HashMap<(i32, i32), Vec<(Cell, u32)>>,
    dirty: BTreeSet<(i32, i32)>,
    sources: HashMap<(i32, i32), VoxelLodSource>,
    token: u64,
    last_view_key: Option<(bool, [i64; 3], u32)>,
    last_stats: Option<VoxelLodStats>,
}

impl DistantWorker {
    pub fn new(source: WorldSource, restore_coverage: bool) -> Self {
        let dir = source
            .root
            .join("distant")
            .join(&source.manifest.source_hash);
        let _ = fs::create_dir_all(&dir);
        let generator = TerrainGenerator::new(source.manifest.seed, source.manifest.generator);
        let coverage = DistantCoverageCache::open(&dir, &source.manifest);
        Self {
            dir,
            generator,
            planner: VoxelLodPlanner::new(),
            coverage,
            restored: HashSet::new(),
            restored_once: !restore_coverage,
            edits_by_chunk: HashMap::new(),
            edits_by_zone: HashMap::new(),
            dirty: BTreeSet::new(),
            sources: HashMap::new(),
            token: 0,
            last_view_key: None,
            last_stats: None,
        }
    }

    fn install_zone(&mut self, x: i32, z: i32) -> Result<()> {
        let key = (x, z);
        let edited = self.edits_by_zone.contains_key(&key);
        let path = self.dir.join(format!("{x}_{z}.vxl.gz"));
        let mut mips = None;
        if !edited
            && path.is_file()
            && let Ok(gz) = fs::read(&path)
        {
            let mut raw = Vec::new();
            if GzDecoder::new(&gz[..])
                .take((MAX_SOURCE_BYTES + 1) as u64)
                .read_to_end(&mut raw)
                .is_ok()
                && let Ok(decoded) = decode_voxel_cache(&raw)
            {
                mips = Some(decoded);
            }
        }
        let mips = match mips {
            Some(m) => m,
            None => {
                let generated =
                    generate_voxel_surface_zone(&self.generator, x, z, &self.edits_by_chunk)?;
                if !edited {
                    let raw = encode_voxel_levels(&generated);
                    let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
                    if gz.write_all(&raw).is_ok()
                        && let Ok(compressed) = gz.finish()
                    {
                        let _ = write_atomic_fast(&path, &compressed);
                    }
                }
                generated
            }
        };
        if !edited {
            self.coverage.store(x, z, &mips);
        }
        self.token += 1;
        let source = VoxelLodSource {
            key: format!("{x},{z}"),
            x,
            z,
            token: self.token,
            mips,
        };
        self.dirty.remove(&key);
        self.planner.install(source.clone());
        self.sources.insert(key, source);
        Ok(())
    }

    pub fn step(&mut self, view: &crate::distant::View) -> Result<crate::distant::Frame> {
        if let Some(edits) = &view.edits {
            let mut new_edits_chunk: HashMap<(i32, i32), Vec<(Cell, u32)>> = HashMap::new();
            let mut new_edits_zone: HashMap<(i32, i32), Vec<(Cell, u32)>> = HashMap::new();
            let mut sorted_edits = edits.clone();
            sorted_edits.sort();
            for (cell, val) in sorted_edits {
                let size = if cell.micro { 128 } else { 16 };
                let cx = cell.x.div_euclid(size);
                let cz = cell.z.div_euclid(size);
                new_edits_chunk
                    .entry((cx, cz))
                    .or_default()
                    .push((cell, val));
                new_edits_zone
                    .entry((cx.div_euclid(32), cz.div_euclid(32)))
                    .or_default()
                    .push((cell, val));
            }
            for key in self
                .edits_by_zone
                .keys()
                .chain(new_edits_zone.keys())
                .copied()
                .collect::<Vec<_>>()
            {
                if self.edits_by_zone.get(&key) != new_edits_zone.get(&key) {
                    self.dirty.insert(key);
                }
            }
            self.edits_by_chunk = new_edits_chunk;
            self.edits_by_zone = new_edits_zone;
        }

        let torus = view.torus;
        let bent_cam = project(view.camera[0], view.camera[1], view.camera[2], torus);
        let dist = |x: i32, z: i32| -> f64 {
            let p = project(
                f64::from(x * 512 + 256),
                128.0,
                f64::from(z * 512 + 256),
                torus,
            );
            (p - bent_cam).length()
        };
        let mut zones: Vec<(i32, i32)> =
            (0..32).flat_map(|x| (0..4).map(move |z| (x, z))).collect();
        zones.sort_by(|&(ax, az), &(bx, bz)| dist(ax, az).total_cmp(&dist(bx, bz)));

        let lod_view = VoxelLodView {
            camera: [bent_cam.x, bent_cam.y, bent_cam.z],
            focal: f64::from(view.height.max(1)) / (2.0 * (35.0_f64.to_radians()).tan()),
            area: 1.0,
            distance: 2048.0 * 16.0,
            face_budget: (512 * 1024 * 1024) / 48,
            has_view: true,
            torus,
        };

        if !self.restored_once {
            self.restored_once = true;
            let mut preview = VoxelLodPlanner::new();
            let mut source_bytes = 0_usize;
            for &(x, z) in &zones {
                if self.edits_by_zone.contains_key(&(x, z)) {
                    continue;
                }
                if let Some(mips) = self.coverage.read(x, z) {
                    source_bytes += mips[0].faces.len();
                    preview.install(VoxelLodSource {
                        key: format!("{x},{z}"),
                        x,
                        z,
                        token: 0,
                        mips,
                    });
                    self.restored.insert((x, z));
                }
            }
            if !self.restored.is_empty() {
                let (built, stats) = preview.build(&lod_view);
                let tiles = built
                    .into_iter()
                    .map(|t| crate::distant::Tile {
                        key: t.key,
                        file: String::new(),
                        bounds: t.bounds,
                        faces: t.faces,
                        format: 2,
                        origin: t.origin,
                        data: t.data,
                        visibility: t.visibility,
                    })
                    .collect();
                return Ok(crate::distant::Frame {
                    torus,
                    source_limited_zones: self.restored.len(),
                    tiles,
                    zones: self.restored.len(),
                    ready: false,
                    refined_zones: 0,
                    cache_restored_zones: self.restored.len(),
                    source_bytes,
                    stats: serde_json::to_value(stats)?,
                });
            }
        }

        let next = zones
            .iter()
            .copied()
            .find(|k| self.dirty.contains(k))
            .or_else(|| {
                zones
                    .iter()
                    .copied()
                    .find(|k| !self.sources.contains_key(k))
            });
        if let Some((x, z)) = next {
            self.install_zone(x, z)?;
        }

        let nearest_limited = zones.iter().take(4).find_map(|k| {
            self.sources
                .get(k)
                .filter(|s| s.mips[0].cell_size > 1)
                .map(|s| (s.x, s.z))
        });
        if let Some((x, z)) = nearest_limited {
            self.install_zone(x, z)?;
        }

        let mut resident: usize = self
            .sources
            .values()
            .map(|s| s.mips.iter().map(|m| m.faces.len()).sum::<usize>())
            .sum();
        let mut farthest: Vec<(i32, i32)> = self.sources.keys().copied().collect();
        farthest.sort_by(|&(ax, az), &(bx, bz)| dist(bx, bz).total_cmp(&dist(ax, az)));
        for key in farthest {
            while resident > 1024 * 1024 * 1024 {
                let Some(source) = self.sources.get_mut(&key) else {
                    break;
                };
                if source.mips.len() <= 1 {
                    break;
                }
                resident -= source.mips[0].faces.len();
                source.mips.remove(0);
                self.token += 1;
                source.token = self.token;
                let cloned = source.clone();
                self.planner.install(cloned);
            }
        }

        let view_key = (
            torus,
            [
                bent_cam.x.to_bits() as i64,
                bent_cam.y.to_bits() as i64,
                bent_cam.z.to_bits() as i64,
            ],
            view.height,
        );
        let unchanged = next.is_none()
            && nearest_limited.is_none()
            && self.last_view_key == Some(view_key)
            && self.last_stats.is_some();
        let (built_tiles, stats) = if unchanged {
            (Vec::new(), self.last_stats.clone().unwrap())
        } else {
            self.planner.build(&lod_view)
        };
        self.last_view_key = Some(view_key);
        self.last_stats = Some(stats.clone());

        let tiles = built_tiles
            .into_iter()
            .map(|t| crate::distant::Tile {
                key: t.key,
                file: String::new(),
                bounds: t.bounds,
                faces: t.faces,
                format: 2,
                origin: t.origin,
                data: t.data,
                visibility: t.visibility,
            })
            .collect();
        let union_zones: HashSet<(i32, i32)> = self
            .restored
            .iter()
            .copied()
            .chain(self.sources.keys().copied())
            .collect();
        let source_limited = self
            .sources
            .values()
            .filter(|s| s.mips[0].cell_size > 1)
            .count();

        Ok(crate::distant::Frame {
            torus,
            source_limited_zones: source_limited,
            tiles,
            zones: union_zones.len(),
            ready: self.sources.len() == 128 && self.dirty.is_empty(),
            refined_zones: self.sources.len(),
            cache_restored_zones: self.restored.len(),
            source_bytes: resident,
            stats: serde_json::to_value(stats)?,
        })
    }
}
