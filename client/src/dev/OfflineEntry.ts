import type { ReadySpaceSession } from '../bootstrap/SpaceBootstrap.ts';
import { DEFAULT_PLAYER_SKIN_URL } from '../bootstrap/SpaceBootstrap.ts';
import type { SpaceStorage } from '../engine/storage/BrowserStorage.ts';
import { readResponseBytes } from '../bootstrap/NetworkSafety.ts';
import { networkTraffic } from '../bootstrap/NetworkTraffic.ts';
import { replaceUnavailableWorldLink } from '../bootstrap/SpaceSiteLinks.ts';
import { installFrameDiagnostics } from './FrameDiagnostics.ts';
import { MATCHED_SEED, TERRAIN_GENERATOR_MATCHED } from '@entropydrop/space-engine/worldgen/MatchedTerrainSpec.ts';
import { TERRAIN_GENERATOR_ATOMS } from '@entropydrop/space-engine/worldgen/atoms/AtomsGenerator.ts';
import {
  TERRAIN_GENERATOR_AETHER_CITADELS, TERRAIN_GENERATOR_ATOMIC, TERRAIN_GENERATOR_ATOMIC_TRANSIT,
} from '@entropydrop/space-engine/worldgen/TerrainGenerator.ts';
import { TERRAIN_GENERATOR_SKYWEAVE } from '@entropydrop/space-engine/worldgen/skyweave/SkyweaveGenerator.ts';
import type { PhysicsTrialGame } from './PhysicsVehicleTrial.ts';

interface OfflineGame extends PhysicsTrialGame {
  uiStore: import('../ui/react/store/SpaceUiStore.ts').SpaceUiStore;
  sceneRenderer: any;
  currentFps: number;
  preloadInitialTerrain(report?: (value: number, message: string) => void): Promise<unknown>;
  start(): void;
}

