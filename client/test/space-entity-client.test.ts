import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CheckpointEntityRequest,
  CreateEntityRequest,
} from '@entropydrop/space-engine/generated/space_api.ts';
import {
  SpaceEntityApiError,
  SpaceEntityClient,
} from '../src/bootstrap/SpaceEntityClient.ts';
import { hostingList, hostingStatus } from './hosting-fixtures.ts';


const definition = Uint8Array.from([8, 4, 26, 0]);
const definitionDigest = '0caed08c0cdfe078464c77fbc4032b985d9757db85e8fac65733d57ee7fb5917';
const snapshot = new TextEncoder().encode('{"position":[1,32,2]}');
const snapshotDigest = '8ac8c3d59ef8d0cb5704fde86de4e635578b7f9fa8f32536d2fdf9572e3df2c2';

test('429 errors preserve Retry-After seconds and dates, including non-JSON gateway responses', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  for (const [header, expected] of [
    ['1482', 1_482_000], [new Date(Date.now() + 30_000).toUTCString(), 30_000],
    ['0', 0], ['', null], ['invalid', null], ['-1', null],
  ] as const) {
    for (const body of ['{"detail":"Too many requests."}', '<html>Too many requests</html>']) {
      const client = new SpaceEntityClient('https://api.test', 'token', 'world-1',
        (async () => new Response(body, { status: 429, headers: { 'Retry-After': header } })) as typeof fetch);
      await assert.rejects(() => client.list(1, 2, 100), (error: any) => {
        assert.ok(error instanceof SpaceEntityApiError);
        assert.equal(error.status, 429);
        assert.equal(error.retryAfterMs, expected);
        return true;
      });
    }
  }
});

test('entity identity display fields accept older servers, validate names, and reject invalid expiry', async () => {
  let record: any = entity();
  const client = new SpaceEntityClient('https://api.test', 'token', 'world-1',
    (async () => new Response(JSON.stringify({ items: [record], limit: 256, truncated: false }))) as typeof fetch);
  assert.equal((await client.list(1, 2, 100)).items.length, 1);
  record = entity({ owner_name: 'Alice', executor_name: 'Alice', execution_lease_expires_at: '2026-09-15T10:00:00Z' });
  assert.equal((await client.list(1, 2, 100)).items[0].executor_name, 'Alice');
  for (const fields of [{ owner_name: {} }, { executor_name: 'x'.repeat(101) }, { execution_lease_expires_at: 'bad' }]) {
    record = entity(fields);
    await assert.rejects(() => client.list(1, 2, 100), /Invalid Space world entity response/);
  }
});

function entity(overrides: Record<string, unknown> = {}) {
  return {
    id: '3cd7daba-d196-44e8-a433-cf139258f617',
    world_id: 'world-1',
    owner_user_id: 'owner-1',
    name: 'Walker',
    schema_version: 8,
    definition_digest: definitionDigest,
    definition_size_bytes: definition.byteLength,
    definition_url: '/ignored/untrusted/path',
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
    ...overrides,
  };
}

test('player clicks authenticate without requiring a source entity execution lease', async () => {
  const click: import('@entropydrop/space-engine/scripting/ScriptProtocol.ts').ScriptClickedBlock = {
    eventId: 'click-1', entityId: entity().id, playerId: 'local', nodeId: 'door',
    kind: 'decoration', position: [0, 0, 0], size: null, decorationId: 'handle', point: [1, 2, 3], localPoint: [0, 0, 0.5],
  };
  const client = new SpaceEntityClient('https://api.test', 'token', 'world-1', (async (url, options) => {
    assert.ok(String(url).endsWith(`/${entity().id}/clicked-block`));
    assert.equal(options?.method, 'POST');
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('Authorization'), 'Bearer token');
    assert.equal(headers.get('Idempotency-Key'), click.eventId);
    assert.equal(headers.get('Entity-Target-Execution-Epoch'), '7');
    assert.equal(headers.has('Entity-Execution-Instance'), false);
    assert.deepEqual(JSON.parse(String(options?.body)), click);
    return new Response(JSON.stringify({ message_id: click.eventId, status: 'routed' }), { status: 202 });
  }) as typeof fetch);
  assert.deepEqual(await client.sendClickedBlock(entity().id, click, 7), { ok: true, messageId: click.eventId, deliveryStatus: 'routed' });
  for (const epoch of [0, -1, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(client.sendClickedBlock(entity().id, click, epoch), { code: 'ENTITY_CLICK_EXECUTION_EPOCH_INVALID' });
  }
});

