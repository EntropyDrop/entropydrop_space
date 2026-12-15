use glam::DVec3;
use space_native::{
    editor::PlacedEntity,
    protocol::inventory as pb,
    runtime::{Click, Frame, Input, Runtime},
    world::{Cell, Chunk, World, WorldSource, index as world_index},
};
use std::{path::PathBuf, time::Duration};

fn temp_world(name: &str) -> (PathBuf, World) {
    let dir =
        std::env::temp_dir().join(format!("space-native-sim-{name}-{}", uuid::Uuid::new_v4()));
    let source = WorldSource::ensure(&dir, "nature").unwrap();
    let mut world = World::new(source);
    let mut cells = vec![0_u32; 16 * 256 * 16];
    for x in 0..16 {
        for z in 0..16 {
            cells[world_index(x, 0, z)] = 0x0177_7777;
        }
    }
    world.insert(
        (0, 0),
        Chunk {
            cells,
            micro: Default::default(),
        },
    );
    (dir, world)
}

fn cube_component(
    id: &str,
    body_type: pb::BodyType,
    use_gravity: Option<bool>,
    script: Option<&str>,
) -> pb::Component {
    pb::Component {
        id: id.into(),
        name: id.into(),
        body: Some(pb::BodyConfig {
            r#type: body_type as i32,
            mass: Some(1.0),
            restitution: None,
            friction: None,
            use_gravity,
            collision_enabled: None,
        }),
        blocks: vec![pb::Voxel {
            dx: 0,
            dy: 0,
            dz: 0,
            is_micro: false,
            micro_x: 0,
            micro_y: 0,
            micro_z: 0,
            color_rgb: 0xff5566,
            material_id: 0,
        }],
        script: script.map(str::to_owned),
        script_disabled: false,
        script_language: script.map(|_| "assemblyscript".into()).unwrap_or_default(),
        ..Default::default()
    }
}

fn step_runtime(
    runtime: &mut Runtime,
    world: &World,
    entities: &[PlacedEntity],
    revision: u64,
    steps: usize,
    clicks: Vec<Click>,
) -> Frame {
    runtime
        .submit(
            world,
            entities,
            revision,
            Input {
                steps,
                down: Vec::new(),
                clicks,
                player: [4.0, 10.0, 4.0],
                driver: None,
            },
        )
        .unwrap();
    let frame = runtime
        .responses
        .recv_timeout(Duration::from_secs(30))
        .unwrap()
        .unwrap();
    runtime.busy = false;
    frame
}

