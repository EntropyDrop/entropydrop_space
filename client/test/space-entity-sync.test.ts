import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { Contraption } from '@entropydrop/space-engine/contraption/Contraption.ts';
import { ContraptionManager } from '@entropydrop/space-engine/contraption/ContraptionManager.ts';
import { World } from '@entropydrop/space-engine/voxel/World.ts';
import { loadRapierPhysics } from '@entropydrop/space-engine/rapier/loadRapierPhysics.ts';
import { SpaceEntitySync } from '../src/engine/network/SpaceEntitySync.ts';
import { SpaceEntityApiError } from '../src/bootstrap/SpaceEntityClient.ts';
import { hostingList, hostingStatus } from './hosting-fixtures.ts';
import { encode as encodeMessagePack } from '@msgpack/msgpack';


const definition = Uint8Array.from([8, 4, 26, 0]);
const definitionDigest = '0caed08c0cdfe078464c77fbc4032b985d9757db85e8fac65733d57ee7fb5917';

test('click dispatch captures the observed execution epoch before awaiting transport', async t => {
  const { sync } = harness('observer');
  t.after(() => sync.stop());
  const internal = sync as any;
  internal.poll = async () => {};
  let clickHandler: any;
  internal.controller.setServerEntityClickHandler = (handler: unknown) => { clickHandler = handler; };
  const sent: any[] = [];
  internal.client.sendClickedBlock = async (...args: unknown[]) => {
    await Promise.resolve();
    sent.push(args);
  };
  sync.start();
  const entity = { publicId: record().id, serverExecutionEpoch: 7 };
  const click = { eventId: 'click-1' };
  const pending = clickHandler(entity, click);
  entity.serverExecutionEpoch = 8;
  await pending;
  assert.deepEqual(sent, [[entity.publicId, click, 7]]);
});

test('native click delivery is epoch fenced and ordinary messages cannot become clicks', () => {
  const { sync, created } = harness('observer');
  const internal = sync as any;
  const clicks: any[] = [], ordinary: any[] = [];
  const entity = { publicId: record().id, serverExecutionEpoch: 7, scriptStatus: 'running',
    enqueueClickedBlock: (click: unknown) => clicks.push(click), enqueueEntityMessage: (message: unknown) => ordinary.push(message) };
  created.push(entity);
  const entry = { cancelled: false, epoch: 7 };
  internal.entityMessageConnections.set(entity.publicId, entry);
  const click = { eventId: 'click-1', entityId: entity.publicId, playerId: 'visitor', nodeId: 'door',
    kind: 'decoration', size: null, decorationId: 'handle', position: [0, 0, 0], point: [1, 2, 3], localPoint: [0, 0, 0.5] };
  const frame = { type: 'entity_message', target_id: entity.publicId, target_execution_epoch: 7,
    message_id: click.eventId, source_id: click.playerId, message_type: 'clicked_block', encoding: 'utf8',
    payload: new TextEncoder().encode(JSON.stringify(click)), clicked_block: true };
  const deliver = (fields: Record<string, unknown> = {}) => internal.handleEntityMessageFrame(entity.publicId, entry, {}, encodeMessagePack({ ...frame, ...fields }));
  deliver();
  assert.deepEqual(clicks, [click]);
  assert.equal(ordinary.length, 0);
  deliver({ target_execution_epoch: 6 });
  deliver({ source_id: 'imposter' });
  deliver({ message_type: 'chat' });
  deliver({ payload: new TextEncoder().encode('bad json') });
  assert.equal(clicks.length, 1);
  deliver({ clicked_block: false });
  assert.equal(ordinary.length, 1);
  entity.scriptStatus = 'stopped';
  deliver();
  assert.equal(clicks.length, 1);
});

test('429 pauses all autosaves, retains only the latest edits, and resumes at Retry-After', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const { sync } = harness('owner-1');
  t.after(() => sync.stop());
  const internal = sync as any;
  const writes: any[] = [];
  internal.persistRecord = async (value: any, definitionChanged: boolean) => {
    writes.push({ value, definitionChanged });
    if (writes.length === 1) throw new SpaceEntityApiError(429, 'HTTP_429', 'limited', null, 30_000);
  };
  const first = { publicId: 'entity-a', slot: {}, position: [0, 0, 0] };
  await internal.queueSave(first);
  t.mock.timers.tick(6_000);
  await internal.queueSave({ ...first, position: [1, 2, 3] }, { definitionChanged: false });
  await internal.queueSave({ ...first, publicId: 'entity-b' }, { definitionChanged: false });
  assert.equal(writes.length, 1, 'other entities share the same cooldown');
  assert.equal(internal.pendingSaves.size, 2);
  t.mock.timers.tick(23_999);
  await Promise.resolve();
  assert.equal(writes.length, 1);
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(writes.length, 3);
  assert.deepEqual(writes[1].value.position, [1, 2, 3]);
  assert.equal(writes[1].definitionChanged, true, 'a failed authored edit must survive pose-only updates');
  assert.equal(internal.pendingSaves.size, 0);
});

test('429 without Retry-After waits a minute and stopping cancels automatic retries', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const { sync } = harness('owner-1');
  t.after(() => sync.stop());
  const internal = sync as any;
  let calls = 0;
  internal.persistRecord = async () => { calls++; throw new SpaceEntityApiError(429, 'HTTP_429', 'limited', null); };
  const saved = { publicId: 'entity-a', slot: {} };
  await internal.queueSave(saved);
  t.mock.timers.tick(59_999);
  await internal.queueSave(saved);
  assert.equal(calls, 1);
  sync.stop();
  t.mock.timers.tick(60_000);
  await internal.queueSave(saved);
  assert.equal(calls, 1);
  assert.equal(internal.saveRetryTimer, null);
});

test('deleting during a save cooldown removes the pending retry without delaying deletion', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const { sync } = harness('owner-1');
  t.after(() => sync.stop());
  const internal = sync as any;
  let saves = 0;
  let deletes = 0;
  internal.persistRecord = async () => { saves++; throw new SpaceEntityApiError(429, 'HTTP_429', 'limited', null, 30_000); };
  internal.client.delete = async () => { deletes++; };
  await internal.queueSave({ publicId: 'entity-a', slot: {} });
  await internal.queueDelete('entity-a');
  assert.equal(deletes, 1);
  assert.equal(internal.pendingSaves.size, 0);
  t.mock.timers.tick(30_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(saves, 1);
});

function aoiUnloadHarness() {
  const entity = { ...record(), desired_run_state: 'stopped' };
  const dormant = new Set([entity.id]);
  const cached = { publicId: entity.id, serverManaged: true, position: [1, 32, 2] };
  const dormantContraptions = new Map([['0,0', new Map([[entity.id, cached]])]]);
  const removed: string[] = [];
  const radii: number[] = [];
  const state = { player: { x: 1, z: 2 }, visible: true, truncated: false };
  const sync = new SpaceEntitySync({
    apiOrigin: 'https://api.example.test', token: 'token', worldId: 'world-1', currentUserId: 'observer',
    world: { renderDistance: 8 }, controller: {},
    contraptions: {
      contraptions: [],
      dormantContraptions,
      findActiveContraptionByPublicId: () => null,
      updateDormantServerEntity: (id: string) => dormant.has(id),
      deleteDormantContraption(id: string) {
        dormant.delete(id); dormantContraptions.get('0,0')?.delete(id); removed.push(id);
      },
    },
    getPlayerPosition: () => state.player,
    fetchImpl: (async (url, options) => {
      assert.equal(options?.method || 'GET', 'GET', 'AOI polling must not start execution');
      const query = new URL(String(url)).searchParams;
      radii.push(Number(query.get('radius_cm')));
      return new Response(JSON.stringify({ items: state.visible ? [entity] : [], truncated: state.truncated, limit: 256 }));
    }) as typeof fetch,
  });
  return { sync, state, dormant, removed, radii, cached, id: entity.id };
}

test('AOI exit keeps a local cache until a complete revisit confirms the entity is absent', async () => {
  const { sync, state, dormant, removed, radii, id } = aoiUnloadHarness();
  await sync.poll();
  state.visible = false;
  state.player.x = 401;
  await sync.poll();
  await sync.poll();
  assert.equal(dormant.has(id), true);
  assert.deepEqual(removed, []);
  assert.ok(radii.every(radius => radius === 16000), 'entity loading stays bounded to the detailed AOI');
  state.player.x = 1;
  await sync.poll();
  assert.equal(dormant.has(id), false);
  assert.deepEqual(removed, [id]);
});

test('a truncated AOI response does not unload an entity until a complete response confirms absence', async () => {
  const { sync, state, dormant, removed, id } = aoiUnloadHarness();
  await sync.poll();
  state.visible = false;
  state.player.x = 401;
  state.truncated = true;
  await sync.poll();
  assert.equal(dormant.has(id), true);
  assert.deepEqual(removed, []);
  state.player.x = 1;
  await sync.poll();
  assert.equal(dormant.has(id), true, 'a truncated revisit cannot invalidate a cached entity');
  state.truncated = false;
  await sync.poll();
  assert.equal(dormant.has(id), false);
  assert.deepEqual(removed, [id]);
});

