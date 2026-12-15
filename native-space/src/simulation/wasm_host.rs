//! Pure-Rust `wasmi` WASM sandbox for AssemblyScript entity scripts.
//! Mirrors `AssemblyScriptRuntimeService.ts` fuel, memory, reset, and host-call budgets.

use crate::simulation::{
    asc_compiler::{CompiledScript, ENTITY_FUEL, shared_engine},
    script_host::{
        HostError, ScriptCommand, ScriptSnapshot, TickArena, WorldRaycastFn, WorldReadFn,
        validate_json_budget,
    },
};
use serde_json::Value as JsonValue;
use std::{collections::BTreeMap, ptr::NonNull, sync::Arc, time::Instant};
use wasmi::{Caller, Instance, Linker, Memory, MemoryType, Store};

const MEMORY_LIMIT_BYTES: usize = 4 * 1024 * 1024;
const MAX_HOST_OPS: usize = 16_384;
const SCRIPT_INIT_LIMIT_MS: f64 = 100.0;
const ENTITY_INIT_LIMIT_MS: f64 = 250.0;
const SCRIPT_EXEC_LIMIT_MS: f64 = 50.0;
const ENTITY_EXEC_LIMIT_MS: f64 = 250.0;
const ENTITY_TICK_LIMIT_MS: f64 = 500.0;

#[derive(Clone, Debug, Default)]
pub struct ScriptTickResult {
    pub ok: bool,
    pub fatal: bool,
    pub stopped: bool,
    pub error: Option<String>,
    pub commands: Vec<ScriptCommand>,
    pub states: BTreeMap<String, JsonValue>,
}

struct ActiveContext {
    arena: NonNull<TickArena<'static>>,
    memory: Memory,
    instance: Option<Instance>,
    seed: u32,
    host_ops: usize,
    tick_started: Instant,
    component_started: Instant,
    execution_started: Option<Instant>,
    init_ms_so_far: f64,
    exec_ms_so_far: f64,
    memory_used_so_far: usize,
    last_error: Option<HostError>,
}

#[derive(Default)]
struct VmState {
    active: Option<ActiveContext>,
}

impl VmState {
    fn ctx(&self) -> Option<&ActiveContext> {
        self.active.as_ref()
    }
    fn ctx_mut(&mut self) -> Option<&mut ActiveContext> {
        self.active.as_mut()
    }
}

struct ComponentSlot {
    code_sha256: [u8; 32],
    initial_pages: u32,
    initial_bytes: usize,
    store: Store<VmState>,
    memory: Memory,
    instance: Instance,
    initial_memory: Option<Vec<u8>>,
}

#[derive(Default)]
pub struct EntityScriptVm {
    slots: BTreeMap<String, ComponentSlot>,
}

impl EntityScriptVm {
    pub fn reset_memories(&mut self) {
        for slot in self.slots.values_mut() {
            if let Some(init) = &slot.initial_memory
                && slot.memory.data(&slot.store).len() == init.len()
            {
                slot.memory.data_mut(&mut slot.store).copy_from_slice(init);
            } else {
                slot.memory.data_mut(&mut slot.store).fill(0);
            }
        }
    }

    pub fn invalidate(&mut self, node_id: &str) {
        self.slots.remove(node_id);
    }

