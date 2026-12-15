//! Pure-Rust contraption physics, rigid body hierarchy, constraints, terrain/entity
//! SAT collision, and AssemblyScript simulation orchestration.

use crate::{
    geometry::{WORLD_X, WORLD_Z, wrap_near},
    interaction,
    protocol::inventory as pb,
    runtime::{Click, Decoration, Driver, EntityState, Frame, Node, Seat},
    simulation::{
        asc_compiler::{CompiledScript, compile_entity_script},
        script_host::{
            MAX_BODY_VECTOR_COMPONENT, ScriptBodySnapshot, ScriptCommand, ScriptComponentSnapshot,
            ScriptSnapshot,
        },
        wasm_host::EntityScriptVm,
    },
    world::{Cell, Chunk, World, color, index as world_index},
};
use glam::{DMat4, DQuat, DVec3};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value as JsonValue};
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    sync::Arc,
};

const DT: f64 = 1.0 / 60.0;
const SUBSTEPS: usize = 3;
const SUBSTEP_DT: f64 = DT / SUBSTEPS as f64;
const GRAVITY: [f64; 3] = [0.0, -18.0, 0.0];
const CONSTRAINT_ITERATIONS: usize = 10;
const TERRAIN_CONTACT_ITERATIONS: usize = 10;
const RESTING_CONTACT_VELOCITY: f64 = 0.2;
const CONTACT_SLOP: f64 = 0.001;
const MAX_MUTATIONS_PER_STEP: usize = 4096;