/** No token, account requests, persistent world writes, or network adapters. */
export function offlineSession(world = 'copper-metropolis'): ReadySpaceSession {
  const session: ReadySpaceSession = {
    protocol_version: 2, max_online_players: 32, queue_enabled: true,
    mode: 'online', api_origin: '', token: '', websocket_url: '',
    world: { id: 'dev-offline-copper', slug: 'copper-metropolis', name: 'Offline Copper (development only)',
      seed: 20260922, terrain_generator_version: 2, terrain_revision: 0, surface_snapshot_url: '' },
    player: { user_id: 'dev-local', username: 'Local developer', player_entity_id: 'dev-player',
      skin_url: DEFAULT_PLAYER_SKIN_URL, skin_type: 'strong', is_admin: false,
      start_x_cm: 820000, start_y_cm: 12800, start_z_cm: 103200,
      start_yaw_q15: 16384, resumed: true },
    skin_object_url: DEFAULT_PLAYER_SKIN_URL, entry_warning: null,
    terrain_edit_remote: null, surface_snapshot_remote: null, latency_monitor: null,
    player_position_remote: { async save() {} },
  };
  if (world === 'nature' || world === 'default') {
    session.world = { ...session.world, id: 'dev-offline-nature', slug: 'nature', name: 'Offline Nature (development only)',
      seed: 42, terrain_generator_version: 1 };
    Object.assign(session.player, { start_x_cm: 537760, start_y_cm: 1800, start_z_cm: 82130 });
  }
  if (world === 'aether-archipelago') {
    session.world = { ...session.world, id: 'dev-offline-aether', slug: 'aether-archipelago', name: 'Offline Aether (development only)',
      seed: 42, terrain_generator_version: 3 };
    Object.assign(session.player, { start_x_cm: 819250, start_y_cm: 18000, start_z_cm: 102450 });
  }
  const labWorlds: Record<string, { name: string; version: number; startY?: number }> = {
    'colossus-harbor': { name: 'Colossus Harbor', version: 4 },
    'titan-canyon': { name: 'Titan Canyon', version: 5 },
    'astral-foundry': { name: 'Astral Foundry', version: 6 },
    'brutalist-dusk': { name: 'Brutalist Dusk', version: 7 },
    'mixed': { name: 'Mixed', version: 8 },
    'skyweave': { name: 'Skyweave', version: TERRAIN_GENERATOR_SKYWEAVE, startY: 4800 },
    'atoms': { name: 'Atoms', version: TERRAIN_GENERATOR_ATOMS, startY: 3000 },
    'atomic': { name: 'Atomic', version: TERRAIN_GENERATOR_ATOMIC, startY: 4200 },
    'aether-citadels': { name: 'Aether Citadels', version: TERRAIN_GENERATOR_AETHER_CITADELS, startY: 18000 },
    'atomic-transit': { name: 'Atomic Transit', version: TERRAIN_GENERATOR_ATOMIC_TRANSIT, startY: 4200 },
  };
  const lab = labWorlds[world];
  if (lab) {
    session.world = { ...session.world, id: `dev-offline-${world}`, slug: world, name: `Offline ${lab.name} (development only)`,
      seed: 42, terrain_generator_version: lab.version };
    Object.assign(session.player, { start_x_cm: 819250, start_y_cm: lab.startY ?? 22000, start_z_cm: 102450 });
  }
  if (world === 'matched-blocks') {
    session.world = { ...session.world, id: 'dev-matched-blocks', slug: world, name: 'Matched unit blocks (development only)',
      seed: MATCHED_SEED, terrain_generator_version: TERRAIN_GENERATOR_MATCHED };
    Object.assign(session.player, { start_x_cm: 819250, start_y_cm: 9600, start_z_cm: 102450 });
  }
  const comparison = /^torus-compare-(nature|copper-metropolis|aether-archipelago)$/.exec(world);
  if (comparison) {
    const name = comparison[1], version = ['nature', 'copper-metropolis', 'aether-archipelago'].indexOf(name) + 11;
    session.world = { ...session.world, id: `dev-${world}`, slug: world, name: `Torus comparison: ${name}`, seed: version === 12 ? 20260922 : 42, terrain_generator_version: version };
    Object.assign(session.player, { start_x_cm: 819250, start_y_cm: 18000, start_z_cm: 102450 });
  }
  return session;
}

export function ephemeralStorage(): SpaceStorage {
  const data = new Map<string, string>();
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: key => { data.delete(key); },
  };
}

