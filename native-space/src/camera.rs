use crate::{
    editor::PlacedEntity,
    geometry::{WORLD_X, WORLD_Z},
    interaction,
    runtime::Frame,
    world::{Cell, World},
};
use glam::{DMat4, DQuat, DVec3, Mat4};

pub const PLAYER_EYE_HEIGHT: f64 = 1.62;
pub const PLAYER_HALF_WIDTH: f64 = 0.3;
pub const PLAYER_HEIGHT: f64 = 1.8;
pub const PLAYER_GRAVITY: f64 = 24.0;
pub const PLAYER_JUMP_VELOCITY: f64 = 8.8;
pub const PLAYER_WALK_SPEED: f64 = 5.0;
pub const PLAYER_SPRINT_SPEED: f64 = 7.8;
pub const PLAYER_CROUCH_SPEED: f64 = 2.0;
pub const PLAYER_STEP_HEIGHT: f64 = 0.5;

#[derive(Clone, Debug)]
pub struct ColliderBox {
    pub entity_id: String,
    pub node_id: String,
    pub min: DVec3,
    pub max: DVec3,
}

/// Build current world AABBs for active/stopped entities so walking physics
/// collides with entities and rides moving platforms without extra allocations.
pub fn collect_entity_colliders(
    entities: &[PlacedEntity],
    frame: Option<&Frame>,
) -> Vec<ColliderBox> {
    let mut out = Vec::new();
    for entity in entities {
        let Some(root) = entity.definition.root.as_ref() else {
            continue;
        };
        let state = frame.and_then(|f| f.entities.iter().find(|e| e.id == entity.id));
        let base_pose = crate::entity_edit::pose(entity);
        let mut stack = vec![root];
        while let Some(comp) = stack.pop() {
            for child in &comp.children {
                stack.push(child);
            }
            if !comp
                .body
                .as_ref()
                .and_then(|b| b.collision_enabled)
                .unwrap_or(true)
            {
                continue;
            }
            let model: DMat4 = state
                .and_then(|s| s.nodes.iter().find(|n| n.id == comp.id))
                .map(|n| Mat4::from_cols_array(&n.model).as_dmat4())
                .unwrap_or_else(|| {
                    base_pose
                        * crate::entity_edit::matrix(root, &comp.id).unwrap_or(DMat4::IDENTITY)
                });
            let (_, rot, _) = model.to_scale_rotation_translation();
            let rot = rot.normalize();
            let axes = [rot * DVec3::X, rot * DVec3::Y, rot * DVec3::Z];

            let voxels_iter: Box<dyn Iterator<Item = [f64; 6]>> = if let Some(v) = state
                .and_then(|s| s.nodes.iter().find(|n| n.id == comp.id))
                .and_then(|n| n.voxels.as_ref())
            {
                Box::new(v.iter().copied())
            } else {
                Box::new(comp.blocks.iter().map(interaction::voxel))
            };
            for v in voxels_iter {
                let half = v[3] * 0.5;
                let center =
                    model.transform_point3(DVec3::new(v[0] + half, v[1] + half, v[2] + half));
                let ext = DVec3::new(
                    (axes[0].x.abs() + axes[1].x.abs() + axes[2].x.abs()) * half,
                    (axes[0].y.abs() + axes[1].y.abs() + axes[2].y.abs()) * half,
                    (axes[0].z.abs() + axes[1].z.abs() + axes[2].z.abs()) * half,
                );
                out.push(ColliderBox {
                    entity_id: entity.id.clone(),
                    node_id: comp.id.clone(),
                    min: center - ext,
                    max: center + ext,
                });
            }
        }
    }
    out
}

pub struct Camera {
    pub position: DVec3,
    pub yaw: f64,
    pub pitch: f64,
    pub flying: bool,
    pub speed: f64,
    pub velocity: DVec3,
    pub grounded: bool,
    riding: Option<(String, String, DVec3)>,
}

impl Camera {
    pub fn new(position: DVec3) -> Self {
        Self {
            position,
            yaw: 0.0,
            pitch: -0.15,
            flying: true,
            speed: 12.0,
            velocity: DVec3::ZERO,
            grounded: false,
            riding: None,
        }
    }

    pub fn overlooking(spawn: DVec3) -> Self {
        let mut camera = Self::new(spawn + DVec3::new(30.0, 25.0, 45.0));
        let direction = (spawn - DVec3::Y * 25.0 - camera.position).normalize();
        camera.yaw = direction.x.atan2(-direction.z);
        camera.pitch = direction.y.asin();
        camera
    }

