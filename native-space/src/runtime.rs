//! Pure-Rust in-process physics and AssemblyScript simulation boundary.

use crate::{
    editor::PlacedEntity,
    geometry::Face,
    protocol,
    simulation::physics::{EntityCheckpoint, SimEntityInput, SimStepInput, SimulationWorld},
    world::{Cell, World, color},
};
use anyhow::{Context, Result};
use crossbeam_channel::{Receiver, Sender, bounded};
use glam::{Mat4, Vec3};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
    sync::Arc,
    thread,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Driver {
    pub id: String,
    pub component: String,
    pub seat: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Click {
    pub event_id: String,
    pub entity_id: String,
    pub player_id: String,
    pub node_id: String,
    pub kind: String,
    pub position: [f64; 3],
    pub size: Option<f64>,
    pub decoration_id: Option<String>,
    pub point: [f64; 3],
    pub local_point: [f64; 3],
}

pub struct Input {
    pub steps: usize,
    pub down: Vec<String>,
    pub clicks: Vec<Click>,
    pub player: [f64; 3],
    pub driver: Option<Driver>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Seat {
    #[serde(default, rename = "fixedOrientation")]
    pub fixed_orientation: bool,
    pub index: usize,
    pub position: [f64; 3],
    pub rotation: [f64; 4],
}

#[derive(Clone, Debug, Deserialize)]
pub struct Decoration {
    pub id: String,
    #[serde(default)]
    pub position: Option<[f32; 3]>,
    #[serde(default)]
    pub rotation: Option<[f32; 4]>,
    #[serde(default)]
    pub scale: Option<[f32; 3]>,
    pub color: u32,
    #[serde(default, rename = "materialId")]
    pub material: u32,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Node {
    pub id: String,
    pub model: [f32; 16],
    pub voxels: Option<Vec<[f64; 6]>>,
    pub decorations: Vec<Decoration>,
    pub seats: Vec<Seat>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct EntityState {
    pub id: String,
    pub nodes: Vec<Node>,
    pub running: bool,
    pub status: String,
    pub error: Option<String>,
    pub logs: Vec<String>,
    pub position: [f64; 3],
    pub velocity: [f64; 3],
}

#[derive(Clone, Debug, Deserialize)]
pub struct Frame {
    pub epoch: u64,
    pub entities: Vec<EntityState>,
    pub mutations: Vec<(Cell, u32)>,
    #[serde(default)]
    pub checkpoints: Vec<EntityCheckpoint>,
}

enum WorkerCommand {
    Step(SimStepInput),
    RestoreCheckpoints(Vec<EntityCheckpoint>),
}

pub struct Runtime {
    requests: Sender<WorkerCommand>,
    pub responses: Receiver<Result<Frame>>,
    pub busy: bool,
    sent_edit_revision: u64,
    pub sent_edits: BTreeMap<Cell, u32>,
    sent_chunks: HashSet<(i32, i32)>,
    sent_revision: Option<u64>,
}

impl Runtime {
    pub fn new(world_dir: &Path) -> Self {
        let (requests, input) = bounded::<WorkerCommand>(4);
        let (output, responses) = bounded(1);
        let world_dir = world_dir.to_owned();
        thread::Builder::new()
            .name("space-simulation".into())
            .spawn(move || {
                let mut sim = SimulationWorld::new(&world_dir);
                while let Ok(cmd) = input.recv() {
                    match cmd {
                        WorkerCommand::RestoreCheckpoints(cps) => {
                            sim.restore_checkpoints(cps);
                        }
                        WorkerCommand::Step(step_input) => {
                            let frame = sim.step(step_input);
                            if output.send(Ok(frame)).is_err() {
                                break;
                            }
                        }
                    }
                }
            })
            .expect("start simulation thread");
        Self {
            requests,
            responses,
            busy: false,
            sent_edit_revision: 0,
            sent_edits: BTreeMap::new(),
            sent_chunks: HashSet::new(),
            sent_revision: None,
        }
    }

    pub fn restore_checkpoints(&mut self, checkpoints: Vec<EntityCheckpoint>) {
        if !checkpoints.is_empty() {
            let _ = self
                .requests
                .send(WorkerCommand::RestoreCheckpoints(checkpoints));
        }
    }

    pub fn submit(
        &mut self,
        world: &World,
        entities: &[PlacedEntity],
        revision: u64,
        input: Input,
    ) -> Result<()> {
        if self.busy {
            return Ok(());
        }
        let definitions = if self.sent_revision != Some(revision) {
            Some(
                entities
                    .iter()
                    .map(|e| -> Result<SimEntityInput> {
                        let encoded = protocol::encode(&protocol::inventory::InventoryResource {
                            schema_version: 8,
                            content: Some(
                                protocol::inventory::inventory_resource::Content::Entity(
                                    e.definition.clone(),
                                ),
                            ),
                        })?;
                        let mut h = Sha256::new();
                        h.update(&encoded);
                        for v in e.position {
                            h.update(v.to_le_bytes());
                        }
                        for v in e.rotation {
                            h.update(v.to_le_bytes());
                        }
                        let signature: [u8; 32] = h.finalize().into();
                        Ok(SimEntityInput {
                            id: e.id.clone(),
                            definition: e.definition.clone(),
                            signature,
                            position: e.position,
                            rotation: e.rotation,
                            running: e.running,
                        })
                    })
                    .collect::<Result<Vec<_>>>()?,
            )
        } else {
            None
        };

        let mut chunk_updates = Vec::new();
        for (&key, chunk) in &world.chunks {
            if self.sent_chunks.insert(key) {
                chunk_updates.push((key, Some(Arc::clone(chunk))));
            }
        }
        let removed: Vec<(i32, i32)> = self
            .sent_chunks
            .iter()
            .copied()
            .filter(|k| !world.chunks.contains_key(k))
            .collect();
        for key in removed {
            self.sent_chunks.remove(&key);
            chunk_updates.push((key, None));
        }

        let edits = world.edits.changes_since(self.sent_edit_revision);
        // Advance the sent snapshot only if the worker accepted this frame.
        let sent = edits.clone();
        self.requests
            .try_send(WorkerCommand::Step(SimStepInput {
                epoch: revision,
                chunk_updates,
                edits,
                entities: definitions,
                steps: input.steps,
                down: input.down,
                clicks: input.clicks,
                player: input.player,
                driver: input.driver,
            }))
            .context("Send entity runtime frame")?;
        self.sent_revision = Some(revision);
        self.sent_edits.extend(sent);
        self.sent_edit_revision = world.edits.revision();
        self.busy = true;
        Ok(())
    }
}

/// Expand only exposed voxel faces; geometry stays resident while poses change.
pub fn voxel_faces(voxels: &[[f64; 6]]) -> Vec<Face> {
    let mut cells = BTreeMap::new();
    for v in voxels {
        let p = [
            (v[0] * 8.0).round() as i32,
            (v[1] * 8.0).round() as i32,
            (v[2] * 8.0).round() as i32,
        ];
        let size = (v[3] * 8.0).round() as i32;
        if size != 1 && size != 8 {
            continue;
        }
        cells.insert((p, size), color(v[4] as u32, v[5] as u32));
    }
    let mut faces = Vec::new();
    for ((p, size), value) in &cells {
        for axis in 0..6 {
            let d = axis / 2;
            let mut neighbor = *p;
            neighbor[d] += if axis % 2 == 1 { *size } else { -*size };
            if cells
                .get(&(neighbor, *size))
                .is_some_and(|other| (*other >> 24) <= 2 || other == value)
            {
                continue;
            }
            let mut origin = Vec3::new(p[0] as f32, p[1] as f32, p[2] as f32) * 0.125;
            if axis % 2 == 1 {
                origin[d] += *size as f32 * 0.125;
            }
            faces.push(Face {
                origin: origin.to_array(),
                color: *value,
                extent: [*size as f32 * 0.125; 2],
                axis: axis as u32,
                padding: 0,
            });
        }
    }
    faces
}

pub fn decoration_mesh(d: &Decoration, parent: Mat4) -> (Vec<Face>, Mat4) {
    let mut faces = voxel_faces(&[[-0.5, -0.5, -0.5, 1.0, d.color as f64, d.material as f64]]);
    for f in &mut faces {
        f.origin = Vec3::from_array(f.origin).to_array();
    }
    let model = parent
        * Mat4::from_scale_rotation_translation(
            Vec3::from_array(d.scale.unwrap_or([1.0; 3])),
            glam::Quat::from_array(d.rotation.unwrap_or([0.0, 0.0, 0.0, 1.0])),
            Vec3::from_array(d.position.unwrap_or([0.0; 3])),
        );
    (faces, model)
}