#[derive(Clone, Debug)]
pub struct SimEntityInput {
    pub id: String,
    pub definition: pb::Entity,
    pub signature: [u8; 32],
    pub position: [f64; 3],
    pub rotation: [f64; 4],
    pub running: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NodeCheckpoint {
    pub id: String,
    pub body_type: String,
    pub use_gravity: bool,
    pub mass: f64,
    pub position: [f64; 3],
    pub quaternion: [f64; 4],
    pub velocity: [f64; 3],
    pub angular_velocity: [f64; 3],
    pub local_pos: [f64; 3],
    pub local_rot: [f64; 4],
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EntityCheckpoint {
    pub id: String,
    pub signature: [u8; 32],
    pub running: bool,
    pub tick: u64,
    pub total_time: f64,
    pub states: BTreeMap<String, JsonValue>,
    pub nodes: Vec<NodeCheckpoint>,
}

pub type ChunkUpdate = ((i32, i32), Option<Arc<Chunk>>);

#[derive(Clone)]
pub struct SimStepInput {
    pub epoch: u64,
    pub chunk_updates: Vec<ChunkUpdate>,
    pub edits: Vec<(Cell, u32)>,
    pub entities: Option<Vec<SimEntityInput>>,
    pub steps: usize,
    pub down: Vec<String>,
    pub clicks: Vec<Click>,
    pub player: [f64; 3],
    pub driver: Option<Driver>,
}

#[derive(Clone, Debug)]
struct AuthoredBody {
    body_type: String,
    mass: f64,
    use_gravity: bool,
    restitution: f64,
    friction: f64,
    linear_damping: f64,
    angular_damping: f64,
    collision_enabled: bool,
}

#[derive(Clone, Debug)]
struct RuntimeBody {
    body_type: String,
    position: DVec3,
    quaternion: DQuat,
    velocity: DVec3,
    angular_velocity: DVec3,
    applied_forces: DVec3,
    applied_torques: DVec3,
    mass: f64,
    inverse_inertia: f64,
    use_gravity: bool,
    restitution: f64,
    friction: f64,
    linear_damping: f64,
    angular_damping: f64,
    collision_enabled: bool,
    center_of_mass_local: DVec3,
    is_on_ground: bool,
    simulation_enabled: bool,
    authored: AuthoredBody,
}

#[derive(Clone, Debug)]
struct SimSeat {
    index: usize,
    fixed_orientation: bool,
    position: DVec3,
    rotation: DQuat,
}

#[derive(Clone, Debug)]
struct ComponentNode {
    id: String,
    parent_id: Option<String>,
    children: Vec<String>,
    pivot_local: DVec3,
    local_pos: DVec3,
    local_rot: DQuat,
    initial_local_pos: DVec3,
    initial_local_rot: DQuat,
    local_angular_velocity: DVec3,
    commanded_this_frame: bool,
    world_matrix: DMat4,
    voxels: Vec<[f64; 6]>,
    decorations: Vec<Decoration>,
    seats: Vec<SimSeat>,
    script_source: String,
    compile_error: Option<String>,
}

#[derive(Clone, Debug)]
struct SimConstraint {
    id: String,
    kind: String, // "point" | "hinge" | "weld"
    body_a: Option<String>,
    body_b: String,
    anchor_a: DVec3,
    anchor_b: DVec3,
    axis_a: DVec3,
    axis_b: DVec3,
    reference_a: DVec3,
    reference_b: DVec3,
    limits: Option<(f64, f64)>,
    stiffness: f64,
}

#[derive(Clone, Debug)]
struct DeliveredMessage {
    message_id: String,
    source_id: String,
    target_id: String,
    msg_type: String,
    encoding: String,
    payload: JsonValue,
}

struct SimEntity {
    id: String,
    signature: [u8; 32],
    running: bool,
    status: String,
    root_id: String,
    node_order: Vec<String>,
    nodes: HashMap<String, ComponentNode>,
    bodies: HashMap<String, RuntimeBody>,
    constraints: Vec<SimConstraint>,
    compiled: BTreeMap<String, Arc<CompiledScript>>,
    vm: EntityScriptVm,
    states: BTreeMap<String, JsonValue>,
    logs: VecDeque<String>,
    script_error: Option<String>,
    pending_clicks: VecDeque<Click>,
    inbox: Vec<DeliveredMessage>,
    tick: u64,
    total_time: f64,
    ground_distance: f64,
    geometry_version: u64,
    last_sent_geometry: u64,
    last_emitted_position: DVec3,
    last_emitted_rotation: DQuat,
    contacts: Vec<JsonValue>,
    recent_click_ids: VecDeque<(String, String)>,
}

pub struct SimulationWorld {
    terrain_source: crate::world::WorldSource,
    chunks: HashMap<(i32, i32), Arc<Chunk>>,
    edits: BTreeMap<Cell, u32>,
    entities: BTreeMap<String, SimEntity>,
    pending_checkpoints: HashMap<String, EntityCheckpoint>,
    previous_keys: HashSet<String>,
    mutations: Vec<(Cell, u32)>,
}

impl SimulationWorld {
    pub fn new(world_dir: &std::path::Path) -> Self {
        let manifest = crate::world::Manifest {
            schema: 1,
            world: "sim".into(),
            seed: 42,
            generator: 1,
            spawn: [0.0; 3],
            source_hash: "native-rust-v1".into(),
        };
        Self {
            terrain_source: crate::world::WorldSource {
                root: world_dir.to_owned(),
                manifest,
            },
            chunks: HashMap::new(),
            edits: BTreeMap::new(),
            entities: BTreeMap::new(),
            pending_checkpoints: HashMap::new(),
            previous_keys: HashSet::new(),
            mutations: Vec::new(),
        }
    }

    pub fn step(&mut self, input: SimStepInput) -> Frame {
        self.mutations.clear();
        for (key, chunk_opt) in input.chunk_updates {
            if let Some(chunk) = chunk_opt {
                self.chunks.insert(key, chunk);
            } else {
                self.chunks.remove(&key);
            }
        }
        for (cell, val) in input.edits {
            self.edits.insert(cell, val);
        }

        if let Some(defs) = input.entities {
            self.synchronize_entities(defs);
        }

        for click in input.clicks.into_iter().take(64) {
            if let Some(ent) = self.entities.get_mut(&click.entity_id) {
                let key = (click.player_id.clone(), click.event_id.clone());
                if !ent.recent_click_ids.contains(&key) {
                    if ent.recent_click_ids.len() >= 256 {
                        ent.recent_click_ids.pop_front();
                    }
                    ent.recent_click_ids.push_back(key);
                    if ent.pending_clicks.len() >= 64 {
                        ent.pending_clicks.pop_front();
                    }
                    ent.pending_clicks.push_back(click);
                }
            }
        }

        let keys: HashSet<String> = input.down.iter().cloned().collect();
        let pressed: Vec<String> = keys
            .iter()
            .filter(|k| !self.previous_keys.contains(*k))
            .cloned()
            .collect();
        let released: Vec<String> = self
            .previous_keys
            .iter()
            .filter(|k| !keys.contains(*k))
            .cloned()
            .collect();

        for s in 0..input.steps.min(5) {
            let p_step = if s == 0 { &pressed } else { &Vec::new() };
            let r_step = if s == 0 { &released } else { &Vec::new() };
            self.step_once(
                &input.down,
                p_step,
                r_step,
                input.player,
                input.driver.as_ref(),
            );
        }
        if input.steps > 0 {
            self.previous_keys = keys;
        }

        let mut entities = Vec::with_capacity(self.entities.len());
        let mut checkpoints = Vec::with_capacity(self.entities.len());
        for ent in self.entities.values_mut() {
            sync_entity_world_matrices(ent);
            let send_voxels = ent.last_emitted_position != ent.root_body().position
                || ent.last_emitted_rotation != ent.root_body().quaternion
                || ent.last_sent_geometry != ent.geometry_version;
            let include_voxels = ent.last_sent_geometry != ent.geometry_version;
            let _ = send_voxels;
            ent.last_sent_geometry = ent.geometry_version;
            ent.last_emitted_position = ent.root_body().position;
            ent.last_emitted_rotation = ent.root_body().quaternion;

            let mut nodes = Vec::with_capacity(ent.node_order.len());
            let mut cp_nodes = Vec::with_capacity(ent.node_order.len());
            for id in &ent.node_order {
                let node = &ent.nodes[id];
                let body = &ent.bodies[id];
                cp_nodes.push(NodeCheckpoint {
                    id: node.id.clone(),
                    body_type: body.body_type.clone(),
                    use_gravity: body.use_gravity,
                    mass: body.mass,
                    position: body.position.to_array(),
                    quaternion: body.quaternion.to_array(),
                    velocity: body.velocity.to_array(),
                    angular_velocity: body.angular_velocity.to_array(),
                    local_pos: node.local_pos.to_array(),
                    local_rot: node.local_rot.to_array(),
                });
                let model_dmat = node.world_matrix * DMat4::from_translation(-node.pivot_local);
                let seats = node
                    .seats
                    .iter()
                    .map(|s| Seat {
                        fixed_orientation: s.fixed_orientation,
                        index: s.index,
                        position: node.world_matrix.transform_point3(s.position).to_array(),
                        rotation: (node.world_matrix.to_scale_rotation_translation().1
                            * s.rotation)
                            .normalize()
                            .to_array(),
                    })
                    .collect();
                nodes.push(Node {
                    id: node.id.clone(),
                    model: model_dmat.as_mat4().to_cols_array(),
                    voxels: if include_voxels {
                        Some(node.voxels.clone())
                    } else {
                        None
                    },
                    decorations: node.decorations.clone(),
                    seats,
                });
            }

            checkpoints.push(EntityCheckpoint {
                id: ent.id.clone(),
                signature: ent.signature,
                running: ent.running,
                tick: ent.tick,
                total_time: ent.total_time,
                states: ent.states.clone(),
                nodes: cp_nodes,
            });
            let root_body = ent.root_body();
            let err = collect_entity_error(ent);
            entities.push(EntityState {
                id: ent.id.clone(),
                nodes,
                running: ent.running,
                status: ent.status.clone(),
                error: err,
                logs: ent.logs.iter().cloned().collect(),
                position: root_body.position.to_array(),
                velocity: root_body.velocity.to_array(),
            });
        }

        Frame {
            epoch: input.epoch,
            entities,
            mutations: std::mem::take(&mut self.mutations),
            checkpoints,
        }
    }

    pub fn restore_checkpoints(&mut self, checkpoints: Vec<EntityCheckpoint>) {
        for cp in checkpoints {
            if let Some(ent) = self.entities.get_mut(&cp.id) {
                apply_checkpoint_to_entity(ent, cp);
            } else {
                self.pending_checkpoints.insert(cp.id.clone(), cp);
            }
        }
    }

    fn synchronize_entities(&mut self, defs: Vec<SimEntityInput>) {
        let keep: HashSet<String> = defs.iter().map(|d| d.id.clone()).collect();
        self.entities.retain(|id, _| keep.contains(id));

        for def in defs {
            let needs_rebuild = match self.entities.get(&def.id) {
                Some(existing) => existing.signature != def.signature,
                None => true,
            };
            if needs_rebuild {
                let mut built = build_sim_entity(def.clone());
                if built.running {
                    enable_entity_scripts(&mut built);
                }
                if let Some(cp) = self.pending_checkpoints.remove(&def.id) {
                    apply_checkpoint_to_entity(&mut built, cp);
                }
                self.entities.insert(def.id, built);
            } else if let Some(ent) = self.entities.get_mut(&def.id)
                && ent.running != def.running
            {
                if def.running {
                    enable_entity_scripts(ent);
                } else {
                    stop_entity_scripts(ent);
                }
            }
        }
    }

    fn step_once(
        &mut self,
        down: &[String],
        pressed: &[String],
        released: &[String],
        player: [f64; 3],
        driver: Option<&Driver>,
    ) {
        let ids: Vec<String> = self.entities.keys().cloned().collect();
        let nearby: Vec<JsonValue> = self
            .entities
            .values()
            .map(|e| {
                let b = e.root_body();
                let cx = (b.position.x / 16.0).floor() as i32;
                let cz = (b.position.z / 16.0).floor() as i32;
                serde_json::json!({
                    "id": e.id,
                    "runtimeId": e.id,
                    "position": b.position.to_array(),
                    "velocity": b.velocity.to_array(),
                    "chunkId": format!("{cx},{cz}"),
                })
            })
            .collect();

        // 0. Re-anchor entities near the player periodically on the torus.
        for ent in self.entities.values_mut() {
            let root = ent.bodies.get_mut(&ent.root_id).unwrap();
            let dx = wrap_near(root.position.x, player[0], f64::from(WORLD_X)) - root.position.x;
            let dz = wrap_near(root.position.z, player[2], f64::from(WORLD_Z)) - root.position.z;
            if dx.abs() > 1e-6 || dz.abs() > 1e-6 {
                let shift = DVec3::new(dx, 0.0, dz);
                for body in ent.bodies.values_mut() {
                    body.position += shift;
                }
                sync_entity_world_matrices(ent);
            }
        }

        // 1. Run entity scripts.
        let mut delivered_messages: Vec<(String, DeliveredMessage)> = Vec::new();
        for id in &ids {
            let Some(mut ent) = self.entities.remove(id) else {
                continue;
            };
            ent.ground_distance = self.raycast_ground_distance(ent.root_body().position);
            if ent.running {
                ent.total_time += DT;
                ent.tick += 1;
                sync_entity_world_matrices(&mut ent);
                let is_driving = driver.is_some_and(|d| d.id == ent.id);
                let snap = build_script_snapshot(
                    &ent,
                    if is_driving { down } else { &[] },
                    if is_driving { pressed } else { &[] },
                    if is_driving { released } else { &[] },
                    player,
                    driver,
                    &nearby,
                );
                let enabled: BTreeMap<String, bool> =
                    ent.node_order.iter().map(|n| (n.clone(), true)).collect();

                let mut world_read = |kind: &str, pos: &[f64], off: Option<&[f64]>| -> JsonValue {
                    if kind == "micro" {
                        let c = DVec3::new(pos[0], pos[1], pos[2]).floor().as_ivec3();
                        let o = off.map_or([0.0; 3], |a| [a[0], a[1], a[2]]);
                        let mx = c.x * 8 + o[0].round() as i32;
                        let my = c.y * 8 + o[1].round() as i32;
                        let mz = c.z * 8 + o[2].round() as i32;
                        if !(0..2048).contains(&my) {
                            return serde_json::json!({ "block": 0, "color": 0, "materialId": 0 });
                        }
                        let val = self.world_get(Cell::new(mx, my, mz, true));
                        decode_cell_json(val)
                    } else {
                        let c = DVec3::new(pos[0], pos[1], pos[2]).floor().as_ivec3();
                        if !(0..256).contains(&c.y) {
                            return serde_json::json!({ "block": 0, "color": 0, "materialId": 0 });
                        }
                        let val = self.world_get(Cell::new(c.x, c.y, c.z, false));
                        decode_cell_json(val)
                    }
                };
                let mut world_raycast = |orig: &[f64],
                                         dir: &[f64],
                                         opts: &JsonValue|
                 -> JsonValue {
                    let dist = opts
                        .as_f64()
                        .or_else(|| opts.get("maxDistance").and_then(|v| v.as_f64()))
                        .unwrap_or(24.0)
                        .clamp(0.0, 256.0);
                    let w = self.world_snapshot_view();
                    if let Some(hit) = w.raycast(
                        DVec3::new(orig[0], orig[1], orig[2]),
                        DVec3::new(dir[0], dir[1], dir[2]).normalize_or_zero(),
                        dist,
                    ) {
                        serde_json::json!({
                            "hit": true,
                            "distance": hit.distance,
                            "point": (DVec3::new(orig[0], orig[1], orig[2]) + DVec3::new(dir[0], dir[1], dir[2]).normalize_or_zero() * hit.distance).to_array(),
                            "normal": hit.normal.to_array(),
                            "kind": if hit.cell.micro { "micro" } else { "standard" },
                        })
                    } else {
                        JsonValue::Null
                    }
                };

                let res = ent.vm.run_tick(
                    &snap,
                    &ent.compiled,
                    &enabled,
                    &mut world_read,
                    &mut world_raycast,
                );
                ent.inbox.clear();
                ent.contacts.clear();
                if res.ok {
                    ent.states = res.states;
                    if let Some(err) = res.error {
                        ent.script_error = Some(err);
                    }
                    let mut script_stopped = res.stopped;
                    let mut cmds_to_apply = res.commands;
                    for cmd in cmds_to_apply.drain(..) {
                        if cmd.scope == "control" && cmd.path == "stop" {
                            script_stopped = true;
                        } else if cmd.scope == "log" {
                            if let Some(msg) = cmd.args.first().and_then(|v| v.as_str()) {
                                if ent.logs.len() >= 12 {
                                    ent.logs.pop_front();
                                }
                                ent.logs.push_back(msg.to_owned());
                            }
                        } else if cmd.scope == "messages" && cmd.path == "send" {
                            if let (Some(target), Some(mtype), Some(payload)) = (
                                cmd.args.first().and_then(|v| v.as_str()),
                                cmd.args.get(1).and_then(|v| v.as_str()),
                                cmd.args.get(2),
                            ) {
                                let enc =
                                    cmd.args.get(3).and_then(|v| v.as_str()).unwrap_or("utf8");
                                delivered_messages.push((
                                    target.to_owned(),
                                    DeliveredMessage {
                                        message_id: uuid::Uuid::new_v4().to_string(),
                                        source_id: ent.id.clone(),
                                        target_id: target.to_owned(),
                                        msg_type: mtype.to_owned(),
                                        encoding: enc.to_owned(),
                                        payload: payload.clone(),
                                    },
                                ));
                            }
                        } else if cmd.scope == "world" {
                            self.apply_world_command(&cmd);
                        } else if cmd.scope == "component" {
                            apply_component_command(&mut ent, &cmd);
                        }
                    }
                    if script_stopped {
                        stop_entity_scripts(&mut ent);
                    }
                } else {
                    ent.script_error = res.error;
                    if res.fatal {
                        stop_entity_scripts(&mut ent);
                    }
                }
            }

            // Advance kinematic spin & reset per-frame script flags.
            advance_kinematics(&mut ent, DT);
            self.entities.insert(id.clone(), ent);
        }

        for (target, msg) in delivered_messages {
            if let Some(target_ent) = self.entities.get_mut(&target)
                && target_ent.inbox.len() < 64
            {
                target_ent.inbox.push(msg);
            }
        }

        // 2. Interleaved physics substeps across entities + terrain + entity pairs.
        for ent in self.entities.values_mut() {
            for b in ent.bodies.values_mut() {
                if b.simulation_enabled {
                    b.is_on_ground = false;
                }
            }
        }
        let mut frame_inputs: HashMap<(String, String), (DVec3, DVec3)> = HashMap::new();
        for ent in self.entities.values_mut() {
            for (nid, b) in &mut ent.bodies {
                if is_sim_dynamic(b) {
                    frame_inputs.insert(
                        (ent.id.clone(), nid.clone()),
                        (b.applied_forces, b.applied_torques),
                    );
                    b.applied_forces = DVec3::ZERO;
                    b.applied_torques = DVec3::ZERO;
                }
            }
        }

        for _sub in 0..SUBSTEPS {
            for ent in self.entities.values_mut() {
                let Some(root_b) = ent.bodies.get(&ent.root_id) else {
                    continue;
                };
                if !root_b.simulation_enabled && ent.bodies.values().all(|b| !b.simulation_enabled)
                {
                    continue;
                }
                let dyn_ids: Vec<String> = ent
                    .node_order
                    .iter()
                    .filter(|id| ent.bodies.get(*id).is_some_and(is_sim_dynamic))
                    .cloned()
                    .collect();
                if dyn_ids.is_empty() {
                    sync_entity_world_matrices(ent);
                    continue;
                }
                let mut prev = HashMap::new();
                for id in &dyn_ids {
                    let b = ent.bodies.get_mut(id).unwrap();
                    prev.insert(id.clone(), (b.position, b.quaternion));
                    let (force, torque) = frame_inputs
                        .get(&(ent.id.clone(), id.clone()))
                        .copied()
                        .unwrap_or((DVec3::ZERO, DVec3::ZERO));
                    if b.use_gravity {
                        b.velocity += DVec3::from_array(GRAVITY) * SUBSTEP_DT;
                    }
                    if force.length_squared() > 0.0001 {
                        b.velocity += force * (SUBSTEP_DT / b.mass);
                    }
                    if torque.length_squared() > 0.0001 {
                        b.angular_velocity += torque * (SUBSTEP_DT * b.inverse_inertia);
                    }
                    b.velocity *= b.linear_damping.powf(SUBSTEP_DT * 60.0);
                    b.angular_velocity *= b.angular_damping.powf(SUBSTEP_DT * 60.0);
                    b.position += b.velocity * SUBSTEP_DT;
                    rotate_body(b, b.angular_velocity * SUBSTEP_DT);
                }

                sync_entity_world_matrices(ent);
                solve_constraints(ent, CONSTRAINT_ITERATIONS);
                sync_entity_world_matrices(ent);

                for id in &dyn_ids {
                    let (p0, q0) = prev[id];
                    let b = ent.bodies.get_mut(id).unwrap();
                    b.velocity = (b.position - p0) / SUBSTEP_DT;
                    b.angular_velocity = angular_velocity_between(q0, b.quaternion, SUBSTEP_DT);
                }
                sync_entity_world_matrices(ent);

                // Terrain collision per dynamic body.
                let chunk_view = &self.chunks;
                let edit_view = &self.edits;
                for id in &dyn_ids {
                    resolve_terrain_body(ent, id, &self.terrain_source, chunk_view, edit_view);
                }
                sync_entity_world_matrices(ent);
            }

            // Entity-vs-entity pair collision.
            self.resolve_entity_pairs();
        }
    }

    fn world_get(&self, cell: Cell) -> u32 {
        if let Some(&v) = self.edits.get(&cell) {
            return v;
        }
        let ck = cell.chunk();
        let Some(chunk) = self.chunks.get(&ck) else {
            return 0;
        };
        if cell.micro {
            chunk
                .micro
                .get(&[cell.x.rem_euclid(128), cell.y, cell.z.rem_euclid(128)])
                .copied()
                .unwrap_or(0)
        } else if (0..256).contains(&cell.y) {
            chunk.cells[world_index(
                cell.x.rem_euclid(16) as usize,
                cell.y as usize,
                cell.z.rem_euclid(16) as usize,
            )]
        } else {
            0
        }
    }

    fn world_snapshot_view(&self) -> World {
        World {
            source: self.terrain_source.clone(),
            chunks: self.chunks.clone(),
            edits: self.edits.clone(),
            dirty: HashSet::new(),
            revision: 0,
        }
    }

    fn raycast_ground_distance(&self, pos: DVec3) -> f64 {
        let w = self.world_snapshot_view();
        w.raycast(pos, -DVec3::Y, 128.0)
            .map_or(128.0, |h| h.distance.max(0.0))
    }

    fn record_mutation(&mut self, cell: Cell, value: u32) {
        if self.mutations.len() < MAX_MUTATIONS_PER_STEP {
            self.edits.insert(cell, value);
            self.mutations.push((cell, value));
        }
    }

    fn apply_world_command(&mut self, cmd: &ScriptCommand) {
        let is_micro = cmd.path.starts_with("microVoxels.");
        let method = cmd.path.split('.').nth(1).unwrap_or("");
        let pos = cmd
            .args
            .first()
            .and_then(|v| v.as_array())
            .map(|a| {
                [
                    a.first().and_then(|v| v.as_f64()).unwrap_or(0.0),
                    a.get(1).and_then(|v| v.as_f64()).unwrap_or(0.0),
                    a.get(2).and_then(|v| v.as_f64()).unwrap_or(0.0),
                ]
            })
            .unwrap_or([0.0; 3]);
        let cx = (pos[0].floor() as i32).rem_euclid(WORLD_X);
        let cy = pos[1].floor() as i32;
        let cz = (pos[2].floor() as i32).rem_euclid(WORLD_Z);
        if !(0..256).contains(&cy) {
            return;
        }
        if !is_micro {
            let cell = Cell::new(cx, cy, cz, false);
            match method {
                "set" => {
                    let opts = cmd.args.get(1);
                    let rgb = opts
                        .and_then(|o| o.get("color"))
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0x777777) as u32;
                    let mat = opts
                        .and_then(|o| o.get("materialId"))
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as u32;
                    self.record_mutation(cell, color(rgb, mat));
                }
                "clear" | "clearCell" => {
                    self.record_mutation(cell, 0);
                }
                "paint" => {
                    let cur = self.world_get(cell);
                    if cur != 0 {
                        let opts = cmd.args.get(1);
                        let rgb = opts
                            .and_then(|o| o.get("color"))
                            .and_then(|v| v.as_u64())
                            .unwrap_or(u64::from(cur & 0xffffff))
                            as u32;
                        let mat = opts
                            .and_then(|o| o.get("materialId"))
                            .and_then(|v| v.as_u64())
                            .map_or((cur >> 24).saturating_sub(1), |m| m as u32);
                        self.record_mutation(cell, color(rgb, mat));
                    }
                }
                _ => {}
            }
        } else {
            let off = cmd
                .args
                .get(1)
                .and_then(|v| v.as_array())
                .map(|a| {
                    [
                        a.first().and_then(|v| v.as_f64()).unwrap_or(0.0).round() as i32,
                        a.get(1).and_then(|v| v.as_f64()).unwrap_or(0.0).round() as i32,
                        a.get(2).and_then(|v| v.as_f64()).unwrap_or(0.0).round() as i32,
                    ]
                })
                .unwrap_or([0; 3]);
            let mx = (cx * 8 + off[0]).rem_euclid(WORLD_X * 8);
            let my = cy * 8 + off[1];
            let mz = (cz * 8 + off[2]).rem_euclid(WORLD_Z * 8);
            if !(0..2048).contains(&my) {
                return;
            }
            let cell = Cell::new(mx, my, mz, true);
            match method {
                "set" => {
                    let opts = cmd.args.get(2);
                    let rgb = opts
                        .and_then(|o| o.get("color"))
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0x777777) as u32;
                    let mat = opts
                        .and_then(|o| o.get("materialId"))
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as u32;
                    self.record_mutation(cell, color(rgb, mat));
                }
                "clear" => self.record_mutation(cell, 0),
                "paint" => {
                    let cur = self.world_get(cell);
                    if cur != 0 {
                        let opts = cmd.args.get(2);
                        let rgb = opts
                            .and_then(|o| o.get("color"))
                            .and_then(|v| v.as_u64())
                            .unwrap_or(u64::from(cur & 0xffffff))
                            as u32;
                        let mat = opts
                            .and_then(|o| o.get("materialId"))
                            .and_then(|v| v.as_u64())
                            .map_or((cur >> 24).saturating_sub(1), |m| m as u32);
                        self.record_mutation(cell, color(rgb, mat));
                    }
                }
                _ => {}
            }
        }
    }