export async function startOfflineSpace(create: (session: ReadySpaceSession, storage: SpaceStorage, trial: boolean) => Promise<OfflineGame>) {
  if (!import.meta.env.DEV || !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
    throw new Error('Offline development entry is only available on loopback in Vite development mode.');
  }
  const parameters = new URLSearchParams(location.search);
  const baseline = parameters.get('dev_baseline') === '1';
  const busyStreaming = parameters.get('dev_stream_busy') === '1';
  const physicsMode = parameters.get('dev_physics');
  const loadLayout = parameters.get('dev_physics_load');
  const trialRequested = physicsMode === 'space' || physicsMode === 'rapier';
  const loadRequested = loadLayout === 'spread' || loadLayout === 'stack' || loadLayout === 'stack-agitated';
  const loadTrial = trialRequested && loadRequested
    ? await import('./RigidBodyLoadTrial.ts') : null;
  const physicsTrial = trialRequested && !loadTrial ? await import('./PhysicsVehicleTrial.ts') : null;
  const session = offlineSession(trialRequested ? 'nature' : parameters.get('world') ?? undefined);
  if (!trialRequested) replaceUnavailableWorldLink(parameters.get('world'), session.world.slug);
  // Reproduce a world seed and an existing-ground camera start for local captures.
  // These overrides are confined to the loopback-only development entry above.
  const captureSeed = parameters.get('dev_seed');
  if (captureSeed !== null && /^\d{1,10}$/.test(captureSeed)) session.world.seed = Number(captureSeed);
  const captureSpawn = parameters.get('dev_spawn')?.split(',').map(Number);
  if (captureSpawn?.length === 3 && captureSpawn.every(Number.isFinite)
    && captureSpawn[0] >= 0 && captureSpawn[0] < 16384
    && captureSpawn[1] >= 0 && captureSpawn[1] < 256
    && captureSpawn[2] >= 0 && captureSpawn[2] < 2048) {
    Object.assign(session.player, { start_x_cm: Math.round(captureSpawn[0] * 100),
      start_y_cm: Math.round(captureSpawn[1] * 100), start_z_cm: Math.round(captureSpawn[2] * 100) });
  }
  if (physicsTrial) Object.assign(session.player, physicsTrial.trialSpawn);
  if (loadTrial) Object.assign(session.player, loadTrial.loadSpawn);
  const game = await create(session, ephemeralStorage(), trialRequested);
  if (parameters.get('world') === 'matched-blocks') (game as any).uiStore.setWorldProjection('flat', false);
  const fixedDpr = Number(parameters.get('dev_dpr'));
  if (fixedDpr >= .5 && fixedDpr <= 2) game.sceneRenderer.cappedDevicePixelRatio = () => fixedDpr;
  (window as any).game = game;
  game.world.setRenderDistance(trialRequested ? 4 : 8, baseline && !trialRequested ? 8 : undefined);
  game.world.microVoxels.setRenderBatchingEnabled(!baseline);
  // Fixed, identical render settings make A/B results comparable. Do not write
  // these choices into the regular user's persisted graphics preferences.
  game.sceneRenderer.setLightingQuality('medium');
  game.sceneRenderer.setResolutionScale(1);
  game.sceneRenderer.setShadowsEnabled(false);
  game.playerPhysics.isFlying = true;
  const captureYaw = parameters.get('dev_yaw');
  if (captureYaw !== null && Number.isFinite(Number(captureYaw))) game.controller.yaw = Number(captureYaw);
  const capturePitch = parameters.get('dev_pitch');
  game.controller.pitch = capturePitch !== null && Number.isFinite(Number(capturePitch))
    ? Math.max(-1.5, Math.min(1.5, Number(capturePitch))) : -0.85;
  const gate = document.getElementById('space-entry-gate');
  const status = document.getElementById('space-entry-status');
  try {
    await game.sceneRenderer.ready;
    const profile = parameters.get('dev_graphics_profile');
    if (profile) {
      const { applyBenchmarkProfile } = await import('./GraphicsProfile.ts');
      Object.assign(window, { offlineGraphicsProfile: await applyBenchmarkProfile(game.uiStore, profile) });
    }
    if (parameters.get('dev_screen_error') === '1') game.world.setDistantSurfaceSettings({ adaptiveLod: true });
    await game.preloadInitialTerrain((_value, message) => {
      if (status) status.textContent = `Offline development: ${message}`;
    });
    if (status) status.textContent = 'Offline development: Preparing character animations…';
    await game.sceneRenderer.preparePlayerPipelines();
    await game.sceneRenderer.prepareInitialTerrainPipelines?.();
    if (physicsTrial && (physicsMode === 'space' || physicsMode === 'rapier')) {
      const requested = parameters.get('dev_physics_course');
      const course = requested === 'ramp' || requested === 'flat' ? requested : 'vertical';
      Object.assign(window, { spacePhysicsTrial: await physicsTrial.installPhysicsVehicleTrial(game, physicsMode, course) });
    }
    if (loadTrial && trialRequested && loadRequested) {
      const requested = Number(parameters.get('dev_physics_count'));
      const count = requested === 32 ? 32 : 128;
      Object.assign(window, { spaceRigidBodyLoad: await loadTrial.installRigidBodyLoad(game, physicsMode, loadLayout, count) });
    }
    if (gate) { gate.hidden = true; gate.style.display = 'none'; }
    if (busyStreaming) {
      // Deterministic busy-browser fixture: no idle opportunity is available,
      // so only requests with an explicit timeout will ever receive a slice.
      globalThis.requestIdleCallback = (callback, options) => options?.timeout === undefined ? 0
        : window.setTimeout(() => callback({ didTimeout: true, timeRemaining: () => 0 }), options.timeout);
      globalThis.cancelIdleCallback = id => window.clearTimeout(id);
    }
    game.start();
    const lod = parameters.get('dev_lod');
    // Optional bounded district list for captures, e.g. dev_lod_zones=14:1,14:2,15:1.
    const zones = parameters.get('dev_lod_zones')?.split(',').map(zone => zone.split(':').map(Number) as [number, number])
      .filter(([x, z]) => Number.isInteger(x) && Number.isInteger(z) && x >= 0 && x < 32 && z >= 0 && z < 4);
    const surface = ['1', 'world', 'full'].includes(lod ?? '')
      ? (await import('./OfflineSurface.ts')).startOfflineSurface(game.world,
        lod === 'full' ? 'full' : lod === 'world' ? 'repeat' : 'bounded', zones) : null;
    (window as any).offlineSurfaceStatus = surface;
    installDiagnostics(game, baseline, surface, busyStreaming);
    if (parameters.get('dev_perf') === '1') installFrameDiagnostics(game);
    if (parameters.get('dev_webgpu') === '1') {
      const { installWebGPUMigrationSmoke } = await import('./WebGPUMigrationSmoke.tsx');
      installWebGPUMigrationSmoke(game);
    }
  } catch (error) {
    if (status) status.textContent = `Offline development failed: ${String(error)}`;
    console.error(error);
  }
}

