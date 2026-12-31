import { reportGameReady } from './bootstrap/SpaceAnalytics.ts';
import './style.css';
import type { SpaceCompanion } from './bootstrap/SpaceCompanion.ts';
import { SpaceEntryError, type SpaceEntryAuth } from './bootstrap/SpaceEntryAuth.ts';
import { DEFAULT_PLAYER_SKIN_URL } from './bootstrap/SpaceBootstrap.ts';
import * as THREE from 'three';
import { SceneRenderer } from './engine/render/SceneRenderer.ts';
import { needsFirstEntryGraphicsBenchmark } from './engine/render/PerformanceBenchmark.ts';
import { World } from '@entropydrop/space-engine/voxel/World.ts';
import { worldEditStorageKey } from '@entropydrop/space-engine/voxel/WorldEditPersistence.ts';
import type { PlayerPhysics } from '@entropydrop/space-engine/physics/PlayerPhysics.ts';
import type { ContraptionPhysics } from '@entropydrop/space-engine/physics/ContraptionPhysics.ts';
import { ContraptionManager } from '@entropydrop/space-engine/contraption/ContraptionManager.ts';
import { EntitySimulationClock } from '@entropydrop/space-engine/simulation/EntitySimulationClock.ts';
import { PlayerController } from './engine/controls/PlayerController.ts';
import { isTouchCapableDevice } from './engine/controls/MobileInput.ts';
import { SoundManager } from './engine/audio/SoundManager.ts';
import { ParticleSystem } from './engine/render/ParticleSystem.ts';
import { Minimap } from './ui/Minimap.ts';
import { NavigationSystem } from './ui/NavigationSystem.ts';
import {
  encodePlayerPosition,
  enterSpace,
  initialTerrainStreamArea,
  resolveInitialPlayerPose,
  type PlayerPositionPayload,
  type PlayerPositionRemote,
  type ReadySpaceSession,
} from './bootstrap/SpaceBootstrap.ts';
import { MultiplayerSync, type RemotePlayerInfo } from './engine/network/MultiplayerSync.ts';
import { SpaceEntitySync } from './engine/network/SpaceEntitySync.ts';
import { TerrainAreaSync } from './engine/network/TerrainAreaSync.ts';
import { mountSpaceUi, mountAdminMonitoring } from './ui/react/mountSpaceUi.tsx';
import { spaceUiStore, type DistantTerrainProgress, type SpaceUiStore } from './ui/react/store/SpaceUiStore.ts';
import {
  createSpacePersistentStorage,
  type SpaceStorage,
} from './engine/storage/BrowserStorage.ts';
import { logConsoleSecurityWarning } from './bootstrap/ConsoleSecurityWarning.ts';
import { isMonitoringRoute } from './bootstrap/MonitoringRoute.ts';
import { preloadInitialDistantTerrain } from './bootstrap/InitialDistantTerrain.ts';
import { installSkyweaveOverview } from './bootstrap/SkyweaveSurfaceOverview.ts';
import { SPACE_OFFLINE_BUILD, SPACE_LOCAL_SESSION, SPACE_TUTORIAL, SPACE_TUTORIAL_AUTHORING } from './bootstrap/SpaceFeatures.ts';
import { onlinePanelSettingsTab } from './bootstrap/SpaceSiteLinks.ts';
import { captureTutorialLevel, tutorialDestination, type TutorialLevel } from './bootstrap/TutorialLevel.ts';
import { rememberSpacePlayerName } from './bootstrap/SpacePlayerName.ts';
import { configureTutorialTerrain } from './bootstrap/TutorialTerrain.ts';
import { atomicLayoutForVersion, TERRAIN_GENERATOR_ATOMS, TERRAIN_GENERATOR_SKYWEAVE } from '@entropydrop/space-engine/worldgen/TerrainGenerator.ts';
import { preloadRapierPhysics } from '@entropydrop/space-engine/rapier/loadRapierPhysics.ts';

logConsoleSecurityWarning();

// Engine constructors bind synchronously to the React-owned canvas and HUD.
if (SPACE_LOCAL_SESSION || !isMonitoringRoute()) mountSpaceUi();

type CreateGamePhysics = (world: World, manager: ContraptionManager) => {
  entities: ContraptionPhysics; player: PlayerPhysics;
};

async function loadGamePhysics(legacyBenchmark = false): Promise<CreateGamePhysics> {
  if (import.meta.env.DEV && legacyBenchmark) {
    const [{ ContraptionPhysics }, { PlayerPhysics }] = await Promise.all([
      import('@entropydrop/space-engine/physics/ContraptionPhysics.ts'),
      import('@entropydrop/space-engine/physics/PlayerPhysics.ts'),
    ]);
    return (world, manager) => ({
      entities: new ContraptionPhysics(world), player: new PlayerPhysics(world, manager),
    });
  }
  try {
    const [rapier, { RapierContraptionPhysics }, { RapierPlayerPhysics }] = await Promise.all([
      preloadRapierPhysics(),
      import('@entropydrop/space-engine/rapier/RapierContraptionPhysics.ts'),
      import('@entropydrop/space-engine/rapier/RapierPlayerPhysics.ts'),
    ]);
    return (world, manager) => ({
      entities: new RapierContraptionPhysics(rapier, world),
      player: new RapierPlayerPhysics(rapier, world, manager),
    });
  } catch (error) {
    const entryError = new SpaceEntryError('BOOTSTRAP_FAILED',
      'Could not initialize Rapier physics. Reload Space to try again.', window.location.href, 'Retry');
    entryError.cause = error;
    throw entryError;
  }
}