test('AOI cache validation wraps the torus and preserves caches during network failures', async () => {
  const { sync, state, dormant, removed, cached, id } = aoiUnloadHarness();
  const { TORUS_SIZE_X } = await import('@entropydrop/space-engine/torus/TorusWorld.ts');
  await sync.poll();
  state.visible = false;
  state.player.x = 401;
  await sync.poll();
  cached.position[0] = TORUS_SIZE_X - 2;
  state.player.x = 1;
  const internal = sync as any;
  const list = internal.client.list.bind(internal.client);
  internal.client.list = async () => { throw new Error('offline'); };
  await sync.poll();
  assert.equal(dormant.has(id), true);
  internal.client.list = list;
  await sync.poll();
  assert.deepEqual(removed, [id]);
});

function record() {
  return {
    id: '3cd7daba-d196-44e8-a433-cf139258f617',
    world_id: 'world-1',
    owner_user_id: 'owner-1',
    name: 'Walker',
    schema_version: 8,
    definition_digest: definitionDigest,
    definition_size_bytes: definition.byteLength,
    definition_url: '/definition',
    snapshot_digest: null,
    snapshot_size_bytes: 0,
    snapshot_url: null,
    position: { x_cm: 100, y_cm: 3200, z_cm: 200 },
    yaw_quarter_turns: 1,
    desired_run_state: 'running',
    revision: 1,
    can_control: true,
    can_edit: false,
    created_at: '2026-09-03T00:00:00+00:00',
    updated_at: '2026-09-03T00:00:00+00:00',
  };
}