    pub fn run_tick(
        &mut self,
        snapshot: &ScriptSnapshot,
        scripts: &BTreeMap<String, Arc<CompiledScript>>,
        enabled: &BTreeMap<String, bool>,
        world_read: WorldReadFn<'_>,
        world_raycast: WorldRaycastFn<'_>,
    ) -> ScriptTickResult {
        if let Err(err) = validate_json_budget(&JsonValue::Object(
            snapshot
                .states
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
        )) {
            return ScriptTickResult {
                ok: false,
                fatal: true,
                error: Some(err.message().to_owned()),
                states: snapshot.states.clone(),
                ..Default::default()
            };
        }

        let tick_started = Instant::now();
        let mut fuel = ENTITY_FUEL;
        let mut init_ms = 0.0_f64;
        let mut exec_ms = 0.0_f64;
        let mut memory_used = 0_usize;
        let mut errors: Vec<String> = Vec::new();

        let mut arena = match TickArena::new(snapshot, world_read, world_raycast) {
            Ok(a) => a,
            Err(err) => {
                return ScriptTickResult {
                    ok: false,
                    fatal: true,
                    error: Some(err.message().to_owned()),
                    states: snapshot.states.clone(),
                    ..Default::default()
                };
            }
        };

        let mut order: Vec<String> = snapshot
            .components
            .iter()
            .map(|c| c.id.clone())
            .filter(|id| scripts.contains_key(id))
            .collect();
        order.truncate(64);

        for node_id in order {
            let Some(compiled) = scripts.get(&node_id) else {
                continue;
            };
            if enabled.get(&node_id).copied() == Some(false) {
                continue;
            }

            let component_started = Instant::now();
            let self_h = match arena.self_handle(&node_id) {
                Ok(h) if h != 0 => h,
                Ok(_) => continue,
                Err(err) => {
                    return ScriptTickResult {
                        ok: false,
                        fatal: true,
                        error: Some(err.message().to_owned()),
                        states: snapshot.states.clone(),
                        ..Default::default()
                    };
                }
            };

            let seed = fnv1a_seed(&format!(
                "{}:{}:{}",
                snapshot.entity_id, node_id, snapshot.tick
            ));

            let needs_rebuild = match self.slots.get(&node_id) {
                Some(slot) => {
                    slot.code_sha256 != compiled.code_sha256
                        || slot.initial_pages != compiled.initial_pages
                        || slot.memory.data(&slot.store).len() != slot.initial_bytes
                }
                None => true,
            };

            if needs_rebuild {
                match build_component_slot(compiled) {
                    Ok(slot) => {
                        self.slots.insert(node_id.clone(), slot);
                    }
                    Err(e) => {
                        errors.push(format!("{node_id}: {e}"));
                        continue;
                    }
                }
            }

            let slot = self.slots.get_mut(&node_id).unwrap();
            let can_reuse = compiled.policy.resettable
                && slot.initial_memory.is_some()
                && slot.memory.data(&slot.store).len() == slot.initial_bytes;

            // Safety: `arena` lives on our stack strictly until after `slot.store` is unbound below.
            let arena_ptr: NonNull<TickArena<'static>> = NonNull::from(&mut arena).cast();
            slot.store.data_mut().active = Some(ActiveContext {
                arena: arena_ptr,
                memory: slot.memory,
                instance: Some(slot.instance),
                seed,
                host_ops: 0,
                tick_started,
                component_started,
                execution_started: None,
                init_ms_so_far: init_ms,
                exec_ms_so_far: exec_ms,
                memory_used_so_far: memory_used,
                last_error: None,
            });

            let mut fatal_msg: Option<String> = None;
            let mut nonfatal_msg: Option<String> = None;
            let mut stopped = false;

            let call_res = (|| -> Result<(), String> {
                if can_reuse {
                    if let Some(init) = &slot.initial_memory {
                        slot.memory.data_mut(&mut slot.store).copy_from_slice(init);
                    }
                    if let Ok(reset_fn) = slot
                        .instance
                        .get_typed_func::<(), ()>(&slot.store, "__resetGlobals")
                    {
                        reset_fn
                            .call(&mut slot.store, ())
                            .map_err(|e| e.to_string())?;
                    }
                } else if slot.initial_memory.is_none() {
                    let snapshot_mem = slot.memory.data(&slot.store).to_vec();
                    slot.initial_memory = Some(snapshot_mem);
                }

                let set_fuel = slot
                    .instance
                    .get_typed_func::<i32, ()>(&slot.store, "__setFuel")
                    .map_err(|e| e.to_string())?;
                set_fuel
                    .call(&mut slot.store, fuel)
                    .map_err(|e| e.to_string())?;

                if let Err(err) = check_budgets_in_store(&mut slot.store) {
                    return Err(err.message().to_owned());
                }

                if compiled.policy.explicit_start {
                    let init_fn = slot
                        .instance
                        .get_typed_func::<(), ()>(&slot.store, "__initialize")
                        .map_err(|e| e.to_string())?;
                    init_fn
                        .call(&mut slot.store, ())
                        .map_err(|e| e.to_string())?;
                    if let Err(err) = check_budgets_in_store(&mut slot.store) {
                        return Err(err.message().to_owned());
                    }
                }

                // Safety: `arena_ptr` points to live `arena` and no mutable borrow escapes synchronously.
                let ctx_h = {
                    let arena_ref = unsafe {
                        slot.store
                            .data()
                            .ctx()
                            .unwrap()
                            .arena
                            .as_ptr()
                            .as_mut()
                            .unwrap()
                    };
                    arena_ref
                        .context_handle(&node_id)
                        .map_err(|e| e.message().to_owned())?
                };
                if let Err(err) = check_budgets_in_store(&mut slot.store) {
                    return Err(err.message().to_owned());
                }

                let exec_now = Instant::now();
                let init_elapsed =
                    exec_now.duration_since(component_started).as_secs_f64() * 1000.0;
                init_ms += init_elapsed;
                if let Some(ctx) = slot.store.data_mut().ctx_mut() {
                    ctx.execution_started = Some(exec_now);
                    ctx.init_ms_so_far = init_ms;
                }

                let tick_fn = slot
                    .instance
                    .get_typed_func::<(i32, i32), ()>(&slot.store, "__tick")
                    .map_err(|e| e.to_string())?;
                tick_fn
                    .call(&mut slot.store, (self_h as i32, ctx_h as i32))
                    .map_err(|e| e.to_string())?;

                if let Err(err) = check_budgets_in_store(&mut slot.store) {
                    return Err(err.message().to_owned());
                }
                Ok(())
            })();

            let active = slot.store.data_mut().active.take().unwrap();
            if let Some(exec_start) = active.execution_started {
                exec_ms += exec_start.elapsed().as_secs_f64() * 1000.0;
            } else {
                init_ms += component_started.elapsed().as_secs_f64() * 1000.0;
            }

            if let Ok(fuel_fn) = slot
                .instance
                .get_typed_func::<(), i32>(&slot.store, "__fuel")
                && let Ok(remaining) = fuel_fn.call(&mut slot.store, ())
            {
                fuel = remaining;
            }

            let cur_mem_bytes = slot.memory.data(&slot.store).len();
            memory_used += cur_mem_bytes;
            let mem_grew = cur_mem_bytes != slot.initial_bytes;

            if let Err(msg) = call_res {
                match active.last_error {
                    Some(HostError::Stop) => stopped = true,
                    Some(HostError::Budget(b)) => fatal_msg = Some(b),
                    Some(HostError::Runtime(r)) => nonfatal_msg = Some(r),
                    None => fatal_msg = Some(msg),
                }
            }

            if mem_grew || !compiled.policy.resettable {
                self.slots.remove(&node_id);
            }

            if stopped {
                break;
            }
            if let Some(msg) = fatal_msg {
                return ScriptTickResult {
                    ok: false,
                    fatal: true,
                    error: Some(msg),
                    states: snapshot.states.clone(),
                    ..Default::default()
                };
            }
            if let Some(msg) = nonfatal_msg {
                errors.push(msg);
            }
            if arena.stopped {
                break;
            }
        }

        if tick_started.elapsed().as_secs_f64() * 1000.0 > ENTITY_TICK_LIMIT_MS {
            return ScriptTickResult {
                ok: false,
                fatal: true,
                error: Some(format!(
                    "Entity exceeded the total {ENTITY_TICK_LIMIT_MS} ms tick limit"
                )),
                states: snapshot.states.clone(),
                ..Default::default()
            };
        }

        let states = match arena.collect_states() {
            Ok(s) => s,
            Err(err) => {
                return ScriptTickResult {
                    ok: false,
                    fatal: true,
                    error: Some(err.message().to_owned()),
                    states: snapshot.states.clone(),
                    ..Default::default()
                };
            }
        };

        ScriptTickResult {
            ok: true,
            fatal: false,
            stopped: arena.stopped,
            error: if errors.is_empty() {
                None
            } else {
                Some(errors.join("\n"))
            },
            commands: arena.commands,
            states,
        }
    }
}