class Game {
  canvasContainer: HTMLElement | null;
  sceneRenderer: any;
  world: World;
  soundManager: any;
  particleSystem: any;
  contraptionPhysics: ContraptionPhysics;
  contraptionManager: any;
  playerPhysics: any;
  uiStore: SpaceUiStore;
  minimap: Minimap;
  navigationSystem: NavigationSystem;
  controller: PlayerController;
  clock: THREE.Clock;
  entitySimulationClock: EntitySimulationClock;
  frameCount: number;
  lastFpsTime: number;
  currentFps: number;
  latencyMonitor: ReadySpaceSession['latency_monitor'];
  playerPositionRemote: PlayerPositionRemote;
  lastSavedPlayerPosition: string;
  pendingPlayerPosition: PlayerPositionPayload | null;
  playerPositionSaveInFlight: boolean;
  multiplayerSync: MultiplayerSync | null;
  entitySync: SpaceEntitySync | null;
  remotePlayers: RemotePlayerInfo[];
  terrainAreaSync: TerrainAreaSync | null;
  started: boolean;
  surfaceSnapshotRemote: ReadySpaceSession['surface_snapshot_remote'];
  /** Background far-terrain refinement after entry, for the HUD. */
  distantTerrainProgress: DistantTerrainProgress = { completedFiles: 0, totalFiles: 0, building: false };
  distantTerrainInstalled = false;
  readonly offline: boolean;
  companion?: Pick<SpaceCompanion, 'update'>;
  private readonly lastAimSamplePos = new THREE.Vector3(NaN, NaN, NaN);
  private lastAimSampleTime = 0;
  private aimThrottleTick = 0;