    fn resolve_entity_pairs(&mut self) {
        let ids: Vec<String> = self.entities.keys().cloned().collect();
        if ids.len() < 2 {
            return;
        }
        for i in 0..ids.len() {
            for j in (i + 1)..ids.len() {
                let id_a = &ids[i];
                let id_b = &ids[j];
                let mut ent_a = self.entities.remove(id_a).unwrap();
                let mut ent_b = self.entities.remove(id_b).unwrap();
                resolve_pair(&mut ent_a, &mut ent_b);
                self.entities.insert(id_a.clone(), ent_a);
                self.entities.insert(id_b.clone(), ent_b);
            }
        }
    }
}

fn build_sim_entity(input: SimEntityInput) -> SimEntity {
    let root = input.definition.root.as_ref().expect("entity missing root");
    let fallback_center = crate::entity_edit::center(root);
    let root_pivot = root
        .pivot
        .as_ref()
        .map_or(fallback_center, |p| DVec3::new(p.x, p.y, p.z));
    let root_rot = DQuat::from_array(input.rotation).normalize();
    let root_pos = DVec3::from_array(input.position)
        + root_rot * crate::entity_edit::vector(root.local_position.as_ref())
        + root_rot * (crate::entity_edit::quaternion(root.local_rotation.as_ref()) * root_pivot);
    let combined_root_rot =
        (root_rot * crate::entity_edit::quaternion(root.local_rotation.as_ref())).normalize();

    let mut node_order = Vec::new();
    let mut nodes = HashMap::new();
    let mut bodies = HashMap::new();

    #[allow(clippy::too_many_arguments)]
    fn visit_component(
        c: &pb::Component,
        parent_id: Option<&str>,
        parent_pivot: DVec3,
        parent_world_mat: DMat4,
        fallback_center: DVec3,
        root_world_pos: DVec3,
        root_world_rot: DQuat,
        running: bool,
        node_order: &mut Vec<String>,
        nodes: &mut HashMap<String, ComponentNode>,
        bodies: &mut HashMap<String, RuntimeBody>,
    ) {
        let is_root = parent_id.is_none();
        let pivot_local = c
            .pivot
            .as_ref()
            .map_or(fallback_center, |v| DVec3::new(v.x, v.y, v.z));
        let local_pos = if is_root {
            DVec3::ZERO
        } else {
            c.local_position
                .as_ref()
                .map_or(pivot_local - parent_pivot, |v| DVec3::new(v.x, v.y, v.z))
        };
        let local_rot = if is_root {
            DQuat::IDENTITY
        } else {
            crate::entity_edit::quaternion(c.local_rotation.as_ref()).normalize()
        };
        let world_mat = if is_root {
            DMat4::from_rotation_translation(root_world_rot, root_world_pos)
        } else {
            parent_world_mat * DMat4::from_rotation_translation(local_rot, local_pos)
        };

        let voxels: Vec<[f64; 6]> = c.blocks.iter().map(interaction::voxel).collect();
        let mut volume = 0.0_f64;
        let mut weighted_sum = DVec3::ZERO;
        for v in &voxels {
            let s = v[3];
            let vol = s * s * s;
            weighted_sum += DVec3::new(v[0] + s * 0.5, v[1] + s * 0.5, v[2] + s * 0.5) * vol;
            volume += vol;
        }
        let com_local = if is_root {
            DVec3::ZERO
        } else if volume > 0.0 {
            weighted_sum / volume - pivot_local
        } else {
            DVec3::ZERO
        };
        let mut max_radius_sq = 0.0_f64;
        for v in &voxels {
            let s = v[3];
            let d = DVec3::new(v[0] + s * 0.5, v[1] + s * 0.5, v[2] + s * 0.5)
                - pivot_local
                - com_local;
            max_radius_sq = max_radius_sq.max(d.length_squared() + s * s * 0.75);
        }

        let bcfg = c.body.as_ref();
        let body_type = if bcfg.is_some_and(|b| b.r#type == 1) {
            "kinematic".to_owned()
        } else {
            "dynamic".to_owned()
        };
        let default_mass = volume.max(1.0);
        let mass = bcfg
            .and_then(|b| b.mass)
            .filter(|m| m.is_finite() && *m > 0.0)
            .map_or(default_mass, |m| m.max(0.1));
        let inertia = mass * (max_radius_sq * 0.4).max(0.5);
        let use_gravity = bcfg
            .and_then(|b| b.use_gravity)
            .unwrap_or(body_type == "dynamic");
        let restitution = bcfg
            .and_then(|b| b.restitution)
            .filter(|v| v.is_finite())
            .unwrap_or(0.1)
            .clamp(0.0, 1.0);
        let friction = bcfg
            .and_then(|b| b.friction)
            .filter(|v| v.is_finite())
            .unwrap_or(0.7)
            .clamp(0.0, 1.0);
        let linear_damping = 0.98_f64;
        let angular_damping = 0.92_f64;
        let collision_enabled = bcfg.and_then(|b| b.collision_enabled).unwrap_or(true);
        let authored = AuthoredBody {
            body_type: body_type.clone(),
            mass,
            use_gravity,
            restitution,
            friction,
            linear_damping,
            angular_damping,
            collision_enabled,
        };

        let (_, w_rot, _) = world_mat.to_scale_rotation_translation();
        let body_pos = world_mat.transform_point3(com_local);
        bodies.insert(
            c.id.clone(),
            RuntimeBody {
                body_type,
                position: body_pos,
                quaternion: w_rot.normalize(),
                velocity: DVec3::ZERO,
                angular_velocity: DVec3::ZERO,
                applied_forces: DVec3::ZERO,
                applied_torques: DVec3::ZERO,
                mass,
                inverse_inertia: if inertia > 1e-9 { 1.0 / inertia } else { 0.0 },
                use_gravity,
                restitution,
                friction,
                linear_damping,
                angular_damping,
                collision_enabled,
                center_of_mass_local: com_local,
                is_on_ground: false,
                simulation_enabled: running,
                authored,
            },
        );

        let decorations = c
            .decorations
            .iter()
            .map(|d| Decoration {
                id: d.id.clone(),
                position: d
                    .position
                    .as_ref()
                    .map(|p| [p.x as f32, p.y as f32, p.z as f32]),
                rotation: d
                    .rotation
                    .as_ref()
                    .map(|q| [q.x as f32, q.y as f32, q.z as f32, q.w as f32]),
                scale: d
                    .scale
                    .as_ref()
                    .map(|s| [s.x as f32, s.y as f32, s.z as f32]),
                color: d.color_rgb,
                material: d.material_id,
            })
            .collect();
        let seats = c
            .seats
            .iter()
            .enumerate()
            .map(|(index, s)| SimSeat {
                index,
                fixed_orientation: s.fixed_orientation.unwrap_or(false),
                position: crate::entity_edit::vector(s.position.as_ref()) - pivot_local,
                rotation: crate::entity_edit::quaternion(s.rotation.as_ref()).normalize(),
            })
            .collect();

        node_order.push(c.id.clone());
        nodes.insert(
            c.id.clone(),
            ComponentNode {
                id: c.id.clone(),
                parent_id: parent_id.map(str::to_owned),
                children: c.children.iter().map(|ch| ch.id.clone()).collect(),
                pivot_local,
                local_pos,
                local_rot,
                initial_local_pos: local_pos,
                initial_local_rot: local_rot,
                local_angular_velocity: DVec3::ZERO,
                commanded_this_frame: false,
                world_matrix: world_mat,
                voxels,
                decorations,
                seats,
                script_source: if !c.script_disabled
                    && (c.script_language.is_empty() || c.script_language == "assemblyscript")
                {
                    c.script.clone().unwrap_or_default()
                } else {
                    String::new()
                },
                compile_error: None,
            },
        );

        for child in &c.children {
            visit_component(
                child,
                Some(&c.id),
                pivot_local,
                world_mat,
                fallback_center,
                root_world_pos,
                root_world_rot,
                running,
                node_order,
                nodes,
                bodies,
            );
        }
    }

    visit_component(
        root,
        None,
        DVec3::ZERO,
        DMat4::IDENTITY,
        fallback_center,
        root_pos,
        combined_root_rot,
        input.running,
        &mut node_order,
        &mut nodes,
        &mut bodies,
    );

    let mut entity = SimEntity {
        id: input.id,
        signature: input.signature,
        running: input.running,
        status: if input.running {
            "running".into()
        } else {
            "stopped".into()
        },
        root_id: root.id.clone(),
        node_order,
        nodes,
        bodies,
        constraints: Vec::new(),
        compiled: BTreeMap::new(),
        vm: EntityScriptVm::default(),
        states: BTreeMap::new(),
        logs: VecDeque::new(),
        script_error: None,
        pending_clicks: VecDeque::new(),
        inbox: Vec::new(),
        tick: 0,
        total_time: 0.0,
        ground_distance: 128.0,
        geometry_version: 1,
        last_sent_geometry: 0,
        last_emitted_position: DVec3::NAN,
        last_emitted_rotation: DQuat::IDENTITY,
        contacts: Vec::new(),
        recent_click_ids: VecDeque::new(),
    };

    for c in &input.definition.constraints {
        install_pb_constraint(&mut entity, c);
    }
    sync_entity_world_matrices(&mut entity);
    entity
}