    pub fn direction(&self) -> DVec3 {
        DVec3::new(
            self.yaw.sin() * self.pitch.cos(),
            self.pitch.sin(),
            -self.yaw.cos() * self.pitch.cos(),
        )
    }

    pub fn look(&mut self, x: f64, y: f64) {
        self.yaw += x * 0.002;
        self.pitch = (self.pitch - y * 0.002).clamp(-1.55, 1.55);
    }

    pub fn update(&mut self, world: &World, input: DVec3, boost: bool, jump: bool, dt: f64) {
        self.update_with_entities(world, &[], input, boost, jump, dt);
    }

    pub fn update_with_entities(
        &mut self,
        world: &World,
        colliders: &[ColliderBox],
        input: DVec3,
        boost: bool,
        jump: bool,
        dt: f64,
    ) {
        let dt = dt.min(0.05);
        if dt <= 0.0 {
            return;
        }
        let forward = if self.flying {
            self.direction()
        } else {
            DVec3::new(self.yaw.sin(), 0.0, -self.yaw.cos())
        };
        let right = DVec3::new(self.yaw.cos(), 0.0, self.yaw.sin());
        let motion = (right * input.x
            + forward * input.z
            + DVec3::Y * if self.flying { input.y } else { 0.0 })
        .normalize_or_zero();

        if self.flying {
            let speed = self.speed * if boost { 3.0 } else { 1.0 };
            self.position += motion * speed * dt;
            self.velocity = DVec3::ZERO;
            self.grounded = false;
            self.riding = None;
        } else {
            self.follow_riding_platform(world, colliders);

            let speed = if input.y < 0.0 {
                PLAYER_CROUCH_SPEED
            } else if boost {
                PLAYER_SPRINT_SPEED
            } else {
                PLAYER_WALK_SPEED
            };
            self.velocity.x = motion.x * speed;
            self.velocity.z = motion.z * speed;
            if jump && self.grounded {
                self.velocity.y = PLAYER_JUMP_VELOCITY;
                self.grounded = false;
                self.riding = None;
            }
            self.velocity.y = (self.velocity.y - PLAYER_GRAVITY * dt).max(-50.0);

            let steps = (self.velocity.length() * dt / 0.1).ceil().max(1.0) as usize;
            let step_dt = dt / steps as f64;
            let was_grounded = self.grounded;
            let mut now_grounded = false;
            let mut landed_collider: Option<(String, String, DVec3)> = None;

            for _ in 0..steps {
                // Vertical axis first
                let mut next_y = self.position;
                next_y.y += self.velocity.y * step_dt;
                if self.aabb_blocked(world, colliders, next_y) {
                    if self.velocity.y < 0.0 {
                        // Snap cleanly onto highest supporting surface under feet when descending
                        if let Some(surface_y) = highest_support_under(
                            world,
                            colliders,
                            self.position.y - PLAYER_EYE_HEIGHT,
                            next_y.y - PLAYER_EYE_HEIGHT,
                            self.position.x,
                            self.position.z,
                        ) {
                            self.position.y = surface_y + PLAYER_EYE_HEIGHT;
                            if let Some((eid, nid, orig)) = find_supporting_collider(
                                colliders,
                                surface_y,
                                self.position.x,
                                self.position.z,
                            ) {
                                landed_collider = Some((eid, nid, orig));
                            }
                        }
                        now_grounded = true;
                    }
                    self.velocity.y = 0.0;
                } else {
                    self.position = next_y;
                }

                // Horizontal X then Z with optional <= 0.5m auto step-up while grounded
                for axis in [0, 2] {
                    let delta = self.velocity[axis] * step_dt;
                    if delta.abs() < 1e-12 {
                        continue;
                    }
                    let mut next = self.position;
                    next[axis] += delta;
                    if !self.aabb_blocked(world, colliders, next) {
                        self.position = next;
                    } else if was_grounded || now_grounded {
                        let stepped = self.try_step_up(world, colliders, axis, delta);
                        if !stepped {
                            self.velocity[axis] = 0.0;
                        }
                    } else {
                        self.velocity[axis] = 0.0;
                    }
                }
            }

            if self.position.y - PLAYER_EYE_HEIGHT < 0.0 {
                self.position.y = PLAYER_EYE_HEIGHT;
                self.velocity.y = 0.0;
                now_grounded = true;
            }
            if !now_grounded && self.velocity.y <= 0.0 {
                // Keep grounded status if feet remain within 2mm of solid support
                let probe = self.position - DVec3::Y * 0.002;
                if self.aabb_blocked(world, colliders, probe) {
                    now_grounded = true;
                    if landed_collider.is_none() {
                        landed_collider = find_supporting_collider(
                            colliders,
                            self.position.y - PLAYER_EYE_HEIGHT,
                            self.position.x,
                            self.position.z,
                        );
                    }
                }
            }
            self.grounded = now_grounded;
            self.riding = if now_grounded {
                landed_collider.or_else(|| {
                    find_supporting_collider(
                        colliders,
                        self.position.y - PLAYER_EYE_HEIGHT,
                        self.position.x,
                        self.position.z,
                    )
                })
            } else {
                None
            };
        }

        self.position.x = self.position.x.rem_euclid(WORLD_X as f64);
        self.position.z = self.position.z.rem_euclid(WORLD_Z as f64);
    }

