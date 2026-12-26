import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { offlineSession, ephemeralStorage } from '../src/dev/OfflineEntry.ts';

test('offline development fixtures contain no credentials or remote services', async () => {
  const session = offlineSession();
  assert.equal(session.token, '');
  assert.equal(session.api_origin, '');
  assert.equal(session.websocket_url, '');
  assert.equal(session.latency_monitor, null);
  assert.equal(session.terrain_edit_remote, null);
  assert.equal(session.surface_snapshot_remote, null);
  assert.equal(session.player.is_admin, false);
  assert.equal(session.world.terrain_generator_version, 2);
  await session.player_position_remote.save({ x_cm: 0, y_cm: 6400, z_cm: 0, yaw_q15: 0, pitch_q15: 0 });
  const first = ephemeralStorage(), second = ephemeralStorage();
  first.setItem('edit', 'local');
  assert.equal(first.getItem('edit'), 'local');
  assert.equal(second.getItem('edit'), null);
});

test('offline entry is dynamically imported behind a build-time development guard', () => {
  const source = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  assert.match(source, /if \(import\.meta\.env\.DEV &&[^\n]+dev_offline[^\n]+\) \{\s+await import\('\.\/dev\/OfflineEntry\.ts'\)/);
  assert.match(source, /const offline = this\.offline = SPACE_LOCAL_SESSION \|\| \(import\.meta\.env\.DEV && developmentOffline\)/);
  assert.match(source, /if \(!offline\) \{\s+this\.multiplayerSync = new MultiplayerSync/);
  const entry = readFileSync(new URL('../src/dev/OfflineEntry.ts', import.meta.url), 'utf8');
  assert.match(entry, /!import\.meta\.env\.DEV \|\|.*location\.hostname/);
});

test('nature and default offline fixtures select green terrain instead of silently using Copper', () => {
  for (const world of ['nature', 'default']) {
    const session = offlineSession(world);
    assert.equal(session.world.terrain_generator_version, 1);
    assert.equal(session.world.seed, 42);
    assert.equal(session.token, '');
    assert.equal(session.player.start_y_cm, 1800);
  }
  const skyweave = offlineSession('skyweave');
  assert.equal(skyweave.world.terrain_generator_version, 14);
  assert.equal(skyweave.world.seed, 42);
  assert.equal(skyweave.token, '');
  const atoms = offlineSession('atoms');
  assert.equal(atoms.world.terrain_generator_version, 15);
  assert.equal(atoms.world.seed, 42);
  assert.equal(atoms.token, '');
  const atomic = offlineSession('atomic');
  assert.equal(atomic.world.terrain_generator_version, 16);
  assert.equal(atomic.world.seed, 42);
  assert.equal(atomic.token, '');
});

test('development previews use separate identities and the correct starting heights', () => {
  for (const [slug, version, y] of [['aether-citadels', 18, 18000], ['atomic-transit', 19, 4200]] as const) {
    const session = offlineSession(slug);
    assert.equal(session.world.id, `dev-offline-${slug}`);
    assert.equal(session.world.terrain_generator_version, version);
    assert.equal(session.player.start_y_cm, y);
  }
});

test('development links to retired worlds use the standard fallback', () => {
  for (const slug of ['astra-63', 'astra63', 'ASTRA-63']) {
    const session = offlineSession(slug);
    assert.deepEqual(session.world, offlineSession().world);
    assert.deepEqual(session.player, offlineSession().player);
  }
});