fn install_pb_constraint(ent: &mut SimEntity, c: &pb::EntityConstraint) {
    let body_b_id = c.body_b_component_id.clone();
    let body_a_id = c
        .body_a_component_id
        .as_ref()
        .filter(|s| !s.is_empty())
        .cloned();
    if body_a_id.as_deref() == Some(body_b_id.as_str()) {
        return;
    }
    let Some(body_b) = ent.bodies.get(&body_b_id) else {
        return;
    };
    let body_a = body_a_id.as_ref().and_then(|id| ent.bodies.get(id));
    if body_a_id.is_some() && body_a.is_none() {
        return;
    }
    let pivot_world = ent.nodes.get(&body_b_id).map_or(body_b.position, |n| {
        n.world_matrix.to_scale_rotation_translation().2
    });
    let anchor_a = c.anchor_a.as_ref().map_or_else(
        || {
            body_a.map_or(pivot_world, |a| {
                a.quaternion.inverse() * (pivot_world - a.position)
            })
        },
        |v| DVec3::new(v.x, v.y, v.z),
    );
    let anchor_b = c.anchor_b.as_ref().map_or_else(
        || body_b.quaternion.inverse() * (pivot_world - body_b.position),
        |v| DVec3::new(v.x, v.y, v.z),
    );
    let axis_a = c
        .axis_a
        .as_ref()
        .map_or(DVec3::Z, |v| DVec3::new(v.x, v.y, v.z))
        .normalize_or_zero();
    let axis_b = c
        .axis_b
        .as_ref()
        .map_or(DVec3::Z, |v| DVec3::new(v.x, v.y, v.z))
        .normalize_or_zero();
    let axis_a = if axis_a.length_squared() < 1e-8 {
        DVec3::Z
    } else {
        axis_a
    };
    let axis_b = if axis_b.length_squared() < 1e-8 {
        DVec3::Z
    } else {
        axis_b
    };
    let perp = if axis_a.y.abs() < 0.9 {
        DVec3::Y
    } else {
        DVec3::X
    };
    let ref_a = c.reference_a.as_ref().map_or_else(
        || (perp - axis_a * perp.dot(axis_a)).normalize_or_zero(),
        |v| DVec3::new(v.x, v.y, v.z).normalize_or_zero(),
    );
    let ref_b = c.reference_b.as_ref().map_or_else(
        || {
            let rw: DVec3 = body_a.map_or(ref_a, |a| a.quaternion * ref_a);
            let local_r: DVec3 = body_b.quaternion.inverse() * rw;
            local_r.normalize_or_zero()
        },
        |v| DVec3::new(v.x, v.y, v.z).normalize_or_zero(),
    );
    let kind = match c.r#type {
        1 => "hinge",
        2 => "weld",
        _ => "point",
    }
    .to_owned();
    let limits = c
        .limits
        .as_ref()
        .map(|l| (l.min.min(l.max), l.min.max(l.max)));
    let id = if c.id.is_empty() {
        format!(
            "{kind}_{}_{}",
            body_a_id.as_deref().unwrap_or("external"),
            body_b_id
        )
    } else {
        c.id.clone()
    };
    let stiffness = if c.stiffness.is_finite() && c.stiffness > 0.0 {
        c.stiffness.clamp(0.0, 1.0)
    } else {
        0.9
    };
    ent.constraints.push(SimConstraint {
        id,
        kind,
        body_a: body_a_id,
        body_b: body_b_id,
        anchor_a,
        anchor_b,
        axis_a,
        axis_b,
        reference_a: ref_a,
        reference_b: ref_b,
        limits,
        stiffness,
    });
}

fn apply_checkpoint_to_entity(ent: &mut SimEntity, cp: EntityCheckpoint) {
    if ent.signature != cp.signature {
        return;
    }
    ent.tick = cp.tick;
    ent.total_time = cp.total_time;
    ent.states = cp.states;
    for ncp in cp.nodes {
        if let Some(node) = ent.nodes.get_mut(&ncp.id) {
            node.local_pos = DVec3::from_array(ncp.local_pos);
            node.local_rot = DQuat::from_array(ncp.local_rot).normalize();
        }
        if let Some(body) = ent.bodies.get_mut(&ncp.id) {
            body.body_type = ncp.body_type;
            body.use_gravity = ncp.use_gravity;
            body.mass = ncp.mass.max(0.1);
            body.position = DVec3::from_array(ncp.position);
            body.quaternion = DQuat::from_array(ncp.quaternion).normalize();
            body.velocity = DVec3::from_array(ncp.velocity);
            body.angular_velocity = DVec3::from_array(ncp.angular_velocity);
        }
    }
    if cp.running && ent.compiled.is_empty() {
        enable_entity_scripts_preserving_motion(ent);
    }
    sync_entity_world_matrices(ent);
}

fn enable_entity_scripts_preserving_motion(ent: &mut SimEntity) {
    ent.running = true;
    ent.script_error = None;
    ent.compiled.clear();
    let mut had_compile_error = false;
    for id in &ent.node_order {
        let node = ent.nodes.get_mut(id).unwrap();
        node.compile_error = None;
        if node.script_source.trim().is_empty() {
            continue;
        }
        match compile_entity_script(&node.script_source) {
            Ok(mod_arc) => {
                ent.compiled.insert(id.clone(), mod_arc);
            }
            Err(e) => {
                node.compile_error = Some(format!("{e:#}"));
                had_compile_error = true;
            }
        }
    }
    if had_compile_error {
        ent.status = "error".into();
        for b in ent.bodies.values_mut() {
            b.simulation_enabled = false;
        }
        return;
    }
    ent.status = "running".into();
    for b in ent.bodies.values_mut() {
        b.simulation_enabled = true;
        b.applied_forces = DVec3::ZERO;
        b.applied_torques = DVec3::ZERO;
    }
}

fn enable_entity_scripts(ent: &mut SimEntity) {
    ent.running = true;
    ent.script_error = None;
    ent.compiled.clear();
    let mut had_compile_error = false;
    for id in &ent.node_order {
        let node = ent.nodes.get_mut(id).unwrap();
        node.compile_error = None;
        if node.script_source.trim().is_empty() {
            continue;
        }
        match compile_entity_script(&node.script_source) {
            Ok(mod_arc) => {
                ent.compiled.insert(id.clone(), mod_arc);
            }
            Err(e) => {
                node.compile_error = Some(format!("{e:#}"));
                had_compile_error = true;
            }
        }
    }
    if had_compile_error {
        ent.status = "error".into();
        for b in ent.bodies.values_mut() {
            b.simulation_enabled = false;
        }
        return;
    }
    ent.status = "running".into();
    for b in ent.bodies.values_mut() {
        b.simulation_enabled = true;
        b.velocity = DVec3::ZERO;
        b.angular_velocity = DVec3::ZERO;
        b.applied_forces = DVec3::ZERO;
        b.applied_torques = DVec3::ZERO;
        b.is_on_ground = false;
    }
}

fn stop_entity_scripts(ent: &mut SimEntity) {
    ent.running = false;
    ent.status = "stopped".into();
    ent.vm.reset_memories();
    ent.states.clear();
    for node in ent.nodes.values_mut() {
        node.commanded_this_frame = false;
        node.local_angular_velocity = DVec3::ZERO;
        if node.parent_id.is_some() {
            node.local_pos = node.initial_local_pos;
            node.local_rot = node.initial_local_rot;
        }
    }
    for b in ent.bodies.values_mut() {
        b.body_type = b.authored.body_type.clone();
        b.use_gravity = b.authored.use_gravity;
        b.mass = b.authored.mass;
        b.restitution = b.authored.restitution;
        b.friction = b.authored.friction;
        b.linear_damping = b.authored.linear_damping;
        b.angular_damping = b.authored.angular_damping;
        b.collision_enabled = b.authored.collision_enabled;
        b.velocity = DVec3::ZERO;
        b.angular_velocity = DVec3::ZERO;
        b.applied_forces = DVec3::ZERO;
        b.applied_torques = DVec3::ZERO;
        b.is_on_ground = false;
        b.simulation_enabled = false;
    }
}

fn collect_entity_error(ent: &SimEntity) -> Option<String> {
    let mut errs: Vec<String> = ent.script_error.iter().cloned().collect();
    for id in &ent.node_order {
        if let Some(e) = &ent.nodes[id].compile_error {
            errs.push(e.clone());
        }
    }
    if errs.is_empty() {
        None
    } else {
        Some(errs.join("\n"))
    }
}

impl SimEntity {
    fn root_body(&self) -> &RuntimeBody {
        &self.bodies[&self.root_id]
    }
}

fn sync_entity_world_matrices(ent: &mut SimEntity) {
    for id in &ent.node_order.clone() {
        let node = &ent.nodes[id];
        let is_root = node.parent_id.is_none();
        let body = &ent.bodies[id];
        let mat = if body.body_type == "dynamic" {
            let pivot_world = body.position - body.quaternion * body.center_of_mass_local;
            DMat4::from_rotation_translation(body.quaternion, pivot_world)
        } else if is_root {
            DMat4::from_rotation_translation(body.quaternion, body.position)
        } else {
            let parent_mat = ent.nodes[node.parent_id.as_ref().unwrap()].world_matrix;
            parent_mat * DMat4::from_rotation_translation(node.local_rot, node.local_pos)
        };
        ent.nodes.get_mut(id).unwrap().world_matrix = mat;
        if body.body_type != "dynamic" {
            let (_, rot, _) = mat.to_scale_rotation_translation();
            let b_mut = ent.bodies.get_mut(id).unwrap();
            b_mut.quaternion = rot.normalize();
            b_mut.position = mat.transform_point3(b_mut.center_of_mass_local);
        }
    }
}