function harness(currentUserId: string, overrides: Record<string, unknown> = {}) {
  const actions: string[] = [];
  const created: any[] = [];
  const removed: any[] = [];
  const restored: any[] = [];
  const manager: any = {
    contraptions: created,
    findActiveContraptionByPublicId: () => null,
    updateDormantServerEntity: () => false,
    removeContraption(contraption: any) {
      removed.push(contraption);
    },
    restoreContraptionStreamingState(contraption: any, state: any) {
      restored.push({ contraption, state });
      if (Array.isArray(state.position)) contraption.position.fromArray(state.position);
    },
    buildFromSlot(_slot: unknown, origin: import('three').Vector3) {
      let running = true;
      const entity: any = {
        publicId: 'temporary',
        position: origin.clone().add(new THREE.Vector3(1, 0, 0)),
        quaternion: new THREE.Quaternion(),
        localCenter: new THREE.Vector3(1, 0, 0),
        originWorldPos: origin.clone(),
        isPhysicsSimulationEnabled: () => running,
        updateTransform() {},
        setRunning(value: boolean) { running = value; },
        setPhysicsSimulationEnabled(value: boolean) { running = value; },
      };
      created.push(entity);
      return entity;
    },
    performBasicAction(command: { action: string; target: { contraption: { setRunning(value: boolean): void } } }) {
      const running = command.action === 'start-scripts';
      command.target.contraption.setRunning(running);
      actions.push(command.action);
      return { ok: true };
    },
  };
  const fetchImpl = async (url: string | URL | Request, options: RequestInit = {}) => {
    if (String(url).includes('/definition?digest=')) return new Response(definition, { status: 200 });
    if (String(url).endsWith('/execution-leases')) {
      assert.notEqual(overrides.execution_mode, 'hosted', 'hosted entities never request browser leases');
      const request = JSON.parse(String(options.body));
      return new Response(JSON.stringify({
        instance_id: request.instance_id,
        lease_seconds: 8,
        items: [{
          entity_id: record().id,
          granted: true,
          execution_epoch: 1,
          executor_name: currentUserId === 'owner-1' ? overrides.owner_name || 'Alice' : 'Bob',
          lease_expires_at: new Date(Date.now() + 8_000).toISOString(),
        }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ items: [{ ...record(), ...overrides }], truncated: false, limit: 256 }), { status: 200 });
  };
  const sync = new SpaceEntitySync({
    apiOrigin: 'https://api.example.test',
    token: 'token',
    worldId: 'world-1',
    currentUserId,
    controller: { parseInventoryImport: () => ({ ok: true, item: { blocks: [{}] } }) },
    contraptions: manager,
    world: { renderDistance: 8 },
    getPlayerPosition: () => ({ x: 1, z: 2 }),
    fetchImpl: fetchImpl as typeof fetch,
  });
  return { sync, created, actions, removed, restored, overrides };
}

test('the holder lease runs one browser entity at its exact quarter-turn construction origin', async () => {
  const { sync, created, actions } = harness('owner-1');

  await sync.poll();

  assert.equal(created.length, 1);
  assert.equal(created[0].publicId, record().id);
  assert.equal(created[0].serverExecutesLocally, true);
  assert.equal(created[0].isPhysicsSimulationEnabled(), true);
  assert.deepEqual(actions, []);
  assert.ok(created[0].originWorldPos.distanceTo(new THREE.Vector3(1, 32, 2)) < 1e-12);
  assert.ok(created[0].position.distanceTo(new THREE.Vector3(1, 32, 1)) < 1e-12);
});

test('a non-author endpoint may claim available running intent and displays its own executor name', async () => {
  const { sync, created } = harness('operator-2', { owner_name: 'Alice', can_edit: true, execution_epoch: 0 });
  await sync.poll();
  assert.equal(created[0].serverOwnerUserId, 'owner-1');
  assert.equal(created[0].serverOwnerName, 'Alice');
  assert.equal(created[0].serverExecutorName, 'Bob');
  assert.equal(created[0].serverExecutesLocally, true);
  assert.equal(created[0].serverCanControl, true);
  assert.equal(created[0].serverCanEdit, true);
  assert.equal(created[0].isPhysicsSimulationEnabled(), true);
});

test('a non-author may edit a stopped entity and Start claims its own endpoint atomically', async () => {
  const { sync, created } = harness('operator-2', { owner_name: 'Alice', desired_run_state: 'stopped',
    execution_epoch: 1, can_edit: true });
  await sync.poll();
  const target = created[0];
  assert.equal(target.serverCanEdit, true);
  assert.equal(target.serverCanControl, true);
  assert.equal(target.serverExecutesLocally, false);
  const client = (sync as any).client;
  client.claimExecutionLeases = async () => { throw new Error('atomic Start must not claim twice'); };
  client.setRunState = async (id: string, state: 'running' | 'stopped', revision: number, instance: string) => {
    assert.equal(id, record().id);
    assert.equal(state, 'running');
    assert.equal(revision, 1);
    assert.equal(instance, (sync as any).instanceId, 'not gated on creator identity');
    return { ...record(), owner_name: 'Alice', executor_name: 'Bob', execution_user_id: 'operator-2',
      execution_epoch: 2, can_edit: true, revision: 2,
      execution_lease_expires_at: new Date(Date.now() + 8_000).toISOString() };
  };
  await (sync as any).setRunState(target, 'running');
  assert.equal(target.serverExecutesLocally, true);
  assert.equal(target.serverOwnerUserId, 'owner-1');
  assert.equal(target.serverExecutorName, 'Bob');
  assert.equal(target.isPhysicsSimulationEnabled(), true);
});

test('Start waits for the latest source save and uses its updated revision', async t => {
  const { sync, created } = harness('owner-1', { desired_run_state: 'stopped', can_edit: true });
  t.after(() => sync.stop());
  await sync.poll();
  const target = created[0];
  const internal = sync as any;
  let finishSave!: () => void;
  const saved = new Promise<void>(resolve => { finishSave = resolve; });
  internal.persistRecord = async () => { await saved; target.serverRevision = 2; };
  let starts = 0;
  internal.client.setRunState = async (_id: string, state: string, revision: number) => {
    starts++;
    assert.equal(state, 'running');
    assert.equal(revision, 2);
    return { ...record(), revision: 3, execution_epoch: 2,
      execution_lease_expires_at: new Date(Date.now() + 8_000).toISOString() };
  };
  const save = internal.queueSave({ publicId: target.publicId, serverManaged: true, serverCanEdit: true, slot: {} });
  const start = internal.setRunState(target, 'running');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(starts, 0, 'the run request cannot overtake its source upload');
  finishSave();
  await save;
  await start;
  assert.equal(starts, 1);
});

test('Start rejects while the latest source is waiting for a rate-limited save retry', async t => {
  const { sync, created } = harness('owner-1', { desired_run_state: 'stopped', can_edit: true });
  t.after(() => sync.stop());
  await sync.poll();
  const target = created[0];
  const internal = sync as any;
  internal.persistRecord = async () => { throw new SpaceEntityApiError(429, 'HTTP_429', 'limited', null, 30_000); };
  internal.client.setRunState = async () => { assert.fail('must not start an outdated definition'); };
  await internal.queueSave({ publicId: target.publicId, serverManaged: true, serverCanEdit: true, slot: {} });
  await assert.rejects(internal.setRunState(target, 'running'), /code is still saving/);
  assert.equal(target.isPhysicsSimulationEnabled(), false);
});

test('executor identity and lease expiry reach active mirrors and are excluded from authored snapshot uploads', async () => {
  const expiry = new Date(Date.now() + 12_000).toISOString();
  const { sync, created } = harness('other', { owner_name: 'Alice', executor_name: 'Alice', execution_lease_expires_at: expiry });
  await sync.poll();
  assert.equal(created[0].serverOwnerName, 'Alice');
  assert.equal(created[0].serverExecutorName, 'Alice');
  assert.equal(created[0].serverExecutionLeaseExpiresAt, expiry);
  const payload = (sync as any).snapshotPayload({ ...created[0], position: [1, 2, 3] });
  for (const key of ['serverOwnerName', 'serverExecutorName', 'serverExecutionLeaseExpiresAt']) assert.equal(key in payload.snapshot, false);
  const local = harness('owner-1', { owner_name: 'Alice' });
  await local.sync.poll();
  assert.equal(local.created[0].serverExecutorName, 'Alice', 'a freshly claimed lease uses the verified executor name immediately');
  assert.ok(Date.parse(local.created[0].serverExecutionLeaseExpiresAt) > Date.now());
});

test('menu deletion surfaces errors, releases pending-deletion suppression, and permits retry', async () => {
  const { sync } = harness('owner-1');
  let attempts = 0;
  (sync as any).client.delete = async () => { if (++attempts === 1) throw new Error('offline'); };
  const id = record().id;
  await assert.rejects(() => (sync as any).queueDelete(id, true), /offline/);
  assert.equal((sync as any).pendingDeletes.has(id), false);
  assert.equal((sync as any).deletedEntityIds.has(id), false);
  await (sync as any).queueDelete(id, true);
  assert.equal(attempts, 2);
  assert.equal((sync as any).deletedEntityIds.has(id), true);
});

test('successful deletion rejects stale AOI records and in-flight definition downloads instead of resurrecting entities', async () => {
  const { sync, created } = harness('owner-1');
  let release: (bytes: Uint8Array) => void;
  (sync as any).client.getDefinition = () => new Promise(resolve => { release = resolve; });
  (sync as any).client.delete = async () => {};
  const entity = record();
  const pendingLoad = (sync as any).applyRecord(entity);
  await (sync as any).queueDelete(entity.id, true);
  release!(definition);
  await pendingLoad;
  assert.equal(created.length, 0);
  await (sync as any).applyRecord(entity);
  assert.equal(created.length, 0);
});

test('Stop waits for backend acknowledgement and failed control preserves the current live lease and intent', async () => {
  const { sync, created } = harness('owner-1', { can_edit: true });
  await sync.poll();
  const target = created[0];
  const expiry = (sync as any).leasedUntil.get(target.publicId);
  let reject: (error: Error) => void;
  (sync as any).client.setRunState = () => new Promise((_resolve, fail) => { reject = fail; });
  const request = (sync as any).setRunState(target, 'stopped');
  assert.equal(target.serverDesiredRunState, 'running');
  assert.equal((sync as any).leasedUntil.get(target.publicId), expiry);
  assert.equal(target.isPhysicsSimulationEnabled(), true);
  reject!(new Error('offline'));
  await assert.rejects(() => request, /offline/);
  assert.equal(target.serverDesiredRunState, 'running');
  assert.equal((sync as any).leasedUntil.get(target.publicId), expiry);
});

test('online Stop freezes a physics-only entity before it can be picked up with the wrench', async t => {
  const { sync, created, actions } = harness('owner-1', { can_edit: true });
  t.after(() => sync.stop());
  await sync.poll();
  const target = created[0];
  target.scriptStatus = 'stopped'; // The dynamic body is running without any component code.
  assert.equal(target.isPhysicsSimulationEnabled(), true);
  const internal = sync as any;
  internal.client.setRunState = async () => ({ ...record(), revision: 2,
    desired_run_state: 'stopped', can_edit: true });

  await internal.setRunState(target, 'stopped');

  assert.equal(target.serverDesiredRunState, 'stopped');
  assert.equal(target.isPhysicsSimulationEnabled(), false);
  assert.deepEqual(actions, ['stop-scripts']);
});

test('an obsolete Stop reply cannot delete a newer Start execution lease', async () => {
  const { sync, created } = harness('owner-1', { can_edit: true });
  await sync.poll();
  const target = created[0];
  const expiry = (sync as any).leasedUntil.get(target.publicId);
  (sync as any).latestRevisions.set(target.publicId, 3);
  (sync as any).client.setRunState = async () => ({ ...record(), revision: 2, desired_run_state: 'stopped' });
  await (sync as any).setRunState(target, 'stopped');
  assert.equal(target.serverDesiredRunState, 'running');
  assert.equal((sync as any).leasedUntil.get(target.publicId), expiry);
});

test('another endpoint keeps an occupied entity in stopped collision state', async () => {
  const { sync, created, actions } = harness('observer-1', {
    execution_user_id: 'owner-1', execution_lease_expires_at: new Date(Date.now() + 8_000).toISOString(),
  });

  await sync.poll();

  assert.equal(created[0].serverExecutesLocally, false);
  assert.equal(created[0].isPhysicsSimulationEnabled(), false);
  assert.deepEqual(actions, [], 'a replica freezes execution without resetting the received child/runtime pose');
});

test('hosted entities preserve the server pose without browser execution or global Stop', async () => {
  const { sync, created, actions } = harness('owner-1', { execution_mode: 'hosted', hosting_enabled: true });
  await sync.poll();
  const entity = created[0];
  assert.equal(entity.serverExecutesLocally, false);
  assert.equal(entity.serverExecutionMode, 'hosted');
  assert.equal(entity.serverHostingEnabled, true);
  assert.equal(entity.isPhysicsSimulationEnabled(), false);
  assert.deepEqual(actions, [], 'global Stop would erase the saved runtime pose');
  assert.ok(entity.position.distanceTo(new THREE.Vector3(1, 32, 1)) < 1e-12);
});

test('confirmed hosting hands off only our own live executor after acknowledged Stop with its new epoch', async () => {
  const { sync, created } = harness('owner-1', { can_edit: true, execution_epoch: 1 });
  await sync.poll();
  const entity = created[0];
  const calls: string[] = [];
  const client = (sync as any).client;
  client.setRunState = async (_id: string, state: 'running' | 'stopped') => {
    calls.push(`browser ${state}`);
    return { ...record(), revision: 2, desired_run_state: 'stopped', execution_epoch: 2 };
  };
  client.setHosting = async (id: string, enabled: boolean, budget: number, _operation: unknown, epoch: number) => {
    calls.push('hosting');
    assert.equal(entity.serverDesiredRunState, 'stopped');
    assert.equal(epoch, 2);
    assert.equal(budget, 3);
    assert.equal(enabled, true);
    return hostingStatus({ execution_epoch: 3, budget_remaining_credits: 3 });
  };
  client.get = async () => ({ ...record(), revision: 3, execution_epoch: 3, execution_mode: 'hosted',
    hosting_enabled: true, hosting_core_id: 0, can_manage_hosting: true, can_control: false, can_edit: false });
  client.listHosting = async () => hostingList();
  await sync.hostEntity(entity, 3);
  assert.deepEqual(calls, ['browser stopped', 'hosting']);
  assert.equal(entity.serverExecutionMode, 'hosted');
  assert.equal(entity.serverHostingCoreId, 0);
  assert.equal(entity.serverCanManageHosting, true);
  assert.equal(entity.serverExecutesLocally, false);
  assert.equal(entity.isPhysicsSimulationEnabled(), false);
});

test('hosting cannot auto-Stop another endpoint or an entity that has not finished saving', async () => {
  const { sync, created } = harness('observer-1', { execution_user_id: 'owner-1',
    execution_lease_expires_at: new Date(Date.now() + 8_000).toISOString() });
  await sync.poll();
  (sync as any).client.setHosting = () => { throw new Error('hosting request must not be made'); };
  (sync as any).client.setRunState = () => { throw new Error('foreign executor must not be stopped'); };
  await assert.rejects(sync.hostEntity(created[0], 1), /occupied/);
  await assert.rejects(sync.hostEntity({ publicId: 'unsaved' }, 1), /finished saving/);
});

test('off-AOI early Stop uses fresh execution epoch and paid success survives later metadata failure', async () => {
  const { sync } = harness('owner-1');
  const client = (sync as any).client;
  client.getHosting = async () => hostingStatus({ execution_epoch: 7 });
  client.setHosting = async (id: string, enabled: boolean, budget: number, _operation: unknown, epoch: number) => {
    assert.equal(id, 'outside-aoi');
    assert.equal(enabled, false);
    assert.equal(budget, 0);
    assert.equal(epoch, 7);
    return hostingStatus({ entity_id: id, enabled: false, state: 'paused', execution_mode: 'browser', core_id: null });
  };
  client.get = async () => { throw new Error('metadata offline'); };
  client.listHosting = async () => { throw new Error('list offline'); };
  assert.equal((await sync.stopHosting('outside-aoi')).enabled, false);
});

test('hosting list polling is AOI-independent, coalesces requests, reports failures and stops publishing after teardown', async () => {
  let complete!: (value: any) => void;
  let requests = 0, updates = 0, errors = 0;
  const sync = new SpaceEntitySync({ apiOrigin: 'https://api.test', token: 'token', worldId: 'world-1', currentUserId: 'one',
    controller: {}, world: {}, contraptions: { contraptions: [] }, getPlayerPosition: () => ({ x: 1, z: 2 }),
    onHostingUpdate: () => { updates++; }, onHostingError: () => { errors++; } });
  (sync as any).client.listHosting = () => { requests++; return new Promise(resolve => { complete = resolve; }); };
  const first = sync.pollHosting();
  assert.equal(sync.pollHosting(), first);
  complete(hostingList());
  await first;
  assert.equal(requests, 1);
  assert.equal(updates, 1);
  (sync as any).client.listHosting = async () => { throw new Error('unavailable'); };
  await assert.rejects(sync.pollHosting(), /unavailable/);
  assert.equal(errors, 1);
  (sync as any).client.listHosting = () => new Promise(resolve => { complete = resolve; });
  const late = sync.pollHosting();
  sync.stop();
  complete(hostingList());
  await late;
  assert.equal(updates, 1);
});

test('entities grabbed by the wrench are not interrupted by server sync or polling playback', async () => {
  const { sync, created, actions } = harness('owner-1');
  await sync.poll();
  assert.equal(created.length, 1);
  const entity = created[0];
  entity.isWrenchGrabbed = true;
  entity.scriptStatus = 'stopped';
  // Simulate entity being dragged: physics is active for drag servo
  entity.setPhysicsSimulationEnabled(true);

  // Poll again with updated revision
  await sync.poll();
  assert.deepEqual(actions, [], 'applyPlayback must not fire stop-scripts or start-scripts while wrench-grabbed');
});

test('entities stopped by wrench do not get restarted by polling after release', async () => {
  const { sync, created, actions } = harness('owner-1');
  await sync.poll();
  assert.equal(created.length, 1);
  const entity = created[0];

  // Grab with wrench: mark stopped and clear lease
  entity.isWrenchGrabbed = true;
  entity.serverDesiredRunState = 'stopped';
  entity.scriptStatus = 'stopped';
  entity.setPhysicsSimulationEnabled(true);

  // Release grab
  entity.isWrenchGrabbed = false;
  entity.setPhysicsSimulationEnabled(false);

  // Poll arrives with stale server state having desired_run_state 'running'
  actions.length = 0;
  await sync.poll();
  assert.deepEqual(actions, [], 'stale server poll must not restart an entity that was stopped locally');
  assert.equal(entity.scriptStatus, 'stopped');
  assert.equal(entity.isPhysicsSimulationEnabled(), false);
});

test('a snapshot-only server change updates the entity in place instead of rebuilding it', async () => {
  const overrides: Record<string, unknown> = { snapshot_digest: 'a'.repeat(64),
    execution_user_id: 'owner-1', execution_lease_expires_at: new Date(Date.now() + 8_000).toISOString() };
  const { sync, created, removed, restored } = harness('observer', overrides);
  await sync.poll();
  assert.equal(created.length, 1);
  const entity = created[0];
  assert.equal(entity.serverSnapshotDigest, 'a'.repeat(64));

  // The server publishes a new runtime snapshot while the definition is unchanged.
  (sync as any).client.getSnapshot = async () => ({
    position: [5, 40, 6],
    velocity: [1, 0, 0],
    nodes: [],
    bodies: [],
  });
  overrides.snapshot_digest = 'b'.repeat(64);
  await sync.poll();

  assert.equal(removed.length, 0, 'a snapshot-only change must not remove the entity');
  assert.equal(created.length, 1, 'the entity must not be rebuilt');
  assert.equal(restored.length, 1, 'the runtime snapshot must be applied in place');
  assert.deepEqual(restored[0].state.position, [5, 40, 6]);
  assert.equal(entity.serverSnapshotDigest, 'b'.repeat(64), 'the local digest must advance to the server one');
  assert.equal(entity.position.y, 40, 'the runtime pose is applied without a rebuild');
});

function savedRecord(entity: any) {
  return { publicId: entity.publicId, slot: {}, serverManaged: true, serverCanEdit: true,
    serverDesiredRunState: entity.serverDesiredRunState, serverRevision: entity.serverRevision,
    serverDefinitionDigest: definitionDigest, position: [1, 32, 2],
    physicsSimulationEnabled: entity.isPhysicsSimulationEnabled(), scriptStatus: entity.scriptStatus };
}

test('browser Start uses the atomically granted epoch without a second claim request', async () => {
  const { sync, created } = harness('owner-1', { desired_run_state: 'stopped', can_edit: true, execution_epoch: 1 });
  await sync.poll();
  const target = created[0];
  let requestedInstance: string | undefined;
  (sync as any).client.claimExecutionLeases = async () => { throw new Error('Start must not make a second claim'); };
  (sync as any).client.setRunState = async (_id: string, state: 'running' | 'stopped', _revision: number, instance: string) => {
    assert.equal(state, 'running'); requestedInstance = instance;
    return { ...record(), can_edit: true, revision: 2, execution_epoch: 2,
      execution_lease_expires_at: new Date(Date.now() + 8000).toISOString() };
  };
  await (sync as any).setRunState(target, 'running');
  assert.equal(requestedInstance, (sync as any).instanceId);
  assert.equal((sync as any).executionEpochs.get(target.publicId), 2);
  assert.equal(target.serverExecutesLocally, true);
});

test('another tab of the same author account is read-only while a live endpoint occupies the entity', async () => {
  const { sync, created } = harness('owner-1', { can_edit: true, execution_epoch: 2,
    execution_lease_expires_at: new Date(Date.now() + 8000).toISOString() });
  (sync as any).client.claimExecutionLeases = async () => [{ entity_id: record().id, granted: false,
    execution_epoch: 0, lease_expires_at: null }];
  await sync.poll();
  assert.equal(created[0].serverExecutesLocally, false);
  assert.equal(created[0].serverCanEdit, false);
  assert.equal(created[0].serverCanControl, false);
});

test('live pose takeover freezes the old executor and fences delayed older lease grants', async () => {
  const { sync, created } = harness('owner-1', { can_edit: true, execution_epoch: 1 });
  await sync.poll();
  const entity = created[0];
  (sync as any).contraptions.findActiveContraptionByPublicId = () => entity;
  sync.receivePose({ entity_id: entity.publicId, execution_epoch: 2, sequence: 1,
    revision: entity.serverRevision, definition_digest: entity.serverDefinitionDigest,
    lease_expires_at: new Date(Date.now() + 8000).toISOString(), bodies: [{ id: 'root',
      position: [1, 32, 2], quaternion: [0, 0, 0, 1], velocity: [0, 0, 0], angularVelocity: [0, 0, 0] }] });
  assert.equal(entity.serverExecutesLocally, false);
  assert.equal(entity.isPhysicsSimulationEnabled(), false);
  assert.equal(entity.serverCanControl, false);
  (sync as any).acceptLeases([{ entity_id: entity.publicId, granted: true, execution_epoch: 1,
    lease_expires_at: new Date(Date.now() + 8000).toISOString() }], Date.now());
  assert.equal((sync as any).leasedUntil.has(entity.publicId), false);
});

test('an executor checkpoint echo updates metadata without overwriting its current simulated pose', async () => {
  const overrides = { snapshot_digest: 'a'.repeat(64) };
  const { sync, created, restored } = harness('owner-1', overrides);
  await sync.poll();
  created[0].position.set(9, 40, 10);
  created[0].restoreRuntimeDecorations = () => assert.fail('executor must not rewind its current decorations');
  overrides.snapshot_digest = 'b'.repeat(64);
  (sync as any).client.getSnapshot = async () => ({ position: [1, 32, 2] });
  await sync.poll();
  assert.equal(restored.length, 0);
  assert.deepEqual(created[0].position.toArray(), [9, 40, 10]);
});

test('a remote checkpoint updates decorations while its live rigid-body timeline is preserved', async () => {
  const overrides = { snapshot_digest: 'a'.repeat(64), execution_epoch: 1,
    execution_user_id: 'owner-1', execution_lease_expires_at: new Date(Date.now() + 8_000).toISOString() };
  const { sync, created, restored } = harness('observer', overrides);
  await sync.poll();
  const entity = created[0];
  const values: any[] = [];
  entity.restoreRuntimeDecorations = (value: unknown) => values.push(value);
  entity.position.set(9, 40, 10);
  const internal = sync as any;
  internal.poseBuffers.set(entity.publicId, {
    frame: { execution_epoch: 1, bodies: [{ position: entity.position.toArray() }] }, receivedAt: Date.now(),
  });
  const decorations = [{ id: 'root', decorations: [{ id: 'panel', color: 123 }] }];
  internal.client.getSnapshot = async () => ({ position: [1, 32, 2], runtimeDecorations: decorations });
  overrides.snapshot_digest = 'b'.repeat(64);
  await sync.poll();
  assert.deepEqual(values, [decorations]);
  assert.equal(restored.length, 0);
  assert.deepEqual(entity.position.toArray(), [9, 40, 10]);
  internal.client.getSnapshot = async () => ({ position: [1, 32, 2] });
  overrides.snapshot_digest = 'c'.repeat(64);
  await sync.poll();
  assert.deepEqual(values, [decorations, []], 'a checkpoint without overrides clears old visual state');
});

test('an owner replica without a lease cannot autosave a stopped pose over a running entity', async t => {
  const { sync, created } = harness('owner-1');
  t.after(() => sync.stop());
  await sync.poll();
  const internal = sync as any;
  internal.leasedUntil.clear();
  sync.enforceExecutionLeases();
  let writes = 0;
  internal.client.checkpointBrowser = async () => { writes++; return record(); };
  internal.controller.encodeInventoryItem = () => definition;
  await internal.persistRecord(savedRecord(created[0]), false);
  assert.equal(writes, 0);
  assert.equal(created[0].serverDesiredRunState, 'running');
});

test('a leased executor can publish a script stop with its epoch, while stopped construction edits remain writable', async t => {
  const { sync, created } = harness('owner-1');
  t.after(() => sync.stop());
  await sync.poll();
  const internal = sync as any;
  internal.contraptions.findActiveContraptionByPublicId = () => created[0];
  internal.controller.encodeInventoryItem = () => definition;
  created[0].setPhysicsSimulationEnabled(false); // the script stopped itself
  const writes: any[] = [];
  internal.client.checkpointBrowser = async (_id: string, _revision: number, payload: unknown) => {
    writes.push(payload);
    return { ...record(), revision: 2, desired_run_state: 'stopped' };
  };
  await internal.persistRecord(savedRecord(created[0]), false);
  assert.equal(writes[0].desired_run_state, 'stopped');
  assert.equal(writes[0].execution_instance_id, internal.instanceId);
  assert.equal(writes[0].execution_epoch, 1);
  internal.leasedUntil.clear();
  const edited = { ...savedRecord(created[0]), position: [1, 33, 2] };
  await internal.persistRecord(edited, true);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].execution_instance_id, undefined);
});