function installDiagnostics(game: OfflineGame, baseline: boolean,
  surface: { generated: number; total: number; downloads: number; passes: number; fineZones: number; error: string; progress?: string } | null,
  busyStreaming = false) {
  const panel = document.createElement('section');
  panel.id = 'dev-render-diagnostics';
  panel.style.cssText = 'position:fixed;top:210px;left:12px;z-index:200;background:#101820ed;color:#fff;padding:12px;font:12px monospace;pointer-events:auto;max-width:420px';
  const title = document.createElement('strong');
  title.textContent = `LOCAL OFFLINE · ${baseline ? 'Baseline' : 'Optimized'} · no account / no sync`;
  const stats = document.createElement('pre');
  stats.style.whiteSpace = 'pre-wrap';
  panel.append(title, stats);
  for (const [name, before] of [['Optimized', false], ['Baseline', true]] as const) {
    const button = document.createElement('button');
    button.textContent = name;
    button.onclick = () => {
      const url = new URL(location.href);
      url.searchParams.set('dev_baseline', before ? '1' : '0');
      location.assign(url);
    };
    panel.append(button);
  }
  const rotate = document.createElement('button');
  rotate.textContent = 'Rotate camera';
  let rotating = false;
  rotate.onclick = () => { rotating = !rotating; rotate.textContent = rotating ? 'Stop rotation' : 'Rotate camera'; };
  panel.append(rotate);
  const lod = document.createElement('button');
  lod.textContent = 'Test distant terrain';
  lod.onclick = () => {
    const url = new URL(location.href); url.searchParams.set('dev_lod', '1'); location.assign(url);
  };
  panel.append(lod);
  let movedAt = 0, readyAfterMoveMs = 0;
  const move = document.createElement('button');
  move.textContent = 'Move to new chunks';
  move.onclick = () => {
    game.playerPhysics.position.x = (game.playerPhysics.position.x + 256) % 16384;
    game.playerPhysics.velocity.set(0, 0, 0);
    game.playerPhysics.resetRenderInterpolation();
    movedAt = performance.now(); readyAfterMoveMs = 0;
  };
  panel.append(move);
  const traffic = document.createElement('button');
  traffic.textContent = 'Test 256 KiB/s download';
  const trafficStatus = document.createElement('div');
  traffic.onclick = async () => {
    traffic.disabled = true;
    trafficStatus.textContent = 'Downloading 3 MiB over 12 seconds at 256 KiB/s';
    const samples: number[] = [], started = performance.now();
    const sampling = window.setInterval(() => {
      if (performance.now() - started > 1500) samples.push(networkTraffic.sample().downloadBytesPerSecond / 1024);
    }, 100);
    try {
      const response = await fetch(`${import.meta.env.BASE_URL}__dev/traffic/download`, { cache: 'no-store' });
      const bytes = await readResponseBytes(response, 4 * 1024 * 1024);
      trafficStatus.textContent = `Download complete: ${bytes.byteLength} bytes; measured ${
        (samples.reduce((a, b) => a + b, 0) / Math.max(1, samples.length)).toFixed(1)} KiB/s average (${Math.min(...samples).toFixed(1)}–${Math.max(...samples).toFixed(1)})`;
    } catch (error) { trafficStatus.textContent = String(error); }
    finally { clearInterval(sampling); traffic.disabled = false; }
  };
  panel.append(traffic);
  const upload = document.createElement('button');
  upload.textContent = 'Test upload with delayed reply';
  upload.onclick = async () => {
    upload.disabled = true;
    trafficStatus.textContent = 'Uploading 8 MiB; server waits 6 seconds before replying';
    let peak = 0;
    const sampling = window.setInterval(() => { peak = Math.max(peak, networkTraffic.sample().uploadBytesPerSecond); }, 50);
    try {
      const response = await fetch(`${import.meta.env.BASE_URL}__dev/traffic/upload`, {
        method: 'POST', body: new Uint8Array(8 * 1024 * 1024),
      });
      const result = await response.json();
      trafficStatus.textContent = `Upload complete: ${result.received} bytes; before reply peak ${(peak / 1048576).toFixed(1)} MiB/s; at reply ${networkTraffic.sample().uploadBytesPerSecond.toFixed(0)} B/s`;
    } catch (error) { trafficStatus.textContent = String(error); }
    finally { clearInterval(sampling); upload.disabled = false; }
  };
  panel.append(upload, trafficStatus);
  if (surface) {
    const across = document.createElement('button');
    across.textContent = 'Across ring';
    across.onclick = () => { game.controller.pitch = 1.35; game.controller.yaw = Math.PI / 2; };
    const whip = document.createElement('button');
    whip.textContent = 'Turn 180 degrees';
    whip.onclick = () => { game.controller.yaw += Math.PI; };
    const skyline = document.createElement('button');
    skyline.textContent = 'Distant skyline';
    skyline.onclick = () => { game.controller.pitch = .1; game.controller.yaw = Math.PI / 2; };
    const near = document.createElement('button'); near.textContent = 'Near terrain view';
    near.onclick = () => { game.controller.pitch = -.85; game.controller.yaw = Math.PI / 2; };
    panel.append(across, whip, skyline, near);
    if (game.world.terrainGen.version === 2) {
      const city = document.createElement('button'); city.textContent = 'City overview';
      city.onclick = () => {
        game.playerPhysics.position.set(8402, 240, 1234);
        game.controller.pitch = -.75; game.controller.yaw = Math.PI / 4;
      };
      panel.append(city);
    }
  }
  document.body.append(panel);
  let last = performance.now(), updated = last;
  const frames: number[] = [];
  const cpuFrames: number[] = [];
  const animate = game.animate.bind(game);
  game.animate = () => {
    const start = performance.now();
    animate();
    cpuFrames.push(performance.now() - start);
    if (cpuFrames.length > 240) cpuFrames.shift();
  };
  const sample = (now: number) => {
    if (document.visibilityState === 'visible') {
      frames.push(now - last);
      if (frames.length > 240) frames.shift();
      if (rotating) game.controller.yaw += Math.min(0.05, (now - last) / 1000) * 0.4;
      if (now - updated >= 500) {
        const ordered = [...frames].sort((a, b) => a - b);
        const cpu = [...cpuFrames].sort((a, b) => a - b);
        const info = game.sceneRenderer.renderer.info;
        stats.textContent = `FPS ${game.currentFps.toFixed(1)} | frame p50 ${(ordered[Math.floor(ordered.length * .5)] ?? 0).toFixed(1)} ms | p95 ${(ordered[Math.floor(ordered.length * .95)] ?? 0).toFixed(1)} ms\nMain CPU p50 ${(cpu[Math.floor(cpu.length * .5)] ?? 0).toFixed(1)} ms | p95 ${(cpu[Math.floor(cpu.length * .95)] ?? 0).toFixed(1)} ms\nDraw calls ${info.render.drawCalls} | triangles ${info.render.triangles}\nActive chunks ${game.world.activeChunkKeys.size} (X ±${game.world.renderDistance}, Z ±${game.world.renderDistanceZ})\nMicro partitions ${game.world.microVoxels.meshChunks.size} → draw meshes ${game.world.microVoxels.renderMeshes.size}\n${game.sceneRenderer.getLightingQuality()} lighting / ${Math.round(game.sceneRenderer.getResolutionScaleState().scale * 100)}% resolution / shadows ${game.sceneRenderer.shadowsEnabled ? 'on' : 'off'}\nLocal near terrain only; not a live-server FPS measurement.`;
        stats.textContent = stats.textContent.replace('Local near terrain only; not a live-server FPS measurement.',
          surface ? 'Local near + distant fixture; not a live-server FPS measurement.'
            : 'Local near terrain only; not a live-server FPS measurement.');
        const near = game.world.getTerrainAoiLoadProgress();
        if (movedAt && near.ready && !readyAfterMoveMs) readyAfterMoveMs = now - movedAt;
        stats.textContent += `\nNear detail: ${near.readyChunks}/${near.totalChunks} | ${near.ready ? 'ready' : 'loading standard/micro meshes'}${busyStreaming ? ' | zero idle time' : ''}`;
        if (movedAt) stats.textContent += `\nLast move: ${((readyAfterMoveMs || now - movedAt) / 1000).toFixed(1)}s${readyAfterMoveMs ? ' to ready' : ' loading'}`;
        if (surface) {
          const layer = game.world.distantSurface, build = layer.mesh.userData.lodBuildStats;
          const voxel = layer.voxels.group.userData.voxelLodStats;
          const work = layer.voxels.group.userData.voxelLodWorkStats;
          stats.textContent += `\nLOD fixture: ${surface.generated}/${surface.total} districts${surface.total === 128 ? ' (repeated district stress test)' : ''} | 1m sources ${surface.fineZones} | passes ${surface.passes} | source reads ${surface.downloads}\nLOD publications ${build?.publications ?? 0} | faces ${voxel?.faces ?? layer.mesh.geometry.instanceCount} | subdivision ${(voxel?.effectiveAreaPx2 ?? layer.mesh.userData.lodEffectiveSubdivisionPx2 ?? 16).toFixed(2)}px^2\n${surface.error || surface.progress || 'Local far terrain enabled; not a live-server measurement.'}`;
          if (work) stats.textContent += `\nVoxel ${work.backend}: ${layer.voxels.hasPendingWork ? 'preparing' : 'settled'} | sources ${work.queuedSources} | tiles ${work.pendingTiles} | publications ${work.publications}\nPublish ${work.workMs.toFixed(2)}ms / ${(work.publicationBytes / 1024).toFixed(0)} KiB | source ${(work.sourceBytes / 1024).toFixed(0)} KiB${work.error ? ` | ${work.error}` : ''}`;
        }
        updated = now;
      }
    } else frames.length = 0;
    last = now;
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
}