fn build_script_snapshot(
    ent: &SimEntity,
    down: &[String],
    pressed: &[String],
    released: &[String],
    player: [f64; 3],
    driver: Option<&Driver>,
    nearby: &[JsonValue],
) -> ScriptSnapshot {
    let root_b = ent.root_body();
    let max_force = (root_b.mass * 65.0).max(80.0);
    let max_torque = (max_force * 2.0).max(40.0);
    let mut components = Vec::with_capacity(ent.node_order.len());
    for id in &ent.node_order {
        let n = &ent.nodes[id];
        let b = &ent.bodies[id];
        let (_, wr, wp) = n.world_matrix.to_scale_rotation_translation();
        let mut voxels_map = BTreeMap::new();
        let mut micro_map = BTreeMap::new();
        for v in &n.voxels {
            let entry = serde_json::json!({
                "block": 1,
                "color": v[4] as u32,
                "materialId": v[5] as u32,
            });
            if v[3] < 1.0 {
                let cx = v[0].floor() as i32;
                let cy = v[1].floor() as i32;
                let cz = v[2].floor() as i32;
                let ox = ((v[0] - f64::from(cx)) * 8.0).round() as i32;
                let oy = ((v[1] - f64::from(cy)) * 8.0).round() as i32;
                let oz = ((v[2] - f64::from(cz)) * 8.0).round() as i32;
                micro_map.insert(format!("{cx},{cy},{cz}|{ox},{oy},{oz}"), entry);
            } else {
                voxels_map.insert(
                    format!(
                        "{},{},{}",
                        v[0].floor() as i32,
                        v[1].floor() as i32,
                        v[2].floor() as i32
                    ),
                    entry,
                );
            }
        }
        let decorations: Vec<JsonValue> = n
            .decorations
            .iter()
            .map(|d| {
                serde_json::json!({
                    "id": d.id,
                    "position": d.position.unwrap_or([0.0; 3]),
                    "rotation": d.rotation.unwrap_or([0.0, 0.0, 0.0, 1.0]),
                    "scale": d.scale.unwrap_or([1.0; 3]),
                    "color": d.color,
                    "materialId": d.material,
                })
            })
            .collect();
        let seats = JsonValue::Array(
            n.seats
                .iter()
                .map(|s| {
                    serde_json::json!({
                        "index": s.index,
                        "fixedOrientation": s.fixed_orientation,
                        "position": s.position.to_array(),
                        "rotation": s.rotation.to_array(),
                    })
                })
                .collect(),
        );
        components.push(ScriptComponentSnapshot {
            id: n.id.clone(),
            parent_id: n.parent_id.clone(),
            children: n.children.clone(),
            world_position: wp.to_array(),
            world_rotation: wr.normalize().to_array(),
            pivot: n.pivot_local.to_array(),
            local_position: n.local_pos.to_array(),
            local_rotation: n.local_rot.normalize().to_array(),
            bounds: JsonValue::Null,
            seats,
            constraints: JsonValue::Array(Vec::new()),
            decorations,
            voxels: voxels_map,
            micro_voxels: micro_map,
            body: ScriptBodySnapshot {
                body_type: b.body_type.clone(),
                mass: b.mass,
                restitution: b.restitution,
                friction: b.friction,
                use_gravity: b.use_gravity,
                collision_enabled: b.collision_enabled,
                velocity: b.velocity.to_array(),
                angular_velocity: b.angular_velocity.to_array(),
            },
        });
    }

    let clicked_block = ent
        .pending_clicks
        .front()
        .map(|c| {
            serde_json::json!({
                "eventId": c.event_id,
                "entityId": c.entity_id,
                "playerId": c.player_id,
                "nodeId": c.node_id,
                "kind": c.kind,
                "position": c.position,
                "size": c.size,
                "decorationId": c.decoration_id,
                "point": c.point,
                "localPoint": c.local_point,
            })
        })
        .unwrap_or(JsonValue::Null);

    let messages: Vec<JsonValue> = ent
        .inbox
        .iter()
        .map(|m| {
            serde_json::json!({
                "messageId": m.message_id,
                "sourceId": m.source_id,
                "targetId": m.target_id,
                "type": m.msg_type,
                "encoding": m.encoding,
                "payload": m.payload,
            })
        })
        .collect();

    ScriptSnapshot {
        entity_id: ent.id.clone(),
        root_component_id: ent.root_id.clone(),
        time: ent.total_time,
        delta_time: DT,
        tick: ent.tick,
        command_sequence: ent.tick * 256,
        position: root_b.position.to_array(),
        velocity: root_b.velocity.to_array(),
        rotation: root_b.quaternion.to_array(),
        angular_velocity: root_b.angular_velocity.to_array(),
        ground_distance: ent.ground_distance,
        is_on_ground: root_b.is_on_ground,
        mass: root_b.mass,
        body_type: root_b.body_type.clone(),
        gravity: GRAVITY,
        max_force,
        max_torque,
        players: serde_json::json!([{
            "id": "local",
            "isLocal": true,
            "position": player,
            "eyePosition": player,
            "feetPosition": [player[0], player[1] - 1.62, player[2]],
            "ridingEntityId": driver.map(|d| d.id.as_str()),
            "ridingBodyId": driver.map(|d| d.component.as_str()),
        }]),
        driver: driver
            .filter(|d| d.id == ent.id)
            .map(|d| {
                serde_json::json!({
                    "entityId": d.id,
                    "componentId": d.component,
                    "seatIndex": d.seat,
                    "playerId": "local",
                })
            })
            .unwrap_or(JsonValue::Null),
        contacts: JsonValue::Array(ent.contacts.clone()),
        clicked_block,
        world_info: serde_json::json!({ "name": "local" }),
        world_size: [f64::from(WORLD_X), f64::from(WORLD_Z)],
        world_entities: nearby.to_vec(),
        messages,
        command_results: Vec::new(),
        input_down: down.to_vec(),
        input_pressed: pressed.to_vec(),
        input_released: released.to_vec(),
        blocks_changed: false,
        blocks_event: JsonValue::Null,
        selection: serde_json::json!({ "kind": "none", "count": 0 }),
        components,
        states: ent.states.clone(),
    }
}

fn apply_component_command(ent: &mut SimEntity, cmd: &ScriptCommand) {
    let Some(node_id) = cmd.node_id.as_deref() else {
        return;
    };
    let is_root = node_id == ent.root_id;
    let body_id = node_id.to_owned();
    let max_force = (ent.root_body().mass * 65.0).max(80.0);
    let max_torque = (max_force * 2.0).max(40.0);

    match cmd.path.as_str() {
        "applyForce" | "applyThrust" | "body.applyForce" => {
            let Some(f) = bounded_vec(cmd.args.first()) else {
                return;
            };
            if let Some(b) = ent.bodies.get_mut(&body_id)
                && b.body_type == "dynamic"
            {
                b.applied_forces = clamp_len(b.applied_forces + f, max_force);
            }
        }
        "applyLocalForce" | "applyLocalThrust" | "body.applyLocalForce" => {
            let Some(local_f) = bounded_vec(cmd.args.first()) else {
                return;
            };
            if let Some(b) = ent.bodies.get_mut(&body_id)
                && b.body_type == "dynamic"
            {
                let wf = b.quaternion * local_f;
                b.applied_forces = clamp_len(b.applied_forces + wf, max_force);
            }
        }
        "applyForceAt" => {
            let (Some(f), Some(pt)) = (bounded_vec(cmd.args.first()), bounded_vec(cmd.args.get(1)))
            else {
                return;
            };
            let pivot = ent.nodes[&body_id].pivot_local;
            if let Some(b) = ent.bodies.get_mut(&body_id)
                && b.body_type == "dynamic"
            {
                let lever = b.quaternion * (pt - pivot);
                b.applied_forces = clamp_len(b.applied_forces + f, max_force);
                b.applied_torques = clamp_len(b.applied_torques + lever.cross(f), max_torque);
            }
        }
        "applyTorque" | "body.applyTorque" => {
            let Some(t) = bounded_vec(cmd.args.first()) else {
                return;
            };
            if let Some(b) = ent.bodies.get_mut(&body_id)
                && b.body_type == "dynamic"
            {
                b.applied_torques = clamp_len(b.applied_torques + t, max_torque);
            }
        }
        "setLocalSpin" => {
            let axis = bounded_vec(cmd.args.first())
                .unwrap_or(DVec3::Y)
                .normalize_or_zero();
            let rpm = cmd.args.get(1).and_then(|v| v.as_f64()).unwrap_or(0.0);
            if let Some(node) = ent.nodes.get_mut(&body_id)
                && rpm.is_finite()
                && axis.length_squared() > 0.5
            {
                let rad_s = rpm.clamp(-600.0, 600.0) * std::f64::consts::TAU / 60.0;
                node.local_angular_velocity = axis * rad_s;
                node.commanded_this_frame = true;
            }
        }
        "setLocalPosition" if !is_root => {
            if let Some(p) = bounded_vec(cmd.args.first())
                && let Some(n) = ent.nodes.get_mut(&body_id)
            {
                n.local_pos = p;
            }
        }
        "setLocalRotation" if !is_root => {
            if let Some(a) = cmd.args.first().and_then(|v| v.as_array())
                && a.len() >= 4
                && let Some(n) = ent.nodes.get_mut(&body_id)
            {
                let q = DQuat::from_xyzw(
                    a[0].as_f64().unwrap_or(0.0),
                    a[1].as_f64().unwrap_or(0.0),
                    a[2].as_f64().unwrap_or(0.0),
                    a[3].as_f64().unwrap_or(1.0),
                )
                .normalize();
                if q.is_finite() {
                    n.local_rot = q;
                }
            }
        }
        "setLocalEuler" if !is_root => {
            if let Some(e) = bounded_vec(cmd.args.first())
                && let Some(n) = ent.nodes.get_mut(&body_id)
            {
                n.local_rot = DQuat::from_euler(glam::EulerRot::XYZ, e.x, e.y, e.z).normalize();
            }
        }
        "setPivot" => {
            if let Some(p) = bounded_vec(cmd.args.first())
                && let Some(n) = ent.nodes.get_mut(&body_id)
            {
                n.pivot_local = p;
            }
        }
        "body.setType" => {
            if let Some(t) = cmd.args.first().and_then(|v| v.as_str())
                && let Some(b) = ent.bodies.get_mut(&body_id)
                && (t == "dynamic" || t == "kinematic")
            {
                let changing = b.body_type != t;
                b.body_type = t.to_owned();
                if changing && t == "dynamic" {
                    b.use_gravity = true;
                }
            }
        }
        "body.setMass" => {
            if let Some(m) = cmd.args.first().and_then(|v| v.as_f64())
                && m.is_finite()
                && m > 0.0
                && let Some(b) = ent.bodies.get_mut(&body_id)
            {
                let prev = b.mass;
                let next = m.max(0.1);
                b.mass = next;
                if prev > 0.0 && b.inverse_inertia > 0.0 {
                    b.inverse_inertia *= prev / next;
                }
            }
        }
        "body.setMaterial" => {
            if let Some(obj) = cmd.args.first().and_then(|v| v.as_object())
                && let Some(b) = ent.bodies.get_mut(&body_id)
            {
                if let Some(r) = obj.get("restitution").and_then(|v| v.as_f64()) {
                    b.restitution = r.clamp(0.0, 1.0);
                }
                if let Some(f) = obj.get("friction").and_then(|v| v.as_f64()) {
                    b.friction = f.clamp(0.0, 1.0);
                }
            }
        }
        "body.setGravityEnabled" => {
            if let Some(g) = cmd.args.first().and_then(|v| v.as_bool())
                && let Some(b) = ent.bodies.get_mut(&body_id)
            {
                b.use_gravity = g;
            }
        }
        "body.setCollisionEnabled" => {
            if let Some(c) = cmd.args.first().and_then(|v| v.as_bool())
                && let Some(b) = ent.bodies.get_mut(&body_id)
            {
                b.collision_enabled = c;
            }
        }
        "constraints.create" => {
            if let Some(obj) = cmd.args.first().and_then(|v| v.as_object()) {
                create_script_constraint(ent, obj);
            }
        }
        "constraints.remove" => {
            if let Some(cid) = cmd.args.first().and_then(|v| v.as_str()) {
                ent.constraints.retain(|c| c.id != cid);
            }
        }
        "decorations.upsert" => {
            if let (Some(id), Some(patch)) = (
                cmd.args.first().and_then(|v| v.as_str()),
                cmd.args.get(1).and_then(|v| v.as_object()),
            ) && let Some(node) = ent.nodes.get_mut(&body_id)
            {
                let target = if let Some(d) = node.decorations.iter_mut().find(|d| d.id == id) {
                    d
                } else {
                    node.decorations.push(Decoration {
                        id: id.to_owned(),
                        position: Some([0.0; 3]),
                        rotation: Some([0.0, 0.0, 0.0, 1.0]),
                        scale: Some([1.0; 3]),
                        color: 0xffffff,
                        material: 0,
                    });
                    node.decorations.last_mut().unwrap()
                };
                if let Some(p) = patch.get("position").and_then(|v| v.as_array())
                    && p.len() >= 3
                {
                    target.position = Some([
                        p[0].as_f64().unwrap_or(0.0) as f32,
                        p[1].as_f64().unwrap_or(0.0) as f32,
                        p[2].as_f64().unwrap_or(0.0) as f32,
                    ]);
                }
                if let Some(q) = patch.get("rotation").and_then(|v| v.as_array())
                    && q.len() >= 4
                {
                    target.rotation = Some([
                        q[0].as_f64().unwrap_or(0.0) as f32,
                        q[1].as_f64().unwrap_or(0.0) as f32,
                        q[2].as_f64().unwrap_or(0.0) as f32,
                        q[3].as_f64().unwrap_or(1.0) as f32,
                    ]);
                }
                if let Some(s) = patch.get("scale").and_then(|v| v.as_array())
                    && s.len() >= 3
                {
                    target.scale = Some([
                        s[0].as_f64().unwrap_or(1.0) as f32,
                        s[1].as_f64().unwrap_or(1.0) as f32,
                        s[2].as_f64().unwrap_or(1.0) as f32,
                    ]);
                }
                if let Some(c) = patch.get("color").and_then(|v| v.as_u64()) {
                    target.color = (c & 0xffffff) as u32;
                }
                if let Some(m) = patch.get("materialId").and_then(|v| v.as_u64()) {
                    target.material = m as u32;
                }
            }
        }
        "decorations.remove" => {
            if let Some(id) = cmd.args.first().and_then(|v| v.as_str())
                && let Some(node) = ent.nodes.get_mut(&body_id)
            {
                node.decorations.retain(|d| d.id != id);
            }
        }
        "voxels.set" | "voxels.clear" | "voxels.paint" | "voxels.clearCell"
        | "voxels.subdivide" | "microVoxels.set" | "microVoxels.clear" | "microVoxels.paint"
            if apply_component_voxel_command(ent, &body_id, &cmd.path, &cmd.args) =>
        {
            ent.geometry_version += 1;
        }
        _ => {}
    }
}