test('a hanging list request cannot extend execution past the lease deadline', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const { sync, created, actions } = harness('owner-1');
  t.after(() => sync.stop());
  await sync.poll();
  (sync as any).client.list = () => new Promise(() => {});
  void sync.poll();
  const position = created[0].position.clone();
  t.mock.timers.tick(8_001);
  assert.equal(created[0].serverExecutesLocally, false);
  assert.equal(created[0].scriptStatus, 'stopped');
  assert.equal(created[0].isPhysicsSimulationEnabled(), false);
  assert.deepEqual(created[0].position, position);
  assert.deepEqual(actions, [], 'lease expiry freezes without resetting the construction');
});

test('a newly adopted entity waits for its first lease without disabling stopped wrench edits', async t => {
  const { sync, created } = harness('owner-1');
  t.after(() => sync.stop());
  await sync.poll();
  const internal = sync as any;
  internal.leasedUntil.clear();
  internal.contraptions.findActiveContraptionByPublicId = () => created[0];
  const entity = created[0];
  const position = entity.position.clone();
  internal.adoptServerIdentity(entity.publicId, record());
  assert.equal(entity.serverExecutesLocally, false);
  assert.equal(entity.isPhysicsSimulationEnabled(), false);
  assert.deepEqual(entity.position, position);

  entity.serverDesiredRunState = 'stopped';
  entity.isWrenchGrabbed = true;
  entity.setPhysicsSimulationEnabled(true);
  sync.enforceExecutionLeases();
  assert.equal(entity.isPhysicsSimulationEnabled(), true, 'stopped construction editing needs no execution lease');
});