  constructor(
    session: ReadySpaceSession,
    persistentStorage: SpaceStorage | null,
    createPhysics: CreateGamePhysics,
    developmentOffline = false,
    tutorial?: { storage: SpaceStorage; level: TutorialLevel },
  ) {
    const offline = this.offline = SPACE_LOCAL_SESSION || (import.meta.env.DEV && developmentOffline);
    const worldStorage = tutorial?.storage ?? persistentStorage;
    this.canvasContainer = document.getElementById('canvas-container');
    if (!this.canvasContainer) throw new Error('Missing canvas container');

    // 1. Core Engine Systems
    this.sceneRenderer = new SceneRenderer(this.canvasContainer, {
      skinUrl: session.skin_object_url,
      skinModel: session.player.skin_type
    });

    // Procedural terrain must use the durable, server-authoritative seed so all
    // players reconstruct the same base world.
    this.world = new World(
      this.sceneRenderer.scene,
      session.world.seed,
      {
        worldId: session.world.id,
        remote: session.terrain_edit_remote,
        storage: worldStorage,
        onSyncStatus: status => spaceUiStore.setWorldEditSync(status),
        // Rejected/expired edits must not remain visible locally. Persistence
        // drains valid edits and durably clears the outbox before this reload.
        onResyncRequired: () => {
          window.location.reload();
        }
      },
      session.world.terrain_generator_version,
    );
    if (tutorial) configureTutorialTerrain(this.world, tutorial.level.spawn);
    this.surfaceSnapshotRemote = session.surface_snapshot_remote;
    this.sceneRenderer.setWorld(this.world);
    this.soundManager = new SoundManager();
    this.particleSystem = new ParticleSystem(this.sceneRenderer.scene);
    this.contraptionManager = new ContraptionManager(
      this.sceneRenderer.scene,
      this.world,
      this.soundManager,
      this.particleSystem,
      worldStorage
    );
    const physics = createPhysics(this.world, this.contraptionManager);
    this.contraptionPhysics = physics.entities;
    this.contraptionManager.setPhysics(this.contraptionPhysics);
    this.contraptionManager.setWorldIdentity(session.world);
    this.contraptionManager.setEntityPersistenceMode(tutorial || SPACE_OFFLINE_BUILD ? 'browser' : offline ? 'none' : 'remote');

    this.playerPhysics = physics.player;
    this.uiStore = spaceUiStore;
    if (session.token) rememberSpacePlayerName(session.player, session.token);
    this.uiStore.setAuthenticatedSession(
      session.api_origin,
      session.token,
      session.player.is_admin === true,
      session.world.id,
      session.account_api_origin || session.api_origin,
      session.player.username
    );
    this.uiStore.setSkinWarning(session.entry_warning);
    this.uiStore.setCurrentSkin(
      session.entry_warning || session.skin_object_url === DEFAULT_PLAYER_SKIN_URL ? null : session.skin_object_url,
      session.player.skin_type
    );
    this.minimap = new Minimap(this.world, this.contraptionManager);

    // 2. Player Controller
    this.controller = new PlayerController(
      this.sceneRenderer.camera,
      this.playerPhysics,
      this.world,
      this.soundManager,
      this.particleSystem,
      this.contraptionManager,
      this.uiStore,
      persistentStorage
    );
    this.controller.setSceneRenderer(this.sceneRenderer);
    this.remotePlayers = [];
    this.contraptionManager.setRuntimeContextProvider(() => {
      const eye = this.playerPhysics.getEyePosition();
      const feet = this.playerPhysics.position;
      const allPlayers = [
        {
          id: 'local',
          position: [eye.x, eye.y, eye.z],
          eyePosition: [eye.x, eye.y, eye.z],
          feetPosition: [feet.x, feet.y, feet.z],
          velocity: this.playerPhysics.velocity.toArray(),
          yaw: this.controller.viewYaw,
          pitch: this.controller.pitch,
          isLocal: true,
          isOnGround: this.playerPhysics.isOnGround,
          isFlying: this.playerPhysics.isFlying,
          isCrouching: this.playerPhysics.isCrouching,
          isSprinting: this.playerPhysics.isSprinting,
          isInWater: this.playerPhysics.isInWater,
          ridingEntityId: this.playerPhysics.ridingContraption?.publicId ?? null,
          ridingBodyId: this.playerPhysics.ridingBodyId ?? null,
          mass: this.playerPhysics.mass
        },
        ...(this.remotePlayers || []).filter(p => !p.is_self).map(p => ({
          id: p.user_id,
          position: [p.x, p.y + 1.62, p.z],
          eyePosition: [p.x, p.y + 1.62, p.z],
          feetPosition: [p.x, p.y, p.z],
          velocity: null,
          yaw: p.yaw,
          pitch: p.pitch,
          isLocal: false,
          isOnGround: null,
          isFlying: null,
          isCrouching: null,
          isSprinting: null,
          isInWater: null,
          ridingEntityId: null,
          ridingBodyId: null,
          avatarEntityId: p.player_entity_id,
          mass: this.playerPhysics.mass
        }))
      ];
      const driven = this.controller.isDriving ? this.controller.drivenContraption : null;
      return {
        players: allPlayers,
        messages: {
          send: (...args: any[]) => {
            if (!this.entitySync) return { ok: false, reason: 'message_transport_unavailable' };
            const [sourceId, targetId, messageType, payload, encoding, command] = args;
            return this.entitySync.sendMessage(sourceId, targetId, messageType, payload, encoding, command);
          },
        },
        driver: driven ? {
          entityId: driven.publicId,
          playerId: 'local',
          componentId: this.controller.drivenSeat?.componentId || driven.rootComponentId,
          seatIndex: this.controller.drivenSeat?.seatIndex || 0
        } : null
      };
    });

    // 3. Connect UI
    this.uiStore.setController(this.controller);
    this.uiStore.setWorld(this.world);
    const surfaceRemote = this.surfaceSnapshotRemote;
    this.uiStore.setDistantSurfaceCacheAction(surfaceRemote?.clearCache?.bind(surfaceRemote) ?? null);
    if (persistentStorage) {
      persistentStorage.onWriteError = error => this.uiStore.showToast(
        error instanceof Error ? 'Save failed. ' + error.message : 'Storage write failed. Keep this tab open.',
        { tone: 'warning' });
      if (persistentStorage.degraded || persistentStorage.recoveryKeys?.length) {
        const warning = persistentStorage.degraded === 'memory'
          ? 'Storage unavailable. This world will be lost when the tab closes.'
          : persistentStorage.degraded === 'fallback'
            ? 'Main storage unavailable. Your existing save may be missing. Export changes before closing.'
            : 'Storage conflict. Both copies were kept. Recovery keys: ' + persistentStorage.recoveryKeys?.join(', ');
        this.uiStore.showToast(warning, { tone: 'warning' });
      }
    }
    this.uiStore.setContraptions(this.contraptionManager);
    this.uiStore.setSceneRenderer(this.sceneRenderer);
    this.uiStore.setParticleSystem(this.particleSystem);
    this.uiStore.setMinimap(this.minimap);
    this.navigationSystem = new NavigationSystem(
      this.playerPhysics,
      this.controller,
      this.uiStore
    );
    this.controller.navigationSystem = this.navigationSystem;
    this.uiStore.setNavigationSystem(this.navigationSystem);
    this.uiStore.setTutorialActions({
      navigate: async enter => {
        // Touch browsers often block window.open popups; navigate in-place on mobile.
        const openInNewTab = enter && !isTouchCapableDevice();
        // Reserve the tab during the click, before awaiting storage writes.
        const tutorialTab = openInNewTab ? window.open('about:blank', '_blank') : null;
        if (openInNewTab && !tutorialTab) {
          this.uiStore.showToast('Allow pop-ups to open the tutorial in a new tab.', { tone: 'warning' });
          return;
        }
        if (tutorialTab) tutorialTab.opener = null;
        try {
          if (persistentStorage && !this.controller.saveInventoriesToLocalStorage()) {
            throw new Error('Could not save the shared backpack.');
          }
          this.world.flushPersistedEdits();
          this.contraptionManager.saveEntitiesToStorage();
          await persistentStorage?.whenIdle?.();
          const destination = tutorialDestination(window.location.href, enter);
          if (tutorialTab) {
            if (!tutorialTab.closed) tutorialTab.location.replace(destination);
          } else {
            window.location.href = destination;
          }
        } catch (error) {
          tutorialTab?.close();
          throw error;
        }
      },
      save: import.meta.env.DEV && SPACE_TUTORIAL_AUTHORING && tutorial ? async () => {
        this.world.flushPersistedEdits();
        if (!this.contraptionManager.saveEntitiesToStorage()) throw new Error('Could not capture tutorial entities.');
        const level = captureTutorialLevel(tutorial.storage, tutorial.level);
        const { writeTutorialLevel } = await import('./bootstrap/TutorialLevelWriter.ts');
        await writeTutorialLevel(level);
      } : null,
    });

    // 4. Clock & FPS tracking
    this.clock = new THREE.Clock();
    this.entitySimulationClock = new EntitySimulationClock();
    this.frameCount = 0;
    this.lastFpsTime = performance.now();
    this.currentFps = 60;
    this.latencyMonitor = session.latency_monitor;
    this.playerPositionRemote = session.player_position_remote;
    this.pendingPlayerPosition = null;
    this.playerPositionSaveInFlight = false;
    const initialTerrainArea = initialTerrainStreamArea(session.player);
    if (!offline) this.world.setTerrainDataWindow(initialTerrainArea);
    this.started = false;

    // 5. Initial Spawn & Worldgen
    const spawnAdjusted = this.initializeSpawn(session);
    if (tutorial || SPACE_OFFLINE_BUILD) this.contraptionManager.loadEntitiesFromStorage();
    // bootstrapSpace already loaded this window. If a first-entry random spawn
    // crosses into an adjacent tile, the first frame will fetch that tile too.
    this.lastSavedPlayerPosition = session.player.resumed && !spawnAdjusted
      ? JSON.stringify(this.currentPlayerPosition())
      : '';
    this.installPlayerPositionPersistence();
    // Persist a first-entry position or a recovered embedded spawn immediately.
    if (!session.player.resumed || spawnAdjusted) this.queuePlayerPositionSave(true);

    // 5b. Multiplayer Synchronizer (Real-time player presence & terrain updates)
    this.multiplayerSync = null;
    this.entitySync = null;
    this.terrainAreaSync = null;
    if (!offline) {
      this.multiplayerSync = new MultiplayerSync({
        apiOrigin: session.api_origin,
        token: session.token,
        worldId: session.world.id,
        currentUserId: session.player.user_id,
        websocketUrl: session.websocket_url,
        poseIntervalMs: 50,
        terrainPollIntervalMs: 1000,
        onPlayersUpdate: (players) => {
          this.remotePlayers = players;
          this.minimap.setRemotePlayers(players);
          this.uiStore.setRemotePlayers(players);
        },
        onTerrainUpdate: (chunks) => {
          this.world.queueRemoteChunkUpdates(chunks);
        },
        onEntityPose: pose => this.entitySync?.receivePose(pose),
      });
      this.multiplayerSync.getPlayerPosition = () => ({
        x: this.playerPhysics.position.x,
        y: this.playerPhysics.position.y,
        z: this.playerPhysics.position.z,
        yaw: this.controller.viewYaw,
        pitch: this.controller.pitch
      });
      this.multiplayerSync.setTerrainArea(initialTerrainArea, session.world.terrain_revision);
      const loadArea = session.terrain_edit_remote?.loadArea;
      if (loadArea) this.terrainAreaSync = new TerrainAreaSync({
        initialArea: initialTerrainArea,
        loadArea,
        world: this.world,
        realtime: this.multiplayerSync,
      });
      this.multiplayerSync.start();

      this.entitySync = new SpaceEntitySync({
        apiOrigin: session.api_origin,
        token: session.token,
        worldId: session.world.id,
        currentUserId: session.player.user_id,
        controller: this.controller,
        contraptions: this.contraptionManager,
        world: this.world,
        getPlayerPosition: () => this.playerPhysics.position,
        realtime: this.multiplayerSync,
        onHostingUpdate: state => this.uiStore.setHostingState(state),
        onHostingError: () => this.uiStore.setHostingError('Hosting status is temporarily unavailable. Try refreshing.'),
      });
      this.uiStore.setEntityHostingHandlers({
        host: (entity, budget) => this.entitySync!.hostEntity(entity, budget),
        stop: entityId => this.entitySync!.stopHosting(entityId),
        get: entityId => this.entitySync!.getHosting(entityId),
        refresh: () => this.entitySync!.pollHosting(),
      });
      this.entitySync.start();
    }

    // The entry gate waits for both the detailed AOI and distant terrain.
    this.animate = this.animate.bind(this);
  }