test('SpaceEntityClient lists, verifies definitions, creates, and changes run state with auth', async () => {
  const calls: Array<{ url: string; options: RequestInit }> = [];
  const fetchImpl = async (url: string | URL | Request, options: RequestInit = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('/definition?digest=')) return new Response(definition, { status: 200 });
    if (String(url).endsWith('/snapshot')) return new Response(snapshot, { status: 200 });
    if (String(url).endsWith('/execution-leases')) {
      const request = JSON.parse(String(options.body));
      return new Response(JSON.stringify({
        instance_id: request.instance_id,
        lease_seconds: 8,
        items: [{
          entity_id: entity().id,
          granted: true,
          execution_epoch: 1,
          lease_expires_at: '2099-09-03T00:00:00+00:00',
        }],
      }), { status: 200 });
    }
    if (String(url).endsWith('/checkpoint')) {
      return new Response(JSON.stringify(entity({
        can_edit: true, revision: 2,
      })), { status: 200 });
    }
    if (options.method === 'DELETE') {
      return new Response(JSON.stringify({ deleted: true, entity_id: entity().id }), { status: 200 });
    }
    if (options.method === 'PUT') {
      return new Response(JSON.stringify(entity({ desired_run_state: 'stopped', revision: 2 })), { status: 200 });
    }
    if (String(url).endsWith('/browser')) {
      return new Response(JSON.stringify(entity({
        can_edit: true,
      })), { status: 201 });
    }
    if (options.method === 'POST') return new Response(JSON.stringify(entity()), { status: 201 });
    return new Response(JSON.stringify({ items: [entity()], truncated: false, limit: 256 }), { status: 200 });
  };
  const client = new SpaceEntityClient(
    'https://api.example.test/',
    'space-token',
    'world-1',
    fetchImpl as typeof fetch,
  );

  const listed = await client.list(100, 200, 16_000);
  await client.getDefinition(listed.items[0]);
  await client.create({
    definition,
    position: { x_cm: 100, y_cm: 3200, z_cm: 200 },
  });
  const browserEntity = entity({
    can_edit: true,
    snapshot_digest: snapshotDigest,
    snapshot_size_bytes: snapshot.byteLength,
    snapshot_url: '/snapshot',
  }) as any;
  await client.createBrowser({
    definition,
    snapshot: { position: [1, 32, 2] },
    position: { x_cm: 100, y_cm: 3200, z_cm: 200 },
    desired_run_state: 'stopped',
  });
  const loadedSnapshot = await client.getSnapshot(browserEntity);
  await client.checkpointBrowser(browserEntity.id, 1, {
    execution_instance_id: '55437452-a51f-4d26-93b9-24c6a41f5e1a',
    execution_epoch: 7,
    snapshot: { position: [1, 32, 2] },
    position: { x_cm: 100, y_cm: 3200, z_cm: 200 },
    desired_run_state: 'stopped',
  });
  await client.delete(browserEntity.id);
  const stopped = await client.setRunState(listed.items[0].id, 'stopped', 1);
  const leases = await client.claimExecutionLeases(
    '55437452-a51f-4d26-93b9-24c6a41f5e1a',
    [listed.items[0].id],
  );

  assert.equal(listed.items[0].name, 'Walker');
  assert.equal(listed.items[0].schema_version, 8);
  assert.deepEqual(loadedSnapshot, { position: [1, 32, 2] });
  assert.equal(stopped.revision, 2);
  assert.equal(leases[0].granted, true);
  assert.match(calls[0].url, /center_x_cm=100/);
  assert.match(calls[0].url, /radius_cm=16000/);
  assert.equal((calls[0].options.headers as any).Authorization, 'Bearer space-token');
  assert.equal(calls[1].url, `https://api.example.test/space/api/v2/worlds/world-1/entities/3cd7daba-d196-44e8-a433-cf139258f617/definition?digest=${definitionDigest}`);
  assert.equal((calls[1].options.headers as any).Authorization, 'Bearer space-token');
  assert.equal((calls[2].options.headers as any)['Content-Type'], 'application/x-protobuf');
  const createEnvelope = CreateEntityRequest.decode(calls[2].options.body as Uint8Array);
  assert.deepEqual(Array.from(createEnvelope.definition!), Array.from(definition));
  assert.deepEqual(createEnvelope.position, { xCm: 100, yCm: 3200, zCm: 200 });
  assert.match(createEnvelope.operationId!, /^[0-9a-f-]{36}$/i);
  assert.match(calls[3].url, /\/browser$/);
  const browserEnvelope = CreateEntityRequest.decode(calls[3].options.body as Uint8Array);
  assert.deepEqual(Array.from(browserEnvelope.definition!), Array.from(definition));
  assert.equal(new TextDecoder().decode(browserEnvelope.snapshotJson!), '{"position":[1,32,2]}');
  assert.match(calls[4].url, /\/snapshot$/);
  assert.match(calls[5].url, /\/checkpoint$/);
  const checkpointEnvelope = CheckpointEntityRequest.decode(calls[5].options.body as Uint8Array);
  assert.equal(checkpointEnvelope.executionInstanceId, '55437452-a51f-4d26-93b9-24c6a41f5e1a');
  assert.equal(checkpointEnvelope.executionEpoch, 7);
  assert.equal(checkpointEnvelope.expectedRevision, 1);
  assert.equal(checkpointEnvelope.definition?.length ?? 0, 0);
  assert.equal(new TextDecoder().decode(checkpointEnvelope.snapshotJson!), '{"position":[1,32,2]}');
  assert.equal(calls[6].options.method, 'DELETE');
  assert.deepEqual(JSON.parse(String(calls[7].options.body)).desired_run_state, 'stopped');
  assert.equal(JSON.parse(String(calls[7].options.body)).expected_revision, 1);
  assert.match(calls[8].url, /execution-leases$/);
});