test('stale polls cannot downgrade acknowledged revisions or replace newer definitions', async t => {
  const { sync, created, removed, overrides } = harness('owner-1');
  t.after(() => sync.stop());
  await sync.poll();
  (sync as any).applyServerMetadata(record().id, { ...record(), revision: 3 });
  // The harness looks up active instances through the same array fallback as poll.
  created[0].serverRevision = 3;
  overrides.revision = 2;
  overrides.definition_digest = 'a'.repeat(64);
  await sync.poll();
  assert.equal(created[0].serverRevision, 3);
  assert.equal(removed.length, 0);
});

test('snapshot downloads recheck revision after a newer checkpoint is acknowledged', async t => {
  const { sync, created, restored, overrides } = harness('owner-1');
  t.after(() => sync.stop());
  await sync.poll();
  const internal = sync as any;
  internal.contraptions.findActiveContraptionByPublicId = () => created[0];
  let complete!: (value: any) => void;
  let downloading!: () => void;
  const started = new Promise<void>(resolve => { downloading = resolve; });
  internal.client.getSnapshot = () => { downloading(); return new Promise(resolve => { complete = resolve; }); };
  overrides.revision = 2;
  overrides.snapshot_digest = 'b'.repeat(64);
  const pending = sync.poll();
  await started;
  internal.applyServerMetadata(record().id, { ...record(), revision: 3, snapshot_digest: 'c'.repeat(64) });
  complete({ position: [999, 32, 2] });
  await pending;
  assert.equal(restored.length, 0);
  assert.equal(created[0].serverRevision, 3);
  assert.equal(created[0].serverSnapshotDigest, 'c'.repeat(64));
});

test('failed definition downloads retain the existing entity and its local edits', async t => {
  const { sync, created, removed, overrides } = harness('owner-1');
  t.after(() => sync.stop());
  await sync.poll();
  created[0].position.y = 45;
  overrides.revision = 2;
  overrides.definition_digest = 'b'.repeat(64);
  (sync as any).client.getDefinition = async () => { throw new Error('temporarily unavailable'); };
  await sync.poll();
  assert.equal(removed.length, 0);
  assert.equal(created.length, 1);
  assert.equal(created[0].position.y, 45);
});

for (const releasedBeforeDownload of [false, true]) {
  test(`a snapshot started before a wrench drag cannot overwrite it (${releasedBeforeDownload ? 'released' : 'held'})`, async t => {
    const { sync, created, restored, overrides } = harness('owner-1', { desired_run_state: 'stopped' });
    t.after(() => sync.stop());
    await sync.poll();
    const internal = sync as any;
    const entity = created[0];
    let complete!: (value: any) => void;
    let downloading!: () => void;
    const started = new Promise<void>(resolve => { downloading = resolve; });
    internal.client.getSnapshot = () => { downloading(); return new Promise(resolve => { complete = resolve; }); };
    overrides.revision = 2;
    overrides.snapshot_digest = 'b'.repeat(64);
    overrides.desired_run_state = 'running';
    const pending = sync.poll();
    await started;
    entity.isWrenchGrabbed = !releasedBeforeDownload;
    entity.wrenchManipulationRevision = 1;
    entity.scriptStatus = 'stopped';
    entity.position.set(9, 40, 10);
    complete({ position: [999, 32, 2] });
    await pending;
    assert.equal(restored.length, 0);
    assert.deepEqual(entity.position.toArray(), [9, 40, 10]);
    assert.equal(entity.serverSnapshotDigest, overrides.snapshot_digest, 'the ignored old checkpoint is not retried');
    assert.equal(entity.serverDesiredRunState, 'stopped', 'the old checkpoint must not restart the released entity');
    assert.equal(entity.isPhysicsSimulationEnabled(), false);
  });
}

test('a definition download defers replacement while its entity is held by the wrench', async t => {
  const { sync, created, removed, overrides } = harness('owner-1', { desired_run_state: 'stopped' });
  t.after(() => sync.stop());
  await sync.poll();
  const internal = sync as any;
  const entity = created[0];
  let complete!: (value: any) => void;
  let downloading!: () => void;
  const started = new Promise<void>(resolve => { downloading = resolve; });
  internal.client.getDefinition = () => { downloading(); return new Promise(resolve => { complete = resolve; }); };
  overrides.revision = 2;
  overrides.definition_digest = 'b'.repeat(64);
  const pending = sync.poll();
  await started;
  entity.isWrenchGrabbed = true;
  entity.wrenchManipulationRevision = 1;
  complete(definition);
  await pending;
  assert.equal(removed.length, 0);
  assert.equal(created.length, 1);
  assert.equal(entity.serverDefinitionDigest, definitionDigest, 'a deferred definition must not be marked applied');
  internal.client.getDefinition = async () => definition;
  await sync.poll();
  assert.equal(removed.length, 0, 'subsequent polls must also retain a held entity');
  entity.isWrenchGrabbed = false;
  await sync.poll();
  assert.equal(removed.length, 1, 'the definition can be reconciled after release');
});