    /// Move out of a seat onto a clear, non-overlapping standable position when possible.
    pub fn dismount_safely(
        &mut self,
        world: &World,
        colliders: &[ColliderBox],
        candidate_eye: DVec3,
        fallback_eye: DVec3,
    ) {
        self.riding = None;
        let offsets = [
            DVec3::ZERO,
            DVec3::Y * 0.5,
            DVec3::Y * 1.0,
            DVec3::X * 0.75,
            -DVec3::X * 0.75,
            DVec3::Z * 0.75,
            -DVec3::Z * 0.75,
            DVec3::new(0.75, 1.0, 0.0),
            DVec3::new(-0.75, 1.0, 0.0),
            DVec3::new(0.0, 1.0, 0.75),
            DVec3::new(0.0, 1.0, -0.75),
        ];
        for base in [candidate_eye, fallback_eye] {
            for off in offsets {
                let p = base + off;
                if !self.aabb_blocked(world, colliders, p) {
                    self.position = p;
                    return;
                }
            }
        }
        // Fallback: lift vertically above candidate until clear
        let mut p = candidate_eye;
        for _ in 0..8 {
            if !self.aabb_blocked(world, colliders, p) {
                self.position = p;
                return;
            }
            p.y += 0.5;
        }
        self.position = fallback_eye;
    }

    fn follow_riding_platform(&mut self, world: &World, colliders: &[ColliderBox]) {
        let Some((ref eid, ref nid, prev_min)) = self.riding.clone() else {
            return;
        };
        let Some(cur) = colliders
            .iter()
            .find(|c| &c.entity_id == eid && &c.node_id == nid)
        else {
            self.riding = None;
            return;
        };
        let delta = cur.min - prev_min;
        self.riding = Some((eid.clone(), nid.clone(), cur.min));
        if delta.length_squared() <= 1e-18 {
            return;
        }
        for axis in [1, 0, 2] {
            if delta[axis].abs() < 1e-12 {
                continue;
            }
            let mut next = self.position;
            next[axis] += delta[axis];
            if !self.aabb_blocked_excluding(world, colliders, next, Some(eid.as_str())) {
                self.position = next;
            }
        }
    }

    fn try_step_up(
        &mut self,
        world: &World,
        colliders: &[ColliderBox],
        axis: usize,
        delta: f64,
    ) -> bool {
        let mut step = 0.125_f64;
        while step <= PLAYER_STEP_HEIGHT + 1e-6 {
            let lifted = self.position + DVec3::Y * step;
            if self.aabb_blocked(world, colliders, lifted) {
                return false;
            }
            let mut forward = lifted;
            forward[axis] += delta;
            if !self.aabb_blocked(world, colliders, forward) {
                self.position = forward;
                return true;
            }
            step += 0.125;
        }
        false
    }

    fn aabb_blocked(&self, world: &World, colliders: &[ColliderBox], eye_pos: DVec3) -> bool {
        self.aabb_blocked_excluding(world, colliders, eye_pos, None)
    }