#[test]
fn chunk_collision_run_stable_gpu_geometry_and_stop_freeze() {
    let (dir, world) = temp_world("floor");
    let mut e = PlacedEntity::new(
        pb::Entity {
            root: Some(cube_component("root", pb::BodyType::Dynamic, None, None)),
            constraints: Vec::new(),
        },
        DVec3::new(4.0, 5.0, 4.0),
    );
    e.id = "10000000-0000-4000-8000-000000000001".into();

    let mut runtime = Runtime::new(&dir);
    let mut entities = vec![e];
    let first = step_runtime(&mut runtime, &world, &entities, 1, 0, Vec::new());
    assert_eq!(&first.entities[0].nodes[0].model[12..15], &[4.0, 5.0, 4.0]);
    assert_eq!(
        first.entities[0].nodes[0].voxels.as_ref().map(Vec::len),
        Some(1)
    );

    entities[0].running = true;
    let mut frame = step_runtime(&mut runtime, &world, &entities, 2, 5, Vec::new());
    for _ in 0..60 {
        frame = step_runtime(&mut runtime, &world, &entities, 2, 5, Vec::new());
    }
    let root = &frame.entities[0].nodes[0];
    assert!(
        root.model[13] >= 0.95 && root.model[13] <= 1.1,
        "Cube should rest on floor: {}",
        root.model[13]
    );
    assert!(
        root.voxels.is_none(),
        "unchanged geometry must not be resent every frame"
    );

    entities[0].running = false;
    let stopped = step_runtime(&mut runtime, &world, &entities, 3, 5, Vec::new());
    assert!(!stopped.entities[0].running);
    let y = stopped.entities[0].position[1];
    let next = step_runtime(&mut runtime, &world, &entities, 3, 5, Vec::new());
    assert_eq!(next.entities[0].position[1], y);

    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn assemblyscript_executes_in_wasmi_sandbox_and_reports_syntax_errors() {
    let (dir, world) = temp_world("as");
    let mut e = PlacedEntity::new(
        pb::Entity {
            root: Some(cube_component(
                "root",
                pb::BodyType::Dynamic,
                Some(false),
                Some(
                    r#"self.state.setNumber("ticks", self.state.getNumber("ticks") + 1); self.applyForce([0, 10, 0]);"#,
                ),
            )),
            constraints: Vec::new(),
        },
        DVec3::new(4.0, 5.0, 4.0),
    );
    e.running = true;

    let mut runtime = Runtime::new(&dir);
    let mut entities = vec![e];
    let mut frame = step_runtime(&mut runtime, &world, &entities, 1, 1, Vec::new());
    for _ in 0..10 {
        frame = step_runtime(&mut runtime, &world, &entities, 1, 1, Vec::new());
    }
    assert!(
        frame.entities[0].error.is_none(),
        "{:?}",
        frame.entities[0].error
    );
    assert!(
        frame.entities[0].velocity[1] > 0.0,
        "guest force must accelerate rigid body: {:?}",
        frame.entities[0].velocity
    );
    assert_eq!(
        frame.checkpoints[0].states["root"]["ticks"],
        serde_json::json!(11.0)
    );

    let mut broken = PlacedEntity::new(
        pb::Entity {
            root: Some(cube_component(
                "root",
                pb::BodyType::Dynamic,
                Some(false),
                Some("this is not valid code !!!"),
            )),
            constraints: Vec::new(),
        },
        DVec3::new(4.0, 5.0, 4.0),
    );
    broken.running = true;
    entities = vec![broken];
    let broken_frame = step_runtime(&mut runtime, &world, &entities, 2, 1, Vec::new());
    assert!(
        broken_frame.entities[0].error.is_some(),
        "compile error must surface in EntityState.error"
    );

    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn micro_terrain_hierarchy_pivots_and_seats_survive_unload_reload() {
    let (dir, mut world) = temp_world("hierarchy");
    let mut root = cube_component("root", pb::BodyType::Kinematic, Some(false), None);
    root.pivot = Some(pb::Vector3 {
        x: 0.5,
        y: 0.5,
        z: 0.5,
    });
    root.seats.push(pb::Seat {
        position: Some(pb::Vector3 {
            x: 0.0,
            y: 1.0,
            z: 0.0,
        }),
        rotation: None,
        fixed_orientation: Some(false),
    });
    let mut arm = cube_component("arm", pb::BodyType::Kinematic, Some(false), None);
    arm.pivot = Some(pb::Vector3 {
        x: 2.5,
        y: 0.5,
        z: 0.5,
    });
    arm.blocks[0].dx = 2;
    arm.blocks[0].color_rgb = 0x48dbfb;
    root.children.push(arm);

    let e = PlacedEntity::new(
        pb::Entity {
            root: Some(root),
            constraints: Vec::new(),
        },
        DVec3::new(4.0, 5.0, 4.0),
    );
    let mut runtime = Runtime::new(&dir);
    let entities = vec![e];
    world.set(Cell::new(16, 16, 16, true), 0x01ab_cdef);

    let frame = step_runtime(&mut runtime, &world, &entities, 1, 1, Vec::new());
    assert_eq!(frame.entities[0].nodes.len(), 2);
    assert!(
        frame.entities[0]
            .nodes
            .iter()
            .all(|n| n.model[12..15].iter().all(|v| v.is_finite()))
    );
    assert_eq!(frame.entities[0].nodes[0].seats.len(), 1);

    // Unload and reload chunk while preserving micro edit
    let removed_chunk = world.chunks.remove(&(0, 0)).unwrap();
    let _ = step_runtime(&mut runtime, &world, &entities, 1, 0, Vec::new());
    world.chunks.insert((0, 0), removed_chunk);
    let _ = step_runtime(&mut runtime, &world, &entities, 1, 0, Vec::new());
    assert_eq!(world.get(Cell::new(16, 16, 16, true)), 0x01ab_cdef);

    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn stopped_assemblies_and_set_type_preserve_gravity_semantics() {
    let (dir, world) = temp_world("gravity");
    let e = PlacedEntity::new(
        pb::Entity {
            root: Some(cube_component(
                "root",
                pb::BodyType::Kinematic,
                Some(false),
                Some(r#"self.body.setType("dynamic");"#),
            )),
            constraints: Vec::new(),
        },
        DVec3::new(4.0, 12.0, 4.0),
    );
    let mut runtime = Runtime::new(&dir);
    let mut entities = vec![e.clone()];
    let f0 = step_runtime(&mut runtime, &world, &entities, 1, 3, Vec::new());
    assert_eq!(f0.checkpoints[0].nodes[0].body_type, "kinematic");
    assert!(!f0.checkpoints[0].nodes[0].use_gravity);

    entities[0].running = true;
    let f1 = step_runtime(&mut runtime, &world, &entities, 2, 3, Vec::new());
    assert_eq!(f1.checkpoints[0].nodes[0].body_type, "dynamic");
    assert!(f1.checkpoints[0].nodes[0].use_gravity);
    assert!(f1.entities[0].velocity[1] < 0.0);

    entities[0].running = false;
    let f2 = step_runtime(&mut runtime, &world, &entities, 3, 1, Vec::new());
    assert_eq!(f2.checkpoints[0].nodes[0].body_type, "kinematic");
    assert!(!f2.checkpoints[0].nodes[0].use_gravity);

    let mut floating = PlacedEntity::new(
        pb::Entity {
            root: Some(cube_component(
                "root",
                pb::BodyType::Dynamic,
                Some(false),
                Some(r#"self.body.setType("dynamic");"#),
            )),
            constraints: Vec::new(),
        },
        DVec3::new(4.0, 12.0, 4.0),
    );
    floating.running = true;
    let f3 = step_runtime(&mut runtime, &world, &[floating], 4, 2, Vec::new());
    assert!(!f3.checkpoints[0].nodes[0].use_gravity);

    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn native_clicks_reach_script_once_and_retain_node_id() {
    let (dir, world) = temp_world("clicks");
    let mut e = PlacedEntity::new(
        pb::Entity {
            root: Some(cube_component(
                "root",
                pb::BodyType::Kinematic,
                Some(false),
                Some(
                    r#"if (!ctx.clickedBlock.isNull) { self.state.setNumber("clicks", self.state.getNumber("clicks") + 1); self.state.setString("node", ctx.clickedBlock.getString("nodeId")); }"#,
                ),
            )),
            constraints: Vec::new(),
        },
        DVec3::new(4.0, 5.0, 4.0),
    );
    e.running = true;
    let id = e.id.clone();
    let mut runtime = Runtime::new(&dir);
    let entities = vec![e];
    let _ = step_runtime(&mut runtime, &world, &entities, 1, 1, Vec::new());

    let click = Click {
        event_id: "native-click-test".into(),
        entity_id: id,
        player_id: "local".into(),
        node_id: "root".into(),
        kind: "standard".into(),
        position: [0.0, 0.0, 0.0],
        size: Some(1.0),
        decoration_id: None,
        point: [4.0, 5.0, 4.0],
        local_point: [0.0, 0.0, 0.0],
    };
    let f = step_runtime(
        &mut runtime,
        &world,
        &entities,
        1,
        5,
        vec![click.clone(), click],
    );
    assert_eq!(
        f.checkpoints[0].states["root"]["clicks"],
        serde_json::json!(1.0)
    );
    assert_eq!(
        f.checkpoints[0].states["root"]["node"],
        serde_json::json!("root")
    );

    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn constraints_world_anchors_and_inter_entity_messages_work() {
    let (dir, world) = temp_world("constraints");
    let mut root = cube_component(
        "root",
        pb::BodyType::Dynamic,
        Some(false),
        Some(r#"ctx.messages.send("20000000-0000-4000-8000-000000000002", "ping", "hello");"#),
    );
    let mut arm = cube_component("arm", pb::BodyType::Dynamic, Some(true), None);
    arm.blocks[0].dx = 2;
    arm.local_position = Some(pb::Vector3 {
        x: 2.0,
        y: 0.0,
        z: 0.0,
    });
    root.children.push(arm);

    let mut sender = PlacedEntity::new(
        pb::Entity {
            root: Some(root),
            constraints: vec![
                pb::EntityConstraint {
                    id: "anchor_root".into(),
                    r#type: pb::ConstraintType::Point as i32,
                    body_a_component_id: None,
                    body_b_component_id: "root".into(),
                    anchor_a: Some(pb::Vector3 {
                        x: 4.5,
                        y: 10.5,
                        z: 4.5,
                    }),
                    anchor_b: Some(pb::Vector3 {
                        x: 0.0,
                        y: 0.0,
                        z: 0.0,
                    }),
                    axis_a: None,
                    axis_b: None,
                    reference_a: None,
                    reference_b: None,
                    limits: None,
                    stiffness: 1.0,
                    collide_connected: false,
                },
                pb::EntityConstraint {
                    id: "hinge_arm".into(),
                    r#type: pb::ConstraintType::Hinge as i32,
                    body_a_component_id: Some("root".into()),
                    body_b_component_id: "arm".into(),
                    anchor_a: None,
                    anchor_b: None,
                    axis_a: None,
                    axis_b: None,
                    reference_a: None,
                    reference_b: None,
                    limits: Some(pb::ConstraintLimits {
                        min: -0.5,
                        max: 0.5,
                    }),
                    stiffness: 0.9,
                    collide_connected: false,
                },
            ],
        },
        DVec3::new(4.0, 10.0, 4.0),
    );
    sender.id = "10000000-0000-4000-8000-000000000001".into();
    sender.running = true;

    let mut receiver = PlacedEntity::new(
        pb::Entity {
            root: Some(cube_component(
                "root",
                pb::BodyType::Kinematic,
                Some(false),
                Some(
                    r#"const list = ctx.messages.received; if (list.length > 0) { self.state.setString("got", list.at(0).getString("payload")); }"#,
                ),
            )),
            constraints: Vec::new(),
        },
        DVec3::new(8.0, 5.0, 4.0),
    );
    receiver.id = "20000000-0000-4000-8000-000000000002".into();
    receiver.running = true;

    let mut runtime = Runtime::new(&dir);
    let entities = vec![sender, receiver];
    let _ = step_runtime(&mut runtime, &world, &entities, 1, 5, Vec::new());
    let f = step_runtime(&mut runtime, &world, &entities, 1, 5, Vec::new());

    // World anchor keeps root near [4.5, 10.5, 4.5] and hinge holds arm nearby.
    assert!((f.entities[0].position[1] - 10.5).abs() < 0.25);
    assert_eq!(
        f.checkpoints[1].states["root"]["got"],
        serde_json::json!("hello")
    );

    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn infinite_loop_script_traps_cleanly_on_budget() {
    let (dir, world) = temp_world("fuel");
    let mut e = PlacedEntity::new(
        pb::Entity {
            root: Some(cube_component(
                "root",
                pb::BodyType::Dynamic,
                Some(false),
                Some("while (true) {}"),
            )),
            constraints: Vec::new(),
        },
        DVec3::new(4.0, 8.0, 4.0),
    );
    e.running = true;
    let mut runtime = Runtime::new(&dir);
    let f = step_runtime(&mut runtime, &world, &[e], 1, 1, Vec::new());
    assert!(f.entities[0].error.is_some());
    assert!(!f.entities[0].running);

    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn checkpoint_save_and_restore_resumes_script_state_and_motion() {
    let (dir, world) = temp_world("checkpoint");
    let mut e = PlacedEntity::new(
        pb::Entity {
            root: Some(cube_component(
                "root",
                pb::BodyType::Dynamic,
                Some(false),
                Some(
                    r#"self.state.setNumber("ticks", self.state.getNumber("ticks") + 1); self.applyForce([0, 8, 0]);"#,
                ),
            )),
            constraints: Vec::new(),
        },
        DVec3::new(4.0, 6.0, 4.0),
    );
    e.running = true;
    let entities = vec![e];

    let mut rt1 = Runtime::new(&dir);
    let _ = step_runtime(&mut rt1, &world, &entities, 1, 5, Vec::new());
    let f = step_runtime(&mut rt1, &world, &entities, 1, 5, Vec::new());
    let saved_y = f.entities[0].position[1];
    assert_eq!(
        f.checkpoints[0].states["root"]["ticks"],
        serde_json::json!(10.0)
    );

    let save_path = dir.join("checkpoint-save.json.gz");
    let save = space_native::storage::Save {
        schema: 1,
        world: world.source.manifest.world.clone(),
        source_hash: world.source.manifest.source_hash.clone(),
        position: [4.0, 10.0, 4.0],
        entities: entities.clone(),
        checkpoints: f.checkpoints.clone(),
        ..Default::default()
    };
    space_native::storage::save(&save_path, &save).unwrap();
    let loaded = space_native::storage::load(
        &save_path,
        &world.source.manifest.world,
        &world.source.manifest.source_hash,
    )
    .unwrap();

    let mut rt2 = Runtime::new(&dir);
    rt2.restore_checkpoints(loaded.checkpoints);
    let resumed = step_runtime(&mut rt2, &world, &loaded.entities, 1, 1, Vec::new());
    assert_eq!(
        resumed.checkpoints[0].states["root"]["ticks"],
        serde_json::json!(11.0)
    );
    assert!(resumed.entities[0].position[1] >= saved_y);

    let _ = std::fs::remove_dir_all(dir);
}