fn build_component_slot(compiled: &CompiledScript) -> Result<ComponentSlot, String> {
    let engine = shared_engine();
    let mut store = Store::new(engine, VmState::default());
    let mem_ty = MemoryType::new(compiled.initial_pages, Some(64));
    let memory = Memory::new(&mut store, mem_ty).map_err(|e| e.to_string())?;
    let linker = build_linker(engine, memory)?;
    let instance = linker
        .instantiate_and_start(&mut store, &compiled.module)
        .map_err(|e| e.to_string())?;
    let initial_bytes = compiled.initial_pages as usize * 65536;
    let initial_memory = if compiled.policy.resettable {
        Some(memory.data(&store).to_vec())
    } else {
        None
    };
    Ok(ComponentSlot {
        code_sha256: compiled.code_sha256,
        initial_pages: compiled.initial_pages,
        initial_bytes,
        store,
        memory,
        instance,
        initial_memory,
    })
}

fn trap_with(caller: &mut Caller<'_, VmState>, err: HostError) -> wasmi::Error {
    let msg = err.message().to_owned();
    if let Some(ctx) = caller.data_mut().ctx_mut() {
        ctx.last_error = Some(err);
    }
    wasmi::Error::new(msg)
}

fn read_fuel_from_store(store: &mut Store<VmState>, inst: Instance) -> Option<i32> {
    if let Some(g) = inst.get_global(&*store, "__entityFuel")
        && let wasmi::Val::I32(v) = g.get(&*store)
    {
        return Some(v);
    }
    inst.get_typed_func::<(), i32>(&*store, "__fuel")
        .ok()
        .and_then(|f| f.call(&mut *store, ()).ok())
}

