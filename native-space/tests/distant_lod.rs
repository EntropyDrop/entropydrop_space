use flate2::{Compression, write::GzEncoder};
use sha2::{Digest, Sha256};
use space_native::{
    distant::View,
    distant_lod::{
        DistantCoverageCache, DistantWorker, VOXEL_LOD_SIZES, VoxelLodPlanner, VoxelLodSource,
        VoxelLodView, VoxelSurfaceMip, apply_distant_edits, decode_voxel_cache,
        encode_voxel_levels, generate_voxel_surface_zone,
    },
    world::{Cell, Chunk, Manifest, WorldSource, index as world_index},
    worldgen::TerrainGenerator,
};
use std::{collections::HashMap, fs, io::Write, path::PathBuf, sync::Arc};

fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(s, "{b:02x}");
    }
    s
}

fn hex_sha256(bytes: &[u8]) -> String {
    hex_encode(&Sha256::digest(bytes))
}

fn fixture_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("space-native-distant-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn sample_manifest() -> Manifest {
    Manifest {
        schema: 1,
        world: "test".into(),
        seed: 42,
        generator: 1,
        spawn: [0.0, 0.0, 0.0],
        source_hash: "fixture-v1".into(),
    }
}

fn sample_mips() -> Vec<VoxelSurfaceMip> {
    VOXEL_LOD_SIZES
        .into_iter()
        .map(|cell_size| {
            let mut face = vec![0_u8; 16];
            let span = (cell_size * 8) as u16;
            face[6..8].copy_from_slice(&span.to_le_bytes());
            face[8..10].copy_from_slice(&span.to_le_bytes());
            face[10] = 3;
            face[12] = 123;
            face[13] = 45;
            face[14] = 67;
            VoxelSurfaceMip {
                cell_size,
                faces: Arc::new(face),
            }
        })
        .collect()
}