fn create_script_constraint(ent: &mut SimEntity, obj: &Map<String, JsonValue>) {
    let to_opt_v3 = |v: Option<&JsonValue>| -> Option<pb::Vector3> {
        let a = v?.as_array()?;
        Some(pb::Vector3 {
            x: a.first()?.as_f64()?,
            y: a.get(1)?.as_f64()?,
            z: a.get(2)?.as_f64()?,
        })
    };
    let kind_str = obj.get("type").and_then(|v| v.as_str()).unwrap_or("point");
    let kind_num = match kind_str {
        "hinge" => 1,
        "weld" => 2,
        _ => 0,
    };
    let Some(body_b) = obj
        .get("bodyB")
        .or_else(|| obj.get("nodeId"))
        .and_then(|v| v.as_str())
    else {
        return;
    };
    let body_a = match obj.get("bodyA") {
        Some(JsonValue::Null) => None,
        Some(JsonValue::String(s)) => Some(s.clone()),
        _ => obj
            .get("parentId")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .or_else(|| ent.nodes.get(body_b)?.parent_id.clone()),
    };
    let limits = obj.get("limits").and_then(|l| {
        Some(pb::ConstraintLimits {
            min: l.get("min")?.as_f64()?,
            max: l.get("max")?.as_f64()?,
        })
    });
    let pb_c = pb::EntityConstraint {
        id: obj
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned(),
        r#type: kind_num,
        body_a_component_id: body_a,
        body_b_component_id: body_b.to_owned(),
        anchor_a: to_opt_v3(obj.get("anchorA")),
        anchor_b: to_opt_v3(obj.get("anchorB")),
        axis_a: to_opt_v3(obj.get("axisA")),
        axis_b: to_opt_v3(obj.get("axisB")),
        reference_a: to_opt_v3(obj.get("referenceA")),
        reference_b: to_opt_v3(obj.get("referenceB")),
        limits,
        stiffness: obj.get("stiffness").and_then(|v| v.as_f64()).unwrap_or(0.9),
        collide_connected: obj
            .get("collideConnected")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
    };
    install_pb_constraint(ent, &pb_c);
}

