//! Pure-Rust equivalent of `EntityScriptHost.ts` and `BoundedScriptData.ts`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value as JsonValue};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const MAX_COMMANDS: usize = 256;
pub const MAX_WORLD_READS: usize = 256;
pub const MAX_RAYCASTS: usize = 64;
pub const MAX_BODY_VECTOR_COMPONENT: f64 = 1_000_000.0;
pub const MAX_ENTITY_DECORATIONS: usize = 4096;
pub const SCRIPT_DATA_LIMIT_BYTES: usize = 1024 * 1024;
pub const MAX_HANDLES: usize = 16_384;
pub const MAX_DEPTH: usize = 32;

const BLOCKED_KEYS: [&str; 3] = ["__proto__", "prototype", "constructor"];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptCommand {
    pub command_id: String,
    pub scope: String,
    pub node_id: Option<String>,
    pub path: String,
    pub args: Vec<JsonValue>,
}

#[derive(Clone, Debug, Default)]
pub struct ScriptBodySnapshot {
    pub body_type: String,
    pub mass: f64,
    pub restitution: f64,
    pub friction: f64,
    pub use_gravity: bool,
    pub collision_enabled: bool,
    pub velocity: [f64; 3],
    pub angular_velocity: [f64; 3],
}

#[derive(Clone, Debug, Default)]
pub struct ScriptComponentSnapshot {
    pub id: String,
    pub parent_id: Option<String>,
    pub children: Vec<String>,
    pub world_position: [f64; 3],
    pub world_rotation: [f64; 4],
    pub pivot: [f64; 3],
    pub local_position: [f64; 3],
    pub local_rotation: [f64; 4],
    pub bounds: JsonValue,
    pub seats: JsonValue,
    pub constraints: JsonValue,
    pub decorations: Vec<JsonValue>,
    pub voxels: BTreeMap<String, JsonValue>,
    pub micro_voxels: BTreeMap<String, JsonValue>,
    pub body: ScriptBodySnapshot,
}

#[derive(Clone, Debug, Default)]
pub struct ScriptSnapshot {
    pub entity_id: String,
    pub root_component_id: String,
    pub time: f64,
    pub delta_time: f64,
    pub tick: u64,
    pub command_sequence: u64,
    pub position: [f64; 3],
    pub velocity: [f64; 3],
    pub rotation: [f64; 4],
    pub angular_velocity: [f64; 3],
    pub ground_distance: f64,
    pub is_on_ground: bool,
    pub mass: f64,
    pub body_type: String,
    pub gravity: [f64; 3],
    pub max_force: f64,
    pub max_torque: f64,
    pub players: JsonValue,
    pub driver: JsonValue,
    pub contacts: JsonValue,
    pub clicked_block: JsonValue,
    pub world_info: JsonValue,
    pub world_size: [f64; 2],
    pub world_entities: Vec<JsonValue>,
    pub messages: Vec<JsonValue>,
    pub command_results: Vec<JsonValue>,
    pub input_down: Vec<String>,
    pub input_pressed: Vec<String>,
    pub input_released: Vec<String>,
    pub blocks_changed: bool,
    pub blocks_event: JsonValue,
    pub selection: JsonValue,
    pub components: Vec<ScriptComponentSnapshot>,
    pub states: BTreeMap<String, JsonValue>,
}

pub type WorldReadFn<'a> = &'a mut dyn FnMut(&str, &[f64], Option<&[f64]>) -> JsonValue;
pub type WorldRaycastFn<'a> = &'a mut dyn FnMut(&[f64], &[f64], &JsonValue) -> JsonValue;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApiKind {
    Component,
    Body,
    Constraints,
    Decorations,
    ComponentVoxels { micro: bool },
    World,
    WorldVoxels { micro: bool },
    WorldEntities,
    Input,
    Messages,
    Selection,
    CommandResults,
    Blocks,
    Context,
}

#[derive(Clone, Debug)]
pub enum HandleValue {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<usize>),
    Object(BTreeMap<String, usize>),
    Api { kind: ApiKind, node_id: String },
}

#[derive(Debug)]
pub enum HostError {
    Budget(String),
    Stop,
    Runtime(String),
}

impl HostError {
    pub fn message(&self) -> &str {
        match self {
            Self::Budget(s) | Self::Runtime(s) => s,
            Self::Stop => "Script stopped entity",
        }
    }
}