  initializeSpawn(session: ReadySpaceSession) {
    // The backend returns either the latest durable state or an ephemeral random
    // position for a player who has no snapshot yet.
    const pose = resolveInitialPlayerPose(session.player);

    // Pre-generate initial chunks around the restored position.
    this.world.updateChunksAround(pose.x, pose.z);

    const spawnAdjusted = this.playerPhysics.setInitialPosition(pose.x, pose.y, pose.z);
    this.sceneRenderer.camera.position.copy(this.playerPhysics.getEyePosition());

    // The initial view follows the inner-ring horizon; look up through the central hole to see the opposite surface.
    this.controller.yaw = pose.yaw;
    this.controller.pitch = 0;
    this.sceneRenderer.camera.rotation.set(this.controller.pitch, this.controller.yaw, 0, 'YXZ');

    return spawnAdjusted;
  }

  async ensureFirstEntryGraphicsCalibration(
    reportProgress?: (value: number, message: string) => void,
  ) {
    if (!needsFirstEntryGraphicsBenchmark()) return;
    const stageLabel = {
      gpu: 'Measuring graphics and terrain rendering…',
      cpu: 'Checking voxel processing speed…',
      apply: 'Choosing graphics and terrain detail…',
    };
    try {
      await this.uiStore.runGraphicsPerformanceBenchmark({
        force: false,
        overwriteExisting: false,
        notify: false,
        onProgress: stage => reportProgress?.(92, stageLabel[stage]),
      });
    } catch (error) {
      console.warn('First-entry graphics performance test failed; keeping default settings.', error);
    }
  }