fn apply_component_voxel_command(
    ent: &mut SimEntity,
    node_id: &str,
    path: &str,
    args: &[JsonValue],
) -> bool {
    let Some(node) = ent.nodes.get_mut(node_id) else {
        return false;
    };
    let is_micro = path.starts_with("microVoxels.");
    let method = path.split('.').nth(1).unwrap_or("");
    let Some(pos) = bounded_vec(args.first()) else {
        return false;
    };
    let bx = pos.x.floor();
    let by = pos.y.floor();
    let bz = pos.z.floor();
    if !is_micro {
        match method {
            "set" => {
                let opts = args.get(1);
                let rgb = opts
                    .and_then(|o| o.get("color"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0x777777) as f64;
                let mat = opts
                    .and_then(|o| o.get("materialId"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0)
                    .min(212) as f64;
                node.voxels.retain(|v| {
                    !(v[0] >= bx
                        && v[0] < bx + 1.0
                        && v[1] >= by
                        && v[1] < by + 1.0
                        && v[2] >= bz
                        && v[2] < bz + 1.0)
                });
                node.voxels.push([bx, by, bz, 1.0, rgb, mat]);
                true
            }
            "clear" | "clearCell" => {
                let prev = node.voxels.len();
                node.voxels.retain(|v| {
                    !(v[0] >= bx
                        && v[0] < bx + 1.0
                        && v[1] >= by
                        && v[1] < by + 1.0
                        && v[2] >= bz
                        && v[2] < bz + 1.0)
                });
                node.voxels.len() != prev
            }
            "paint" => {
                let opts = args.get(1);
                let rgb = opts.and_then(|o| o.get("color")).and_then(|v| v.as_u64());
                let mat = opts
                    .and_then(|o| o.get("materialId"))
                    .and_then(|v| v.as_u64());
                let mut changed = false;
                for v in &mut node.voxels {
                    if v[3] >= 1.0
                        && (v[0] - bx).abs() < 1e-4
                        && (v[1] - by).abs() < 1e-4
                        && (v[2] - bz).abs() < 1e-4
                    {
                        if let Some(c) = rgb {
                            v[4] = (c & 0xffffff) as f64;
                        }
                        if let Some(m) = mat {
                            v[5] = m.min(212) as f64;
                        }
                        changed = true;
                    }
                }
                changed
            }
            "subdivide" => {
                let Some(idx) = node.voxels.iter().position(|v| {
                    v[3] >= 1.0
                        && (v[0] - bx).abs() < 1e-4
                        && (v[1] - by).abs() < 1e-4
                        && (v[2] - bz).abs() < 1e-4
                }) else {
                    return false;
                };
                let orig = node.voxels.swap_remove(idx);
                let skip = bounded_vec(args.get(1))
                    .map(|o| (o.x.round() as i32, o.y.round() as i32, o.z.round() as i32));
                for x in 0..8 {
                    for y in 0..8 {
                        for z in 0..8 {
                            if skip == Some((x, y, z)) {
                                continue;
                            }
                            node.voxels.push([
                                bx + f64::from(x) * 0.125,
                                by + f64::from(y) * 0.125,
                                bz + f64::from(z) * 0.125,
                                0.125,
                                orig[4],
                                orig[5],
                            ]);
                        }
                    }
                }
                true
            }
            _ => false,
        }
    } else {
        let Some(off) = bounded_vec(args.get(1)) else {
            return false;
        };
        let lx = bx + off.x.round() * 0.125;
        let ly = by + off.y.round() * 0.125;
        let lz = bz + off.z.round() * 0.125;
        match method {
            "set" => {
                let opts = args.get(2);
                let rgb = opts
                    .and_then(|o| o.get("color"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0x777777) as f64;
                let mat = opts
                    .and_then(|o| o.get("materialId"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0)
                    .min(212) as f64;
                node.voxels.retain(|v| {
                    !((v[0] - lx).abs() < 1e-4
                        && (v[1] - ly).abs() < 1e-4
                        && (v[2] - lz).abs() < 1e-4)
                });
                node.voxels.push([lx, ly, lz, 0.125, rgb, mat]);
                true
            }
            "clear" => {
                let prev = node.voxels.len();
                node.voxels.retain(|v| {
                    !((v[0] - lx).abs() < 1e-4
                        && (v[1] - ly).abs() < 1e-4
                        && (v[2] - lz).abs() < 1e-4)
                });
                node.voxels.len() != prev
            }
            "paint" => {
                let opts = args.get(2);
                let rgb = opts.and_then(|o| o.get("color")).and_then(|v| v.as_u64());
                let mat = opts
                    .and_then(|o| o.get("materialId"))
                    .and_then(|v| v.as_u64());
                let mut changed = false;
                for v in &mut node.voxels {
                    if v[3] < 1.0
                        && (v[0] - lx).abs() < 1e-4
                        && (v[1] - ly).abs() < 1e-4
                        && (v[2] - lz).abs() < 1e-4
                    {
                        if let Some(c) = rgb {
                            v[4] = (c & 0xffffff) as f64;
                        }
                        if let Some(m) = mat {
                            v[5] = m.min(212) as f64;
                        }
                        changed = true;
                    }
                }
                changed
            }
            _ => false,
        }
    }
}

fn advance_kinematics(ent: &mut SimEntity, dt: f64) {
    for id in &ent.node_order {
        let is_root = ent.nodes[id].parent_id.is_none();
        let node = ent.nodes.get_mut(id).unwrap();
        let body_type = ent.bodies[id].body_type.as_str();
        if body_type == "kinematic" && ent.running && node.commanded_this_frame {
            let speed = node.local_angular_velocity.length();
            if speed > 1e-8 {
                let spin = DQuat::from_axis_angle(node.local_angular_velocity / speed, speed * dt);
                if is_root {
                    let b = ent.bodies.get_mut(id).unwrap();
                    b.quaternion = (b.quaternion * spin).normalize();
                } else {
                    node.local_rot = (node.local_rot * spin).normalize();
                }
            }
        } else if !is_root
            && (body_type != "kinematic" || !ent.running || !node.commanded_this_frame)
        {
            node.local_angular_velocity = DVec3::ZERO;
        }
        node.commanded_this_frame = false;
    }
    ent.pending_clicks.pop_front();
    sync_entity_world_matrices(ent);
}

#[inline]
fn is_sim_dynamic(b: &RuntimeBody) -> bool {
    b.body_type == "dynamic" && b.simulation_enabled
}

fn rotate_body(b: &mut RuntimeBody, rot: DVec3) {
    if !is_sim_dynamic(b) {
        return;
    }
    let angle = rot.length();
    if angle < 1e-10 {
        return;
    }
    let dq = DQuat::from_axis_angle(rot / angle, angle);
    b.quaternion = (dq * b.quaternion).normalize();
}

fn angular_velocity_between(prev: DQuat, curr: DQuat, dt: f64) -> DVec3 {
    if dt <= 0.0 {
        return DVec3::ZERO;
    }
    let mut delta = (curr * prev.inverse()).normalize();
    if delta.w < 0.0 {
        delta = -delta;
    }
    let w = delta.w.clamp(-1.0, 1.0);
    let angle = 2.0 * w.acos();
    let sin_half = (1.0 - w * w).max(0.0).sqrt();
    if angle < 1e-8 || sin_half < 1e-8 {
        return DVec3::ZERO;
    }
    DVec3::new(delta.x, delta.y, delta.z) / sin_half * (angle / dt)
}

fn solve_constraints(ent: &mut SimEntity, iterations: usize) {
    for _ in 0..iterations {
        for ci in 0..ent.constraints.len() {
            let c = ent.constraints[ci].clone();
            let inv_a = c
                .body_a
                .as_ref()
                .and_then(|id| ent.bodies.get(id))
                .filter(|b| is_sim_dynamic(b))
                .map_or(0.0, |b| 1.0 / b.mass);
            let inv_b = ent
                .bodies
                .get(&c.body_b)
                .filter(|b| is_sim_dynamic(b))
                .map_or(0.0, |b| 1.0 / b.mass);
            if inv_a + inv_b <= 0.0 {
                continue;
            }

            // Point constraint
            let (anchor_a_w, pos_a, inv_inertia_a, quat_a) = match &c.body_a {
                Some(aid) => {
                    let b = &ent.bodies[aid];
                    (
                        b.position + b.quaternion * c.anchor_a,
                        b.position,
                        if is_sim_dynamic(b) {
                            b.inverse_inertia
                        } else {
                            0.0
                        },
                        b.quaternion,
                    )
                }
                None => (c.anchor_a, DVec3::ZERO, 0.0, DQuat::IDENTITY),
            };
            let b_ref = &ent.bodies[&c.body_b];
            let anchor_b_w = b_ref.position + b_ref.quaternion * c.anchor_b;
            let pos_b = b_ref.position;
            let inv_inertia_b = if is_sim_dynamic(b_ref) {
                b_ref.inverse_inertia
            } else {
                0.0
            };
            let _quat_b = b_ref.quaternion;
            let error = anchor_b_w - anchor_a_w;
            let dist = error.length();
            if dist >= 1e-7 {
                let normal = error / dist;
                let lever_a = if c.body_a.is_some() {
                    anchor_a_w - pos_a
                } else {
                    DVec3::ZERO
                };
                let lever_b = anchor_b_w - pos_b;
                let ang_a = lever_a.cross(normal).length_squared() * inv_inertia_a;
                let ang_b = lever_b.cross(normal).length_squared() * inv_inertia_b;
                let denom = inv_a + inv_b + ang_a + ang_b;
                if denom > 1e-10 {
                    let impulse = normal * (dist * c.stiffness / denom);
                    if let Some(aid) = &c.body_a
                        && inv_a > 0.0
                    {
                        let ba = ent.bodies.get_mut(aid).unwrap();
                        ba.position += impulse * inv_a;
                        rotate_body(ba, lever_a.cross(impulse) * inv_inertia_a);
                    }
                    if inv_b > 0.0 {
                        let bb = ent.bodies.get_mut(&c.body_b).unwrap();
                        bb.position -= impulse * inv_b;
                        rotate_body(bb, lever_b.cross(-impulse) * inv_inertia_b);
                    }
                }
            }

            // Orientation alignment for hinge & weld
            if c.kind == "hinge" || c.kind == "weld" {
                let qa = c
                    .body_a
                    .as_ref()
                    .map_or(quat_a, |aid| ent.bodies[aid].quaternion);
                let qb = ent.bodies[&c.body_b].quaternion;
                let axis_a = (qa * c.axis_a).normalize_or_zero();
                let axis_b = (qb * c.axis_b).normalize_or_zero();
                let axis_err = axis_b.cross(axis_a) * c.stiffness;
                apply_angular_pair(ent, c.body_a.as_deref(), &c.body_b, axis_err);

                let lock_ref = c.kind == "weld";
                if lock_ref || c.limits.is_some() {
                    let qa2 = c
                        .body_a
                        .as_ref()
                        .map_or(DQuat::IDENTITY, |aid| ent.bodies[aid].quaternion);
                    let qb2 = ent.bodies[&c.body_b].quaternion;
                    let mut ha = qa2 * c.axis_a + qb2 * c.axis_b;
                    if ha.length_squared() < 1e-9 {
                        ha = qa2 * c.axis_a;
                    }
                    let ha = ha.normalize_or_zero();
                    let ra = ((qa2 * c.reference_a) - ha * (qa2 * c.reference_a).dot(ha))
                        .normalize_or_zero();
                    let rb = ((qb2 * c.reference_b) - ha * (qb2 * c.reference_b).dot(ha))
                        .normalize_or_zero();
                    let angle = ha.dot(ra.cross(rb)).atan2(ra.dot(rb).clamp(-1.0, 1.0));
                    let target = if lock_ref {
                        0.0
                    } else if let Some((lo, hi)) = c.limits {
                        angle.clamp(lo, hi)
                    } else {
                        angle
                    };
                    let corr = target - angle;
                    if corr.abs() > 1e-7 {
                        apply_angular_pair(
                            ent,
                            c.body_a.as_deref(),
                            &c.body_b,
                            ha * (corr * c.stiffness),
                        );
                    }
                }
            }
        }
    }
}

fn apply_angular_pair(ent: &mut SimEntity, body_a: Option<&str>, body_b: &str, rot: DVec3) {
    if rot.length_squared() < 1e-14 {
        return;
    }
    let inv_a = body_a
        .and_then(|id| ent.bodies.get(id))
        .filter(|b| is_sim_dynamic(b))
        .map_or(0.0, |b| b.inverse_inertia);
    let inv_b = ent
        .bodies
        .get(body_b)
        .filter(|b| is_sim_dynamic(b))
        .map_or(0.0, |b| b.inverse_inertia);
    let total = inv_a + inv_b;
    if total <= 0.0 {
        return;
    }
    if let Some(aid) = body_a
        && inv_a > 0.0
    {
        rotate_body(ent.bodies.get_mut(aid).unwrap(), rot * (-inv_a / total));
    }
    if inv_b > 0.0 {
        rotate_body(ent.bodies.get_mut(body_b).unwrap(), rot * (inv_b / total));
    }
}

#[derive(Clone)]
struct Obb {
    center: DVec3,
    axes: [DVec3; 3],
    half_extents: [f64; 3],
    min: DVec3,
    max: DVec3,
}

fn obb_from_voxel(world_mat: DMat4, pivot: DVec3, rot: DQuat, v: &[f64; 6]) -> Obb {
    let half = v[3] * 0.5;
    let local_center = DVec3::new(v[0] + half, v[1] + half, v[2] + half) - pivot;
    let center = world_mat.transform_point3(local_center);
    let axes = [rot * DVec3::X, rot * DVec3::Y, rot * DVec3::Z];
    let half_extents = [half; 3];
    let rx = (axes[0].x.abs() + axes[1].x.abs() + axes[2].x.abs()) * half;
    let ry = (axes[0].y.abs() + axes[1].y.abs() + axes[2].y.abs()) * half;
    let rz = (axes[0].z.abs() + axes[1].z.abs() + axes[2].z.abs()) * half;
    Obb {
        center,
        axes,
        half_extents,
        min: center - DVec3::new(rx, ry, rz),
        max: center + DVec3::new(rx, ry, rz),
    }
}

fn sat_obb_aabb(obb: &Obb, bmin: DVec3, bmax: DVec3) -> Option<(DVec3, f64, DVec3)> {
    let t_center = (bmin + bmax) * 0.5;
    let t_half = (bmax - bmin) * 0.5;
    let world_axes = [DVec3::X, DVec3::Y, DVec3::Z];
    let mut candidates = Vec::with_capacity(15);
    candidates.extend(obb.axes);
    candidates.extend(world_axes);
    for a in &obb.axes {
        for w in &world_axes {
            let c = a.cross(*w);
            if c.length_squared() > 1e-10 {
                candidates.push(c);
            }
        }
    }
    let delta = obb.center - t_center;
    let mut best_pen = f64::INFINITY;
    let mut best_normal = DVec3::ZERO;
    for raw in candidates {
        let axis = raw.normalize_or_zero();
        if axis.length_squared() < 0.5 {
            continue;
        }
        let body_r = obb.half_extents[0] * obb.axes[0].dot(axis).abs()
            + obb.half_extents[1] * obb.axes[1].dot(axis).abs()
            + obb.half_extents[2] * obb.axes[2].dot(axis).abs();
        let t_r = t_half.x * axis.x.abs() + t_half.y * axis.y.abs() + t_half.z * axis.z.abs();
        let signed = delta.dot(axis);
        let overlap = body_r + t_r - signed.abs();
        if overlap <= 1e-7 {
            return None;
        }
        if overlap < best_pen {
            best_pen = overlap;
            best_normal = if signed >= 0.0 { axis } else { -axis };
        }
    }
    let mut hit = t_center;
    for k in 0..3 {
        if best_normal[k].abs() > 1e-6 {
            hit[k] += t_half[k] * best_normal[k].signum();
        }
    }
    Some((best_normal, best_pen, hit))
}

fn sat_obb_obb(a: &Obb, b: &Obb) -> Option<(DVec3, f64, DVec3)> {
    let mut candidates = Vec::with_capacity(15);
    candidates.extend(a.axes);
    candidates.extend(b.axes);
    for aa in &a.axes {
        for ba in &b.axes {
            let c = aa.cross(*ba);
            if c.length_squared() > 1e-10 {
                candidates.push(c);
            }
        }
    }
    let delta = b.center - a.center;
    let mut best_pen = f64::INFINITY;
    let mut best_normal = DVec3::ZERO;
    for raw in candidates {
        let axis = raw.normalize_or_zero();
        if axis.length_squared() < 0.5 {
            continue;
        }
        let ra = a.half_extents[0] * a.axes[0].dot(axis).abs()
            + a.half_extents[1] * a.axes[1].dot(axis).abs()
            + a.half_extents[2] * a.axes[2].dot(axis).abs();
        let rb = b.half_extents[0] * b.axes[0].dot(axis).abs()
            + b.half_extents[1] * b.axes[1].dot(axis).abs()
            + b.half_extents[2] * b.axes[2].dot(axis).abs();
        let signed = delta.dot(axis);
        let overlap = ra + rb - signed.abs();
        if overlap <= 1e-7 {
            return None;
        }
        if overlap < best_pen {
            best_pen = overlap;
            best_normal = if signed >= 0.0 { axis } else { -axis };
        }
    }
    let hit = (a.center + b.center) * 0.5;
    Some((best_normal, best_pen, hit))
}

fn terrain_solid_at_cell(
    point: DVec3,
    chunks: &HashMap<(i32, i32), Arc<Chunk>>,
    edits: &BTreeMap<Cell, u32>,
) -> bool {
    if point.y < 0.0 || point.y >= 256.0 {
        return false;
    }
    let bx = (point.x.floor() as i32).rem_euclid(WORLD_X);
    let by = point.y.floor() as i32;
    let bz = (point.z.floor() as i32).rem_euclid(WORLD_Z);
    let std_cell = Cell::new(bx, by, bz, false);
    if let Some(&v) = edits.get(&std_cell) {
        if v != 0 {
            return true;
        }
    } else if let Some(chunk) = chunks.get(&std_cell.chunk())
        && chunk.cells[world_index(
            bx.rem_euclid(16) as usize,
            by as usize,
            bz.rem_euclid(16) as usize,
        )] != 0
    {
        return true;
    }
    let mx = ((point.x * 8.0).floor() as i32).rem_euclid(WORLD_X * 8);
    let my = (point.y * 8.0).floor() as i32;
    let mz = ((point.z * 8.0).floor() as i32).rem_euclid(WORLD_Z * 8);
    let mcell = Cell::new(mx, my, mz, true);
    if let Some(&v) = edits.get(&mcell) {
        return v != 0;
    }
    chunks.get(&mcell.chunk()).is_some_and(|chunk| {
        chunk
            .micro
            .contains_key(&[mx.rem_euclid(128), my, mz.rem_euclid(128)])
    })
}

fn collect_body_obbs(ent: &SimEntity, root_body_id: &str) -> Vec<(String, Obb)> {
    let mut out = Vec::new();
    for id in &ent.node_order {
        let b = &ent.bodies[id];
        if !b.collision_enabled {
            continue;
        }
        // A body owns itself plus any kinematic child recursively attached to it.
        let mut owner = id.as_str();
        while ent.bodies[owner].body_type != "dynamic" {
            let Some(pid) = ent.nodes[owner].parent_id.as_deref() else {
                break;
            };
            owner = pid;
        }
        if owner != root_body_id {
            continue;
        }
        let node = &ent.nodes[id];
        let (_, rot, _) = node.world_matrix.to_scale_rotation_translation();
        let rot = rot.normalize();
        for v in &node.voxels {
            out.push((
                id.clone(),
                obb_from_voxel(node.world_matrix, node.pivot_local, rot, v),
            ));
        }
    }
    out
}

fn resolve_terrain_body(
    ent: &mut SimEntity,
    body_id: &str,
    _source: &crate::world::WorldSource,
    chunks: &HashMap<(i32, i32), Arc<Chunk>>,
    edits: &BTreeMap<Cell, u32>,
) {
    let obbs = collect_body_obbs(ent, body_id);
    if obbs.is_empty() {
        return;
    }
    let mut contacts: Vec<(DVec3, f64, DVec3)> = Vec::new();
    for (_, obb) in &obbs {
        let min_x = obb.min.x.floor() as i32;
        let max_x = (obb.max.x - 1e-7).floor() as i32;
        let min_y = (obb.min.y.floor() as i32).max(0);
        let max_y = ((obb.max.y - 1e-7).floor() as i32).min(255);
        let min_z = obb.min.z.floor() as i32;
        let max_z = (obb.max.z - 1e-7).floor() as i32;
        for x in min_x..=max_x {
            for y in min_y..=max_y {
                for z in min_z..=max_z {
                    let wx = x.rem_euclid(WORLD_X);
                    let wz = z.rem_euclid(WORLD_Z);
                    let cell = Cell::new(wx, y, wz, false);
                    let solid = if let Some(&v) = edits.get(&cell) {
                        v != 0
                    } else {
                        chunks.get(&cell.chunk()).is_some_and(|ch| {
                            ch.cells[world_index(
                                wx.rem_euclid(16) as usize,
                                y as usize,
                                wz.rem_euclid(16) as usize,
                            )] != 0
                        })
                    };
                    if solid {
                        let bmin = DVec3::new(f64::from(x), f64::from(y), f64::from(z));
                        let bmax = bmin + DVec3::ONE;
                        if let Some((normal, pen, hit)) = sat_obb_aabb(obb, bmin, bmax)
                            && is_exposed_face(
                                (bmin + bmax) * 0.5,
                                DVec3::splat(0.5),
                                normal,
                                chunks,
                                edits,
                            )
                        {
                            contacts.push((normal, pen, hit));
                        }
                    }
                    // Also check micro voxels inside this cell
                    let mx0 = wx * 8;
                    let my0 = y * 8;
                    let mz0 = wz * 8;
                    let has_chunk_micros = chunks
                        .get(&cell.chunk())
                        .is_some_and(|ch| !ch.micro.is_empty());
                    if has_chunk_micros || !edits.is_empty() {
                        for ox in 0..8 {
                            for oy in 0..8 {
                                for oz in 0..8 {
                                    let mx = (mx0 + ox).rem_euclid(WORLD_X * 8);
                                    let my = my0 + oy;
                                    let mz = (mz0 + oz).rem_euclid(WORLD_Z * 8);
                                    let mcell = Cell::new(mx, my, mz, true);
                                    let msolid = if let Some(&v) = edits.get(&mcell) {
                                        v != 0
                                    } else {
                                        chunks.get(&mcell.chunk()).is_some_and(|ch| {
                                            ch.micro.contains_key(&[
                                                mx.rem_euclid(128),
                                                my,
                                                mz.rem_euclid(128),
                                            ])
                                        })
                                    };
                                    if msolid {
                                        let bmin = DVec3::new(
                                            f64::from(x) + f64::from(ox) * 0.125,
                                            f64::from(y) + f64::from(oy) * 0.125,
                                            f64::from(z) + f64::from(oz) * 0.125,
                                        );
                                        let bmax = bmin + DVec3::splat(0.125);
                                        if let Some((normal, pen, hit)) =
                                            sat_obb_aabb(obb, bmin, bmax)
                                            && is_exposed_face(
                                                (bmin + bmax) * 0.5,
                                                DVec3::splat(0.0625),
                                                normal,
                                                chunks,
                                                edits,
                                            )
                                        {
                                            contacts.push((normal, pen, hit));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if contacts.is_empty() {
        return;
    }

    // Group contacts into buckets by quantized normal (6 major directions or closest).
    let mut best_group: HashMap<[i32; 3], (DVec3, f64, Vec<DVec3>)> = HashMap::new();
    for (n, pen, hit) in contacts {
        let key = [
            (n.x * 100.0).round() as i32,
            (n.y * 100.0).round() as i32,
            (n.z * 100.0).round() as i32,
        ];
        best_group
            .entry(key)
            .and_modify(|e| {
                e.1 = e.1.max(pen);
                e.2.push(hit);
            })
            .or_insert((n, pen, vec![hit]));
    }

    let b = ent.bodies.get_mut(body_id).unwrap();
    let inv_mass = 1.0 / b.mass;
    for (_, (normal, pen, pts)) in best_group {
        b.position += normal * (pen - CONTACT_SLOP).max(0.0);
        if normal.y > 0.5 {
            b.is_on_ground = true;
        }
        let hit_avg = pts.iter().copied().sum::<DVec3>() / pts.len() as f64;
        let mut rows: Vec<(DVec3, f64, f64, f64)> = pts
            .iter()
            .take(16)
            .map(|p| {
                let lever = (*p - b.position).cross(normal);
                let init_vn = b.velocity.dot(normal) + b.angular_velocity.dot(lever);
                let target = if init_vn < -0.5 {
                    -init_vn * b.restitution
                } else {
                    0.0
                };
                let denom = inv_mass + lever.length_squared() * b.inverse_inertia;
                (lever, denom, target, 0.0)
            })
            .collect();
        let iters = if rows.len() > 1 {
            TERRAIN_CONTACT_ITERATIONS
        } else {
            1
        };
        for _ in 0..iters {
            for (lever, denom, target, acc) in &mut rows {
                if *denom <= 1e-9 {
                    continue;
                }
                let vn = b.velocity.dot(normal) + b.angular_velocity.dot(*lever);
                let next = (*acc + (*target - vn) / *denom).max(0.0);
                let d = next - *acc;
                *acc = next;
                b.velocity += normal * (d * inv_mass);
                b.angular_velocity += *lever * (d * b.inverse_inertia);
            }
        }
        let normal_j: f64 = rows.iter().map(|r| r.3).sum();
        if normal_j > 0.0 {
            let r = hit_avg - b.position;
            let vel = b.velocity + b.angular_velocity.cross(r);
            let tvel = vel - normal * vel.dot(normal);
            let tspd = tvel.length();
            if tspd > 0.01 {
                let tang = tvel / tspd;
                let tlever = r.cross(tang);
                let tdenom = inv_mass + tlever.length_squared() * b.inverse_inertia;
                if tdenom > 1e-9 {
                    let jf = (-normal_j * b.friction).max(-tspd / tdenom);
                    b.velocity += tang * (jf * inv_mass);
                    b.angular_velocity += tlever * (jf * b.inverse_inertia);
                }
            }
        }
        let res_vn = b.velocity.dot(normal);
        if res_vn.abs() < RESTING_CONTACT_VELOCITY {
            b.velocity -= normal * res_vn;
        }
        if b.velocity.length_squared() < 0.01 {
            b.velocity = DVec3::ZERO;
        }
    }
}

fn is_exposed_face(
    center: DVec3,
    half: DVec3,
    normal: DVec3,
    chunks: &HashMap<(i32, i32), Arc<Chunk>>,
    edits: &BTreeMap<Cell, u32>,
) -> bool {
    for k in 0..3 {
        if normal[k].abs() <= 1e-6 {
            continue;
        }
        let mut probe = center;
        probe[k] += (half[k] + 0.002) * normal[k].signum();
        if terrain_solid_at_cell(probe, chunks, edits) {
            return false;
        }
    }
    true
}

fn resolve_pair(a: &mut SimEntity, b: &mut SimEntity) {
    let obbs_a: Vec<(String, Obb)> = a
        .node_order
        .iter()
        .flat_map(|id| {
            let n = &a.nodes[id];
            let (_, r, _) = n.world_matrix.to_scale_rotation_translation();
            let r = r.normalize();
            let active = a.bodies[id].collision_enabled;
            if active {
                n.voxels
                    .iter()
                    .map(|v| {
                        (
                            id.clone(),
                            obb_from_voxel(n.world_matrix, n.pivot_local, r, v),
                        )
                    })
                    .collect::<Vec<_>>()
            } else {
                Vec::new()
            }
        })
        .collect();
    let obbs_b: Vec<(String, Obb)> = b
        .node_order
        .iter()
        .flat_map(|id| {
            let n = &b.nodes[id];
            let (_, r, _) = n.world_matrix.to_scale_rotation_translation();
            let r = r.normalize();
            let active = b.bodies[id].collision_enabled;
            if active {
                n.voxels
                    .iter()
                    .map(|v| {
                        (
                            id.clone(),
                            obb_from_voxel(n.world_matrix, n.pivot_local, r, v),
                        )
                    })
                    .collect::<Vec<_>>()
            } else {
                Vec::new()
            }
        })
        .collect();
    if obbs_a.is_empty() || obbs_b.is_empty() {
        return;
    }

    for (na, oa) in &obbs_a {
        for (nb, ob) in &obbs_b {
            if oa.max.x < ob.min.x
                || oa.min.x > ob.max.x
                || oa.max.y < ob.min.y
                || oa.min.y > ob.max.y
                || oa.max.z < ob.min.z
                || oa.min.z > ob.max.z
            {
                continue;
            }
            let Some((normal, pen, hit)) = sat_obb_obb(oa, ob) else {
                continue;
            };
            let owner_a = contact_owner(a, na);
            let owner_b = contact_owner(b, nb);
            let inv_a = if is_sim_dynamic(&a.bodies[&owner_a]) {
                1.0 / a.bodies[&owner_a].mass
            } else {
                0.0
            };
            let inv_b = if is_sim_dynamic(&b.bodies[&owner_b]) {
                1.0 / b.bodies[&owner_b].mass
            } else {
                0.0
            };
            let total_inv = inv_a + inv_b;
            if total_inv <= 0.0 {
                continue;
            }
            let corr = (pen - CONTACT_SLOP).max(0.0) / total_inv;
            if inv_a > 0.0 {
                let ba = a.bodies.get_mut(&owner_a).unwrap();
                ba.position -= normal * (corr * inv_a);
                if normal.y < -0.5 {
                    ba.is_on_ground = true;
                }
            }
            if inv_b > 0.0 {
                let bb = b.bodies.get_mut(&owner_b).unwrap();
                bb.position += normal * (corr * inv_b);
                if normal.y > 0.5 {
                    bb.is_on_ground = true;
                }
            }
            let ba = &a.bodies[&owner_a];
            let bb = &b.bodies[&owner_b];
            let va = ba.velocity + ba.angular_velocity.cross(hit - ba.position);
            let vb = bb.velocity + bb.angular_velocity.cross(hit - bb.position);
            let rel_v = vb - va;
            let vn = rel_v.dot(normal);
            if vn < 0.0 {
                let denom = total_inv;
                let rest = if vn.abs() < 0.5 {
                    0.0
                } else {
                    ba.restitution.max(bb.restitution)
                };
                let j = -(1.0 + rest) * vn / denom;
                if inv_a > 0.0 {
                    a.bodies.get_mut(&owner_a).unwrap().velocity -= normal * (j * inv_a);
                }
                if inv_b > 0.0 {
                    b.bodies.get_mut(&owner_b).unwrap().velocity += normal * (j * inv_b);
                }
            }
            let rvn = (b.bodies[&owner_b].velocity - a.bodies[&owner_a].velocity).dot(normal);
            if rvn.abs() < RESTING_CONTACT_VELOCITY {
                let fix = -rvn / total_inv;
                if inv_a > 0.0 {
                    a.bodies.get_mut(&owner_a).unwrap().velocity -= normal * (fix * inv_a);
                }
                if inv_b > 0.0 {
                    b.bodies.get_mut(&owner_b).unwrap().velocity += normal * (fix * inv_b);
                }
            }
        }
    }
    sync_entity_world_matrices(a);
    sync_entity_world_matrices(b);
}

fn contact_owner<'a>(ent: &'a SimEntity, mut id: &'a str) -> String {
    while ent.bodies[id].body_type != "dynamic" {
        let Some(pid) = ent.nodes[id].parent_id.as_deref() else {
            break;
        };
        id = pid;
    }
    id.to_owned()
}

fn bounded_vec(v: Option<&JsonValue>) -> Option<DVec3> {
    let a = v?.as_array()?;
    let x = a.first()?.as_f64()?;
    let y = a.get(1)?.as_f64()?;
    let z = a.get(2)?.as_f64()?;
    if [x, y, z]
        .iter()
        .all(|c| c.is_finite() && c.abs() <= MAX_BODY_VECTOR_COMPONENT)
    {
        Some(DVec3::new(x, y, z))
    } else {
        None
    }
}

fn clamp_len(v: DVec3, max_len: f64) -> DVec3 {
    let len = v.length();
    if !len.is_finite() {
        DVec3::ZERO
    } else if len > max_len {
        v * (max_len / len)
    } else {
        v
    }
}

fn decode_cell_json(val: u32) -> JsonValue {
    if val == 0 {
        serde_json::json!({ "block": 0, "color": 0, "materialId": 0 })
    } else {
        serde_json::json!({
            "block": 1,
            "color": val & 0xffffff,
            "materialId": (val >> 24).saturating_sub(1),
        })
    }
}