    fn aabb_blocked_excluding(
        &self,
        world: &World,
        colliders: &[ColliderBox],
        eye_pos: DVec3,
        ignore_entity: Option<&str>,
    ) -> bool {
        let feet = eye_pos - DVec3::Y * PLAYER_EYE_HEIGHT;
        let p_min = DVec3::new(
            feet.x - PLAYER_HALF_WIDTH,
            feet.y,
            feet.z - PLAYER_HALF_WIDTH,
        );
        let p_max = DVec3::new(
            feet.x + PLAYER_HALF_WIDTH,
            feet.y + PLAYER_HEIGHT,
            feet.z + PLAYER_HALF_WIDTH,
        );

        let bx0 = p_min.x.floor() as i32;
        let bx1 = (p_max.x - 1e-6).floor() as i32;
        let by0 = p_min.y.floor() as i32;
        let by1 = (p_max.y - 1e-6).floor() as i32;
        let bz0 = p_min.z.floor() as i32;
        let bz1 = (p_max.z - 1e-6).floor() as i32;
        for bx in bx0..=bx1 {
            for by in by0..=by1 {
                for bz in bz0..=bz1 {
                    let c = Cell::new(bx, by, bz, false);
                    if !world.chunks.contains_key(&c.chunk()) || world.get(c) != 0 {
                        return true;
                    }
                    let mx0 = (p_min.x * 8.0).floor() as i32;
                    let mx1 = ((p_max.x - 1e-6) * 8.0).floor() as i32;
                    let my0 = (p_min.y * 8.0).floor() as i32;
                    let my1 = ((p_max.y - 1e-6) * 8.0).floor() as i32;
                    let mz0 = (p_min.z * 8.0).floor() as i32;
                    let mz1 = ((p_max.z - 1e-6) * 8.0).floor() as i32;
                    for mx in mx0.max(bx * 8)..=mx1.min(bx * 8 + 7) {
                        for my in my0.max(by * 8)..=my1.min(by * 8 + 7) {
                            for mz in mz0.max(bz * 8)..=mz1.min(bz * 8 + 7) {
                                if world.get(Cell::new(mx, my, mz, true)) != 0 {
                                    return true;
                                }
                            }
                        }
                    }
                }
            }
        }

        for box_col in colliders {
            if ignore_entity == Some(box_col.entity_id.as_str()) {
                continue;
            }
            if p_max.x > box_col.min.x
                && p_min.x < box_col.max.x
                && p_max.y > box_col.min.y
                && p_min.y < box_col.max.y
                && p_max.z > box_col.min.z
                && p_min.z < box_col.max.z
            {
                return true;
            }
        }
        false
    }
}

fn highest_support_under(
    world: &World,
    colliders: &[ColliderBox],
    prev_feet_y: f64,
    next_feet_y: f64,
    x: f64,
    z: f64,
) -> Option<f64> {
    let mut best: Option<f64> = None;
    let p_min_x = x - PLAYER_HALF_WIDTH;
    let p_max_x = x + PLAYER_HALF_WIDTH;
    let p_min_z = z - PLAYER_HALF_WIDTH;
    let p_max_z = z + PLAYER_HALF_WIDTH;

    let bx0 = p_min_x.floor() as i32;
    let bx1 = (p_max_x - 1e-6).floor() as i32;
    let bz0 = p_min_z.floor() as i32;
    let bz1 = (p_max_z - 1e-6).floor() as i32;
    let y0 = next_feet_y.floor() as i32;
    let y1 = prev_feet_y.floor() as i32;
    for bx in bx0..=bx1 {
        for by in y0..=y1 {
            for bz in bz0..=bz1 {
                if world.get(Cell::new(bx, by, bz, false)) != 0 {
                    let top = f64::from(by + 1);
                    if top <= prev_feet_y + 0.05 {
                        best = Some(best.map_or(top, |b| b.max(top)));
                    }
                }
            }
        }
    }
    let mx0 = (p_min_x * 8.0).floor() as i32;
    let mx1 = ((p_max_x - 1e-6) * 8.0).floor() as i32;
    let mz0 = (p_min_z * 8.0).floor() as i32;
    let mz1 = ((p_max_z - 1e-6) * 8.0).floor() as i32;
    let my0 = (next_feet_y * 8.0).floor() as i32;
    let my1 = (prev_feet_y * 8.0).floor() as i32;
    for mx in mx0..=mx1 {
        for my in my0..=my1 {
            for mz in mz0..=mz1 {
                if world.get(Cell::new(mx, my, mz, true)) != 0 {
                    let top = f64::from(my + 1) * 0.125;
                    if top <= prev_feet_y + 0.05 {
                        best = Some(best.map_or(top, |b| b.max(top)));
                    }
                }
            }
        }
    }
    for col in colliders {
        if p_max_x > col.min.x
            && p_min_x < col.max.x
            && p_max_z > col.min.z
            && p_min_z < col.max.z
            && col.max.y <= prev_feet_y + 0.05
            && col.max.y >= next_feet_y - 0.01
        {
            best = Some(best.map_or(col.max.y, |b| b.max(col.max.y)));
        }
    }
    best
}