fn read_fuel_from_caller(caller: &mut Caller<'_, VmState>, inst: Instance) -> Option<i32> {
    if let Some(g) = inst.get_global(&*caller, "__entityFuel")
        && let wasmi::Val::I32(v) = g.get(&*caller)
    {
        return Some(v);
    }
    inst.get_typed_func::<(), i32>(&*caller, "__fuel")
        .ok()
        .and_then(|f| f.call(&mut *caller, ()).ok())
}

fn check_budgets_in_store(store: &mut Store<VmState>) -> Result<(), HostError> {
    let (init_ms, exec_ms, elapsed_tick, elapsed_comp, is_exec, instance_opt, mem, mem_used) = {
        let Some(ctx) = store.data().ctx() else {
            return Ok(());
        };
        let is_exec = ctx.execution_started.is_some();
        let elapsed_comp = ctx
            .execution_started
            .unwrap_or(ctx.component_started)
            .elapsed()
            .as_secs_f64()
            * 1000.0;
        (
            ctx.init_ms_so_far,
            ctx.exec_ms_so_far,
            ctx.tick_started.elapsed().as_secs_f64() * 1000.0,
            elapsed_comp,
            is_exec,
            ctx.instance,
            ctx.memory,
            ctx.memory_used_so_far,
        )
    };

    if is_exec {
        if elapsed_comp > SCRIPT_EXEC_LIMIT_MS {
            return Err(HostError::Budget(format!(
                "Script exceeded {SCRIPT_EXEC_LIMIT_MS} ms and the entity was stopped"
            )));
        }
        if exec_ms + elapsed_comp > ENTITY_EXEC_LIMIT_MS {
            return Err(HostError::Budget(format!(
                "Entity exceeded the aggregate {ENTITY_EXEC_LIMIT_MS} ms execution limit"
            )));
        }
    } else {
        if elapsed_comp > SCRIPT_INIT_LIMIT_MS {
            return Err(HostError::Budget(format!(
                "WASM initialization exceeded {SCRIPT_INIT_LIMIT_MS} ms and the entity was stopped"
            )));
        }
        if init_ms + elapsed_comp > ENTITY_INIT_LIMIT_MS {
            return Err(HostError::Budget(format!(
                "Entity exceeded the aggregate {ENTITY_INIT_LIMIT_MS} ms initialization limit"
            )));
        }
    }

    if elapsed_tick > ENTITY_TICK_LIMIT_MS {
        return Err(HostError::Budget(format!(
            "Entity exceeded the total {ENTITY_TICK_LIMIT_MS} ms tick limit"
        )));
    }
    if mem_used + mem.data(&*store).len() > MEMORY_LIMIT_BYTES {
        return Err(HostError::Budget(
            "Entity exceeded 4 MiB WASM memory".into(),
        ));
    }
    if let Some(inst) = instance_opt
        && let Some(f) = read_fuel_from_store(store, inst)
        && f < 0
    {
        return Err(HostError::Budget(
            "Entity exceeded its WASM execution fuel budget".into(),
        ));
    }
    Ok(())
}