test('delayed realtime poses cannot restart or move a locally stopped wrench target', async t => {
  const { sync, created } = harness('owner-1', { desired_run_state: 'stopped', execution_epoch: 2 });
  t.after(() => sync.stop());
  await sync.poll();
  const internal = sync as any;
  const entity = created[0];
  internal.contraptions.findActiveContraptionByPublicId = () => entity;
  let applied = 0;
  entity.applyReplicaBodyPoses = () => { applied++; };
  const pose = {
    entity_id: entity.publicId, execution_epoch: 2, sequence: 1,
    revision: entity.serverRevision, definition_digest: entity.serverDefinitionDigest,
    lease_expires_at: new Date(Date.now() + 8000).toISOString(), bodies: [{ id: 'root',
      position: [999, 32, 2], quaternion: [0, 0, 0, 1], velocity: [0, 0, 0], angularVelocity: [0, 0, 0] }]
  };
  entity.isWrenchGrabbed = true;
  entity.setPhysicsSimulationEnabled(true);
  sync.receivePose(pose);
  sync.updateReplicaPoses(0.05);
  sync.enforceExecutionLeases();
  assert.equal(applied, 0);
  assert.equal(entity.serverDesiredRunState, 'stopped');
  assert.equal(entity.isPhysicsSimulationEnabled(), true, 'manual physics must stay active while held');
  // A newer running record arriving while held must not change local drag intent.
  internal.applyRecordMetadata(entity, { ...record(), revision: 2, execution_epoch: 2 });
  sync.enforceExecutionLeases();
  assert.equal(entity.serverDesiredRunState, 'stopped');
  assert.equal(entity.isPhysicsSimulationEnabled(), true);
  entity.isWrenchGrabbed = false;
  entity.setPhysicsSimulationEnabled(false);
  sync.receivePose({ ...pose, sequence: 2, revision: 2 });
  sync.updateReplicaPoses(0.05);
  assert.equal(applied, 0, 'late packets must not rewind the released pose either');
  // A genuinely newer server start is still allowed once manual editing ends.
  sync.receivePose({ ...pose, sequence: 3, revision: 3 });
  sync.updateReplicaPoses(0.05);
  assert.equal(applied, 1);
});

test('pose-only checkpoints encode a frozen definition once and coalesce a blocked writer', async t => {
  const { sync, created } = harness('owner-1', { desired_run_state: 'stopped', can_edit: true });
  t.after(() => sync.stop());
  await sync.poll();
  const internal = sync as any;
  internal.contraptions.findActiveContraptionByPublicId = () => created[0];
  let encodes = 0;
  internal.controller.encodeInventoryItem = () => { encodes++; return definition; };
  let enter!: () => void;
  let unblock!: () => void;
  const entered = { promise: new Promise<void>(resolve => { enter = resolve; }), resolve: () => enter() };
  const release = { promise: new Promise<void>(resolve => { unblock = resolve; }), resolve: () => unblock() };
  const writes: any[] = [];
  internal.client.checkpointBrowser = async (_id: string, revision: number, payload: any) => {
    writes.push(payload);
    if (writes.length === 1) { entered.resolve(); await release.promise; }
    return { ...record(), revision: revision + 1, desired_run_state: 'stopped' };
  };
  const slot = Object.freeze({});
  const first = internal.queueSave({ ...savedRecord(created[0]), slot, position: [1, 32, 2] });
  await entered.promise;
  for (let y = 33; y < 100; y++) {
    internal.queueSave({ ...savedRecord(created[0]), slot, position: [1, y, 2] });
  }
  assert.equal(internal.pendingSaves.size, 1);
  release.resolve();
  await first;
  assert.equal(encodes, 1);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].snapshot.position[1], 99);
  assert.equal(writes[1].definition, undefined);
  await internal.queueSave({ ...savedRecord(created[0]), slot: Object.freeze({ name: 'Edited' }), position: [1, 99, 2] });
  assert.equal(encodes, 2, 'a changed definition must be re-encoded');
});

test('Stop and Start keep the world definition digest stable and live checkpoints omit definition bytes', async t => {
  const { sync, created } = harness('owner-1', { desired_run_state: 'stopped', can_edit: true });
  t.after(() => sync.stop());
  await sync.poll();
  const internal = sync as any;
  const entity = created[0];
  internal.contraptions.findActiveContraptionByPublicId = () => entity;
  internal.controller.encodeInventoryItem = (_kind: string, value: object) =>
    new TextEncoder().encode(JSON.stringify(value));
  const stopped = Object.freeze({ name: 'Orb', enabled: [{ id: 'root', enabled: false }, { id: 'fan', enabled: false }] });
  const running = Object.freeze({ name: 'Orb', enabled: [{ id: 'root', enabled: true }, { id: 'fan', enabled: true }] });
  const saved = await internal.encodeDefinition(stopped);
  const restarted = await internal.encodeDefinition(running);
  assert.equal(saved.digest, restarted.digest);
  assert.equal(stopped.enabled[0].enabled, false, 'encoding must not change live playback or frozen input');
  entity.serverDefinitionDigest = saved.digest;
  entity.serverDesiredRunState = 'running';
  internal.leasedUntil.set(entity.publicId, Date.now() + 60_000);
  internal.executionEpochs.set(entity.publicId, 1);
  const writes: any[] = [];
  internal.client.checkpointBrowser = async (_id: string, revision: number, payload: any) => {
    writes.push(payload);
    assert.equal(payload.definition, undefined, 'a live pose update must not submit a changed definition');
    return { ...record(), revision: revision + 1, definition_digest: saved.digest };
  };
  await internal.persistRecord({ ...savedRecord(entity), slot: running, serverDesiredRunState: 'running' }, false);
  assert.equal(writes.length, 1);
  entity.serverDefinitionDigest = 'legacy-disabled-mask';
  await internal.persistRecord({ ...savedRecord(entity), slot: running,
    position: [1, 33, 2], serverDesiredRunState: 'running' }, false);
  assert.equal(writes.length, 2, 'older persisted playback masks also allow pose-only checkpoints');
  const edited = await internal.encodeDefinition(Object.freeze({ ...running, name: 'Edited orb' }));
  assert.notEqual(edited.digest, saved.digest, 'actual authored edits still change the digest');
});

test('coalesced create retries retain the original operation body then checkpoint the latest pose', async t => {
  const { sync } = harness('owner-1');
  t.after(() => sync.stop());
  const internal = sync as any;
  const localId = 'ent_local';
  const entity: any = { publicId: localId };
  internal.contraptions.findActiveContraptionByPublicId = (id: string) => entity.publicId === id ? entity : null;
  internal.enforceExecutionLeases = () => {};
  internal.controller.encodeInventoryItem = () => definition;
  const creates: any[] = [];
  const checkpoints: any[] = [];
  internal.client.createBrowser = async (payload: any, operation: string) => {
    creates.push({ payload, operation });
    if (creates.length === 1) throw new Error('lost reply');
    return { ...record(), desired_run_state: 'stopped', can_edit: true };
  };
  internal.client.checkpointBrowser = async (_id: string, revision: number, payload: any) => {
    checkpoints.push(payload);
    return { ...record(), revision: revision + 1, desired_run_state: 'stopped' };
  };
  t.mock.method(console, 'warn', () => {});
  const saved = { publicId: localId, slot: Object.freeze({}), position: [1, 2, 3], physicsSimulationEnabled: false };
  await internal.queueSave(saved);
  await internal.queueSave({ ...saved, position: [1, 9, 3] });
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[1], creates[0]);
  assert.equal(checkpoints.length, 1);
  assert.equal(checkpoints[0].snapshot.position[1], 9);
  assert.equal(entity.publicId, record().id);
});