fn find_supporting_collider(
    colliders: &[ColliderBox],
    feet_y: f64,
    x: f64,
    z: f64,
) -> Option<(String, String, DVec3)> {
    let p_min_x = x - PLAYER_HALF_WIDTH;
    let p_max_x = x + PLAYER_HALF_WIDTH;
    let p_min_z = z - PLAYER_HALF_WIDTH;
    let p_max_z = z + PLAYER_HALF_WIDTH;
    for col in colliders {
        if (col.max.y - feet_y).abs() <= 0.03
            && p_max_x > col.min.x
            && p_min_x < col.max.x
            && p_max_z > col.min.z
            && p_min_z < col.max.z
        {
            return Some((col.entity_id.clone(), col.node_id.clone(), col.min));
        }
    }
    None
}

pub fn seat_eye_offset() -> DVec3 {
    DVec3::Y * 1.15
}

pub fn unit_quat() -> DQuat {
    DQuat::IDENTITY
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::world::{Chunk, WorldSource, index as world_index};

    fn test_world() -> (std::path::PathBuf, World) {
        let dir = std::env::temp_dir().join(format!("space-native-cam-{}", uuid::Uuid::new_v4()));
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

    #[test]
    fn walks_steps_up_micro_stairs_and_blocks_tall_walls() {
        let (dir, mut world) = test_world();
        // Build a 0.25m high micro step across x=6..8 (y=1.0..1.25 -> micro y=8..9)
        for mx in 48..64 {
            for mz in 24..48 {
                for my in 8..10 {
                    world.set(Cell::new(mx, my, mz, true), 0x01ff_ffff);
                }
            }
        }
        let mut cam = Camera::new(DVec3::new(5.2, 1.0 + PLAYER_EYE_HEIGHT, 4.5));
        cam.flying = false;
        cam.yaw = std::f64::consts::FRAC_PI_2; // +X
        cam.grounded = true;
        for _ in 0..20 {
            cam.update(&world, DVec3::new(0.0, 0.0, 1.0), false, false, 1.0 / 60.0);
        }
        assert!(
            cam.position.x > 6.1 && cam.position.y > 1.2 + PLAYER_EYE_HEIGHT,
            "Should step up 0.25m step cleanly: {:?}",
            cam.position
        );

        // Tall 1m wall at x=9 (y=1) must block walking
        world.set(Cell::new(9, 1, 4, false), 0x01ff_ffff);
        world.set(Cell::new(9, 2, 4, false), 0x01ff_ffff);
        cam.position = DVec3::new(8.2, 1.0 + PLAYER_EYE_HEIGHT, 4.5);
        cam.grounded = true;
        for _ in 0..30 {
            cam.update(&world, DVec3::new(0.0, 0.0, 1.0), false, false, 1.0 / 60.0);
        }
        assert!(
            cam.position.x <= 8.71,
            "Tall wall must stop player: {:?}",
            cam.position
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn rides_moving_entity_platform_and_dismounts_safely() {
        let (dir, mut world) = test_world();
        let mut cam = Camera::new(DVec3::new(4.5, 3.0 + PLAYER_EYE_HEIGHT, 4.5));
        cam.flying = false;
        cam.grounded = true;
        let plat0 = vec![ColliderBox {
            entity_id: "e1".into(),
            node_id: "root".into(),
            min: DVec3::new(3.0, 2.0, 3.0),
            max: DVec3::new(6.0, 3.0, 6.0),
        }];
        cam.update_with_entities(&world, &plat0, DVec3::ZERO, false, false, 1.0 / 60.0);
        let plat1 = vec![ColliderBox {
            entity_id: "e1".into(),
            node_id: "root".into(),
            min: DVec3::new(3.5, 2.0, 3.0),
            max: DVec3::new(6.5, 3.0, 6.0),
        }];
        cam.update_with_entities(&world, &plat1, DVec3::ZERO, false, false, 1.0 / 60.0);
        assert!(
            (cam.position.x - 5.0).abs() < 0.05,
            "Player should be carried +0.5 in X: {:?}",
            cam.position
        );

        world.set(Cell::new(10, 2, 4, false), 0x01ff_ffff);
        cam.dismount_safely(
            &world,
            &plat1,
            DVec3::new(10.5, 2.5, 4.5),
            DVec3::new(4.5, 4.5, 4.5),
        );
        assert!(!cam.aabb_blocked(&world, &plat1, cam.position));
        let _ = std::fs::remove_dir_all(dir);
    }
}