test('SpaceEntityClient rejects entity records outside the supported inventory schema', async () => {
  for (const schema_version of [5, 7]) {
    const client = new SpaceEntityClient('https://api.example.test', 'token', 'world-1',
      (async () => Response.json({
        items: [entity({ schema_version })], truncated: false, limit: 256,
      })) as typeof fetch);
    await assert.rejects(client.list(100, 200, 16_000), /Invalid Space world entity response/);
  }
});

test('SpaceEntityClient sends raw payloads with fenced execution identity and idempotency', async () => {
  let call: any;
  const client = new SpaceEntityClient('https://api.example.test', 'token', 'world-1', (async (url, options) => {
    call = { url: String(url), options };
    return Response.json({ message_id: 'message-1', status: 'routed' }, { status: 202 });
  }) as typeof fetch);
  const result = await client.sendMessage(
    entity().id,
    '10000000-0000-4000-8000-000000000002',
    'radar.v1',
    [1, 2, 3],
    'protobuf',
    '55437452-a51f-4d26-93b9-24c6a41f5e1a',
    7,
    '55437452-a51f-4d26-93b9-24c6a41f5e1a:7:cmd-257',
  );
  assert.equal(result.deliveryStatus, 'routed');
  assert.match(call.url, /\/messages\/10000000-0000-4000-8000-000000000002\/radar\.v1\/protobuf$/);
  assert.equal(call.options.headers['Content-Type'], 'application/octet-stream');
  assert.equal(call.options.headers['Entity-Execution-Instance'], '55437452-a51f-4d26-93b9-24c6a41f5e1a');
  assert.equal(call.options.headers['Entity-Execution-Epoch'], '7');
  assert.equal(call.options.headers['Idempotency-Key'], '55437452-a51f-4d26-93b9-24c6a41f5e1a:7:cmd-257');
  assert.deepEqual(Array.from(call.options.body), [1, 2, 3]);
});

test('SpaceEntityClient rejects a definition whose exact-byte digest does not match', async () => {
  const client = new SpaceEntityClient(
    'https://api.example.test',
    'token',
    'world-1',
    (async () => new Response(definition, { status: 200 })) as typeof fetch,
  );
  await assert.rejects(
    () => client.getDefinition(entity({ definition_digest: '0'.repeat(64) }) as any),
    (error: any) => (
      error instanceof SpaceEntityApiError
      && error.code === 'ENTITY_DEFINITION_DIGEST_MISMATCH'
    ),
  );
});

test('hosting UI forwards backend unavailability without silently hiding its actions', async () => {
  let requests = 0;
  const client = new SpaceEntityClient('https://api.example.test', 'token', 'world-1', (async () => {
    requests++;
    return Response.json({ detail: { code: 'HOSTING_DISABLED' } }, { status: 503 });
  }) as typeof fetch);
  await assert.rejects(client.setHosting('entity-1', true), { code: 'HOSTING_DISABLED' });
  await assert.rejects(client.getHosting('entity-1'), { code: 'HOSTING_DISABLED' });
  assert.equal(requests, 2);
});