test('L0 dynamic entity claims L1 physics lease only on wake, skips periodic checkpoints, and releases on sleep', async t => {
  const { sync, created } = harness('owner-1', { desired_run_state: 'stopped', can_edit: true, execution_lease_kind: 'none' });
  t.after(() => sync.stop());
  const internal = sync as any;
  let sleeping = false;
  internal.contraptions.physics = { isSleeping: () => sleeping };
  const sentPoses: any[] = [];
  internal.realtime = { sendEntityPose: (pose: unknown) => sentPoses.push(pose) };
  const claimCalls: any[] = [];
  internal.client.claimExecutionLeases = async (_instance: string, codeIds: string[], options?: any) => {
    claimCalls.push({ codeIds, options });
    return [{
      entity_id: record().id,
      granted: true,
      lease_kind: 'physics',
      execution_epoch: 3,
      executor_name: 'Alice',
      lease_expires_at: new Date(Date.now() + 8_000).toISOString(),
    }];
  };
  await sync.poll();
  const entity = created[0];
  entity.bodyType = 'dynamic';
  entity.rootComponentId = 'root';
  entity.velocity = new THREE.Vector3(0, 0, 0);
  entity.angularVelocity = new THREE.Vector3(0, 0, 0);
  const rootBody = {
    id: 'root',
    type: 'dynamic',
    position: entity.position,
    quaternion: entity.quaternion,
    velocity: entity.velocity,
    angularVelocity: entity.angularVelocity,
  };
  entity.rigidBodies = new Map([['root', rootBody]]);
  internal.contraptions.findActiveContraptionByPublicId = () => entity;
  const frozenSlot = Object.freeze({});
  internal.contraptions.captureContraptionForStreaming = () => ({
    ...savedRecord(entity),
    serverExecutionEpoch: entity.serverExecutionEpoch,
    slot: frozenSlot,
    position: entity.position.toArray(),
  });
  internal.controller.encodeInventoryItem = () => definition;
  const checkpoints: any[] = [];
  internal.client.checkpointBrowser = async (_id: string, revision: number, payload: any) => {
    checkpoints.push(payload);
    return {
      ...record(),
      revision: revision + 1,
      desired_run_state: 'stopped',
      can_edit: true,
      execution_lease_kind: payload.release_execution_lease ? 'none' : 'physics',
      execution_epoch: payload.release_execution_lease ? 4 : 3,
    };
  };

  // Resting L0 dynamic entity keeps local physics enabled for frame-0 response without claiming L1.
  sync.enforceExecutionLeases();
  assert.equal(entity.isPhysicsSimulationEnabled(), true);
  sync.publishPoses();
  assert.equal(claimCalls.length, 0, 'resting L0 dynamic entity must not claim L1 lease');

  // Wake motion triggers L1 physics lease claim and pose streaming.
  entity.velocity.set(0, -1.5, 0);
  sync.publishPoses();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(claimCalls.length, 1);
  assert.deepEqual(claimCalls[0], { codeIds: [], options: { physicsEntityIds: [entity.publicId] } });
  assert.equal(entity.serverExecutesLocally, true);
  assert.equal(entity.serverExecutionLeaseKind, 'physics');
  sync.publishPoses();
  assert.equal(sentPoses.length, 1);
  assert.equal(sentPoses[0].execution_epoch, 3);

  // Routine 6s pose-only checkpoint is skipped while holding active L1 physics lease.
  entity.position.set(2, 30, 3);
  await internal.persistRecord({ ...savedRecord(entity), slot: frozenSlot, position: [2, 30, 3] }, false);
  assert.equal(checkpoints.length, 0, 'periodic pose-only checkpoints are skipped during active L1 physics');

  // Sleep triggers one resting checkpoint with release_execution_lease: true and returns to L0.
  sleeping = true;
  sync.publishPoses();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(checkpoints.length, 1);
  assert.equal(checkpoints[0].release_execution_lease, true);
  assert.equal(entity.serverExecutesLocally, false);
  assert.equal(entity.serverExecutionLeaseKind, 'none');
  assert.equal(entity.isPhysicsSimulationEnabled(), true, 'back at L0, local dynamic physics stays ready for frame-0 impacts');
});

test('remote L1 physics stream projects poses while keeping control and editing preemptible, and moving Stop downgrades L2 to L1', async t => {
  const { sync, created } = harness('observer-2', {
    desired_run_state: 'stopped',
    can_control: true,
    can_edit: true,
    execution_user_id: 'owner-1',
    execution_lease_kind: 'physics',
    execution_epoch: 2,
    execution_lease_expires_at: new Date(Date.now() + 8_000).toISOString(),
  });
  t.after(() => sync.stop());
  const internal = sync as any;
  await sync.poll();
  const entity = created[0];
  entity.bodyType = 'dynamic';
  internal.contraptions.findActiveContraptionByPublicId = () => entity;
  assert.equal(entity.serverExecutionLeaseKind, 'physics');
  assert.equal(entity.serverCanControl, true, 'L1 physics lease never locks Start/Stop control');
  assert.equal(entity.serverCanEdit, true, 'L1 physics lease never locks authored edits');
  assert.equal(entity.isPhysicsSimulationEnabled(), false, 'remote L1 freezes local solver to project incoming poses');

  let applied = 0;
  entity.applyReplicaBodyPoses = () => { applied++; };
  sync.receivePose({
    entity_id: entity.publicId,
    execution_epoch: 2,
    sequence: 1,
    revision: entity.serverRevision,
    definition_digest: entity.serverDefinitionDigest,
    lease_expires_at: new Date(Date.now() + 8_000).toISOString(),
    lease_kind: 'physics',
    bodies: [{ id: 'root', position: [3, 28, 4], quaternion: [0, 0, 0, 1], velocity: [1, 0, 0], angularVelocity: [0, 0, 0] }],
  });
  assert.equal(entity.serverDesiredRunState, 'stopped');
  assert.equal(entity.serverCanControl, true);
  sync.updateReplicaPoses(0.05);
  assert.equal(applied, 1, 'L1 physics frames project onto stopped replica entities');

  // Preempt L1 with L2 Start, then Stop while moving dynamically to verify L2 -> L1 downgrade.
  const runStateCalls: any[] = [];
  internal.client.setRunState = async (_id: string, state: 'running' | 'stopped', _rev: number, _inst: string, _ep?: number, stopPose?: any, opts?: any) => {
    runStateCalls.push({ state, stopPose, opts });
    if (state === 'running') {
      return {
        ...record(),
        can_control: true,
        can_edit: true,
        desired_run_state: 'running',
        execution_user_id: 'observer-2',
        execution_lease_kind: 'code',
        execution_epoch: 3,
        revision: 2,
        execution_lease_expires_at: new Date(Date.now() + 8_000).toISOString(),
      };
    }
    return {
      ...record(),
      can_control: true,
      can_edit: true,
      desired_run_state: 'stopped',
      execution_user_id: 'observer-2',
      execution_lease_kind: 'physics',
      execution_epoch: 3,
      revision: 3,
      execution_lease_expires_at: new Date(Date.now() + 8_000).toISOString(),
    };
  };
  await internal.setRunState(entity, 'running');
  assert.equal(entity.serverExecutesLocally, true);
  assert.equal(entity.serverExecutionLeaseKind, 'code');

  entity.velocity = new THREE.Vector3(4, 0, 0);
  entity.rigidBodies = new Map([['root', { id: 'root', type: 'dynamic', velocity: entity.velocity, angularVelocity: new THREE.Vector3() }]]);
  await internal.setRunState(entity, 'stopped');
  assert.deepEqual(runStateCalls[1], { state: 'stopped', stopPose: undefined, opts: { retainPhysicsLease: true } });
  assert.equal(entity.serverDesiredRunState, 'stopped');
  assert.equal(entity.serverExecutesLocally, true);
  assert.equal(entity.serverExecutionLeaseKind, 'physics');
  assert.equal(entity.isPhysicsSimulationEnabled(), true);
});