fn check_budgets_caller(caller: &mut Caller<'_, VmState>) -> Result<(), wasmi::Error> {
    let (init_ms, exec_ms, elapsed_tick, elapsed_comp, is_exec, instance_opt, mem, mem_used) = {
        let ctx = caller
            .data()
            .ctx()
            .ok_or_else(|| wasmi::Error::new("Inactive WASM entity context"))?;
        let is_exec = ctx.execution_started.is_some();
        let elapsed_comp = ctx
            .execution_started
            .unwrap_or(ctx.component_started)
            .elapsed()
            .as_secs_f64()
            * 1000.0;
        (
            ctx.init_ms_so_far,
            ctx.exec_ms_so_far,
            ctx.tick_started.elapsed().as_secs_f64() * 1000.0,
            elapsed_comp,
            is_exec,
            ctx.instance,
            ctx.memory,
            ctx.memory_used_so_far,
        )
    };
    if is_exec {
        if elapsed_comp > SCRIPT_EXEC_LIMIT_MS {
            return Err(trap_with(
                caller,
                HostError::Budget("Script exceeded execution time limit".into()),
            ));
        }
        if exec_ms + elapsed_comp > ENTITY_EXEC_LIMIT_MS {
            return Err(trap_with(
                caller,
                HostError::Budget("Entity exceeded aggregate execution limit".into()),
            ));
        }
    } else {
        if elapsed_comp > SCRIPT_INIT_LIMIT_MS {
            return Err(trap_with(
                caller,
                HostError::Budget("WASM initialization exceeded time limit".into()),
            ));
        }
        if init_ms + elapsed_comp > ENTITY_INIT_LIMIT_MS {
            return Err(trap_with(
                caller,
                HostError::Budget("Entity exceeded aggregate initialization limit".into()),
            ));
        }
    }
    if elapsed_tick > ENTITY_TICK_LIMIT_MS {
        return Err(trap_with(
            caller,
            HostError::Budget("Entity exceeded tick time limit".into()),
        ));
    }
    if mem_used + mem.data(&*caller).len() > MEMORY_LIMIT_BYTES {
        return Err(trap_with(
            caller,
            HostError::Budget("Entity exceeded 4 MiB WASM memory".into()),
        ));
    }
    if let Some(inst) = instance_opt
        && let Some(f) = read_fuel_from_caller(caller, inst)
        && f < 0
    {
        return Err(trap_with(
            caller,
            HostError::Budget("Entity exceeded its WASM execution fuel budget".into()),
        ));
    }
    Ok(())
}

fn operation(caller: &mut Caller<'_, VmState>) -> Result<(), wasmi::Error> {
    check_budgets_caller(caller)?;
    let ctx = caller
        .data_mut()
        .ctx_mut()
        .ok_or_else(|| wasmi::Error::new("Inactive WASM context"))?;
    ctx.host_ops += 1;
    if ctx.host_ops > MAX_HOST_OPS {
        return Err(trap_with(
            caller,
            HostError::Budget("Entity host operation limit exceeded".into()),
        ));
    }
    Ok(())
}

fn read_as_string(caller: &Caller<'_, VmState>, ptr: i32) -> Result<String, HostError> {
    if ptr == 0 {
        return Ok(String::new());
    }
    let ctx = caller
        .data()
        .ctx()
        .ok_or_else(|| HostError::Runtime("Inactive WASM context".into()))?;
    let mem = ctx.memory.data(caller);
    let p = usize::try_from(ptr)
        .map_err(|_| HostError::Runtime("Invalid WASM string pointer".into()))?;
    if p < 4 || !p.is_multiple_of(2) || p > mem.len() {
        return Err(HostError::Runtime("Invalid WASM string pointer".into()));
    }
    let len_bytes = u32::from_le_bytes([mem[p - 4], mem[p - 3], mem[p - 2], mem[p - 1]]) as usize;
    if len_bytes > 128 * 1024 || !len_bytes.is_multiple_of(2) || p + len_bytes > mem.len() {
        return Err(HostError::Runtime("Invalid WASM string length".into()));
    }
    let slice = &mem[p..p + len_bytes];
    let units: Vec<u16> = slice
        .as_chunks::<2>()
        .0
        .iter()
        .map(|c| u16::from_le_bytes(*c))
        .collect();
    Ok(String::from_utf16_lossy(&units))
}