  async preloadInitialTerrain(
    reportProgress?: (value: number, message: string) => void,
  ) {
    return this.world.preloadTerrainAoi(
      this.playerPhysics.position.x,
      this.playerPhysics.position.z,
      progress => {
        const ratio = progress.totalChunks > 0
          ? progress.readyChunks / progress.totalChunks
          : 0;
        const value = Math.min(94, 92 + Math.floor(ratio * 2));
        const count = `${progress.readyChunks}/${progress.totalChunks}`;
        reportProgress?.(
          value,
          `Loading all AOI terrain (${count})…`,
        );
      },
    );
  }

  async preloadInitialDistantTerrain(reportProgress?: (value: number, message: string) => void,
    framesAfter?: Promise<unknown>) {
    const { seed, version } = this.world.terrainGen;
    await preloadInitialDistantTerrain({
      framesAfter,
      getDataBudgetBytes: () => this.world.getDistantSurfaceSettings().dataBudgetMiB * 1024 * 1024,
      installMissingOverview: version === TERRAIN_GENERATOR_SKYWEAVE || version === TERRAIN_GENERATOR_ATOMS || atomicLayoutForVersion(version)
        ? () => installSkyweaveOverview(seed, this.world.distantSurface.loadedZones, zone => this.world.installSurfaceZone(zone), version)
        : undefined,
      remote: this.surfaceSnapshotRemote,
      world: this.world,
      drawFrame: () => this.sceneRenderer.prepareInitialTerrainFrame(
        this.playerPhysics.position, this.controller.bodyYaw,
      ),
      preparePipelines: () => this.sceneRenderer.prepareInitialTerrainPipelines(),
      waitForGpu: () => this.sceneRenderer.renderer.backend.device.queue.onSubmittedWorkDone(),
      reportProgress,
    });
  }

  private distantGenerationPaused = false;