pub fn validate_json_budget(value: &JsonValue) -> Result<(), HostError> {
    fn visit(
        v: &JsonValue,
        bytes: &mut usize,
        nodes: &mut usize,
        depth: usize,
    ) -> Result<(), HostError> {
        *nodes += 1;
        if *nodes > MAX_HANDLES || depth > MAX_DEPTH {
            return Err(HostError::Budget(
                "Entity data exceeds structural limits".into(),
            ));
        }
        *bytes += match v {
            JsonValue::String(s) => s.encode_utf16().count() * 2,
            _ => 8,
        };
        if *bytes > SCRIPT_DATA_LIMIT_BYTES {
            return Err(HostError::Budget("Entity data exceeds 1 MiB".into()));
        }
        match v {
            JsonValue::Array(items) => {
                for (i, item) in items.iter().enumerate() {
                    *bytes += i.to_string().len() * 2;
                    visit(item, bytes, nodes, depth + 1)?;
                }
            }
            JsonValue::Object(map) => {
                for (k, val) in map {
                    if BLOCKED_KEYS.contains(&k.as_str()) {
                        return Err(HostError::Runtime("Reserved entity data key".into()));
                    }
                    *bytes += k.encode_utf16().count() * 2;
                    visit(val, bytes, nodes, depth + 1)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    let mut bytes = 0;
    let mut nodes = 0;
    visit(value, &mut bytes, &mut nodes, 0)
}

#[derive(Clone, Debug)]
struct RuntimeBodyOverlay {
    body_type: String,
    mass: f64,
    material: JsonValue,
    use_gravity: bool,
    collision_enabled: bool,
}

pub struct TickArena<'a> {
    pub snapshot: &'a ScriptSnapshot,
    component_map: HashMap<String, usize>,
    handles: Vec<HandleValue>,
    writable: HashSet<usize>,
    state_handles: HashMap<String, usize>,
    self_cache: HashMap<String, usize>,
    body_overlays: HashMap<String, RuntimeBodyOverlay>,
    decoration_overlays: HashMap<String, BTreeMap<String, JsonValue>>,
    world_voxel_overlays: HashMap<String, JsonValue>,
    world_micro_overlays: HashMap<String, JsonValue>,
    current_selection: JsonValue,
    pub commands: Vec<ScriptCommand>,
    next_command_id: u64,
    pub stopped: bool,
    pub bridge_bytes: usize,
    world_reads: usize,
    raycasts: usize,
    world_read: WorldReadFn<'a>,
    world_raycast: WorldRaycastFn<'a>,
}

impl<'a> TickArena<'a> {
    pub fn new(
        snapshot: &'a ScriptSnapshot,
        world_read: WorldReadFn<'a>,
        world_raycast: WorldRaycastFn<'a>,
    ) -> Result<Self, HostError> {
        let mut component_map = HashMap::new();
        for (i, comp) in snapshot.components.iter().enumerate() {
            component_map.insert(comp.id.clone(), i);
        }
        let mut arena = Self {
            snapshot,
            component_map,
            handles: vec![HandleValue::Null],
            writable: HashSet::new(),
            state_handles: HashMap::new(),
            self_cache: HashMap::new(),
            body_overlays: HashMap::new(),
            decoration_overlays: HashMap::new(),
            world_voxel_overlays: HashMap::new(),
            world_micro_overlays: HashMap::new(),
            current_selection: if snapshot.selection.is_null() {
                serde_json::json!({ "kind": "none", "count": 0 })
            } else {
                snapshot.selection.clone()
            },
            commands: Vec::new(),
            next_command_id: snapshot.command_sequence + 1,
            stopped: false,
            bridge_bytes: 0,
            world_reads: 0,
            raycasts: 0,
            world_read,
            world_raycast,
        };
        for comp in &snapshot.components {
            let state_json = snapshot
                .states
                .get(&comp.id)
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| JsonValue::Object(Map::new()));
            validate_json_budget(&state_json)?;
            let h = arena.alloc_json(&state_json, true)?;
            arena.state_handles.insert(comp.id.clone(), h);
            arena.body_overlays.insert(
                comp.id.clone(),
                RuntimeBodyOverlay {
                    body_type: if comp.body.body_type.is_empty() {
                        "dynamic".into()
                    } else {
                        comp.body.body_type.clone()
                    },
                    mass: comp.body.mass,
                    material: serde_json::json!({
                        "restitution": comp.body.restitution,
                        "friction": comp.body.friction,
                    }),
                    use_gravity: comp.body.use_gravity,
                    collision_enabled: comp.body.collision_enabled,
                },
            );
        }
        Ok(arena)
    }

    pub fn self_handle(&mut self, node_id: &str) -> Result<usize, HostError> {
        let id = if node_id.is_empty() {
            &self.snapshot.root_component_id
        } else {
            node_id
        };
        if let Some(&h) = self.self_cache.get(id) {
            return Ok(h);
        }
        if !self.component_map.contains_key(id) {
            return Ok(0);
        }
        let h = self.put_handle(
            HandleValue::Api {
                kind: ApiKind::Component,
                node_id: id.to_owned(),
            },
            false,
        )?;
        self.self_cache.insert(id.to_owned(), h);
        Ok(h)
    }

    pub fn context_handle(&mut self, node_id: &str) -> Result<usize, HostError> {
        self.put_handle(
            HandleValue::Api {
                kind: ApiKind::Context,
                node_id: node_id.to_owned(),
            },
            false,
        )
    }

    pub fn collect_states(&self) -> Result<BTreeMap<String, JsonValue>, HostError> {
        let mut out = BTreeMap::new();
        for (id, &h) in &self.state_handles {
            let v = self.to_json(h, 0, &mut 0, &mut 0)?;
            out.insert(id.clone(), v);
        }
        Ok(out)
    }

    fn charge_bridge(&mut self, extra: usize) -> Result<(), HostError> {
        self.bridge_bytes += extra;
        if self.bridge_bytes > SCRIPT_DATA_LIMIT_BYTES {
            return Err(HostError::Budget(
                "Entity bridge allocation exceeds 1 MiB".into(),
            ));
        }
        Ok(())
    }

    fn put_handle(&mut self, val: HandleValue, is_writable: bool) -> Result<usize, HostError> {
        if matches!(val, HandleValue::Null) {
            return Ok(0);
        }
        let cost = match &val {
            HandleValue::String(s) => s.encode_utf16().count() * 2 + 32,
            _ => 32,
        };
        self.charge_bridge(cost)?;
        if self.handles.len() >= MAX_HANDLES {
            return Err(HostError::Budget("Entity handle limit exceeded".into()));
        }
        let idx = self.handles.len();
        self.handles.push(val);
        if is_writable {
            self.writable.insert(idx);
        }
        Ok(idx)
    }

    pub fn alloc_json(&mut self, v: &JsonValue, is_writable: bool) -> Result<usize, HostError> {
        match v {
            JsonValue::Null => Ok(0),
            JsonValue::Bool(b) => self.put_handle(HandleValue::Bool(*b), false),
            JsonValue::Number(n) => {
                let f = n.as_f64().filter(|f| f.is_finite()).unwrap_or(0.0);
                self.put_handle(HandleValue::Number(f), false)
            }
            JsonValue::String(s) => self.put_handle(HandleValue::String(s.clone()), false),
            JsonValue::Array(items) => {
                let mut children = Vec::with_capacity(items.len());
                for item in items {
                    children.push(self.alloc_json(item, is_writable)?);
                }
                self.put_handle(HandleValue::Array(children), is_writable)
            }
            JsonValue::Object(map) => {
                let mut fields = BTreeMap::new();
                for (k, val) in map {
                    fields.insert(k.clone(), self.alloc_json(val, is_writable)?);
                }
                self.put_handle(HandleValue::Object(fields), is_writable)
            }
        }
    }

    fn clone_handle(
        &mut self,
        src: usize,
        is_writable: bool,
        depth: usize,
        nodes: &mut usize,
    ) -> Result<usize, HostError> {
        *nodes += 1;
        if *nodes > MAX_HANDLES || depth > MAX_DEPTH {
            return Err(HostError::Budget(
                "Entity data exceeds structural limits".into(),
            ));
        }
        let slot = self
            .handles
            .get(src)
            .cloned()
            .ok_or_else(|| HostError::Runtime("Invalid entity handle".into()))?;
        match slot {
            HandleValue::Null => Ok(0),
            HandleValue::Bool(b) => self.put_handle(HandleValue::Bool(b), false),
            HandleValue::Number(n) => self.put_handle(
                HandleValue::Number(if n.is_finite() { n } else { 0.0 }),
                false,
            ),
            HandleValue::String(s) => self.put_handle(HandleValue::String(s), false),
            HandleValue::Array(items) => {
                let mut out = Vec::with_capacity(items.len());
                for item in items {
                    out.push(self.clone_handle(item, is_writable, depth + 1, nodes)?);
                }
                self.put_handle(HandleValue::Array(out), is_writable)
            }
            HandleValue::Object(map) => {
                let mut out = BTreeMap::new();
                for (k, v) in map {
                    if BLOCKED_KEYS.contains(&k.as_str()) {
                        return Err(HostError::Runtime("Reserved entity data key".into()));
                    }
                    out.insert(k, self.clone_handle(v, is_writable, depth + 1, nodes)?);
                }
                self.put_handle(HandleValue::Object(out), is_writable)
            }
            HandleValue::Api { .. } => Err(HostError::Runtime(
                "Only JSON data may cross the WASM boundary".into(),
            )),
        }
    }

    pub fn to_json(
        &self,
        h: usize,
        depth: usize,
        nodes: &mut usize,
        bytes: &mut usize,
    ) -> Result<JsonValue, HostError> {
        *nodes += 1;
        if *nodes > MAX_HANDLES || depth > MAX_DEPTH {
            return Err(HostError::Budget(
                "Entity data exceeds structural limits".into(),
            ));
        }
        let slot = self
            .handles
            .get(h)
            .ok_or_else(|| HostError::Runtime("Invalid entity handle".into()))?;
        *bytes += match slot {
            HandleValue::String(s) => s.encode_utf16().count() * 2,
            _ => 8,
        };
        if *bytes > SCRIPT_DATA_LIMIT_BYTES {
            return Err(HostError::Budget("Entity data exceeds 1 MiB".into()));
        }
        match slot {
            HandleValue::Null => Ok(JsonValue::Null),
            HandleValue::Bool(b) => Ok(JsonValue::Bool(*b)),
            HandleValue::Number(n) => Ok(if n.is_finite() {
                serde_json::json!(*n)
            } else {
                JsonValue::Null
            }),
            HandleValue::String(s) => Ok(JsonValue::String(s.clone())),
            HandleValue::Array(items) => {
                let mut out = Vec::with_capacity(items.len());
                for (i, &child) in items.iter().enumerate() {
                    *bytes += i.to_string().len() * 2;
                    out.push(self.to_json(child, depth + 1, nodes, bytes)?);
                }
                Ok(JsonValue::Array(out))
            }
            HandleValue::Object(map) => {
                let mut out = Map::new();
                for (k, &child) in map {
                    if BLOCKED_KEYS.contains(&k.as_str()) {
                        return Err(HostError::Runtime("Reserved entity data key".into()));
                    }
                    *bytes += k.encode_utf16().count() * 2;
                    out.insert(k.clone(), self.to_json(child, depth + 1, nodes, bytes)?);
                }
                Ok(JsonValue::Object(out))
            }
            HandleValue::Api { .. } => Err(HostError::Runtime(
                "Only JSON data may cross the WASM boundary".into(),
            )),
        }
    }

    pub fn host_make(&mut self, kind: i32, n: f64, s: String) -> Result<usize, HostError> {
        match kind {
            0 => self.put_handle(HandleValue::Object(BTreeMap::new()), true),
            1 => self.put_handle(HandleValue::Array(Vec::new()), true),
            2 => self.put_handle(HandleValue::Number(n), false),
            3 => self.put_handle(HandleValue::String(s), false),
            4 => self.put_handle(HandleValue::Bool(n != 0.0), false),
            _ => Ok(0),
        }
    }

    pub fn host_number(&self, h: usize) -> Result<f64, HostError> {
        match self.handles.get(h) {
            Some(HandleValue::Number(n)) if n.is_finite() => Ok(*n),
            Some(_) => Ok(0.0),
            None => Err(HostError::Runtime("Invalid entity handle".into())),
        }
    }

    pub fn host_boolean(&self, h: usize) -> Result<i32, HostError> {
        match self.handles.get(h) {
            Some(HandleValue::Bool(true)) => Ok(1),
            Some(_) => Ok(0),
            None => Err(HostError::Runtime("Invalid entity handle".into())),
        }
    }

    pub fn host_string(&self, h: usize) -> Result<Option<&str>, HostError> {
        match self.handles.get(h) {
            Some(HandleValue::String(s)) => Ok(Some(s.as_str())),
            Some(_) => Ok(None),
            None => Err(HostError::Runtime("Invalid entity handle".into())),
        }
    }

    pub fn host_set(&mut self, target_h: usize, key: &str, src_h: usize) -> Result<(), HostError> {
        if BLOCKED_KEYS.contains(&key) {
            return Err(HostError::Runtime("Reserved entity property".into()));
        }
        if !self.writable.contains(&target_h) {
            return Err(HostError::Runtime("Entity snapshot is read-only".into()));
        }
        let cloned = self.clone_handle(src_h, true, 0, &mut 0)?;
        match self.handles.get_mut(target_h) {
            Some(HandleValue::Array(arr)) => {
                let idx = parse_array_index(key)
                    .filter(|&i| i <= 16_383 && i <= arr.len())
                    .ok_or_else(|| HostError::Runtime("Invalid array index".into()))?;
                if idx == arr.len() {
                    arr.push(cloned);
                } else {
                    arr[idx] = cloned;
                }
            }
            Some(HandleValue::Object(obj)) => {
                obj.insert(key.to_owned(), cloned);
            }
            _ => return Err(HostError::Runtime("Entity snapshot is read-only".into())),
        }
        // Validate updated target size
        let mut nodes = 0;
        let mut bytes = 0;
        let _ = self.to_json(target_h, 0, &mut nodes, &mut bytes)?;
        Ok(())
    }

    pub fn host_get(&mut self, target_h: usize, key: &str) -> Result<usize, HostError> {
        if BLOCKED_KEYS.contains(&key) {
            return Err(HostError::Runtime("Reserved entity property".into()));
        }
        let slot = self
            .handles
            .get(target_h)
            .cloned()
            .ok_or_else(|| HostError::Runtime("Invalid entity handle".into()))?;
        match slot {
            HandleValue::Array(arr) => {
                if key == "length" {
                    return self.put_handle(HandleValue::Number(arr.len() as f64), false);
                }
                if let Some(i) = parse_array_index(key)
                    && let Some(&child) = arr.get(i)
                {
                    return Ok(child);
                }
                Ok(0)
            }
            HandleValue::Object(map) => Ok(map.get(key).copied().unwrap_or(0)),
            HandleValue::String(s) => {
                if key == "length" {
                    self.put_handle(HandleValue::Number(s.encode_utf16().count() as f64), false)
                } else {
                    Ok(0)
                }
            }
            HandleValue::Api { kind, node_id } => self.api_get(kind, &node_id, key),
            _ => Ok(0),
        }
    }

    fn api_get(&mut self, kind: ApiKind, node_id: &str, key: &str) -> Result<usize, HostError> {
        match kind {
            ApiKind::Component => match key {
                "apiVersion" => self.alloc_json(&serde_json::json!(3), false),
                "id" => self.put_handle(HandleValue::String(node_id.to_owned()), false),
                "parentId" => {
                    let pid = self
                        .component_map
                        .get(node_id)
                        .and_then(|&idx| self.snapshot.components[idx].parent_id.clone());
                    match pid {
                        Some(p) => self.put_handle(HandleValue::String(p), false),
                        None => Ok(0),
                    }
                }
                "state" => Ok(self.state_handles.get(node_id).copied().unwrap_or(0)),
                "body" => self.put_handle(
                    HandleValue::Api {
                        kind: ApiKind::Body,
                        node_id: node_id.to_owned(),
                    },
                    false,
                ),
                "constraints" => self.put_handle(
                    HandleValue::Api {
                        kind: ApiKind::Constraints,
                        node_id: node_id.to_owned(),
                    },
                    false,
                ),
                "decorations" => self.put_handle(
                    HandleValue::Api {
                        kind: ApiKind::Decorations,
                        node_id: node_id.to_owned(),
                    },
                    false,
                ),
                "voxels" => self.put_handle(
                    HandleValue::Api {
                        kind: ApiKind::ComponentVoxels { micro: false },
                        node_id: node_id.to_owned(),
                    },
                    false,
                ),
                "microVoxels" => self.put_handle(
                    HandleValue::Api {
                        kind: ApiKind::ComponentVoxels { micro: true },
                        node_id: node_id.to_owned(),
                    },
                    false,
                ),
                _ => Ok(0),
            },
            ApiKind::World => match key {
                "apiVersion" => self.alloc_json(&serde_json::json!(3), false),
                "voxels" => self.put_handle(
                    HandleValue::Api {
                        kind: ApiKind::WorldVoxels { micro: false },
                        node_id: node_id.to_owned(),
                    },
                    false,
                ),
                "microVoxels" => self.put_handle(
                    HandleValue::Api {
                        kind: ApiKind::WorldVoxels { micro: true },
                        node_id: node_id.to_owned(),
                    },
                    false,
                ),
                "entities" => self.put_handle(
                    HandleValue::Api {
                        kind: ApiKind::WorldEntities,
                        node_id: node_id.to_owned(),
                    },
                    false,
                ),
                _ => Ok(0),
            },
            ApiKind::Messages => match key {
                "received" => {
                    if node_id == self.snapshot.root_component_id {
                        self.alloc_json(&JsonValue::Array(self.snapshot.messages.clone()), false)
                    } else {
                        self.alloc_json(&JsonValue::Array(Vec::new()), false)
                    }
                }
                _ => Ok(0),
            },
            ApiKind::Context => match key {
                "apiVersion" => self.alloc_json(&serde_json::json!(3), false),
                "entityId" => {
                    self.put_handle(HandleValue::String(self.snapshot.entity_id.clone()), false)
                }
                "time" => self.put_handle(HandleValue::Number(self.snapshot.time), false),
                "deltaTime" => {
                    self.put_handle(HandleValue::Number(self.snapshot.delta_time), false)
                }
                "tick" => self.put_handle(HandleValue::Number(self.snapshot.tick as f64), false),
                "groundDistance" => {
                    self.put_handle(HandleValue::Number(self.snapshot.ground_distance), false)
                }
                "isOnGround" => {
                    self.put_handle(HandleValue::Bool(self.snapshot.is_on_ground), false)
                }
                "mass" => self.put_handle(HandleValue::Number(self.snapshot.mass), false),
                "bodyType" => {
                    self.put_handle(HandleValue::String(self.snapshot.body_type.clone()), false)
                }
                "position" => self.alloc_json(&serde_json::json!(self.snapshot.position), false),
                "velocity" => self.alloc_json(&serde_json::json!(self.snapshot.velocity), false),
                "rotation" => self.alloc_json(&serde_json::json!(self.snapshot.rotation), false),
                "angularVelocity" => {
                    self.alloc_json(&serde_json::json!(self.snapshot.angular_velocity), false)
                }
                "gravity" => self.alloc_json(&serde_json::json!(self.snapshot.gravity), false),
                "limits" => self.alloc_json(
                    &serde_json::json!({
                        "maxForce": self.snapshot.max_force,
                        "maxTorque": self.snapshot.max_torque,
                    }),
                    false,
                ),
                "players" => self.alloc_json(&self.snapshot.players, false),
                "driver" => self.alloc_json(&self.snapshot.driver, false),
                "contacts" => self.alloc_json(&self.snapshot.contacts, false),
                "clickedBlock" => self.alloc_json(&self.snapshot.clicked_block, false),
                "root" => self.self_handle(&self.snapshot.root_component_id),
                "input" => self.put_handle(
                    HandleValue::Api {
                        kind: ApiKind::Input,
                        node_id: node_id.to_owned(),
                    },
                    false,
                ),
                "world" => self.put_handle(
                    HandleValue::Api {
                        kind: ApiKind::World,
                        node_id: node_id.to_owned(),
                    },
                    false,
                ),
                "messages" => self.put_handle(
                    HandleValue::Api {
                        kind: ApiKind::Messages,
                        node_id: node_id.to_owned(),
                    },
                    false,
                ),
                "commands" => self.put_handle(
                    HandleValue::Api {
                        kind: ApiKind::CommandResults,
                        node_id: node_id.to_owned(),
                    },
                    false,
                ),
                "blocks" => self.put_handle(
                    HandleValue::Api {
                        kind: ApiKind::Blocks,
                        node_id: node_id.to_owned(),
                    },
                    false,
                ),
                "selection" => self.put_handle(
                    HandleValue::Api {
                        kind: ApiKind::Selection,
                        node_id: node_id.to_owned(),
                    },
                    false,
                ),
                _ => Ok(0),
            },
            _ => Ok(0),
        }
    }

    pub fn host_call(
        &mut self,
        target_h: usize,
        name: &str,
        args_h: usize,
    ) -> Result<usize, HostError> {
        let (kind, node_id) = match self.handles.get(target_h) {
            Some(HandleValue::Api { kind, node_id }) => (*kind, node_id.clone()),
            _ => return Err(HostError::Runtime("Unknown entity API call".into())),
        };
        let args = match self.to_json(args_h, 0, &mut 0, &mut 0)? {
            JsonValue::Array(a) if a.len() <= 16 => a,
            _ => return Err(HostError::Runtime("Unknown entity API call".into())),
        };
        self.dispatch_api(kind, &node_id, name, args)
    }

    fn emit(
        &mut self,
        scope: &str,
        node_id: Option<&str>,
        path: &str,
        args: Vec<JsonValue>,
    ) -> Option<String> {
        if self.commands.len() >= MAX_COMMANDS {
            return None;
        }
        let command_id = format!("cmd-{}", self.next_command_id);
        self.next_command_id += 1;
        self.commands.push(ScriptCommand {
            command_id: command_id.clone(),
            scope: scope.to_owned(),
            node_id: node_id.map(str::to_owned),
            path: path.to_owned(),
            args,
        });
        Some(command_id)
    }

    fn queued_edit(
        &mut self,
        field: &str,
        cmd: Option<String>,
        amount: JsonValue,
    ) -> Result<usize, HostError> {
        let mut map = Map::new();
        map.insert("ok".into(), JsonValue::Bool(cmd.is_some()));
        map.insert(
            field.into(),
            if cmd.is_some() {
                amount
            } else {
                serde_json::json!(0)
            },
        );
        map.insert(
            "reason".into(),
            JsonValue::String(
                if cmd.is_some() {
                    "queued"
                } else {
                    "command_limit"
                }
                .into(),
            ),
        );
        map.insert(
            "commandId".into(),
            cmd.map(JsonValue::String).unwrap_or(JsonValue::Null),
        );
        self.alloc_json(&JsonValue::Object(map), false)
    }

    fn queued_result(
        &mut self,
        cmd: Option<String>,
        ok_fields: &[(&str, JsonValue)],
        err_fields: &[(&str, JsonValue)],
    ) -> Result<usize, HostError> {
        let mut map = Map::new();
        map.insert("ok".into(), JsonValue::Bool(cmd.is_some()));
        for (k, v) in if cmd.is_some() { ok_fields } else { err_fields } {
            map.insert((*k).into(), v.clone());
        }
        map.insert(
            "reason".into(),
            JsonValue::String(
                if cmd.is_some() {
                    "queued"
                } else {
                    "command_limit"
                }
                .into(),
            ),
        );
        map.insert(
            "commandId".into(),
            cmd.map(JsonValue::String).unwrap_or(JsonValue::Null),
        );
        self.alloc_json(&JsonValue::Object(map), false)
    }

    fn dispatch_api(
        &mut self,
        kind: ApiKind,
        node_id: &str,
        name: &str,
        args: Vec<JsonValue>,
    ) -> Result<usize, HostError> {
        match kind {
            ApiKind::Component => self.call_component(node_id, name, args),
            ApiKind::Body => self.call_body(node_id, name, args),
            ApiKind::Constraints => self.call_constraints(node_id, name, args),
            ApiKind::Decorations => self.call_decorations(node_id, name, args),
            ApiKind::ComponentVoxels { micro } => {
                self.call_component_voxels(node_id, micro, name, args)
            }
            ApiKind::World => self.call_world(name, args),
            ApiKind::WorldVoxels { micro } => self.call_world_voxels(micro, name, args),
            ApiKind::WorldEntities => self.call_world_entities(name, args),
            ApiKind::Input => self.call_input(name, args),
            ApiKind::Messages => self.call_messages(node_id, name, args),
            ApiKind::Selection => self.call_selection(name, args),
            ApiKind::CommandResults => self.call_command_results(name, args),
            ApiKind::Blocks => self.call_blocks(name, args),
            ApiKind::Context => match name {
                "log" => {
                    let msg = arg_string(args.first())
                        .chars()
                        .take(1000)
                        .collect::<String>();
                    self.emit("log", Some(node_id), "log", vec![JsonValue::String(msg)]);
                    Ok(0)
                }
                _ => Err(HostError::Runtime("Unknown entity API call".into())),
            },
        }
    }

    fn comp(&self, node_id: &str) -> Option<&ScriptComponentSnapshot> {
        self.component_map
            .get(node_id)
            .map(|&idx| &self.snapshot.components[idx])
    }

    fn call_component(
        &mut self,
        node_id: &str,
        name: &str,
        args: Vec<JsonValue>,
    ) -> Result<usize, HostError> {
        let Some(comp) = self.comp(node_id).cloned() else {
            return Err(HostError::Runtime("Unknown entity component".into()));
        };
        match name {
            "applyThrust" | "applyLocalThrust" | "applyForce" | "applyLocalForce"
            | "applyTorque" | "setLocalPosition" | "setLocalRotation" | "setLocalEuler"
            | "setPivot" | "setSeats" => {
                self.emit("component", Some(node_id), name, args);
                Ok(0)
            }
            "setLocalSpin" => {
                self.emit("component", Some(node_id), "setLocalSpin", args);
                Ok(0)
            }
            "setSpinXAxisRPM" => {
                let rpm = args.first().cloned().unwrap_or(serde_json::json!(0));
                self.emit(
                    "component",
                    Some(node_id),
                    "setLocalSpin",
                    vec![serde_json::json!([1, 0, 0]), rpm],
                );
                Ok(0)
            }
            "setSpinYAxisRPM" => {
                let rpm = args.first().cloned().unwrap_or(serde_json::json!(0));
                self.emit(
                    "component",
                    Some(node_id),
                    "setLocalSpin",
                    vec![serde_json::json!([0, 1, 0]), rpm],
                );
                Ok(0)
            }
            "setSpinZAxisRPM" => {
                let rpm = args.first().cloned().unwrap_or(serde_json::json!(0));
                self.emit(
                    "component",
                    Some(node_id),
                    "setLocalSpin",
                    vec![serde_json::json!([0, 0, 1]), rpm],
                );
                Ok(0)
            }
            "applyForceAt" => {
                self.emit("component", Some(node_id), "applyForceAt", args);
                Ok(0)
            }
            "getWorldPosition" => self.alloc_json(&serde_json::json!(comp.world_position), false),
            "getWorldRotation" => self.alloc_json(&serde_json::json!(comp.world_rotation), false),
            "getPivot" => self.alloc_json(&serde_json::json!(comp.pivot), false),
            "getLocalPosition" => self.alloc_json(&serde_json::json!(comp.local_position), false),
            "getLocalRotation" => self.alloc_json(&serde_json::json!(comp.local_rotation), false),
            "localToWorldDirection" => {
                let v = json_vec3(args.first());
                let q = glam::DQuat::from_xyzw(
                    comp.world_rotation[0],
                    comp.world_rotation[1],
                    comp.world_rotation[2],
                    comp.world_rotation[3],
                );
                let out = (q * glam::DVec3::from_array(v)).to_array();
                self.alloc_json(&serde_json::json!(out), false)
            }
            "getBounds" => self.alloc_json(&comp.bounds, false),
            "getSeats" => self.alloc_json(&comp.seats, false),
            "child" => {
                let target = arg_string(args.first());
                if comp.children.iter().any(|c| c == &target) {
                    self.self_handle(&target)
                } else {
                    Ok(0)
                }
            }
            "children" => {
                let mut handles = Vec::new();
                for child_id in &comp.children {
                    let h = self.self_handle(child_id)?;
                    if h != 0 {
                        handles.push(h);
                    }
                }
                self.put_handle(HandleValue::Array(handles), false)
            }
            "stop" => {
                if comp.parent_id.is_none() {
                    self.emit("control", Some(node_id), "stop", Vec::new());
                    self.stopped = true;
                    return Err(HostError::Stop);
                }
                Ok(0)
            }
            _ => Err(HostError::Runtime("Unknown entity API call".into())),
        }
    }

    fn call_body(
        &mut self,
        node_id: &str,
        name: &str,
        args: Vec<JsonValue>,
    ) -> Result<usize, HostError> {
        let Some(comp) = self.comp(node_id).cloned() else {
            return Err(HostError::Runtime("Unknown body component".into()));
        };
        let mut overlay =
            self.body_overlays
                .get(node_id)
                .cloned()
                .unwrap_or_else(|| RuntimeBodyOverlay {
                    body_type: "dynamic".into(),
                    mass: comp.body.mass,
                    material: serde_json::json!({
                        "restitution": comp.body.restitution,
                        "friction": comp.body.friction,
                    }),
                    use_gravity: comp.body.use_gravity,
                    collision_enabled: comp.body.collision_enabled,
                });
        match name {
            "getType" => self.put_handle(HandleValue::String(overlay.body_type), false),
            "setType" => {
                let t = args.first().and_then(|v| v.as_str()).unwrap_or("");
                if t != "dynamic" && t != "kinematic" {
                    return self.alloc_json(
                        &serde_json::json!({ "ok": false, "type": overlay.body_type, "reason": "invalid_body_type" }),
                        false,
                    );
                }
                let cmd = self.emit(
                    "component",
                    Some(node_id),
                    "body.setType",
                    vec![JsonValue::String(t.into())],
                );
                if cmd.is_some() {
                    overlay.body_type = t.to_owned();
                    self.body_overlays
                        .insert(node_id.to_owned(), overlay.clone());
                }
                self.queued_result(
                    cmd,
                    &[("type", JsonValue::String(t.into()))],
                    &[("type", JsonValue::String(overlay.body_type))],
                )
            }
            "getMass" => self.put_handle(HandleValue::Number(overlay.mass), false),
            "setMass" => {
                let req = args.first().and_then(|v| v.as_f64()).unwrap_or(f64::NAN);
                if !req.is_finite() || req <= 0.0 {
                    return self.alloc_json(
                        &serde_json::json!({ "ok": false, "mass": overlay.mass, "reason": "invalid_mass" }),
                        false,
                    );
                }
                let safe = req.max(0.1);
                let cmd = self.emit(
                    "component",
                    Some(node_id),
                    "body.setMass",
                    vec![serde_json::json!(safe)],
                );
                if cmd.is_some() {
                    overlay.mass = safe;
                    self.body_overlays
                        .insert(node_id.to_owned(), overlay.clone());
                }
                self.queued_result(
                    cmd,
                    &[("mass", serde_json::json!(safe))],
                    &[("mass", serde_json::json!(overlay.mass))],
                )
            }
            "getMaterial" => self.alloc_json(&overlay.material, false),
            "setMaterial" => {
                let mat = args.first().cloned().unwrap_or(JsonValue::Null);
                let cmd = self.emit(
                    "component",
                    Some(node_id),
                    "body.setMaterial",
                    vec![mat.clone()],
                );
                if cmd.is_some() {
                    overlay.material = mat.clone();
                    self.body_overlays
                        .insert(node_id.to_owned(), overlay.clone());
                }
                self.queued_result(cmd, &[("material", mat)], &[("material", overlay.material)])
            }
            "getGravityEnabled" => self.put_handle(HandleValue::Bool(overlay.use_gravity), false),
            "setGravityEnabled" => {
                let Some(enabled) = args.first().and_then(|v| v.as_bool()) else {
                    return self.alloc_json(
                        &serde_json::json!({ "ok": false, "enabled": overlay.use_gravity, "reason": "invalid_enabled" }),
                        false,
                    );
                };
                let cmd = self.emit(
                    "component",
                    Some(node_id),
                    "body.setGravityEnabled",
                    vec![JsonValue::Bool(enabled)],
                );
                if cmd.is_some() {
                    overlay.use_gravity = enabled;
                    self.body_overlays
                        .insert(node_id.to_owned(), overlay.clone());
                }
                self.queued_result(
                    cmd,
                    &[("enabled", JsonValue::Bool(enabled))],
                    &[("enabled", JsonValue::Bool(overlay.use_gravity))],
                )
            }
            "getCollisionEnabled" => {
                self.put_handle(HandleValue::Bool(overlay.collision_enabled), false)
            }
            "setCollisionEnabled" => {
                let Some(enabled) = args.first().and_then(|v| v.as_bool()) else {
                    return self.alloc_json(
                        &serde_json::json!({ "ok": false, "enabled": overlay.collision_enabled, "reason": "invalid_enabled" }),
                        false,
                    );
                };
                let cmd = self.emit(
                    "component",
                    Some(node_id),
                    "body.setCollisionEnabled",
                    vec![JsonValue::Bool(enabled)],
                );
                if cmd.is_some() {
                    overlay.collision_enabled = enabled;
                    self.body_overlays
                        .insert(node_id.to_owned(), overlay.clone());
                }
                self.queued_result(
                    cmd,
                    &[("enabled", JsonValue::Bool(enabled))],
                    &[("enabled", JsonValue::Bool(overlay.collision_enabled))],
                )
            }
            "getVelocity" => self.alloc_json(&serde_json::json!(comp.body.velocity), false),
            "getAngularVelocity" => {
                self.alloc_json(&serde_json::json!(comp.body.angular_velocity), false)
            }
            "applyForce" | "applyLocalForce" | "applyTorque" => {
                let Some(safe) = bounded_body_vec3(args.first()) else {
                    return self.put_handle(HandleValue::Bool(false), false);
                };
                let accepted = overlay.body_type == "dynamic"
                    && self
                        .emit(
                            "component",
                            Some(node_id),
                            &format!("body.{name}"),
                            vec![serde_json::json!(safe)],
                        )
                        .is_some();
                self.put_handle(HandleValue::Bool(accepted), false)
            }
            _ => Err(HostError::Runtime("Unknown entity API call".into())),
        }
    }

    fn call_constraints(
        &mut self,
        node_id: &str,
        name: &str,
        args: Vec<JsonValue>,
    ) -> Result<usize, HostError> {
        let Some(comp) = self.comp(node_id).cloned() else {
            return Err(HostError::Runtime("Unknown constraint component".into()));
        };
        match name {
            "all" => self.alloc_json(&comp.constraints, false),
            "create" => {
                let opts = args
                    .into_iter()
                    .next()
                    .unwrap_or_else(|| JsonValue::Object(Map::new()));
                let cmd = self.emit("component", Some(node_id), "constraints.create", vec![opts]);
                self.queued_result(cmd, &[("id", JsonValue::Null)], &[("id", JsonValue::Null)])
            }
            "remove" => {
                let id = args.into_iter().next().unwrap_or(JsonValue::Null);
                let ok = self
                    .emit("component", Some(node_id), "constraints.remove", vec![id])
                    .is_some();
                self.put_handle(HandleValue::Bool(ok), false)
            }
            _ => Err(HostError::Runtime("Unknown entity API call".into())),
        }
    }

    fn decorations_for(&mut self, node_id: &str) -> &mut BTreeMap<String, JsonValue> {
        if !self.decoration_overlays.contains_key(node_id) {
            let mut map = BTreeMap::new();
            if let Some(comp) = self.comp(node_id) {
                for item in &comp.decorations {
                    if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                        map.insert(id.to_owned(), item.clone());
                    }
                }
            }
            self.decoration_overlays.insert(node_id.to_owned(), map);
        }
        self.decoration_overlays.get_mut(node_id).unwrap()
    }

    fn call_decorations(
        &mut self,
        node_id: &str,
        name: &str,
        args: Vec<JsonValue>,
    ) -> Result<usize, HostError> {
        match name {
            "all" => {
                let list: Vec<JsonValue> =
                    self.decorations_for(node_id).values().cloned().collect();
                self.alloc_json(&JsonValue::Array(list), false)
            }
            "get" => {
                let id = arg_string(args.first());
                let val = self
                    .decorations_for(node_id)
                    .get(&id)
                    .cloned()
                    .unwrap_or(JsonValue::Null);
                self.alloc_json(&val, false)
            }
            "upsert" => {
                let id = arg_string(args.first());
                let patch = args
                    .get(1)
                    .cloned()
                    .unwrap_or_else(|| JsonValue::Object(Map::new()));
                if id.is_empty() || id.len() > 64 || !patch.is_object() {
                    return self.alloc_json(
                        &serde_json::json!({ "ok": false, "reason": "invalid_decoration" }),
                        false,
                    );
                }
                let prev_exists = self.decorations_for(node_id).contains_key(&id);
                if !prev_exists {
                    let mut count = 0_usize;
                    for comp in &self.snapshot.components {
                        count += self
                            .decoration_overlays
                            .get(&comp.id)
                            .map_or(comp.decorations.len(), BTreeMap::len);
                    }
                    if count >= MAX_ENTITY_DECORATIONS {
                        return self.alloc_json(
                            &serde_json::json!({ "ok": false, "reason": "too_many_decorations" }),
                            false,
                        );
                    }
                }
                let cmd = self.emit(
                    "component",
                    Some(node_id),
                    "decorations.upsert",
                    vec![JsonValue::String(id.clone()), patch.clone()],
                );
                if cmd.is_some() {
                    let map = self.decorations_for(node_id);
                    let mut next = map
                        .get(&id)
                        .and_then(|v| v.as_object())
                        .cloned()
                        .unwrap_or_default();
                    next.insert("id".into(), JsonValue::String(id.clone()));
                    if let Some(patch_obj) = patch.as_object() {
                        for (k, v) in patch_obj {
                            if k != "id" {
                                next.insert(k.clone(), v.clone());
                            }
                        }
                    }
                    map.insert(id.clone(), JsonValue::Object(next));
                }
                self.queued_result(cmd, &[("id", JsonValue::String(id))], &[])
            }
            "remove" => {
                let id = arg_string(args.first());
                if !self.decorations_for(node_id).contains_key(&id) {
                    return self.alloc_json(
                        &serde_json::json!({ "ok": false, "reason": "decoration_not_found" }),
                        false,
                    );
                }
                let cmd = self.emit(
                    "component",
                    Some(node_id),
                    "decorations.remove",
                    vec![JsonValue::String(id.clone())],
                );
                if cmd.is_some() {
                    self.decorations_for(node_id).remove(&id);
                }
                self.queued_result(cmd, &[("id", JsonValue::String(id))], &[])
            }
            _ => Err(HostError::Runtime("Unknown entity API call".into())),
        }
    }

    fn call_component_voxels(
        &mut self,
        node_id: &str,
        micro: bool,
        name: &str,
        args: Vec<JsonValue>,
    ) -> Result<usize, HostError> {
        let prefix = if micro { "microVoxels." } else { "voxels." };
        match name {
            "get" => {
                let comp = self.comp(node_id);
                let val = if micro {
                    let k = micro_key(args.first(), args.get(1));
                    comp.and_then(|c| c.micro_voxels.get(&k)).cloned()
                } else {
                    let k = std_key(args.first());
                    comp.and_then(|c| c.voxels.get(&k)).cloned()
                }
                .unwrap_or_else(|| serde_json::json!({ "block": 0, "color": 0, "materialId": 0 }));
                self.alloc_json(&val, false)
            }
            "set" => {
                let cmd = self.emit("component", Some(node_id), &format!("{prefix}set"), args);
                self.queued_edit("placed", cmd, serde_json::json!(1))
            }
            "clear" => {
                let cmd = self.emit("component", Some(node_id), &format!("{prefix}clear"), args);
                self.queued_edit("removed", cmd, serde_json::json!(1))
            }
            "paint" => {
                let cmd = self.emit("component", Some(node_id), &format!("{prefix}paint"), args);
                self.queued_edit("painted", cmd, serde_json::json!(1))
            }
            "clearCell" if !micro => {
                let cmd = self.emit("component", Some(node_id), "voxels.clearCell", args);
                self.queued_edit("removed", cmd, serde_json::json!(1))
            }
            "subdivide" if !micro => {
                let cmd = self.emit("component", Some(node_id), "voxels.subdivide", args);
                self.queued_result(
                    cmd,
                    &[
                        ("subdivided", serde_json::json!(1)),
                        ("removed", serde_json::json!(0)),
                    ],
                    &[
                        ("subdivided", serde_json::json!(0)),
                        ("removed", serde_json::json!(0)),
                    ],
                )
            }
            _ => Err(HostError::Runtime("Unknown entity API call".into())),
        }
    }

    fn call_world(&mut self, name: &str, args: Vec<JsonValue>) -> Result<usize, HostError> {
        match name {
            "getInfo" => self.alloc_json(&self.snapshot.world_info, false),
            "entities" => {
                let origin = args
                    .first()
                    .and_then(|v| v.as_array())
                    .map(|a| json_vec3_slice(a))
                    .unwrap_or(self.snapshot.position);
                let radius = args
                    .get(1)
                    .and_then(|v| v.as_f64())
                    .unwrap_or(16.0)
                    .max(0.0);
                let mut entries: Vec<(f64, JsonValue)> = self
                    .snapshot
                    .world_entities
                    .iter()
                    .filter_map(|item| {
                        let pos = item
                            .get("position")
                            .and_then(|v| v.as_array())
                            .map(|a| json_vec3_slice(a))
                            .unwrap_or([0.0; 3]);
                        let dx = wrapped_delta(pos[0], origin[0], self.snapshot.world_size[0]);
                        let dy = pos[1] - origin[1];
                        let dz = wrapped_delta(pos[2], origin[2], self.snapshot.world_size[1]);
                        let d = (dx * dx + dy * dy + dz * dz).sqrt();
                        if d <= radius {
                            let mut obj = item.as_object().cloned().unwrap_or_default();
                            obj.insert("distance".into(), serde_json::json!(d));
                            Some((d, JsonValue::Object(obj)))
                        } else {
                            None
                        }
                    })
                    .collect();
                entries.sort_by(|a, b| a.0.total_cmp(&b.0));
                let list = JsonValue::Array(entries.into_iter().map(|(_, v)| v).collect());
                self.alloc_json(&list, false)
            }
            "raycast" => {
                self.raycasts += 1;
                if self.raycasts > MAX_RAYCASTS {
                    return Ok(0);
                }
                let origin = json_vec3(args.first());
                let dir = json_vec3(args.get(1));
                let opts = args.get(2).cloned().unwrap_or(serde_json::json!(24.0));
                let hit = (self.world_raycast)(&origin, &dir, &opts);
                self.alloc_json(&hit, false)
            }
            _ => Err(HostError::Runtime("Unknown entity API call".into())),
        }
    }

    fn read_world_voxel(&mut self, micro: bool, pos: &[f64], off: Option<&[f64]>) -> JsonValue {
        self.world_reads += 1;
        if self.world_reads > MAX_WORLD_READS {
            return serde_json::json!({ "block": 0, "color": 0, "materialId": 0 });
        }
        (self.world_read)(if micro { "micro" } else { "standard" }, pos, off)
    }

    fn call_world_voxels(
        &mut self,
        micro: bool,
        name: &str,
        args: Vec<JsonValue>,
    ) -> Result<usize, HostError> {
        let prefix = if micro { "microVoxels." } else { "voxels." };
        match name {
            "get" => {
                let v = if micro {
                    let key = micro_key(args.first(), args.get(1));
                    if let Some(hit) = self.world_micro_overlays.get(&key) {
                        hit.clone()
                    } else {
                        let p = json_vec3(args.first());
                        let o = json_vec3(args.get(1));
                        self.read_world_voxel(true, &p, Some(&o))
                    }
                } else {
                    let key = std_key(args.first());
                    if let Some(hit) = self.world_voxel_overlays.get(&key) {
                        hit.clone()
                    } else {
                        let p = json_vec3(args.first());
                        self.read_world_voxel(false, &p, None)
                    }
                };
                self.alloc_json(&v, false)
            }
            "set" => {
                let pos_arg = args.first().cloned();
                let off_arg = if micro { args.get(1).cloned() } else { None };
                let opt_arg = if micro {
                    args.get(2).cloned()
                } else {
                    args.get(1).cloned()
                };
                let cmd = self.emit("world", None, &format!("{prefix}set"), args);
                if cmd.is_some() {
                    let color = opt_arg
                        .as_ref()
                        .and_then(|o| o.get("color"))
                        .and_then(|v| v.as_f64())
                        .unwrap_or(0.0);
                    let mat = normalize_mat_id(opt_arg.as_ref().and_then(|o| o.get("materialId")));
                    let entry =
                        serde_json::json!({ "block": 1, "color": color, "materialId": mat });
                    if micro {
                        self.world_micro_overlays
                            .insert(micro_key(pos_arg.as_ref(), off_arg.as_ref()), entry);
                    } else {
                        self.world_voxel_overlays
                            .insert(std_key(pos_arg.as_ref()), entry);
                    }
                }
                self.queued_edit("placed", cmd, serde_json::json!(1))
            }
            "clear" => {
                let pos_arg = args.first().cloned();
                let off_arg = if micro { args.get(1).cloned() } else { None };
                let cmd = self.emit("world", None, &format!("{prefix}clear"), args);
                if cmd.is_some() {
                    let empty = serde_json::json!({ "block": 0, "color": 0, "materialId": 0 });
                    if micro {
                        self.world_micro_overlays
                            .insert(micro_key(pos_arg.as_ref(), off_arg.as_ref()), empty);
                    } else {
                        self.world_voxel_overlays
                            .insert(std_key(pos_arg.as_ref()), empty);
                    }
                }
                self.queued_edit("removed", cmd, serde_json::json!(1))
            }
            "paint" => {
                let pos_arg = args.first().cloned();
                let off_arg = if micro { args.get(1).cloned() } else { None };
                let opt_arg = if micro {
                    args.get(2).cloned()
                } else {
                    args.get(1).cloned()
                };
                let cmd = self.emit("world", None, &format!("{prefix}paint"), args);
                if cmd.is_some() {
                    let color = opt_arg
                        .as_ref()
                        .and_then(|o| o.get("color"))
                        .and_then(|v| v.as_f64())
                        .unwrap_or(0.0);
                    let mat_opt = opt_arg.as_ref().and_then(|o| o.get("materialId"));
                    if micro {
                        let key = micro_key(pos_arg.as_ref(), off_arg.as_ref());
                        let cur =
                            self.world_micro_overlays
                                .get(&key)
                                .cloned()
                                .unwrap_or_else(|| {
                                    self.read_world_voxel(
                                        true,
                                        &json_vec3(pos_arg.as_ref()),
                                        Some(&json_vec3(off_arg.as_ref())),
                                    )
                                });
                        if cur.get("block").and_then(|v| v.as_i64()).unwrap_or(0) != 0 {
                            let mat = mat_opt
                                .map(|m| normalize_mat_id(Some(m)))
                                .unwrap_or_else(|| normalize_mat_id(cur.get("materialId")));
                            self.world_micro_overlays.insert(key, serde_json::json!({ "block": 1, "color": color, "materialId": mat }));
                        }
                    } else {
                        let key = std_key(pos_arg.as_ref());
                        let cur =
                            self.world_voxel_overlays
                                .get(&key)
                                .cloned()
                                .unwrap_or_else(|| {
                                    self.read_world_voxel(false, &json_vec3(pos_arg.as_ref()), None)
                                });
                        if cur.get("block").and_then(|v| v.as_i64()).unwrap_or(0) != 0 {
                            let mat = mat_opt
                                .map(|m| normalize_mat_id(Some(m)))
                                .unwrap_or_else(|| normalize_mat_id(cur.get("materialId")));
                            self.world_voxel_overlays.insert(key, serde_json::json!({ "block": 1, "color": color, "materialId": mat }));
                        }
                    }
                }
                self.queued_edit("painted", cmd, serde_json::json!(1))
            }
            "clearCell" if !micro => {
                let pos_arg = args.first().cloned();
                let cmd = self.emit("world", None, "voxels.clearCell", args);
                if cmd.is_some() {
                    self.world_voxel_overlays.insert(
                        std_key(pos_arg.as_ref()),
                        serde_json::json!({ "block": 0, "color": 0, "materialId": 0 }),
                    );
                }
                self.queued_edit("removed", cmd, serde_json::json!(1))
            }
            "subdivide" if !micro => {
                let cmd = self.emit("world", None, "voxels.subdivide", args);
                self.queued_result(
                    cmd,
                    &[
                        ("subdivided", serde_json::json!(1)),
                        ("removed", serde_json::json!(0)),
                    ],
                    &[
                        ("subdivided", serde_json::json!(0)),
                        ("removed", serde_json::json!(0)),
                    ],
                )
            }
            _ => Err(HostError::Runtime("Unknown entity API call".into())),
        }
    }

    fn call_world_entities(
        &mut self,
        name: &str,
        args: Vec<JsonValue>,
    ) -> Result<usize, HostError> {
        match name {
            "get" => {
                let id = arg_string(args.first());
                let hit = self
                    .snapshot
                    .world_entities
                    .iter()
                    .find(|item| {
                        item.get("id").and_then(|v| v.as_str()) == Some(id.as_str())
                            || item.get("runtimeId").and_then(|v| v.as_str()) == Some(id.as_str())
                    })
                    .cloned()
                    .unwrap_or(JsonValue::Null);
                self.alloc_json(&hit, false)
            }
            "list" | "inChunk" => {
                let cid = arg_string(args.first());
                let hits: Vec<JsonValue> = self
                    .snapshot
                    .world_entities
                    .iter()
                    .filter(|item| {
                        item.get("chunkId").and_then(|v| v.as_str()) == Some(cid.as_str())
                    })
                    .cloned()
                    .collect();
                self.alloc_json(&JsonValue::Array(hits), false)
            }
            _ => Err(HostError::Runtime("Unknown entity API call".into())),
        }
    }

    fn call_input(&mut self, name: &str, args: Vec<JsonValue>) -> Result<usize, HostError> {
        let code = arg_string(args.first());
        let list = match name {
            "down" => &self.snapshot.input_down,
            "pressed" => &self.snapshot.input_pressed,
            "released" => &self.snapshot.input_released,
            _ => return Err(HostError::Runtime("Unknown entity API call".into())),
        };
        let active = code_active(list, &code);
        self.put_handle(HandleValue::Bool(active), false)
    }

    fn call_messages(
        &mut self,
        node_id: &str,
        name: &str,
        args: Vec<JsonValue>,
    ) -> Result<usize, HostError> {
        if name != "send" {
            return Err(HostError::Runtime("Unknown entity API call".into()));
        }
        let reject = |arena: &mut Self, reason: &str| {
            arena.alloc_json(
                &serde_json::json!({ "ok": false, "queued": 0, "reason": reason, "commandId": null }),
                false,
            )
        };
        let Some(target) = args.first().and_then(|v| v.as_str()) else {
            return reject(self, "invalid_target_id");
        };
        if !is_valid_uuid(target) {
            return reject(self, "invalid_target_id");
        }
        let Some(msg_type) = args.get(1).and_then(|v| v.as_str()) else {
            return reject(self, "invalid_message_type");
        };
        if !is_valid_msg_type(msg_type) {
            return reject(self, "invalid_message_type");
        }
        let encoding = args.get(3).and_then(|v| v.as_str()).unwrap_or("utf8");
        if encoding != "utf8" && encoding != "protobuf" {
            return reject(self, "invalid_encoding");
        }
        if msg_type == "chat" && encoding != "utf8" {
            return reject(self, "chat_requires_utf8");
        }
        if encoding == "protobuf" && !has_proto_version_suffix(msg_type) {
            return reject(self, "protobuf_type_requires_version");
        }
        let normalized_payload = if encoding == "utf8" {
            let Some(s) = args.get(2).and_then(|v| v.as_str()) else {
                return reject(self, "invalid_payload");
            };
            if s.len() > 4096 {
                return reject(self, "payload_too_large");
            }
            JsonValue::String(s.to_owned())
        } else {
            let Some(arr) = args.get(2).and_then(|v| v.as_array()) else {
                return reject(self, "invalid_payload");
            };
            if arr.len() > 4096 || arr.iter().any(|b| b.as_u64().is_none_or(|n| n > 255)) {
                return reject(self, "invalid_payload");
            }
            JsonValue::Array(arr.clone())
        };
        let cmd = self.emit(
            "messages",
            Some(node_id),
            "send",
            vec![
                JsonValue::String(target.to_ascii_lowercase()),
                JsonValue::String(msg_type.to_owned()),
                normalized_payload,
                JsonValue::String(encoding.to_owned()),
            ],
        );
        self.queued_result(
            cmd,
            &[("queued", serde_json::json!(1))],
            &[("queued", serde_json::json!(0))],
        )
    }

    fn call_selection(&mut self, name: &str, args: Vec<JsonValue>) -> Result<usize, HostError> {
        match name {
            "get" => {
                let cur = self.current_selection.clone();
                self.alloc_json(&cur, false)
            }
            "clear" => {
                let count = self
                    .current_selection
                    .get("count")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let cmd = self.emit("selection", None, "clear", Vec::new());
                if cmd.is_some() {
                    self.current_selection = serde_json::json!({ "kind": "none", "count": 0 });
                }
                self.queued_edit("cleared", cmd, serde_json::json!(count))
            }
            "cornerA" | "cornerB" | "box" | "toggle" | "entityBox" => {
                let cmd = self.emit("selection", None, name, args);
                let count = self
                    .current_selection
                    .get("count")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                self.queued_edit("selected", cmd, serde_json::json!(count))
            }
            "cells" => {
                let count = args.first().and_then(|v| v.as_array()).map_or(0, Vec::len);
                let cmd = self.emit("selection", None, "cells", args);
                if cmd.is_some() {
                    self.current_selection =
                        serde_json::json!({ "kind": "world-cells", "count": count });
                }
                self.queued_edit("selected", cmd, serde_json::json!(count))
            }
            "entity" => {
                let eid = args.first().cloned().unwrap_or(JsonValue::Null);
                let nid = args.get(1).cloned().unwrap_or(JsonValue::Null);
                let cmd = self.emit("selection", None, "entity", vec![eid.clone(), nid.clone()]);
                if cmd.is_some() {
                    self.current_selection = serde_json::json!({ "kind": "entity-subtree", "entityId": eid, "nodeId": nid, "count": 1 });
                }
                self.queued_edit("selected", cmd, serde_json::json!(1))
            }
            "delete" => {
                let removed = self
                    .current_selection
                    .get("count")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let cmd = self.emit("selection", None, "delete", Vec::new());
                self.queued_result(
                    cmd,
                    &[
                        ("removed", serde_json::json!(removed)),
                        ("standard", serde_json::json!(0)),
                        ("micro", serde_json::json!(0)),
                        ("entities", serde_json::json!(0)),
                        ("components", serde_json::json!(0)),
                        ("entityId", JsonValue::Null),
                        ("nodeId", JsonValue::Null),
                    ],
                    &[
                        ("removed", serde_json::json!(0)),
                        ("standard", serde_json::json!(0)),
                        ("micro", serde_json::json!(0)),
                        ("entities", serde_json::json!(0)),
                        ("components", serde_json::json!(0)),
                        ("entityId", JsonValue::Null),
                        ("nodeId", JsonValue::Null),
                    ],
                )
            }
            "assemble" => {
                let cmd = self.emit("selection", None, "assemble", args);
                self.queued_result(
                    cmd,
                    &[
                        ("assembled", serde_json::json!(1)),
                        ("entityId", JsonValue::Null),
                        ("runtimeId", JsonValue::Null),
                    ],
                    &[
                        ("assembled", serde_json::json!(0)),
                        ("entityId", JsonValue::Null),
                        ("runtimeId", JsonValue::Null),
                    ],
                )
            }
            "createChild" => {
                let cmd = self.emit("selection", None, "createChild", args);
                self.queued_result(
                    cmd,
                    &[("childId", JsonValue::Null)],
                    &[("childId", JsonValue::Null)],
                )
            }
            _ => Err(HostError::Runtime("Unknown entity API call".into())),
        }
    }

    fn call_command_results(
        &mut self,
        name: &str,
        args: Vec<JsonValue>,
    ) -> Result<usize, HostError> {
        match name {
            "get" => {
                let id = arg_string(args.first());
                let found = self
                    .snapshot
                    .command_results
                    .iter()
                    .find(|r| r.get("commandId").and_then(|v| v.as_str()) == Some(id.as_str()))
                    .cloned()
                    .unwrap_or(JsonValue::Null);
                self.alloc_json(&found, false)
            }
            "all" => self.alloc_json(
                &JsonValue::Array(self.snapshot.command_results.clone()),
                false,
            ),
            _ => Err(HostError::Runtime("Unknown entity API call".into())),
        }
    }

    fn call_blocks(&mut self, name: &str, args: Vec<JsonValue>) -> Result<usize, HostError> {
        match name {
            "pressed" => {
                let req = args.first().and_then(|v| v.as_str());
                let ok = self.snapshot.blocks_changed
                    && (req.is_none()
                        || self
                            .snapshot
                            .blocks_event
                            .get("type")
                            .and_then(|v| v.as_str())
                            == req);
                self.put_handle(HandleValue::Bool(ok), false)
            }
            "event" => self.alloc_json(&self.snapshot.blocks_event, false),
            _ => Err(HostError::Runtime("Unknown entity API call".into())),
        }
    }
}

fn parse_array_index(key: &str) -> Option<usize> {
    if key == "0" {
        return Some(0);
    }
    let bytes = key.as_bytes();
    if bytes.is_empty()
        || bytes[0] < b'1'
        || bytes[0] > b'9'
        || !bytes.iter().all(u8::is_ascii_digit)
    {
        return None;
    }
    key.parse().ok()
}

fn arg_string(v: Option<&JsonValue>) -> String {
    match v {
        Some(JsonValue::String(s)) => s.clone(),
        Some(JsonValue::Number(n)) => n.to_string(),
        Some(JsonValue::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn json_vec3(v: Option<&JsonValue>) -> [f64; 3] {
    v.and_then(|x| x.as_array())
        .map(|a| json_vec3_slice(a))
        .unwrap_or([0.0; 3])
}

fn json_vec3_slice(a: &[JsonValue]) -> [f64; 3] {
    [
        a.first()
            .and_then(|v| v.as_f64())
            .filter(|x| x.is_finite())
            .unwrap_or(0.0),
        a.get(1)
            .and_then(|v| v.as_f64())
            .filter(|x| x.is_finite())
            .unwrap_or(0.0),
        a.get(2)
            .and_then(|v| v.as_f64())
            .filter(|x| x.is_finite())
            .unwrap_or(0.0),
    ]
}

fn bounded_body_vec3(v: Option<&JsonValue>) -> Option<[f64; 3]> {
    let a = v?.as_array()?;
    if a.len() < 3 {
        return None;
    }
    let vec = [a[0].as_f64()?, a[1].as_f64()?, a[2].as_f64()?];
    if vec
        .iter()
        .all(|c| c.is_finite() && c.abs() <= MAX_BODY_VECTOR_COMPONENT)
    {
        Some(vec)
    } else {
        None
    }
}

fn std_key(pos: Option<&JsonValue>) -> String {
    let v = json_vec3(pos);
    format!(
        "{},{},{}",
        v[0].floor() as i64,
        v[1].floor() as i64,
        v[2].floor() as i64
    )
}

fn micro_key(pos: Option<&JsonValue>, off: Option<&JsonValue>) -> String {
    let o = json_vec3(off);
    format!(
        "{}|{},{},{}",
        std_key(pos),
        o[0].round() as i64,
        o[1].round() as i64,
        o[2].round() as i64
    )
}

fn normalize_mat_id(v: Option<&JsonValue>) -> u32 {
    let n = v.and_then(|x| x.as_f64()).unwrap_or(0.0);
    if n.is_finite() {
        (n.floor().clamp(0.0, 212.0)) as u32
    } else {
        0
    }
}

fn wrapped_delta(a: f64, b: f64, period: f64) -> f64 {
    let direct = (a - b).abs();
    if period <= 0.0 {
        return direct;
    }
    let normalized = direct % period;
    normalized.min(period - normalized)
}

fn code_active(list: &[String], requested: &str) -> bool {
    let clean = requested.trim();
    if clean.is_empty() {
        return false;
    }
    match clean.to_ascii_lowercase().as_str() {
        "shift" => list.iter().any(|k| k == "ShiftLeft" || k == "ShiftRight"),
        "ctrl" | "control" => list
            .iter()
            .any(|k| k == "ControlLeft" || k == "ControlRight"),
        "alt" => list.iter().any(|k| k == "AltLeft" || k == "AltRight"),
        _ => list.iter().any(|k| k == clean),
    }
}

fn is_valid_uuid(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (i, &b) in bytes.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    matches!(bytes[14], b'1'..=b'8')
        && matches!(bytes[19].to_ascii_lowercase(), b'8' | b'9' | b'a' | b'b')
}

fn is_valid_msg_type(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > 16 || !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(*b, b'.' | b'_' | b'-'))
}

fn has_proto_version_suffix(s: &str) -> bool {
    let Some(pos) = s.rfind(".v") else {
        return false;
    };
    let rest = &s[pos + 2..];
    !rest.is_empty()
        && rest.as_bytes()[0].is_ascii_digit()
        && rest.as_bytes()[0] != b'0'
        && rest.bytes().all(|b| b.is_ascii_digit())
}