for (const reason of ['sleep', 'timeout', 'exit', 'unload'] as const) {
  test(`a moving child acquires physics and checkpoints its last pose on ${reason}`, async t => {
    const { sync } = harness('owner-1');
    const internal = sync as any;
    const scene = new THREE.Scene();
    const world = new World(scene);
    const manager = new ContraptionManager(scene, world, null, null);
    const physics = await loadRapierPhysics(world);
    manager.setPhysics(physics);
    const entity = new Contraption('rig', ['base', 'arm'].map((entityId, i) =>
      ({ entityId, localX: i * 3, localY: 0, localZ: 0, block: 1 })), new THREE.Vector3(40, 180, 40), scene,
      { rootComponentId: 'base', bodyType: reason === 'timeout' ? 'dynamic' : 'kinematic', useGravity: false,
        childEntities: [{ id: 'arm', parentId: 'base', bodyType: 'dynamic', pivot: [3, 0, 0], useGravity: true }] });
    t.after(() => {
      sync.stop();
      if (manager.contraptions.includes(entity)) entity.dispose();
      physics.dispose();
    });
    const id = record().id;
    Object.assign(entity, { publicId: id, serverManaged: true, serverRevision: 1, serverDesiredRunState: 'stopped',
      serverCanEdit: true, serverCanControl: true, serverExecutionMode: 'browser', serverExecutionLeaseKind: 'none',
      serverDefinitionDigest: definitionDigest });
    manager.registerContraption(entity);
    internal.contraptions = manager;
    internal.controller.encodeInventoryItem = () => definition;
    manager.setRemoteEntityPersistence({ save: (state, options) => internal.queueSave(state, options) });
    const claims: any[] = [], checkpoints: any[] = [];
    internal.client.claimExecutionLeases = async (_: string, code: string[], options: unknown) => {
      claims.push({ code, options });
      return [{ entity_id: id, granted: true, lease_kind: 'physics', execution_epoch: 3,
        lease_expires_at: new Date(Date.now() + 8000).toISOString() }];
    };
    let submitted!: () => void;
    const request = new Promise<void>(resolve => { submitted = resolve; });
    let acknowledge!: () => void;
    const receipt = new Promise<void>(resolve => { acknowledge = resolve; });
    internal.client.checkpointBrowser = async (_: string, revision: number, payload: any) => {
      checkpoints.push(payload);
      submitted();
      await receipt;
      return { ...record(), revision: revision + 1, desired_run_state: 'stopped', can_edit: true,
        execution_lease_kind: 'none', execution_epoch: 4 };
    };
    const child = entity.getRigidBody('arm')!;
    const y = child.position.y;
    entity.setPhysicsSimulationEnabled(false);
    sync.enforceExecutionLeases();
    assert.equal(entity.isPhysicsSimulationEnabled(), true);
    manager.update(.05, null);
    assert.ok(child.position.y < y);
    assert.equal(entity.velocity.lengthSq(), 0);
    sync.publishPoses();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(claims, [{ code: [], options: { physicsEntityIds: [id] } }]);
    const expected = child.position.toArray();
    if (reason === 'exit') {
      internal.previousAoiIds.add(id);
      internal.removeEntitiesOutsideAoi(new Set(), { x: 900, z: 900 }, 1000);
    } else if (reason === 'unload') {
      assert.equal(manager.unloadContraption(entity), true);
    } else {
      if (reason === 'sleep') t.mock.method(physics, 'isSleeping', () => true);
      else internal.physicsActiveSince.set(id, Date.now() - 45_100);
      sync.publishPoses();
      sync.publishPoses();
    }
    await Promise.race([request, internal.saveChains.get(id)]);
    assert.equal(checkpoints.length, 1);
    assert.equal(checkpoints[0].release_execution_lease, true);
    assert.equal(checkpoints[0].execution_epoch, 3);
    const saved = checkpoints[0].snapshot.bodies.find((body: any) => body.id === 'arm');
    assert.deepEqual(saved.position, expected);
    assert.equal(saved.velocity[1] === 0, reason === 'sleep');
    assert.equal(internal.leaseKinds.get(id), 'physics', 'retain authority until the checkpoint commits');
    acknowledge();
    await internal.saveChains.get(id);
    assert.equal(internal.leaseKinds.has(id), false);
    assert.equal(claims.length, 1, 'no separate uncheckpointed release');
  });
}

test('a failed preflight never requests an execution lease', async t => {
  const { sync } = harness('owner-1');
  const internal = sync as any;
  const entity = new Contraption('rig', [{ localX: 0, localY: 0, localZ: 0, block: 1 }],
    new THREE.Vector3(), new THREE.Scene(), { rootComponentId: 'base' });
  t.after(() => { sync.stop(); entity.dispose(); });
  entity.setNodeScriptDraft('base', 'const bad: MissingType = 1;');
  let starts = 0;
  internal.client.setRunState = async () => { starts++; };
  await assert.rejects(internal.setRunState(entity, 'running'), /Compile error.*base/);
  assert.equal(starts, 0);
  assert.equal(entity.scriptStatus, 'stopped');
});


test('a rejected disassembly stays separate from ordinary deletion retries during a poll', async t => {
  const { sync } = harness('owner-1');
  const internal = sync as any;
  t.after(() => sync.stop());
  let deletes = 0;
  internal.client.delete = async () => { deletes++; };
  internal.client.list = async () => ({ items: [], truncated: false });
  internal.client.disassemble = async () => {
    internal.lastCheckpointAt = 0;
    await sync.poll();
    throw new Error('Occupied');
  };
  await assert.rejects(internal.queueDelete(record().id, true, { revision: 1, epoch: 0, placements: [] }), /Occupied/);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(deletes, 0);
  assert.equal(internal.deletedEntityIds.has(record().id), false);
  assert.equal(internal.deletingKeys.has(record().id), false);
});

test('an automatically resumed invalid script releases the current code lease once', async t => {
  const { sync, created } = harness('owner-1', { can_edit: true });
  const internal = sync as any;
  t.after(() => sync.stop());
  await sync.poll();
  const target = created[0];
  Object.assign(target, { scriptStatus: 'stopped', nodeScriptErrors: new Map([['arm', 'bad type']]),
    hasRunnableScripts: () => true, getScriptCompileFailure: () => ({ id: 'arm', message: 'bad type' }) });
  const requests: any[] = [];
  internal.client.setRunState = async (...args: any[]) => {
    requests.push(args);
    return { ...record(), desired_run_state: 'stopped', execution_lease_kind: 'none', revision: 2, execution_epoch: 4 };
  };
  const epoch = internal.executionEpochs.get(target.publicId);
  sync.enforceExecutionLeases();
  sync.enforceExecutionLeases();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  assert.equal(requests[0][1], 'stopped');
  assert.equal(requests[0][4], epoch);
  assert.equal(target.serverDesiredRunState, 'stopped');
  assert.equal(internal.leaseKinds.has(target.publicId), false);
});


test('Hammer cannot publish a running create while a child is failing compilation', async t => {
  const { sync } = harness('owner-1');
  const internal = sync as any;
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, null, null, null);
  const entity = new Contraption('new', [0, 1].map(localX => ({ localX, localY: 0, localZ: 0, block: 1 })),
    new THREE.Vector3(1, 32, 2), scene, { rootComponentId: 'base' });
  t.after(() => { sync.stop(); entity.dispose(); });
  assert.ok(entity.createChildEntity('base', [entity.blocks[1]], 'arm'));
  manager.registerContraption(entity);
  internal.contraptions = manager;
  internal.controller.encodeInventoryItem = () => definition;
  const created: any[] = [];
  internal.client.createBrowser = async (payload: any) => {
    created.push(payload);
    return { ...record(), desired_run_state: 'stopped', can_edit: true };
  };
  entity.setNodeScript('base', 'ctx.log("parent");');
  entity.setNodeScript('arm', 'const invalid: MissingType = 1;');
  entity.enableAllNodeScripts();
  await internal.queueSave(manager.captureContraptionForStreaming(entity));
  assert.equal(created.length, 1);
  assert.equal(created[0].desired_run_state, 'stopped');
  assert.equal(created[0].snapshot.scriptStatus, 'stopped');
  assert.equal(entity.tickCount, 0);
});

for (const failure of ['save-503', 'delete', 'disassemble'] as const) {
  test('review: Start after a failed ' + failure + ' respects pending changes', async t => {
    const { sync, created } = harness('owner-1', { desired_run_state: 'stopped', can_edit: true });
    t.after(() => sync.stop());
    await sync.poll();
    const internal = sync as any;
    const target = created[0];
    const starts: number[] = [];
    internal.client.setRunState = async (_id: string, _state: string, revision: number) => {
      starts.push(revision);
      return {
        ...record(), revision: revision + 1, execution_epoch: 2,
        execution_lease_expires_at: new Date(Date.now() + 8000).toISOString(),
      };
    };
    if (failure === 'save-503') {
      internal.persistRecord = async () => {
        throw new SpaceEntityApiError(503, 'HTTP_503', 'simulated unavailability', null);
      };
      await internal.queueSave({
        publicId: target.publicId, serverManaged: true, serverCanEdit: true, slot: {},
      }, { definitionChanged: true }).catch(() => {});
      await internal.setRunState(target, 'running').catch(() => {});
      assert.deepEqual(starts, [], 'do not start an older definition after a failed save');
    } else {
      internal.client.delete = async () => { throw new Error('delete failed'); };
      internal.client.disassemble = async () => { throw new Error('Occupied'); };
      const request = failure === 'disassemble' ? { revision: 1, epoch: 0, placements: [] } : undefined;
      await assert.rejects(internal.queueDelete(target.publicId, true, request));
      await internal.setRunState(target, 'running');
      assert.deepEqual(starts, [1]);
    }
  });
}

test('transient save retries keep the newest pose and do not pause unrelated entities', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  const { sync } = harness('owner-1');
  t.after(() => sync.stop());
  const internal = sync as any;
  const writes: string[] = [];
  internal.persistRecord = async (value: any, changed: boolean) => {
    writes.push([value.publicId, value.position[0], changed].join('/'));
    if (writes.length === 1) throw new SpaceEntityApiError(503, 'HTTP_503', 'offline', null);
  };
  const a = { publicId: 'entity-a', slot: {}, position: [1, 1, 1] };
  await internal.queueSave(a);
  await internal.queueSave({ ...a, position: [2, 1, 1] }, { definitionChanged: false });
  await internal.queueSave({ ...a, publicId: 'entity-b' });
  assert.deepEqual(writes, ['entity-a/1/true', 'entity-b/1/true']);
  t.mock.timers.tick(1000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(writes[2], 'entity-a/2/true');
  assert.equal(internal.pendingSaves.size, 0);
  assert.equal(internal.saveFailures.size, 0);
});