  private async syncSurfaceSnapshots() {
    if (!this.surfaceSnapshotRemote) return;
    try {
      // Keep the retry timer alive so manually re-enabling resumes streaming.
      if (!this.world.distantSurface.isEnabled()) return;
      const result = await this.surfaceSnapshotRemote.loadAll(
        zone => {
          this.distantTerrainInstalled = true;
          this.world.installSurfaceZone(zone);
        },
        (x, z) => this.world.removeSurfaceZone(x, z),
        {
          getDataBudgetBytes: () => this.world.getDistantSurfaceSettings().dataBudgetMiB * 1024 * 1024,
          getZoneDemand: (x, z) => this.world.distantSurface.getZoneDemand(x, z),
          onProgress: ({ details }) => {
            // Each pass reports an overview and a detail phase; show the one in flight.
            if (!details || details.phase === 'manifest' || details.phase === 'complete') return;
            this.distantTerrainProgress.completedFiles = details.completedFiles;
            this.distantTerrainProgress.totalFiles = details.totalFiles;
          },
        },
      );
      if (result.generationPaused && !this.distantGenerationPaused) {
        this.uiStore.showToast('Distant terrain generation paused. Clear the distant terrain cache in Settings to retry.', { tone: 'warning' });
      }
      this.distantGenerationPaused = result.generationPaused === true;
      await this.world.finalizeSurfaceConnections(false);
    } catch (error) {
      console.warn('Space far-surface snapshots are temporarily unavailable.', error);
    } finally {
      this.distantTerrainProgress.completedFiles = this.distantTerrainProgress.totalFiles = 0;
      window.setTimeout(() => { void this.syncSurfaceSnapshots(); }, 1000);
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.frameCount = 0;
    this.lastFpsTime = performance.now();
    requestAnimationFrame(this.animate);
    if (SPACE_TUTORIAL) {
      // Re-entering a tutorial must also reset when restored from the back/forward cache.
      window.addEventListener('pageshow', event => {
        if (event.persisted) window.location.reload();
      });
    }
    // Initial preparation owns the first downloads. Only then begin refreshes.
    window.setTimeout(() => { void this.syncSurfaceSnapshots(); }, 1000);
  }

  currentPlayerPosition() {
    return encodePlayerPosition(this.playerPhysics.position, this.controller.viewYaw, this.controller.pitch);
  }

  queuePlayerPositionSave(force = false, keepalive = false) {
    const position = this.currentPlayerPosition();
    const serialized = JSON.stringify(position);
    if (!force && serialized === this.lastSavedPlayerPosition) return;

    if (keepalive) {
      // A keepalive fetch is deliberately sent immediately instead of waiting
      // behind an older request that may not finish before the page is frozen.
      void this.playerPositionRemote.save(position, true).catch(() => undefined);
      return;
    }

    this.pendingPlayerPosition = position;
    if (!this.playerPositionSaveInFlight) void this.drainPlayerPositionSave();
  }

  async drainPlayerPositionSave() {
    const position = this.pendingPlayerPosition;
    if (!position) return;
    this.pendingPlayerPosition = null;
    this.playerPositionSaveInFlight = true;
    try {
      await this.playerPositionRemote.save(position);
      this.lastSavedPlayerPosition = JSON.stringify(position);
    } catch (error) {
      console.warn('Space player position sync failed; it will be retried.', error);
    } finally {
      this.playerPositionSaveInFlight = false;
      if (this.pendingPlayerPosition) void this.drainPlayerPositionSave();
    }
  }

  installPlayerPositionPersistence() {
    const persistBeforeSuspension = () => {
      this.queuePlayerPositionSave(true, true);
      this.contraptionManager?.saveEntitiesToStorage?.();
    };
    window.addEventListener('pagehide', persistBeforeSuspension);
    window.addEventListener('beforeunload', persistBeforeSuspension);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') persistBeforeSuspension();
    });
  }

  animate() {
    requestAnimationFrame(this.animate);

    const dt = Math.min(this.clock.getDelta(), 0.08);

    // Track FPS
    this.frameCount++;
    const now = performance.now();
    if (now - this.lastFpsTime >= 500) {
      this.currentFps = (this.frameCount * 1000) / (now - this.lastFpsTime);
      this.frameCount = 0;
      this.lastFpsTime = now;
    }

    // Render-owned work remains responsive at the display refresh rate. Player
    // movement, entity code, and entity physics advance only on the immutable
    // 20 Hz simulation clock below.
    this.controller.updateRender(dt);
    const simulation = this.entitySimulationClock.advance(dt, simulationDt => {
      this.entitySync?.enforceExecutionLeases();
      this.entitySync?.updateReplicaPoses(simulationDt);
      this.controller.updateSimulation(simulationDt);

      // Entity streaming consumes this exact active window, so chunks must be
      // current after player movement and before entities run.
      const simulationPlayerPos = this.playerPhysics.position;
      this.world.updateChunksAround(simulationPlayerPos.x, simulationPlayerPos.z, false);

      const entityInput = this.controller.consumeEntityInputFrame();
      this.contraptionManager.update(simulationDt, entityInput);
      this.entitySync?.publishPoses();

      // A contraption can move into the player after the player's own physics
      // step. Resolve that new overlap now. Mounted players are re-seated by
      // updateAimRaycast after the vehicle's solved pose is available.
      if (!this.controller.isDriving) {
        this.playerPhysics.resolveDynamicContraptionOverlaps();
      }
    });

    const playerPos = this.playerPhysics.position;
    // Keep movement and camera presentation independent from terrain loading.
    // The actual stream work is requested after rendering below.
    this.world.updateChunksAround(playerPos.x, playerPos.z, false);
    this.terrainAreaSync?.update(playerPos.x, playerPos.z);

    // Publish/dispatch direct terrain edits before picking. Raycasts, cursor
    // overlays and the draw submitted below must all observe the same latest
    // terrain publication for this frame.
    this.world.processInteractiveTerrainWork();

    // Pick only after programmable child motion and rigid-body physics have
    // finished, before presentation-only interpolation changes the scene graph.
    // During passive high-speed flight (>18 m/s with no active drag/placement),
    // throttle hover DDA picking to 30 Hz; clicks always refresh synchronously.
    const aimNow = performance.now();
    let aimSpeed = Math.hypot(this.playerPhysics.velocity.x, this.playerPhysics.velocity.y, this.playerPhysics.velocity.z);
    if (Number.isFinite(this.lastAimSamplePos.x)) {
      const aimDt = (aimNow - this.lastAimSampleTime) * 0.001;
      if (aimDt >= 0.002 && aimDt <= 0.25) {
        const dispSpeed = this.lastAimSamplePos.distanceTo(playerPos) / aimDt;
        if (dispSpeed <= 500) aimSpeed = Math.max(aimSpeed, dispSpeed);
      }
    }
    this.lastAimSamplePos.copy(playerPos);
    this.lastAimSampleTime = aimNow;
    const throttlePassiveFlightAim = this.playerPhysics.isFlying
      && aimSpeed > 18
      && !this.controller.isDriving
      && !this.controller.wrenchGrab
      && !this.controller.boxSelectionPreview
      && !this.controller.hammerPlacementActive
      && !this.controller.inventoryPlacementPreview
      && !this.controller.modeling?.isDragging;
    if (!throttlePassiveFlightAim || (++this.aimThrottleTick & 3) === 0) {
      this.controller.updateAimRaycast();
    }

    // Physics state stays on exact 50 ms boundaries. Only the temporary scene
    // graph pose is interpolated for this render, then restored below.
    this.contraptionManager.beginRenderInterpolation(simulation.alpha);
    this.playerPhysics.beginRenderInterpolation(simulation.alpha);
    this.controller.syncDrivenVehiclePose();
    this.controller.updateCameraPosition();

    this.controller.modeling?.updateOwnershipLink();
    this.controller.updateComponentHierarchyLinks();

    // 4. Update Particles
    this.particleSystem.update(dt);

    // 5. Update Scene Lighting, Sky & Player Avatar
    this.sceneRenderer.update(dt, playerPos, this.controller.bodyYaw, {
      bodyQuaternion: this.controller.bodyQuaternion,
      velocity: this.playerPhysics.velocity,
      grounded: this.playerPhysics.isOnGround,
      flying: this.playerPhysics.isFlying,
      sprinting: this.playerPhysics.isSprinting,
      seated: this.controller.isDriving,
      maxSpeed: this.playerPhysics.isFlying
        ? this.playerPhysics.flySpeed
        : (this.playerPhysics.isSprinting ? this.playerPhysics.sprintSpeed : this.playerPhysics.walkSpeed),
      lookPitch: this.controller.pitch,
      activeTool: this.controller.activeTool,
      toolUseSequence: this.controller.toolUseSequence
    });
    this.companion?.update(dt, playerPos, this.controller.bodyYaw, this.playerPhysics.isFlying,
      this.controller.perspective === 'first_person', this.sceneRenderer.camera, {
        grounded: this.playerPhysics.isOnGround,
        driving: this.controller.isDriving,
        avatar: this.sceneRenderer.playerAvatar.visible ? this.sceneRenderer.playerAvatarCharacter : null,
      });
    this.sceneRenderer.updateRemotePlayers(this.remotePlayers || [], dt);

    // 6. Update Cursor Highlight
    const cursor = this.controller.getCursorHighlight();
    if (cursor) {
      this.sceneRenderer.setCursor(cursor.pos, cursor.size, cursor.quaternion, cursor.center);
    } else {
      this.sceneRenderer.setCursor(null);
    }

    // 6b. Spoon standard-cell boundary and focused microcell
    this.sceneRenderer.setMicroCarvePreview(this.controller.microCarvePreview);

    // 6c. Selector focus-block guide (brighter after point 1 is set; micro-sized
    // when aiming at a 0.125 m block in the selector's Tab micro mode).
    if (this.controller.focusBlockPreview) {
      const p = this.controller.focusBlockPreview;
      this.sceneRenderer.setFocusBlockGuide(p.center, !!p.active, p.cellSize ?? 1, p.quaternion, p.color);
    } else {
      this.sceneRenderer.clearFocusBlockGuide();
    }

    // 6d. Selector box selection live preview (windows-drag style)
    if (this.controller.boxSelectionPreview) {
      this.sceneRenderer.setBoxSelectionPreview(
        this.controller.boxSelectionPreview.pointA,
        this.controller.boxSelectionPreview.cursor,
        this.controller.boxSelectionPreview.micro === true,
        this.controller.boxSelectionPreview.frame
      );
    } else {
      this.sceneRenderer.clearBoxSelectionPreview();
    }

    // 6e. Hammer inventory hover ghost (entity slots and plain block sets).
    this.controller.updateTextCreationGizmo();
    this.sceneRenderer.setInventoryPlacementPreview(
      this.controller.textCreationPreview || this.controller.inventoryPlacementPreview
    );

    // 7. Update UI HUD
    // Report far-terrain meshing only after this session installed snapshots,
    // not for camera-driven LOD fades that never stop while moving.
    if (this.distantTerrainInstalled && !this.world.distantSurface.hasPendingWork
      && this.distantTerrainProgress.totalFiles === 0) this.distantTerrainInstalled = false;
    this.distantTerrainProgress.building = this.distantTerrainInstalled;
    this.uiStore.updateHUD(
      this.currentFps,
      playerPos,
      this.controller.currentRaycast,
      this.controller.hoveredContraption,
      this.latencyMonitor?.getPing() ?? null,
      this.distantTerrainProgress,
    );

    // 7b. Minimap (bottom-right)
    this.minimap.update(
      playerPos,
      this.controller.viewYaw,
      this.controller.isDriving,
      this.controller.drivenContraption
    );

    // 7c. Navigation System is updated in controller.updateSimulation()

    // 8. Draw, then request bounded background streaming with starvation protection.
    this.sceneRenderer.render();
    this.world.scheduleStreamingWork();
    this.playerPhysics.endRenderInterpolation();
    this.contraptionManager.endRenderInterpolation();
  }
}