fn with_arena<R>(
    caller: &mut Caller<'_, VmState>,
    f: impl FnOnce(&mut TickArena<'_>) -> Result<R, HostError>,
) -> Result<R, wasmi::Error> {
    let arena_ptr = caller
        .data()
        .ctx()
        .ok_or_else(|| wasmi::Error::new("Inactive WASM context"))?
        .arena;
    // Safety: `TickArena` is exclusively accessed synchronously inside this single thread while WASM yields to the host import.
    let arena = unsafe { &mut *arena_ptr.as_ptr() };
    f(arena).map_err(|err| trap_with(caller, err))
}

fn build_linker(engine: &wasmi::Engine, memory: Memory) -> Result<Linker<VmState>, String> {
    let mut linker = Linker::new(engine);
    linker
        .define("env", "memory", memory)
        .map_err(|e| e.to_string())?;

    linker
        .func_wrap(
            "entity",
            "budget",
            |mut caller: Caller<'_, VmState>| -> Result<(), wasmi::Error> {
                check_budgets_caller(&mut caller)
            },
        )
        .map_err(|e| e.to_string())?;

    linker
        .func_wrap(
            "entity",
            "get",
            |mut caller: Caller<'_, VmState>, h: i32, key_ptr: i32| -> Result<i32, wasmi::Error> {
                operation(&mut caller)?;
                let key =
                    read_as_string(&caller, key_ptr).map_err(|e| trap_with(&mut caller, e))?;
                let idx = usize::try_from(h).map_err(|_| {
                    trap_with(
                        &mut caller,
                        HostError::Runtime("Invalid entity handle".into()),
                    )
                })?;
                with_arena(&mut caller, |arena| arena.host_get(idx, &key)).map(|v| v as i32)
            },
        )
        .map_err(|e| e.to_string())?;

    linker
        .func_wrap(
            "entity",
            "number",
            |mut caller: Caller<'_, VmState>, h: i32| -> Result<f64, wasmi::Error> {
                operation(&mut caller)?;
                let idx = usize::try_from(h).map_err(|_| {
                    trap_with(
                        &mut caller,
                        HostError::Runtime("Invalid entity handle".into()),
                    )
                })?;
                with_arena(&mut caller, |arena| arena.host_number(idx))
            },
        )
        .map_err(|e| e.to_string())?;

    linker
        .func_wrap(
            "entity",
            "boolean",
            |mut caller: Caller<'_, VmState>, h: i32| -> Result<i32, wasmi::Error> {
                operation(&mut caller)?;
                let idx = usize::try_from(h).map_err(|_| {
                    trap_with(
                        &mut caller,
                        HostError::Runtime("Invalid entity handle".into()),
                    )
                })?;
                with_arena(&mut caller, |arena| arena.host_boolean(idx))
            },
        )
        .map_err(|e| e.to_string())?;

    linker
        .func_wrap(
            "entity",
            "stringLength",
            |mut caller: Caller<'_, VmState>, h: i32| -> Result<i32, wasmi::Error> {
                operation(&mut caller)?;
                let idx = usize::try_from(h).map_err(|_| {
                    trap_with(
                        &mut caller,
                        HostError::Runtime("Invalid entity handle".into()),
                    )
                })?;
                with_arena(&mut caller, |arena| {
                    Ok(arena
                        .host_string(idx)?
                        .map_or(0, |s| s.encode_utf16().count() as i32))
                })
            },
        )
        .map_err(|e| e.to_string())?;

    linker
        .func_wrap(
            "entity",
            "stringCopy",
            |mut caller: Caller<'_, VmState>, h: i32, ptr: i32| -> Result<(), wasmi::Error> {
                operation(&mut caller)?;
                let idx = usize::try_from(h).map_err(|_| {
                    trap_with(
                        &mut caller,
                        HostError::Runtime("Invalid entity handle".into()),
                    )
                })?;
                let units: Option<Vec<u16>> = with_arena(&mut caller, |arena| {
                    Ok(arena.host_string(idx)?.map(|s| s.encode_utf16().collect()))
                })?;
                if let Some(units) = units {
                    let p = usize::try_from(ptr).map_err(|_| {
                        trap_with(
                            &mut caller,
                            HostError::Runtime("Invalid WASM string destination".into()),
                        )
                    })?;
                    let mem = caller
                        .data()
                        .ctx()
                        .ok_or_else(|| wasmi::Error::new("Inactive WASM context"))?
                        .memory;
                    let bytes = mem.data_mut(&mut caller);
                    if !p.is_multiple_of(2) || p + units.len() * 2 > bytes.len() {
                        return Err(trap_with(
                            &mut caller,
                            HostError::Runtime("Invalid WASM string destination".into()),
                        ));
                    }
                    for (i, u) in units.iter().enumerate() {
                        let [b0, b1] = u.to_le_bytes();
                        bytes[p + i * 2] = b0;
                        bytes[p + i * 2 + 1] = b1;
                    }
                }
                Ok(())
            },
        )
        .map_err(|e| e.to_string())?;

    linker
        .func_wrap(
            "entity",
            "make",
            |mut caller: Caller<'_, VmState>,
             kind: i32,
             n: f64,
             ptr: i32|
             -> Result<i32, wasmi::Error> {
                operation(&mut caller)?;
                let s = if kind == 3 {
                    read_as_string(&caller, ptr).map_err(|e| trap_with(&mut caller, e))?
                } else {
                    String::new()
                };
                with_arena(&mut caller, |arena| arena.host_make(kind, n, s)).map(|v| v as i32)
            },
        )
        .map_err(|e| e.to_string())?;

    linker
        .func_wrap(
            "entity",
            "set",
            |mut caller: Caller<'_, VmState>,
             h: i32,
             key_ptr: i32,
             src: i32|
             -> Result<(), wasmi::Error> {
                operation(&mut caller)?;
                let key =
                    read_as_string(&caller, key_ptr).map_err(|e| trap_with(&mut caller, e))?;
                let target = usize::try_from(h).map_err(|_| {
                    trap_with(
                        &mut caller,
                        HostError::Runtime("Invalid entity handle".into()),
                    )
                })?;
                let src_idx = usize::try_from(src).map_err(|_| {
                    trap_with(
                        &mut caller,
                        HostError::Runtime("Invalid entity handle".into()),
                    )
                })?;
                with_arena(&mut caller, |arena| arena.host_set(target, &key, src_idx))
            },
        )
        .map_err(|e| e.to_string())?;

    linker
        .func_wrap(
            "entity",
            "call",
            |mut caller: Caller<'_, VmState>,
             h: i32,
             name_ptr: i32,
             args_h: i32|
             -> Result<i32, wasmi::Error> {
                operation(&mut caller)?;
                let name =
                    read_as_string(&caller, name_ptr).map_err(|e| trap_with(&mut caller, e))?;
                let target = usize::try_from(h).map_err(|_| {
                    trap_with(
                        &mut caller,
                        HostError::Runtime("Invalid entity handle".into()),
                    )
                })?;
                let args = usize::try_from(args_h).map_err(|_| {
                    trap_with(
                        &mut caller,
                        HostError::Runtime("Invalid entity handle".into()),
                    )
                })?;
                with_arena(&mut caller, |arena| arena.host_call(target, &name, args))
                    .map(|v| v as i32)
            },
        )
        .map_err(|e| e.to_string())?;

    linker
        .func_wrap(
            "env",
            "abort",
            |mut caller: Caller<'_, VmState>,
             msg_ptr: i32,
             _file_ptr: i32,
             _line: i32,
             _col: i32|
             -> Result<(), wasmi::Error> {
                let message = read_as_string(&caller, msg_ptr)
                    .unwrap_or_else(|_| "AssemblyScript abort".into());
                let low = message.to_ascii_lowercase();
                let err =
                    if low.contains("memory") || low.contains("allocat") || low.contains("heap") {
                        HostError::Budget(message)
                    } else {
                        HostError::Runtime(message)
                    };
                Err(trap_with(&mut caller, err))
            },
        )
        .map_err(|e| e.to_string())?;

    linker
        .func_wrap(
            "env",
            "seed",
            |mut caller: Caller<'_, VmState>| -> Result<f64, wasmi::Error> {
                operation(&mut caller)?;
                let seed = caller.data().ctx().map_or(1, |c| c.seed.max(1));
                Ok(f64::from(seed))
            },
        )
        .map_err(|e| e.to_string())?;

    linker
        .func_wrap(
            "env",
            "trace",
            |mut caller: Caller<'_, VmState>,
             _msg: i32,
             _n: i32,
             _a0: f64,
             _a1: f64,
             _a2: f64,
             _a3: f64,
             _a4: f64|
             -> Result<(), wasmi::Error> { operation(&mut caller) },
        )
        .map_err(|e| e.to_string())?;

    Ok(linker)
}