#[test]
fn coverage_cache_restores_source_scoped_data_and_handles_corruption() {
    let dir = fixture_dir();
    let manifest = sample_manifest();
    let mut cache = DistantCoverageCache::open(&dir, &manifest);
    let levels = sample_mips();
    for x in 0..32 {
        for z in 0..4 {
            assert!(cache.store(x, z, &levels));
        }
    }
    let mut reopened = DistantCoverageCache::open(&dir, &manifest);
    let read_back = reopened.read(31, 3).unwrap();
    assert_eq!(read_back.len(), 1);
    assert_eq!(read_back[0].cell_size, 64);
    assert_eq!(*read_back[0].faces, *levels.last().unwrap().faces);
    assert!(reopened.store(0, 0, &levels));
    let index: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.join("coverage-v1.json")).unwrap()).unwrap();
    assert_eq!(index["complete"], true);
    assert_eq!(index["zones"].as_array().unwrap().len(), 128);

    for changed in [
        Manifest {
            seed: 7,
            ..manifest.clone()
        },
        Manifest {
            generator: 3,
            ..manifest.clone()
        },
        Manifest {
            source_hash: "other".into(),
            ..manifest.clone()
        },
        Manifest {
            world: "other".into(),
            ..manifest.clone()
        },
    ] {
        assert!(
            DistantCoverageCache::open(&dir, &changed)
                .read(0, 0)
                .is_none()
        );
    }

    let path = dir.join("0_0.overview.vxl.gz");
    let mut corrupt = fs::read(&path).unwrap();
    *corrupt.last_mut().unwrap() ^= 1;
    fs::write(&path, &corrupt).unwrap();
    assert!(reopened.read(0, 0).is_none());
    assert!(reopened.read(1, 0).is_some());
    assert!(reopened.store(0, 0, &levels));
    assert!(reopened.read(0, 0).is_some());

    fs::write(dir.join("coverage-v1.json"), b"{broken").unwrap();
    assert!(
        DistantCoverageCache::open(&dir, &manifest)
            .read(1, 0)
            .is_none()
    );
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn cache_failures_are_optional_and_bounded_decoder_rejects_malformed_levels() {
    let dir = fixture_dir();
    let file = dir.join("not-a-directory");
    fs::write(&file, b"fixture").unwrap();
    let manifest = sample_manifest();
    let mut cache = DistantCoverageCache::open(&file, &manifest);
    assert!(!cache.store(0, 0, &sample_mips()));
    assert!(cache.read(0, 0).is_none());

    let valid = encode_voxel_levels(&sample_mips());
    assert_eq!(decode_voxel_cache(&valid).unwrap().len(), 7);
    for len in [0, 7, 9, valid.len() - 1] {
        assert!(decode_voxel_cache(&valid[..len]).is_err());
    }
    let mut bad = valid.clone();
    bad[8] = 3;
    assert!(decode_voxel_cache(&bad).is_err());
    let mut extra = valid;
    extra.push(0);
    assert!(decode_voxel_cache(&extra).is_err());
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn distant_edits_overlay_matches_standard_and_micro_removal_and_repaint() {
    let mut chunk = Chunk::empty();
    chunk.cells[world_index(15, 20, 15)] = (1 << 24) | 0xaabbcc;
    let mut details = vec![[127, 160, 127, 0x123456], [126, 160, 127, 0xabcdef]];
    apply_distant_edits(
        &mut chunk,
        &mut details,
        &[
            (
                Cell {
                    x: 16383,
                    y: 20,
                    z: 2047,
                    micro: false,
                },
                0,
            ),
            (
                Cell {
                    x: 131071,
                    y: 160,
                    z: 16383,
                    micro: true,
                },
                0,
            ),
            (
                Cell {
                    x: 131070,
                    y: 160,
                    z: 16383,
                    micro: true,
                },
                0x0200ff00,
            ),
            (
                Cell {
                    x: 16383,
                    y: 21,
                    z: 2047,
                    micro: false,
                },
                0x01ff0000,
            ),
        ],
    );
    assert_eq!(chunk.cells[world_index(15, 20, 15)], 0);
    assert_eq!(chunk.cells[world_index(15, 21, 15)], 0x01ff0000);
    assert_eq!(details, vec![[126, 160, 127, 0x0100ff00]]);
}

#[test]
fn cached_coverage_publishes_before_fine_sources_and_skips_edited_zones() {
    let root = fixture_dir();
    let manifest = sample_manifest();
    let cache_dir = root.join("distant").join(&manifest.source_hash);
    fs::create_dir_all(&cache_dir).unwrap();
    fs::write(
        root.join("manifest.json"),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();
    let levels = sample_mips();
    let raw = encode_voxel_levels(&levels);
    let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
    gz.write_all(&raw).unwrap();
    let gz_bytes = gz.finish().unwrap();
    let mut coverage = DistantCoverageCache::open(&cache_dir, &manifest);
    for x in 0..32 {
        for z in 0..4 {
            fs::write(cache_dir.join(format!("{x}_{z}.vxl.gz")), &gz_bytes).unwrap();
            assert!(coverage.store(x, z, &levels));
        }
    }
    let source = WorldSource::open(&root).unwrap();
    let mut worker = DistantWorker::new(source.clone(), true);
    let first = worker
        .step(&View {
            camera: [256.0, 100.0, 256.0],
            height: 720,
            torus: true,
            edits: Some(Vec::new()),
        })
        .unwrap();
    assert_eq!(first.refined_zones, 0);
    assert_eq!(first.zones, 128);
    assert_eq!(first.cache_restored_zones, 128);

    let mut frame = first;
    for _ in 0..129 {
        if frame.ready {
            break;
        }
        frame = worker
            .step(&View {
                camera: [256.0, 100.0, 256.0],
                height: 720,
                torus: true,
                edits: Some(Vec::new()),
            })
            .unwrap();
    }
    assert!(frame.ready);
    assert_eq!(frame.refined_zones, 128);
    let idle = worker
        .step(&View {
            camera: [256.0, 100.0, 256.0],
            height: 720,
            torus: true,
            edits: Some(Vec::new()),
        })
        .unwrap();
    assert!(idle.tiles.is_empty());

    let mut edited_worker = DistantWorker::new(source, true);
    let edited_first = edited_worker
        .step(&View {
            camera: [256.0, 100.0, 256.0],
            height: 720,
            torus: true,
            edits: Some(vec![(Cell::new(1, 2, 3, false), 0)]),
        })
        .unwrap();
    assert_eq!(edited_first.cache_restored_zones, 127);
    assert!(
        edited_first
            .tiles
            .iter()
            .all(|t| !t.key.starts_with("far:0,0:"))
    );
    assert!(
        DistantCoverageCache::open(&cache_dir, &manifest)
            .read(0, 0)
            .is_some()
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn voxel_surface_zones_and_packed_tiles_match_typescript_golden_hashes() {
    let cases = [
        (
            1_u32,
            42_i64,
            2_936_064_usize,
            "cdaad4494828f30e44c2bc7b00c45b9b7f97170249bf2e991aff5c5d53944e4a",
            16_usize,
            46_683_usize,
            "11acb47d8e53a5200b3c8126d9e0c1637b41cb8afa90611c30f8a779bcf9e19f",
            35_088_usize,
            48_790_848.389960386_f64,
        ),
        (
            2_u32,
            20_260_922_i64,
            13_403_712_usize,
            "6508ff6221447fe4a285f0c8f6878e0416ccae00f390f4977a81ea80c91dca36",
            16_usize,
            228_154_usize,
            "a8cdb0d40fa7ca2841314e6a3959155fd181dea727f023749bebdd517880d2f8",
            171_216_usize,
            237_929_215.92751765_f64,
        ),
        (
            3_u32,
            42_i64,
            12_127_760_usize,
            "b3e27055c1a1a6dc2c33d96ad10f2b9938a4df2967e08548b3f816b5e35f4d4b",
            16_usize,
            153_727_usize,
            "ebf1f221c1f019f011f395fb38994bc2dd3f2931dacd662cf303aee6026c2f64",
            115_392_usize,
            160_710_593.84702918_f64,
        ),
    ];
    let empty_edits = HashMap::new();
    for (
        ver,
        seed,
        expected_len,
        expected_vxl_sha,
        expected_tiles,
        expected_faces,
        expected_faces_sha,
        expected_vis_floats,
        expected_vis_sum,
    ) in cases
    {
        let generator = TerrainGenerator::new(seed, ver);
        let levels = generate_voxel_surface_zone(&generator, 16, 2, &empty_edits).unwrap();
        let vxl = encode_voxel_levels(&levels);
        assert_eq!(vxl.len(), expected_len, "vxl len mismatch for gen {ver}");
        assert_eq!(
            hex_sha256(&vxl),
            expected_vxl_sha,
            "vxl sha mismatch for gen {ver}"
        );

        let mut planner = VoxelLodPlanner::new();
        planner.install(VoxelLodSource {
            key: "16,2".into(),
            x: 16,
            z: 2,
            token: 1,
            mips: levels,
        });
        let (tiles, stats) = planner.build(&VoxelLodView {
            camera: [0.0, 100.0, 0.0],
            focal: 500.0,
            area: 1.0,
            distance: 32768.0,
            face_budget: 10_000_000,
            has_view: true,
            torus: true,
        });
        assert_eq!(tiles.len(), expected_tiles);
        assert_eq!(stats.faces, expected_faces);
        let mut h = Sha256::new();
        let mut vis_floats = 0_usize;
        let mut vis_sum = 0.0_f64;
        for t in tiles {
            h.update(t.key.as_bytes());
            h.update(bytemuck::cast_slice(&t.data));
            let vis_slice: &[f32] = bytemuck::cast_slice(&t.visibility);
            vis_floats += vis_slice.len();
            for &v in vis_slice {
                assert!(v.is_finite());
                vis_sum += f64::from(v);
            }
        }
        assert_eq!(
            hex_encode(&h.finalize()),
            expected_faces_sha,
            "packed tile faces sha mismatch for gen {ver}"
        );
        assert_eq!(vis_floats, expected_vis_floats);
        assert!(
            (vis_sum - expected_vis_sum).abs() < 1e-2,
            "visibility checksum drift for gen {ver}: got {vis_sum}, expected {expected_vis_sum}"
        );
    }
}