export async function startSpaceGame(auth?: SpaceEntryAuth): Promise<void> {
  if (SPACE_TUTORIAL) {
    await import('./bootstrap/TutorialSpace.ts').then(({ enterTutorialSpace }) =>
      enterTutorialSpace(async (session, backpackStorage, storage, level, reportProgress) => {
        const game = new Game(session, backpackStorage, await loadGamePhysics(), false, { storage, level });
        if (import.meta.env.DEV) (window as any).game = game;
        await game.sceneRenderer.ready;
        await game.ensureFirstEntryGraphicsCalibration(reportProgress);
        await game.preloadInitialTerrain(reportProgress);
        reportProgress(98, 'Preparing tutorial rendering…');
        await game.sceneRenderer.prepareInitialTerrainPipelines();
        await game.sceneRenderer.preparePlayerPipelines();
        game.start();
        if (import.meta.env.DEV) {
          if (new URLSearchParams(location.search).get('dev_perf') === '1') {
            const { installFrameDiagnostics } = await import('./dev/FrameDiagnostics.ts');
            installFrameDiagnostics(game);
          }
        }
      }));
    return;
  }
  if ((import.meta.env.VITE_SPACE_OFFLINE === '1' || import.meta.env.DEV) && SPACE_OFFLINE_BUILD) {
    const { takeOfflinePet } = await import('./bootstrap/OfflinePet.ts');
    const appearance = takeOfflinePet();
    await import('./bootstrap/OfflineSpace.ts').then(({ enterOfflineSpace }) =>
      enterOfflineSpace(async (session, storage, reportProgress) => {
        const game = new Game(session, storage, await loadGamePhysics());
        if (import.meta.env.DEV) (window as any).game = game;
        await game.sceneRenderer.ready;
        await game.ensureFirstEntryGraphicsCalibration(reportProgress);
        const nearTerrain = game.preloadInitialTerrain(reportProgress);
        const distantTerrain = game.preloadInitialDistantTerrain(reportProgress, nearTerrain);
        void distantTerrain.catch(() => {});
        await nearTerrain;
        await distantTerrain;
        if (!session.surface_snapshot_remote || !game.world.distantSurface.isEnabled()) {
          reportProgress(97, 'Preparing terrain shaders…');
          await game.sceneRenderer.prepareInitialTerrainPipelines();
        }
        reportProgress(99, 'Preparing character animations…');
        await game.sceneRenderer.preparePlayerPipelines();
        game.start();
        reportGameReady(session.world.slug, spaceUiStore);
        if (appearance) {
          void import('./bootstrap/CompanionView.ts').then(async ({ CompanionView }) => {
            const pet = await CompanionView.create(game.sceneRenderer.scene, game.world, appearance);
            if (!pet) return;
            game.companion = pet;
            window.addEventListener('pagehide', () => {
              game.companion = undefined;
              pet.dispose();
            }, { once: true });
          }).catch(() => spaceUiStore.showToast('Could not load the selected pet.', { tone: 'warning' }));
        }
      }));
    return;
  }
  if (isMonitoringRoute()) {
    await mountAdminMonitoring();
    const gate = document.getElementById('space-entry-gate');
    if (gate) gate.hidden = true;
    return;
  }
  // This import and its entire dev-only module disappear from production builds.
  if (import.meta.env.DEV && new URLSearchParams(window.location.search).get('dev_offline') === '1') {
    await import('./dev/OfflineEntry.ts').then(({ startOfflineSpace }) =>
      startOfflineSpace(async (session, storage, trial) =>
        new Game(session, storage, await loadGamePhysics(trial), true)));
    return;
  }
  await enterSpace(
    async (session, reportProgress) => {
      const [persistentStorage, createPhysics] = await Promise.all([createSpacePersistentStorage(), loadGamePhysics()]);
      const game = new Game(session, persistentStorage, createPhysics);
      await game.sceneRenderer.ready;
      await game.ensureFirstEntryGraphicsCalibration(reportProgress);
      // Distant terrain manifests, cache reads and downloads overlap the near
      // AOI; its loading frames and shader preparation follow the near AOI.
      const nearTerrain = game.preloadInitialTerrain(reportProgress);
      const distantTerrain = game.preloadInitialDistantTerrain(reportProgress, nearTerrain);
      void distantTerrain.catch(() => {});
      await nearTerrain;
      await distantTerrain;
      reportProgress(99, 'Preparing character animations…');
      await game.sceneRenderer.preparePlayerPipelines();
      game.start();
      reportGameReady(session.world.slug, spaceUiStore);
      if (!game.offline && session.token && session.account_api_origin) {
        const origin = session.account_api_origin;
        // No account dependency on the startup path, in tutorials or offline worlds.
        void import('./bootstrap/SpaceCompanion.ts').then(({ SpaceCompanion }) => {
          game.companion = new SpaceCompanion(game.sceneRenderer.scene, game.world,
            origin, session.player.user_id, (name, unavailable) => spaceUiStore.setCompanion(name, unavailable));
        }).catch(() => spaceUiStore.setCompanion(null, true));
      }
      const panel = new URLSearchParams(window.location.search).get('panel');
      const settingsTab = onlinePanelSettingsTab(panel);
      // Deep links show their panel above the welcome screen without attempting
      // pointer capture before a user gesture.
      if (panel === 'market' || panel === 'agent-build' || settingsTab) spaceUiStore.startGame(false);
      if (panel === 'market') spaceUiStore.toggleInventoryModal(true);
      if (panel === 'agent-build') spaceUiStore.toggleAgentBuild(true);
      if (settingsTab) spaceUiStore.toggleGlobalSettingsModal(true);
      if (session.entry_warning) {
        requestAnimationFrame(() => {
          spaceUiStore.showToast(session.entry_warning, {
            tone: 'warning',
            durationMs: 8000,
          });
        });
      }
      // Keep the convenient engine handle for local debugging without exposing
      // the authenticated session graph to every production-page script.
      if (import.meta.env.DEV) {
        (window as any).game = game;
        if (new URLSearchParams(location.search).get('dev_perf') === '1') {
          const { installFrameDiagnostics } = await import('./dev/FrameDiagnostics.ts');
          installFrameDiagnostics(game);
        }
      }
    },
    {
      onStateChange: state => {
        spaceUiStore.setSessionState(
          state.mode,
          state.queuePosition,
          state.cancelQueue,
          state.onlineReady,
          state.enterOnline
        );
      }
    },
    auth,
  );
}