fn fnv1a_seed(input: &str) -> u32 {
    let mut seed = 2166136261_u32;
    for unit in input.encode_utf16() {
        seed = (seed ^ u32::from(unit & 0xff)).wrapping_mul(16777619);
    }
    seed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::simulation::{
        asc_compiler::compile_entity_script,
        script_host::{ScriptBodySnapshot, ScriptComponentSnapshot},
    };

    fn base_snapshot() -> ScriptSnapshot {
        ScriptSnapshot {
            entity_id: "e1".into(),
            root_component_id: "root".into(),
            time: 0.0,
            delta_time: 1.0 / 60.0,
            tick: 1,
            mass: 1.0,
            body_type: "dynamic".into(),
            gravity: [0.0, -18.0, 0.0],
            max_force: 80.0,
            max_torque: 40.0,
            components: vec![ScriptComponentSnapshot {
                id: "root".into(),
                body: ScriptBodySnapshot {
                    body_type: "dynamic".into(),
                    mass: 1.0,
                    restitution: 0.1,
                    friction: 0.7,
                    use_gravity: true,
                    collision_enabled: true,
                    ..Default::default()
                },
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    #[test]
    fn executes_script_state_forces_strings_and_instance_reuse() {
        let compiled = compile_entity_script(
            r#"
            const n = self.state.getNumber("ticks") + 1;
            self.state.setNumber("ticks", n);
            self.state.setString("label", "run-" + n.toString());
            self.applyForce([0, 10, 0]);
            "#,
        )
        .unwrap();
        let mut scripts = BTreeMap::new();
        scripts.insert("root".into(), compiled);
        let enabled = BTreeMap::from([("root".into(), true)]);
        let mut vm = EntityScriptVm::default();
        let mut snap = base_snapshot();

        for expected in 1..=3 {
            let mut wr = |_: &str, _: &[f64], _: Option<&[f64]>| JsonValue::Null;
            let mut rc = |_: &[f64], _: &[f64], _: &JsonValue| JsonValue::Null;
            let res = vm.run_tick(&snap, &scripts, &enabled, &mut wr, &mut rc);
            assert!(res.ok, "{:?}", res.error);
            assert_eq!(
                res.states["root"]["ticks"],
                serde_json::json!(expected as f64)
            );
            assert_eq!(res.commands.len(), 1);
            assert_eq!(res.commands[0].path, "applyForce");
            snap.states = res.states;
            snap.tick += 1;
        }
    }

    #[test]
    fn traps_on_infinite_loop_fuel_exhaustion() {
        let compiled = compile_entity_script("while (true) {}").unwrap();
        let mut scripts = BTreeMap::new();
        scripts.insert("root".into(), compiled);
        let enabled = BTreeMap::from([("root".into(), true)]);
        let mut vm = EntityScriptVm::default();
        let snap = base_snapshot();
        let mut wr = |_: &str, _: &[f64], _: Option<&[f64]>| JsonValue::Null;
        let mut rc = |_: &[f64], _: &[f64], _: &JsonValue| JsonValue::Null;
        let res = vm.run_tick(&snap, &scripts, &enabled, &mut wr, &mut rc);
        assert!(!res.ok);
        assert!(res.fatal);
        assert!(
            res.error.as_deref().is_some_and(|e| {
                let low = e.to_ascii_lowercase();
                low.contains("fuel") || low.contains("limit") || low.contains("budget")
            }),
            "unexpected error: {:?}",
            res.error
        );
    }
}