test('hosting methods retain operation IDs, epoch fencing, and release on early Stop', async () => {
  const calls: any[] = [];
  const client = new SpaceEntityClient('https://api.test', 'token', 'world-1', (async (url, options) => {
    calls.push({ url: String(url), body: options?.body ? JSON.parse(String(options.body)) : null });
    return Response.json(String(url).endsWith('/hosting/list') ? hostingList() : hostingStatus());
  }) as typeof fetch);
  const operation = '55437452-a51f-4d26-93b9-24c6a41f5e1a';
  assert.equal((await client.setHosting('one', true, 3, operation, 7)).core_id, 0);
  assert.deepEqual(calls[0].body, { operation_id: operation, enabled: true, max_credits: 3,
    release_to_browser: false, expected_execution_epoch: 7 });
  await client.setHosting('one', false, 0, operation, 8);
  assert.equal(calls[1].body.release_to_browser, true);
  assert.equal(calls[1].body.expected_execution_epoch, 8);
  assert.equal((await client.listHosting()).capacity.limit, 128);
  assert.match(calls[2].url, /\/entities\/hosting\/list$/);
});

test('hosting responses validate budgets, safe teleport poses, and the fixed global capacity', async () => {
  let response: any = hostingList();
  const client = new SpaceEntityClient('https://api.test', 'token', 'world-1',
    (async () => Response.json(response)) as typeof fetch);
  for (const bad of [hostingList({ capacity: { limit: 129, total: 129, used: 1, available: 128 } }),
    hostingList({ capacity: { limit: 128, total: 128, used: 2, available: 127 } }),
    hostingList({ items: [hostingStatus({ core_id: 128 })] }),
    hostingList({ items: [hostingStatus({ budget_remaining_credits: 169 })] }),
    hostingList({ items: [hostingStatus({ teleport_position: { x_cm: 'bad', y_cm: 2, z_cm: 2 } })] })]) {
    response = bad;
    await assert.rejects(client.listHosting(), /Invalid hosting/);
  }
  response = hostingList({ items: [hostingStatus({ state: 'unavailable' })] });
  assert.equal((await client.listHosting()).items[0].state, 'unavailable');
});


test('disassembly retries a lost receipt using the same operation and never falls back to DELETE', async () => {
  const requests: string[] = [];
  const client = new SpaceEntityClient('https://api.test', 'token', 'world-1', async (url, options) => {
    assert.match(String(url), /entities\/test-id\/disassemble$/);
    assert.equal(options?.method, 'POST');
    requests.push(String(options.body));
    if (requests.length === 1) throw new Error('Lost reply');
    return Response.json({ deleted: true, entity_id: 'test-id', applied: 1, terrain_revision: 8 });
  });
  const edits = [{ kind: 'set_micro' as const, mx: 1, my: 200, mz: 3, color: 0, material: 1 }];
  await client.disassemble('test-id', 4, 2, edits);
  assert.equal(requests.length, 2);
  assert.equal(requests[0], requests[1]);
  const payload = JSON.parse(requests[0]);
  assert.equal(payload.expected_revision, 4);
  assert.equal(payload.execution_epoch, 2);
  assert.deepEqual(payload.mutations, edits);
});

test('a physics release retries the identical checkpoint after losing its acknowledgement', async () => {
  const requests: Uint8Array[] = [];
  const client = new SpaceEntityClient('https://api.test', 'token', 'world-1', async (_url, options) => {
    requests.push(options?.body as Uint8Array);
    if (requests.length === 1) throw new Error('Lost reply');
    return Response.json(entity({ desired_run_state: 'stopped' }));
  });
  await client.checkpointBrowser(entity().id, 3, {
    position: { x_cm: 100, y_cm: 3200, z_cm: 200 }, snapshot: { position: [1, 32, 2] },
    desired_run_state: 'stopped', execution_epoch: 7, release_execution_lease: true,
    execution_instance_id: '55437452-a51f-4d26-93b9-24c6a41f5e1a',
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(CheckpointEntityRequest.decode(requests[0]).releaseExecutionLease, true);
});

test('assembly retries lost receipts with identical entity and terrain operations', async () => {
  const requests: string[] = [];
  const client = new SpaceEntityClient('https://api.test', 'token', 'world-1', async (url, options) => {
    assert.match(String(url), /entities\/browser$/);
    requests.push(String(options?.body));
    if (requests.length === 1) throw new Error('Lost reply');
    return Response.json(entity(), { status: 201 });
  });
  const assembly = {
    chunks: [{ chunk_x: 0, chunk_z: 0, revision: 5 }],
    batches: [{ batch_id: crypto.randomUUID(), created_at_ms: Date.now(), dedupe_epoch: 1 as const,
      mutations: [{ kind: 'set_standard' as const, x: 1, y: 32, z: 2, block: 0, color: 0 }] }],
  };
  await client.assembleBrowser({ definition, position: { x_cm: 100, y_cm: 3200, z_cm: 200 },
    snapshot: { position: [1, 32, 2] }, desired_run_state: 'stopped' }, assembly);
  assert.equal(requests.length, 2);
  assert.equal(requests[0], requests[1]);
  assert.deepEqual(JSON.parse(requests[0]).assembly, assembly);
});
