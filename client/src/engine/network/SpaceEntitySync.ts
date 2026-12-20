import type { AssemblyTerrain } from '@entropydrop/space-engine/voxel/WorldEditPersistence.ts';
import type { EntityStreamState } from '@entropydrop/space-engine/contraption/EntityStreaming.ts';
import type { ContraptionManager, DisassemblyPlacement } from '@entropydrop/space-engine/contraption/ContraptionManager.ts';
import type { Contraption } from '@entropydrop/space-engine/contraption/Contraption.ts';
import type { ScriptClickedBlock } from '@entropydrop/space-engine/scripting/ScriptProtocol.ts';
import * as THREE from 'three';
import { decode as decodeMessagePack, encode as encodeMessagePack } from '@msgpack/msgpack';
import {
  SpaceEntityClient,
  SpaceEntityApiError,
  type SpaceEntityMessageSendResult,
  type SpaceEntityMessageTicket,
  type SpaceEntityRunState,
  type SpaceWorldEntityRecord,
  type SpaceHostingList,
} from '../../bootstrap/SpaceEntityClient.ts';
import { sha256Hex } from '../../bootstrap/NetworkSafety.ts';
import { ActionDomain } from '@entropydrop/space-engine/actions/BasicActions.ts';
import { CHUNK_SIZE_X } from '@entropydrop/space-engine/voxel/Chunk.ts';
import { TORUS_SIZE_X, TORUS_SIZE_Z, unwrapPeriodicNear, wrapX, wrapZ } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { EntityPoseBuffer, parseEntityPose, type EntityPoseFrame } from './EntityPoseBuffer.ts';
import { resolveWebSocketUrl, type MultiplayerSync } from './MultiplayerSync.ts';


export const SPACE_ENTITY_POLL_INTERVAL_MS = 2_000;
export const SPACE_ENTITY_CHECKPOINT_INTERVAL_MS = 6_000;
const ENTITY_MESSAGE_PROTOCOL = 'space-entity-messages-v1';
const ENTITY_MESSAGE_MAX_FRAME_BYTES = 8 * 1024;
const PHYSICS_LEASE_MAX_ACTIVE_MS = 45_000;
const PHYSICS_LEASE_WAKE_LINEAR_SPEED_SQ = 0.08 * 0.08;
const PHYSICS_LEASE_WAKE_ANGULAR_SPEED_SQ = 0.15 * 0.15;
const PHYSICS_LEASE_REST_SETTLE_MS = 500;
const PHYSICS_OUT_OF_BOUNDS_MIN_Y = -64;
const PHYSICS_OUT_OF_BOUNDS_MAX_Y = 512;

type EntityMessageConnection = {
  epoch: number;
  cancelled: boolean;
  connecting: boolean;
  ready: boolean;
  retryMs: number;
  socket: WebSocket | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  pingTimer: ReturnType<typeof setInterval> | null;
};

function wrappedCentimetres(value: number, wrap: (position: number) => number, extent: number) {
  return Math.round(wrap(value) * 100) % (extent * 100);
}

type SpaceEntitySyncOptions = {
  apiOrigin: string;
  token: string;
  worldId: string;
  currentUserId: string;
  controller: any;
  contraptions: any;
  world: any;
  getPlayerPosition: () => { x: number; z: number };
  fetchImpl?: typeof fetch;
  realtime?: Pick<MultiplayerSync, 'sendEntityPose'>;
  onHostingUpdate?: (state: SpaceHostingList) => void;
  onHostingError?: () => void;
};

/**
 * Loads server-placed entities into the nearby browser simulation window.
 * Only the leased endpoint advances scripts/physics. Other endpoints project
 * received collidable trajectories without advancing their own simulation.
 */
export class SpaceEntitySync {
  private readonly client: SpaceEntityClient;
  private readonly apiOrigin: string;
  private readonly currentUserId: string;
  private readonly controller: any;
  private readonly contraptions: any;
  private readonly world: any;
  private readonly getPlayerPosition: () => { x: number; z: number };
  private readonly instanceId: string;
  private readonly loading = new Set<string>();
  private readonly leasedUntil = new Map<string, number>();
  private readonly leaseKinds = new Map<string, 'physics' | 'code'>();
  private readonly physicsActiveSince = new Map<string, number>();
  private readonly physicsRestingSince = new Map<string, number>();
  private readonly physicsClaimInFlight = new Set<string>();
  private readonly compileStopRetryAt = new WeakMap<Contraption, number>();
  private readonly physicsSettleInFlight = new Set<string>();
  private readonly executionEpochs = new Map<string, number>();
  private readonly executorNames = new Map<string, string | null>();
  private readonly latestRevisions = new Map<string, number>();
  private readonly latestEpochs = new Map<string, number>();
  private readonly leaseRequestsAt = new Map<string, number>();
  private leaseTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly entityAliases = new Map<string, string>();
  private readonly localIdByServerId = new Map<string, string>();
  private readonly saveChains = new Map<string, Promise<void>>();
  private readonly pendingSaves = new Map<string, {
    record: EntityStreamState;
    definitionChanged: boolean;
    releaseExecutionLease?: boolean;
  }>();
  private readonly saveFailures = new Map<string, number>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private saveRetryAt = 0;
  private saveRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly savingKeys = new Set<string>();
  private readonly deletingKeys = new Set<string>();
  private readonly encodedDefinitions = new WeakMap<object, Promise<{ definition: Uint8Array; digest: string }>>();
  private readonly createOperationIds = new Map<string, string>();
  private readonly initialCreateRecords = new Map<string, any>();
  private readonly pendingLocalRecords = new Map<string, any>();
  private readonly lastSnapshotJson = new Map<string, string>();
  private readonly pendingDeletes = new Set<string>();
  // Entity UUIDs are never reused. Keep successful deletions for this session
  // so an older in-flight AOI/definition reply cannot resurrect a deleted entity.
  private readonly deletedEntityIds = new Set<string>();
  private previousAoiIds = new Set<string>();
  private readonly lastAoiRecords = new Map<string, SpaceWorldEntityRecord>();
  private lastCheckpointAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;
  private stopped = false;
  private readonly realtime: SpaceEntitySyncOptions['realtime'];
  private readonly onHostingUpdate: SpaceEntitySyncOptions['onHostingUpdate'];
  private readonly onHostingError: SpaceEntitySyncOptions['onHostingError'];
  private hostingTimer: ReturnType<typeof setInterval> | null = null;
  private hostingPollInFlight: Promise<void> | null = null;
  private readonly poseBuffers = new Map<string, { buffer: EntityPoseBuffer; frame: EntityPoseFrame; receivedAt: number }>();
  private poseSequence = 0;
  private readonly metadataLoading = new Set<string>();
  private readonly metadataRetryAt = new Map<string, number>();
  private readonly entityMessageConnections = new Map<string, EntityMessageConnection>();

  constructor(options: SpaceEntitySyncOptions) {
    this.apiOrigin = options.apiOrigin;
    this.client = new SpaceEntityClient(
      options.apiOrigin,
      options.token,
      options.worldId,
      options.fetchImpl,
    );
    this.currentUserId = options.currentUserId;
    this.controller = options.controller;
    this.contraptions = options.contraptions;
    this.world = options.world;
    this.getPlayerPosition = options.getPlayerPosition;
    if (typeof globalThis.crypto?.randomUUID !== 'function') {
      throw new Error('This browser cannot generate a secure entity executor identity.');
    }
    this.instanceId = globalThis.crypto.randomUUID();
    this.realtime = options.realtime;
    this.onHostingUpdate = options.onHostingUpdate;
    this.onHostingError = options.onHostingError;
  }

  start() {
    if (this.timer) return;
    this.stopped = false;
    if (this.pendingSaves.size) this.schedulePendingSaves();
    this.contraptions?.setRemoteEntityPersistence?.({
      save: (record: Parameters<SpaceEntitySync['queueSave']>[0], options: { definitionChanged?: boolean; releaseExecutionLease?: boolean }) => this.queueSave(record, options),
      remove: (publicId: string) => this.queueDelete(publicId),
      assemble: async (record: EntityStreamState, terrain: AssemblyTerrain) => {
        if (!record.slot || !record.publicId || this.stopped) throw new Error('Entity is not ready to assemble.');
        const local = String(record.publicId);
        const payload = this.snapshotPayload(record);
        const { definition } = await this.encodeDefinition(record.slot);
        const created = await this.client.assembleBrowser({ ...payload, definition }, terrain);
        this.entityAliases.set(local, created.id);
        this.localIdByServerId.set(created.id, local);
        this.adoptServerIdentity(local, created);
        this.lastSnapshotJson.set(created.id, JSON.stringify(payload.snapshot));
      },
    });
    this.controller?.setServerEntityRunStateHandler?.((contraption: Contraption, desiredState: 'running' | 'stopped') => (
      this.setRunState(contraption, desiredState)
    ));
    this.controller?.setServerEntityDisassemblyHandler?.(async (entity: Contraption, placements: DisassemblyPlacement[]) => {
      const id = String(entity.publicId);
      const key = this.queueKey(id);
      if (!entity.publicId || this.stopped || this.saveFailures.has(key) || this.saveChains.has(key) || this.pendingSaves.has(key) || this.deletingKeys.has(key) || !entity.serverRevision) {
        throw new Error('Wait for the entity to finish syncing.');
      }
      await this.queueDelete(id, true, {
        revision: entity.serverRevision, epoch: entity.serverExecutionEpoch ?? 0, placements
      });
    });
    this.controller?.setServerEntityDeleteHandler?.((contraption: Contraption) => this.queueDelete(String(contraption.publicId), true));
    this.controller?.setServerEntityClickHandler?.((contraption: Contraption, click: ScriptClickedBlock) => (
      this.client.sendClickedBlock(contraption.publicId, click, Number(contraption.serverExecutionEpoch))
    ));
    void this.poll();
    if (this.onHostingUpdate) {
      void this.pollHosting().catch(() => { });
      this.hostingTimer = setInterval(() => void this.pollHosting().catch(() => { }), 3_000);
      this.hostingTimer.unref?.();
    }
    this.timer = setInterval(() => void this.poll(), SPACE_ENTITY_POLL_INTERVAL_MS);
  }

  stop() {
    this.stopped = true;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    if (this.saveRetryTimer) clearTimeout(this.saveRetryTimer);
    this.saveRetryTimer = null;
    for (const entityId of [...this.entityMessageConnections.keys()]) this.closeEntityMessageConnection(entityId);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.hostingTimer) clearInterval(this.hostingTimer);
    this.hostingTimer = null;
    if (this.leaseTimer) clearTimeout(this.leaseTimer);
    this.leaseTimer = null;
    this.leasedUntil.clear();
    this.leaseKinds.clear();
    this.physicsActiveSince.clear();
    this.physicsRestingSince.clear();
    this.physicsClaimInFlight.clear();
    this.physicsSettleInFlight.clear();
    this.executionEpochs.clear();
    this.poseBuffers.clear();
    this.enforceExecutionLeases();
    this.controller?.setServerEntityRunStateHandler?.(null);
    this.controller?.setServerEntityDisassemblyHandler?.(null);
    this.controller?.setServerEntityDeleteHandler?.(null);
    this.controller?.setServerEntityClickHandler?.(null);
    this.contraptions?.setRemoteEntityPersistence?.(null);
  }

  private clearLocalLease(id: string) {
    this.leasedUntil.delete(id);
    this.executionEpochs.delete(id);
    this.leaseKinds.delete(id);
    this.physicsActiveSince.delete(id);
    this.physicsRestingSince.delete(id);
  }

  private setEntityPhysicsEnabled(entity: any, enabled: boolean) {
    const current = entity?.isPhysicsSimulationEnabled?.() ?? entity?.physicsSimulationEnabled !== false;
    if (current === enabled) return;
    entity?.setPhysicsSimulationEnabled?.(enabled);
    if (entity && typeof entity.setPhysicsSimulationEnabled !== 'function') {
      entity.physicsSimulationEnabled = enabled;
    }
  }

  private hasDynamicBodies(entity: Contraption | EntityStreamState): boolean {
    if ('rigidBodies' in entity) {
      if (entity.bodyType === 'dynamic') return true;
      for (const body of entity.rigidBodies.values()) if (body.type === 'dynamic') return true;
      return false;
    }
    return entity.bodies?.some(body => body.type === 'dynamic') ?? false;
  }

  private hasAwakeDynamicMotion(entity: Contraption): boolean {
    if (this.contraptions.physics?.isSleeping?.(entity) === true) return false;
    for (const body of entity.rigidBodies?.values() || []) {
      if (body.type === 'dynamic' && (body.velocity.lengthSq() > PHYSICS_LEASE_WAKE_LINEAR_SPEED_SQ
        || body.angularVelocity.lengthSq() > PHYSICS_LEASE_WAKE_ANGULAR_SPEED_SQ)) return true;
    }
    return false;
  }

  private zeroEntityMotion(entity: any) {
    entity?.velocity?.set?.(0, 0, 0);
    entity?.angularVelocity?.set?.(0, 0, 0);
    for (const body of entity?.rigidBodies?.values?.() || []) {
      body.velocity?.set?.(0, 0, 0);
      body.angularVelocity?.set?.(0, 0, 0);
    }
  }

  private reconcileLocalPhysicsLeases() {
    if (this.stopped) return;
    const now = Date.now();
    const wakeIds: string[] = [];
    for (const entity of this.contraptions.contraptions || []) {
      if (!entity?.serverManaged || entity.serverExecutionMode === 'hosted'
        || entity.serverDesiredRunState !== 'stopped' || this.isWrenchManipulating(entity)) continue;
      const id = String(entity.publicId || '');
      if (!id || this.deletedEntityIds.has(id) || this.deletingKeys.has(this.queueKey(id))) continue;
      const localActive = (this.leasedUntil.get(id) || 0) > now;
      const localKind = localActive ? (this.leaseKinds.get(id) || 'code') : 'none';
      if (localActive && localKind === 'physics') {
        this.checkLocalPhysicsLeaseSettle(entity, id, now);
        continue;
      }
      if (localActive) continue;
      const remoteActive = (entity.serverExecutionLeaseKind === 'physics' || entity.serverExecutionLeaseKind === 'code')
        && Date.parse(entity.serverExecutionLeaseExpiresAt || '') > now;
      if (remoteActive || this.physicsClaimInFlight.has(id) || this.physicsSettleInFlight.has(id)) continue;
      if (this.hasAwakeDynamicMotion(entity)) {
        wakeIds.push(id);
      }
    }
    if (wakeIds.length > 0) {
      void this.claimPhysicsLeasesForWake(wakeIds);
    }
  }

  private checkLocalPhysicsLeaseSettle(entity: any, id: string, now: number) {
    if (this.physicsSettleInFlight.has(id) || this.pendingSaves.get(this.queueKey(id))?.releaseExecutionLease) return;
    const y = Number(entity.position?.y ?? 0);
    const outOfBounds = y < PHYSICS_OUT_OF_BOUNDS_MIN_Y || y > PHYSICS_OUT_OF_BOUNDS_MAX_Y;
    const timedOut = now - (this.physicsActiveSince.get(id) || now) >= PHYSICS_LEASE_MAX_ACTIVE_MS;
    let sleeping = false;
    if (typeof this.contraptions?.physics?.isSleeping === 'function') {
      sleeping = this.contraptions.physics.isSleeping(entity) === true;
    } else if (entity.isPhysicsSleeping === true) {
      sleeping = true;
    } else if (!this.hasAwakeDynamicMotion(entity)) {
      const restStart = this.physicsRestingSince.get(id) ?? now;
      this.physicsRestingSince.set(id, restStart);
      sleeping = now - restStart >= PHYSICS_LEASE_REST_SETTLE_MS;
    } else {
      this.physicsRestingSince.delete(id);
    }
    if (!sleeping && !timedOut && !outOfBounds) return;
    if (sleeping || outOfBounds) this.zeroEntityMotion(entity);
    void this.settleLocalPhysicsLease(entity, id);
  }

  private async claimPhysicsLeasesForWake(entityIds: string[]) {
    const ids = entityIds.filter(id => !this.physicsClaimInFlight.has(id) && !this.deletedEntityIds.has(id));
    if (!ids.length || this.stopped) return;
    for (const id of ids) this.physicsClaimInFlight.add(id);
    const requestedAt = Date.now();
    try {
      const leases = await this.client.claimExecutionLeases(this.instanceId, [], { physicsEntityIds: ids });
      if (this.stopped) return;
      this.acceptLeases(leases, requestedAt, 'physics');
      for (const lease of leases) {
        const active = this.contraptions.findActiveContraptionByPublicId?.(lease.entity_id)
          || this.contraptions.contraptions?.find((item: any) => String(item.publicId) === lease.entity_id);
        if (!active || active.serverDesiredRunState !== 'stopped') continue;
        if (lease.granted && this.leaseKinds.get(lease.entity_id) === 'physics'
          && this.executionEpochs.get(lease.entity_id) === lease.execution_epoch
          && (this.leasedUntil.get(lease.entity_id) || 0) > Date.now()) {
          active.serverExecutesLocally = true;
          active.serverExecutionEpoch = lease.execution_epoch;
          active.serverExecutionLeaseKind = 'physics';
          active.serverExecutorName = lease.executor_name || active.serverExecutorName || null;
          active.serverExecutionLeaseExpiresAt = new Date(this.leasedUntil.get(lease.entity_id)!).toISOString();
          this.setEntityPhysicsEnabled(active, true);
        }
      }
    } catch (error) {
      console.warn('Space entity physics lease claim failed.', error);
    } finally {
      for (const id of ids) this.physicsClaimInFlight.delete(id);
    }
  }

  private async settleLocalPhysicsLease(entity: any, id: string) {
    if (this.physicsSettleInFlight.has(id) || this.stopped) return;
    this.physicsSettleInFlight.add(id);
    try {
      const manager: Pick<ContraptionManager, 'captureContraptionForStreaming'> = this.contraptions;
      const record = manager.captureContraptionForStreaming(entity);
      await this.queueSave(record, { definitionChanged: false, releaseExecutionLease: true });
    } catch (error) {
      console.warn(`Space entity ${id} physics lease could not be released cleanly.`, error);
    } finally {
      this.physicsSettleInFlight.delete(id);
    }
  }

  /** Called after the authoritative fixed tick, never from render interpolation. */
  publishPoses() {
    if (this.stopped) return;
    this.enforceExecutionLeases();
    this.reconcileLocalPhysicsLeases();
    if (!this.realtime) return;
    const sequence = ++this.poseSequence;
    const now = Date.now();
    for (const entity of this.contraptions.contraptions || []) {
      const id = String(entity.publicId);
      const epoch = this.executionEpochs.get(id);
      if (!entity.serverManaged || !epoch || (this.leasedUntil.get(id) || 0) <= now) continue;
      const bodies = [...(entity.rigidBodies?.values?.() || [])].map((body: any) => ({
        id: String(body.id), position: body.position.toArray(), quaternion: body.quaternion.toArray(),
        velocity: body.velocity.toArray(), angularVelocity: body.angularVelocity.toArray(),
        collisionEnabled: entity.getNodeCollisionEnabled?.(body.id) !== false,
      }));
      // The root is first, so the relay's AOI follows the entity, not a child.
      bodies.sort((a, b) => Number(b.id === entity.rootComponentId) - Number(a.id === entity.rootComponentId));
      if (!bodies.length || bodies.length > 128) continue;
      this.realtime.sendEntityPose({
        entity_id: id, instance_id: this.instanceId,
        execution_epoch: epoch, sequence, bodies
      });
    }
  }

  receivePose(value: EntityPoseFrame) {
    const frame = parseEntityPose(value);
    if (this.stopped || !frame || this.deletedEntityIds.has(frame.entity_id)) return;
    const active = this.contraptions.findActiveContraptionByPublicId?.(frame.entity_id);
    if (active && (frame.execution_epoch < (active.serverExecutionEpoch || 0)
      || frame.revision < (active.serverRevision || 0)
      || frame.definition_digest !== active.serverDefinitionDigest)) return;
    const localEpoch = this.executionEpochs.get(frame.entity_id);
    if (localEpoch && frame.execution_epoch === localEpoch) return; // Never correct the executor with its own echo.
    if (localEpoch && frame.execution_epoch > localEpoch) {
      this.clearLocalLease(frame.entity_id);
      this.enforceExecutionLeases();
    }
    let entry = this.poseBuffers.get(frame.entity_id);
    if (!entry) {
      entry = { buffer: new EntityPoseBuffer(), frame, receivedAt: Date.now() };
      this.poseBuffers.set(frame.entity_id, entry);
    }
    if (!entry.buffer.push(frame, Date.now())) return;
    this.latestEpochs.set(frame.entity_id, frame.execution_epoch);
    this.latestRevisions.set(frame.entity_id, Math.max(frame.revision, this.latestRevisions.get(frame.entity_id) || 0));
    entry.frame = frame;
    entry.receivedAt = Date.now();
    while (this.poseBuffers.size > 256) this.poseBuffers.delete(this.poseBuffers.keys().next().value!);
    if (active) {
      active.serverExecutionEpoch = frame.execution_epoch;
      active.serverExecutionLeaseExpiresAt = frame.lease_expires_at;
      if (frame.lease_kind === 'physics') {
        active.serverExecutionLeaseKind = 'physics';
        if (!this.isWrenchManipulating(active)) {
          active.serverExecutesLocally = false;
          active.scriptStatus = 'stopped';
          this.setEntityPhysicsEnabled(active, false);
        }
      } else {
        active.serverExecutionLeaseKind = 'code';
        active.serverCanControl = active.serverCanEdit = false;
        // Packets sent before Stop may arrive during or after a local drag.
        // Only a newer server intent may resume a released, stopped entity.
        if (!this.isWrenchManipulating(active)
          && !(active.serverDesiredRunState === 'stopped' && frame.revision <= (active.serverRevision || 0))) {
          active.serverDesiredRunState = 'running';
        }
      }
    } else if (this.metadataLoading.size < 8 && !this.metadataLoading.has(frame.entity_id)
      && Date.now() >= (this.metadataRetryAt.get(frame.entity_id) || 0)) {
      // A fast moving entity can enter realtime AOI before its next durable
      // position checkpoint moves the REST index. Fetch its metadata by ID.
      this.metadataLoading.add(frame.entity_id);
      this.metadataRetryAt.set(frame.entity_id, Date.now() + 2_000);
      while (this.metadataRetryAt.size > 256) this.metadataRetryAt.delete(this.metadataRetryAt.keys().next().value!);
      void this.client.get(frame.entity_id).then(async record => {
        if (this.stopped || this.isStale(record)) return;
        const latest = this.poseBuffers.get(frame.entity_id);
        const player = this.getPlayerPosition();
        if (!latest || Date.now() - latest.receivedAt > 500
          || !this.isPositionInAoi(latest.frame.bodies[0].position, player, this.aoiRadiusCm())) return;
        this.lastAoiRecords.set(record.id, record);
        this.previousAoiIds.add(record.id);
        await this.applyRecord(record);
      }).catch(error => console.warn('Moving Space entity metadata could not be loaded.', error))
        .finally(() => this.metadataLoading.delete(frame.entity_id));
    }
  }

  async sendMessage(
    sourceId: string,
    targetId: string,
    messageType: string,
    payload: string | readonly number[],
    encoding: 'utf8' | 'protobuf' = 'utf8',
    command?: { commandId?: string },
  ): Promise<SpaceEntityMessageSendResult | { ok: false; reason: string; status?: number }> {
    const entity = this.contraptions.findActiveContraptionByPublicId?.(sourceId)
      || this.contraptions.contraptions?.find((item: any) => String(item.publicId) === sourceId);
    const epoch = this.executionEpochs.get(sourceId) || 0;
    if (this.stopped || !entity || entity.serverManaged !== true
      || entity.serverExecutionMode === 'hosted' || entity.serverExecutesLocally !== true
      || entity.serverDesiredRunState !== 'running' || entity.serverExecutionEpoch !== epoch
      || entity.scriptStatus !== 'running' || !epoch || (this.leasedUntil.get(sourceId) || 0) <= Date.now()) {
      return { ok: false, reason: 'source_inactive' };
    }
    try {
      const operation = String(command?.commandId || globalThis.crypto.randomUUID());
      const idempotencyKey = `${this.instanceId}:${epoch}:${operation}`;
      return await this.client.sendMessage(
        sourceId, targetId, messageType, payload, encoding,
        this.instanceId, epoch, idempotencyKey,
      );
    } catch (error: any) {
      return {
        ok: false,
        reason: String(error?.code || error?.message || 'message_send_failed'),
        ...(Number.isInteger(error?.status) ? { httpStatus: error.status } : {}),
      };
    }
  }

  /** Run before player collision; rendering uses these same physical poses. */
  updateReplicaPoses(dt: number) {
    const now = Date.now();
    for (const entity of this.contraptions.contraptions || []) {
      if (!entity.serverManaged || entity.serverExecutesLocally || this.isWrenchManipulating(entity)) continue;
      const entry = this.poseBuffers.get(String(entity.publicId));
      if (!entry || entry.frame.execution_epoch < (entity.serverExecutionEpoch || 0)
        || entry.frame.revision < (entity.serverRevision || 0)
        || entry.frame.definition_digest !== entity.serverDefinitionDigest
        || (entity.serverDesiredRunState !== 'running'
          && !(entry.frame.lease_kind === 'physics' && entity.serverExecutionLeaseKind === 'physics'))) continue;
      const bodies = entry.buffer.sample(now, entity.position);
      if (bodies) {
        entity.applyReplicaBodyPoses?.(bodies, dt, { resetHistory: entity.serverReplicaEpoch !== entry.frame.execution_epoch });
        entity.serverReplicaEpoch = entry.frame.execution_epoch;
      }
      if (now - entry.receivedAt > 500) {
        // Never keep stale contact velocities when the publisher disconnects.
        entity.velocity?.set(0, 0, 0);
        entity.angularVelocity?.set(0, 0, 0);
        for (const body of entity.rigidBodies?.values?.() || []) {
          body.velocity.set(0, 0, 0); body.angularVelocity.set(0, 0, 0);
        }
      }
    }
  }

  async poll() {
    if (this.stopped) return;
    this.enforceExecutionLeases();
    if (this.pollInFlight) return;
    this.pollInFlight = true;
    try {
      const position = { ...this.getPlayerPosition() };
      const radiusCm = this.aoiRadiusCm();
      const list = await this.client.list(
        wrappedCentimetres(position.x, wrapX, TORUS_SIZE_X),
        wrappedCentimetres(position.z, wrapZ, TORUS_SIZE_Z),
        radiusCm,
      );
      if (this.stopped) return;
      try {
        await this.renewExecutionLeases(list.items);
      } catch (error) {
        console.warn('Space entity execution lease could not be renewed; entities stay stopped.', error);
      }
      if (this.stopped) return;
      await Promise.all(list.items.map(entity => this.applyRecord(entity)));
      const currentIds = new Set(list.items.map(entity => entity.id));
      const liveRecords = new Map<string, SpaceWorldEntityRecord>();
      for (const [id, entry] of this.poseBuffers) {
        if (Date.now() - entry.receivedAt > 500) continue;
        const [x, , z] = entry.frame.bodies[0].position;
        const distance = Math.hypot(unwrapPeriodicNear(x, position.x, TORUS_SIZE_X) - position.x,
          unwrapPeriodicNear(z, position.z, TORUS_SIZE_Z) - position.z);
        if (distance > radiusCm / 100) continue;
        currentIds.add(id);
        const record = this.lastAoiRecords.get(id);
        if (record) liveRecords.set(id, record);
      }
      if (!list.truncated) this.removeEntitiesOutsideAoi(currentIds, position, radiusCm);
      // An incomplete list does not prove that a previously seen entity left
      // the AOI or was deleted. Keep it until a complete poll can reconcile it.
      if (!list.truncated) {
        this.previousAoiIds = currentIds;
        this.lastAoiRecords.clear();
        for (const [id, record] of liveRecords) this.lastAoiRecords.set(id, record);
      }
      for (const entity of list.items) {
        this.previousAoiIds.add(entity.id);
        this.lastAoiRecords.set(entity.id, entity);
      }
      if (Date.now() - this.lastCheckpointAt >= SPACE_ENTITY_CHECKPOINT_INTERVAL_MS) {
        this.lastCheckpointAt = Date.now();
        for (const entityId of [...this.pendingDeletes]) this.queueDelete(entityId);
      }
      if (list.truncated) {
        console.warn('Space entity AOI was truncated; only the closest server entities are loaded.');
      }
    } catch (error) {
      console.warn('Space entity synchronization is temporarily unavailable.', error);
    } finally {
      this.enforceExecutionLeases();
      this.pollInFlight = false;
    }
  }

  /** Also called before each simulation frame, including after tab suspension. */
  enforceExecutionLeases() {
    const now = Date.now();
    for (const [id, expires] of this.leasedUntil) {
      if (expires <= now) this.clearLocalLease(id);
    }
    const reconcile = (entity: any) => {
      if (!entity?.serverManaged || this.isWrenchManipulating(entity)) return;
      if (entity.serverExecutionMode === 'hosted') {
        entity.serverExecutesLocally = false;
        entity.scriptStatus = 'stopped';
        this.setEntityPhysicsEnabled(entity, false);
        return;
      }
      const id = String(entity.publicId || '');
      const localActive = (this.leasedUntil.get(id) || 0) > now;
      const localKind = localActive ? (this.leaseKinds.get(id) || 'code') : 'none';
      if (entity.serverDesiredRunState === 'running') {
        if (localActive && localKind === 'code' && entity.serverExecutesLocally === true) {
          // An automatically resumed snapshot can fail compilation after a
          // lease was granted. Stop only the current holder, never a replica.
          if (entity.scriptStatus === 'stopped' && !this.stopped && (this.compileStopRetryAt.get(entity) ?? 0) <= now
            && (entity.hasRunnableScripts?.() === false || entity.getScriptCompileFailure?.())) {
            this.compileStopRetryAt.set(entity, Infinity);
            void this.setRunState(entity, 'stopped').then(
              () => this.compileStopRetryAt.delete(entity),
              () => this.compileStopRetryAt.set(entity, Date.now() + SPACE_ENTITY_POLL_INTERVAL_MS),
            );
          }
          return;
        }
        entity.serverExecutesLocally = false;
        entity.scriptStatus = 'stopped';
        this.setEntityPhysicsEnabled(entity, false);
        return;
      }
      if (localActive && localKind === 'physics' && entity.serverExecutesLocally === true) {
        if (entity.scriptStatus === 'running') entity.scriptStatus = 'stopped';
        this.setEntityPhysicsEnabled(entity, true);
        return;
      }
      entity.serverExecutesLocally = false;
      if (entity.scriptStatus === 'running') entity.scriptStatus = 'stopped';
      const remotePhysicsActive = entity.serverExecutionLeaseKind === 'physics'
        && Date.parse(entity.serverExecutionLeaseExpiresAt || '') > now;
      if (!remotePhysicsActive && entity.serverExecutionLeaseKind === 'physics') {
        entity.serverExecutionLeaseKind = 'none';
      }
      this.setEntityPhysicsEnabled(entity, !remotePhysicsActive && this.hasDynamicBodies(entity));
    };
    for (const entity of this.contraptions.contraptions || []) reconcile(entity);
    for (const records of this.contraptions.dormantContraptions?.values?.() || []) {
      for (const record of records.values()) reconcile(record);
    }
    this.syncEntityMessageConnections();
  }

  private syncEntityMessageConnections() {
    const active = new Map<string, any>();
    for (const entity of this.contraptions.contraptions || []) {
      const id = String(entity.publicId || '');
      if (!id) continue;
      active.set(id, entity);
    }
    for (const [entityId, connection] of this.entityMessageConnections) {
      const entity = active.get(entityId);
      const stillActive = !!entity && !this.stopped
        && entity.serverManaged === true
        && entity.serverExecutionMode !== 'hosted'
        && entity.serverExecutesLocally === true
        && entity.serverDesiredRunState === 'running'
        && entity.scriptStatus === 'running'
        && !this.isWrenchManipulating(entity)
        && connection.epoch === (this.executionEpochs.get(entityId) || 0)
        && (this.leasedUntil.get(entityId) || 0) > Date.now();
      if (!stillActive) this.closeEntityMessageConnection(entityId);
    }
    if (this.stopped || typeof WebSocket === 'undefined') return;
    for (const [entityId, entity] of active) {
      const epoch = this.executionEpochs.get(entityId) || 0;
      if (entity.serverManaged !== true || entity.serverExecutionMode === 'hosted'
        || entity.serverExecutesLocally !== true || entity.serverDesiredRunState !== 'running'
        || entity.scriptStatus !== 'running' || this.isWrenchManipulating(entity)
        || !epoch || (this.leasedUntil.get(entityId) || 0) <= Date.now()) continue;
      this.ensureEntityMessageConnection(entityId, epoch);
    }
  }

  private ensureEntityMessageConnection(entityId: string, epoch: number) {
    const current = this.entityMessageConnections.get(entityId);
    if (current && current.epoch === epoch && !current.cancelled) return;
    if (current) this.closeEntityMessageConnection(entityId);
    const entry: EntityMessageConnection = {
      epoch, cancelled: false, connecting: false, ready: false, retryMs: 500,
      socket: null, retryTimer: null, pingTimer: null,
    };
    this.entityMessageConnections.set(entityId, entry);
    void this.connectEntityMessageSocket(entityId, entry);
  }

  private async connectEntityMessageSocket(entityId: string, entry: EntityMessageConnection) {
    if (entry.cancelled || this.entityMessageConnections.get(entityId) !== entry || entry.connecting) return;
    entry.connecting = true;
    try {
      const ticket = await this.client.createMessageTicket(entityId, this.instanceId, entry.epoch);
      if (entry.cancelled || this.entityMessageConnections.get(entityId) !== entry) return;
      const url = resolveWebSocketUrl(ticket.websocket_url, this.apiOrigin);
      const socket = new WebSocket(url, ENTITY_MESSAGE_PROTOCOL);
      entry.socket = socket;
      socket.binaryType = 'arraybuffer';
      socket.onopen = () => {
        if (entry.cancelled || this.entityMessageConnections.get(entityId) !== entry) {
          socket.close();
          return;
        }
        try {
          socket.send(encodeMessagePack({ type: 'hello', ticket: ticket.ticket }));
        } catch (_) {
          socket.close();
        }
      };
      socket.onmessage = event => this.handleEntityMessageFrame(entityId, entry, ticket, event.data);
      socket.onerror = () => socket.close();
      socket.onclose = () => {
        if (entry.socket === socket) entry.socket = null;
        entry.ready = false;
        if (entry.pingTimer) clearInterval(entry.pingTimer);
        entry.pingTimer = null;
        this.scheduleEntityMessageReconnect(entityId, entry);
      };
    } catch (_) {
      this.scheduleEntityMessageReconnect(entityId, entry);
    } finally {
      entry.connecting = false;
    }
  }

  private handleEntityMessageFrame(
    entityId: string,
    entry: EntityMessageConnection,
    ticket: SpaceEntityMessageTicket,
    data: unknown,
  ) {
    if (entry.cancelled || this.entityMessageConnections.get(entityId) !== entry) return;
    let bytes: Uint8Array;
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (data instanceof Uint8Array) bytes = data;
    else return;
    if (bytes.byteLength < 1 || bytes.byteLength > ENTITY_MESSAGE_MAX_FRAME_BYTES) return;
    let frame: any;
    try { frame = decodeMessagePack(bytes); } catch (_) { return; }
    if (!frame || typeof frame !== 'object') return;
    if (frame.type === 'ready') {
      if (frame.protocol !== ticket.protocol || frame.protocol !== ENTITY_MESSAGE_PROTOCOL
        || frame.entity_id !== entityId) return;
      entry.ready = true;
      entry.retryMs = 500;
      if (entry.pingTimer) clearInterval(entry.pingTimer);
      entry.pingTimer = setInterval(() => {
        const socket = entry.socket;
        if (!socket || socket.readyState !== WebSocket.OPEN || !entry.ready) return;
        try { socket.send(encodeMessagePack({ type: 'ping' })); } catch (_) { socket.close(); }
      }, 8_000);
      entry.pingTimer.unref?.();
      return;
    }
    if (frame.type !== 'entity_message' || frame.target_id !== entityId
      || frame.target_execution_epoch !== entry.epoch
      || typeof frame.message_id !== 'string' || typeof frame.source_id !== 'string'
      || typeof frame.message_type !== 'string' || !/^[a-z][a-z0-9._-]{0,15}$/.test(frame.message_type)
      || !['utf8', 'protobuf'].includes(frame.encoding)
      || (frame.message_type === 'chat' && frame.encoding !== 'utf8')
      || (frame.encoding === 'protobuf' && !/\.v[1-9][0-9]*$/.test(frame.message_type))
      || !(frame.payload instanceof Uint8Array) || frame.payload.byteLength > 4096) return;

    let payload: string | number[];
    if (frame.encoding === 'utf8') {
      try { payload = new TextDecoder('utf-8', { fatal: true }).decode(frame.payload); } catch (_) { return; }
    } else {
      payload = Array.from(frame.payload);
    }
    const entity = this.contraptions.findActiveContraptionByPublicId?.(entityId)
      || this.contraptions.contraptions?.find((item: any) => String(item.publicId) === entityId);
    if (!entity || entity.serverExecutionEpoch !== entry.epoch || entity.scriptStatus !== 'running') return;
    if (frame.clicked_block === true) {
      if (frame.message_type !== 'clicked_block' || frame.encoding !== 'utf8') return;
      try {
        const click = JSON.parse(payload as string);
        if (click.eventId !== frame.message_id || click.entityId !== entityId || click.playerId !== frame.source_id) return;
        entity.enqueueClickedBlock?.(click);
      } catch (_) { /* Ignore malformed native input. */ }
      return;
    }
    entity.enqueueEntityMessage?.({
      messageId: frame.message_id,
      sourceId: frame.source_id,
      targetId: entityId,
      type: frame.message_type,
      encoding: frame.encoding,
      payload,
    });
  }

  private scheduleEntityMessageReconnect(entityId: string, entry: EntityMessageConnection) {
    if (entry.cancelled || this.entityMessageConnections.get(entityId) !== entry || this.stopped
      || entry.retryTimer) return;
    const delay = entry.retryMs;
    entry.retryMs = Math.min(15_000, Math.ceil(entry.retryMs * 1.8));
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      if (entry.cancelled || this.entityMessageConnections.get(entityId) !== entry) return;
      void this.connectEntityMessageSocket(entityId, entry);
    }, delay);
    entry.retryTimer.unref?.();
  }

  private closeEntityMessageConnection(entityId: string) {
    const entry = this.entityMessageConnections.get(entityId);
    if (!entry) return;
    this.entityMessageConnections.delete(entityId);
    entry.cancelled = true;
    if (entry.retryTimer) clearTimeout(entry.retryTimer);
    if (entry.pingTimer) clearInterval(entry.pingTimer);
    entry.retryTimer = null;
    entry.pingTimer = null;
    if (entry.socket) {
      entry.socket.onclose = null;
      entry.socket.onmessage = null;
      entry.socket.onerror = null;
      entry.socket.close();
    }
    entry.socket = null;
  }

  private acceptLeases(
    leases: Awaited<ReturnType<SpaceEntityClient['claimExecutionLeases']>>,
    requestedAt: number,
    defaultKind: 'physics' | 'code' = 'code',
  ) {
    if (this.stopped) return;
    for (const lease of leases) {
      if (requestedAt < (this.leaseRequestsAt.get(lease.entity_id) || 0)) continue;
      if (lease.granted && lease.execution_epoch < (this.latestEpochs.get(lease.entity_id) || 0)) continue;
      this.leaseRequestsAt.set(lease.entity_id, requestedAt);
      // Bound the deadline by the request start as well as server time. A slow
      // response must not extend an eight-second lease on this browser.
      const expires = Math.min(Date.parse(lease.lease_expires_at || ''), requestedAt + 8_000);
      if (lease.granted && expires > Date.now()) {
        const kind: 'physics' | 'code' = lease.lease_kind === 'physics'
          || (lease.lease_kind === undefined && defaultKind === 'physics')
          ? 'physics'
          : 'code';
        this.leasedUntil.set(lease.entity_id, expires);
        this.leaseKinds.set(lease.entity_id, kind);
        if (kind === 'physics') {
          if (!this.physicsActiveSince.has(lease.entity_id)) {
            this.physicsActiveSince.set(lease.entity_id, Date.now());
          }
        } else {
          this.physicsActiveSince.delete(lease.entity_id);
          this.physicsRestingSince.delete(lease.entity_id);
        }
        this.executionEpochs.set(lease.entity_id, lease.execution_epoch);
        this.executorNames.set(lease.entity_id, lease.executor_name || null);
        this.latestEpochs.set(lease.entity_id, lease.execution_epoch);
      } else {
        this.clearLocalLease(lease.entity_id);
      }
    }
    this.enforceExecutionLeases();
    this.scheduleLeaseExpiry();
  }

  private scheduleLeaseExpiry() {
    if (this.leaseTimer) clearTimeout(this.leaseTimer);
    this.leaseTimer = null;
    if (!this.leasedUntil.size) return;
    this.leaseTimer = setTimeout(() => {
      this.leaseTimer = null;
      this.enforceExecutionLeases();
      this.scheduleLeaseExpiry();
    }, Math.max(1, Math.min(...this.leasedUntil.values()) - Date.now()));
    this.leaseTimer.unref?.();
  }

  private isStale(entity: SpaceWorldEntityRecord) {
    if (this.deletedEntityIds.has(entity.id)) return true;
    if (entity.execution_epoch !== undefined && entity.execution_epoch < (this.latestEpochs.get(entity.id) || 0)) return true;
    const active = this.contraptions.findActiveContraptionByPublicId?.(entity.id)
      || this.contraptions.contraptions?.find((item: Contraption) => String(item.publicId) === entity.id);
    return Math.max(this.latestRevisions.get(entity.id) || 0, Number(active?.serverRevision) || 0) > entity.revision;
  }

  private effectiveServerLeaseKind(entity: SpaceWorldEntityRecord, remoteLeaseActive: boolean): 'none' | 'physics' | 'code' {
    if (entity.execution_lease_kind === 'code' || entity.execution_lease_kind === 'physics' || entity.execution_lease_kind === 'none') {
      if (entity.execution_lease_kind !== 'none' && !remoteLeaseActive && entity.execution_mode !== 'hosted') {
        return 'none';
      }
      return entity.execution_lease_kind;
    }
    if (remoteLeaseActive) {
      return entity.desired_run_state === 'running' ? 'code' : 'none';
    }
    return 'none';
  }

  private metadata(entity: SpaceWorldEntityRecord) {
    const now = Date.now();
    const localLeaseActive = (this.leasedUntil.get(entity.id) || 0) > now;
    const localKind = localLeaseActive ? (this.leaseKinds.get(entity.id) || 'code') : 'none';
    const expectedKind = entity.desired_run_state === 'running' ? 'code' : 'physics';
    const executesLocally = entity.execution_mode !== 'hosted'
      && localLeaseActive
      && localKind === expectedKind
      && (entity.execution_user_id == null || entity.execution_user_id === this.currentUserId)
      && (entity.execution_epoch === undefined || this.executionEpochs.get(entity.id) === entity.execution_epoch);
    const remoteLeaseActive = Date.parse(entity.execution_lease_expires_at || '') > now;
    const serverLeaseKind = executesLocally
      ? localKind
      : this.effectiveServerLeaseKind(entity, remoteLeaseActive);
    const occupiedElsewhere = entity.execution_mode === 'hosted'
      || (!executesLocally && remoteLeaseActive && serverLeaseKind === 'code');
    return {
      serverManaged: true,
      serverExecutionMode: entity.execution_mode || 'browser',
      serverHostingEnabled: entity.hosting_enabled === true,
      serverHostingCoreId: entity.hosting_core_id ?? null,
      serverCanManageHosting: entity.can_manage_hosting === true,
      serverOwnerUserId: entity.owner_user_id,
      serverOwnerName: entity.owner_name || null,
      serverExecutorName: (executesLocally ? this.executorNames.get(entity.id) : null) || entity.executor_name || null,
      serverExecutionLeaseExpiresAt: executesLocally
        ? new Date(this.leasedUntil.get(entity.id)!).toISOString() : entity.execution_lease_expires_at || null,
      serverExecutionLeaseKind: serverLeaseKind,
      serverCanControl: entity.can_control && !occupiedElsewhere,
      serverCanEdit: entity.can_edit && !occupiedElsewhere,
      serverExecutesLocally: executesLocally,
      serverExecutionEpoch: entity.execution_epoch || 0,
      serverRevision: entity.revision,
      serverAuthoredRevision: entity.authored_revision ?? entity.revision,
      serverDesiredRunState: entity.desired_run_state,
      serverDefinitionDigest: entity.definition_digest,
      serverSnapshotDigest: entity.snapshot_digest,
    };
  }

  private dormantMetadata(entity: SpaceWorldEntityRecord) {
    const metadata = this.metadata(entity);
    const runningCode = metadata.serverExecutesLocally && entity.desired_run_state === 'running';
    const localPhysics = metadata.serverExecutionMode !== 'hosted'
      && (runningCode
        || (entity.desired_run_state === 'stopped' && metadata.serverExecutesLocally)
        || (entity.desired_run_state === 'stopped' && metadata.serverExecutionLeaseKind === 'none'));
    return {
      ...metadata,
      ...(!entity.snapshot_digest ? {
        constructorOrigin: [entity.position.x_cm / 100, entity.position.y_cm / 100, entity.position.z_cm / 100],
        quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), entity.yaw_quarter_turns * Math.PI / 2).toArray(),
      } : {}),
      physicsSimulationEnabled: localPhysics,
      scriptStatus: runningCode ? 'running' : 'stopped',
    };
  }

  private async renewExecutionLeases(entities: SpaceWorldEntityRecord[]) {
    const now = Date.now();
    const running = entities.filter(entity => (
      !this.isStale(entity) && entity.desired_run_state === 'running'
      && entity.execution_mode !== 'hosted'
      && (this.contraptions.findActiveContraptionByPublicId?.(entity.id) || this.isEntityInCurrentAoi(entity))
    ));
    const activePhysics = entities.filter(entity => (
      !this.isStale(entity) && entity.desired_run_state === 'stopped'
      && entity.execution_mode !== 'hosted'
      && (this.leasedUntil.get(entity.id) || 0) > now
      && this.leaseKinds.get(entity.id) === 'physics'
      && (entity.execution_epoch === undefined || entity.execution_epoch <= (this.executionEpochs.get(entity.id) || 0))
    ));
    const retainedIds = new Set([...running.map(entity => entity.id), ...activePhysics.map(entity => entity.id)]);
    for (const entity of entities) {
      if (!this.isStale(entity) && !retainedIds.has(entity.id)) this.clearLocalLease(entity.id);
    }
    const dueCode = running.filter(entity => (this.leasedUntil.get(entity.id) || 0) <= now + 4_000
      && ((this.leasedUntil.has(entity.id) && this.leaseKinds.get(entity.id) === 'code')
        || !(Date.parse(entity.execution_lease_expires_at || '') > now)
        || entity.execution_lease_kind === 'physics'));
    const duePhysics = activePhysics.filter(entity => (this.leasedUntil.get(entity.id) || 0) <= now + 4_000);
    if (dueCode.length === 0 && duePhysics.length === 0) return;
    const leases = duePhysics.length > 0
      ? await this.client.claimExecutionLeases(
        this.instanceId,
        dueCode.map(entity => entity.id),
        { physicsEntityIds: duePhysics.map(entity => entity.id) },
      )
      : await this.client.claimExecutionLeases(
        this.instanceId,
        dueCode.map(entity => entity.id),
      );
    this.acceptLeases(leases, now, dueCode.length === 0 && duePhysics.length > 0 ? 'physics' : 'code');
    // A grant can advance the epoch after the list was read. Merge that grant
    // into its record instead of discarding the whole initial AOI as stale.
    for (const entity of [...running, ...activePhysics]) {
      if (entity.execution_epoch !== undefined && (this.leasedUntil.get(entity.id) || 0) > Date.now()) {
        entity.execution_epoch = this.executionEpochs.get(entity.id)!;
        entity.execution_user_id = this.currentUserId;
        entity.executor_name = this.executorNames.get(entity.id) || null;
        entity.execution_lease_expires_at = new Date(this.leasedUntil.get(entity.id)!).toISOString();
        entity.execution_lease_kind = this.leaseKinds.get(entity.id) || 'code';
      }
    }
  }

  private isWrenchManipulating(entity: any) {
    return !!entity && (entity.isWrenchGrabbed || this.controller?.wrenchGrab?.contraption === entity);
  }

  private applyPlayback(contraption: any, entity: SpaceWorldEntityRecord) {
    if (this.isWrenchManipulating(contraption)) {
      return;
    }
    if (entity.execution_mode === 'hosted') {
      // Freeze the latest server pose. Global Stop would reset component state and
      // construction transforms, destroying the authoritative runtime snapshot.
      contraption.scriptStatus = 'stopped';
      this.setEntityPhysicsEnabled(contraption, false);
      return;
    }
    const meta = this.metadata(entity);
    const shouldRunScripts = meta.serverExecutesLocally
      && entity.desired_run_state === 'running'
      && contraption.serverDesiredRunState !== 'stopped';
    if (entity.desired_run_state === 'running' && !shouldRunScripts) {
      // Losing execution is NOT the entity's Stop operation. Keep its latest
      // root/child runtime pose and state, without resetting to construction.
      contraption.scriptStatus = 'stopped';
      this.setEntityPhysicsEnabled(contraption, false);
      return;
    }
    if (shouldRunScripts) {
      this.setEntityPhysicsEnabled(contraption, true);
      const hasScripts = typeof contraption.hasRunnableScripts === 'function'
        ? contraption.hasRunnableScripts()
        : true;
      if (!hasScripts) contraption.scriptStatus = 'stopped';
      else if (contraption.scriptStatus === 'stopped') {
        this.contraptions.performBasicAction({
          domain: ActionDomain.ENTITY,
          action: 'start-scripts',
          target: { contraption },
          actor: { source: 'server-sync' },
        });
      }
      return;
    }
    const remotePhysicsActive = meta.serverExecutionLeaseKind === 'physics'
      && !meta.serverExecutesLocally
      && Date.parse(meta.serverExecutionLeaseExpiresAt || '') > Date.now();
    const shouldSimulatePhysics = (meta.serverExecutesLocally && meta.serverExecutionLeaseKind === 'physics')
      || (!remotePhysicsActive && this.hasDynamicBodies(contraption));
    if (contraption.scriptStatus !== 'stopped') {
      this.contraptions.performBasicAction({
        domain: ActionDomain.ENTITY,
        action: 'stop-scripts',
        target: { contraption },
        actor: { source: 'server-sync' },
      });
    } else if (!shouldSimulatePhysics && contraption.isPhysicsSimulationEnabled?.() !== false) {
      this.contraptions.performBasicAction({
        domain: ActionDomain.ENTITY,
        action: 'stop-scripts',
        target: { contraption },
        actor: { source: 'server-sync' },
      });
    }
    this.setEntityPhysicsEnabled(contraption, shouldSimulatePhysics);
  }

  private async applyRecord(entity: SpaceWorldEntityRecord) {
    if (this.isStale(entity)) return;
    if (entity.execution_epoch !== undefined) this.latestEpochs.set(entity.id, entity.execution_epoch);
    this.latestRevisions.set(entity.id, entity.revision);
    const active = this.contraptions.findActiveContraptionByPublicId?.(entity.id)
      || this.contraptions.contraptions?.find((item: Contraption) => String(item.publicId) === entity.id);
    if (!active && !this.isEntityInCurrentAoi(entity)) return;
    const manipulationRevision = active?.wrenchManipulationRevision || 0;
    if (active) {
      const remoteSnapshotChanged = active.serverSnapshotDigest !== entity.snapshot_digest;
      const remoteDefinitionChanged = active.serverDefinitionDigest !== entity.definition_digest;
      // Keep the actual held object alive. Leave the definition digest pending
      // so a later poll can reconcile it once manipulation has finished.
      if (remoteDefinitionChanged && this.isWrenchManipulating(active)) return;
      if (remoteSnapshotChanged && !remoteDefinitionChanged) {
        // A snapshot-only update (a running entity's periodic pose/physics
        // publication, or our own checkpoint echo) must be applied IN PLACE.
        // Removing and re-fetching the whole entity made it blink out for a
        // moment and reappear on every server snapshot change.
        if (await this.applySnapshotInPlace(active, entity)) return;
      }
      if (!remoteSnapshotChanged && !remoteDefinitionChanged) {
        this.applyRecordMetadata(active, entity);
        return;
      }
    }
    if (active && (this.isWrenchManipulating(active)
      || (active.wrenchManipulationRevision || 0) !== manipulationRevision)) return;
    if (this.contraptions.updateDormantServerEntity?.(entity.id, this.dormantMetadata(entity), { restore: true })) return;
    if (this.loading.has(entity.id)) return;

    this.loading.add(entity.id);
    try {
      const [definition, snapshot] = await Promise.all([
        this.client.getDefinition(entity),
        this.client.getSnapshot(entity),
      ]);
      if (this.stopped || this.isStale(entity) || !this.isEntityInCurrentAoi(entity)) return;
      if (active && (this.isWrenchManipulating(active)
        || (active.wrenchManipulationRevision || 0) !== manipulationRevision)) return;
      const parsed = this.controller.parseInventoryImport?.(definition, 'entity');
      if (!parsed?.ok) throw new Error(parsed?.error || 'Server entity failed local validation.');

      const origin = Array.isArray(snapshot?.constructorOrigin)
        ? new THREE.Vector3().fromArray(snapshot.constructorOrigin as number[])
        : new THREE.Vector3(
          entity.position.x_cm / 100,
          entity.position.y_cm / 100,
          entity.position.z_cm / 100,
        );
      const rotation = new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(0, 1, 0),
        entity.yaw_quarter_turns * Math.PI / 2,
      );
      const restoreState = snapshot ? {
        ...snapshot,
        publicId: entity.id,
        ...this.metadata(entity),
      } : null;
      const created = this.contraptions.buildFromSlot(parsed.item, origin, restoreState, false);
      if (!created) throw new Error('Server entity could not be constructed.');
      // Preserve the current instance until its replacement is ready. Failed
      // or stale downloads must not erase local geometry and unsaved edits.
      if (active) this.contraptions.removeContraption?.(active, { skipSave: true, skipRemoteDelete: true });
      created.publicId = entity.id;
      if (!snapshot) {
        created.position.copy(origin).add(created.localCenter.clone().applyQuaternion(rotation));
        created.quaternion.copy(rotation);
        created.originWorldPos.copy(origin);
      }
      Object.assign(created, this.metadata(entity));
      created.updateTransform();
      this.applyPlayback(created, entity);
      created.serverPlaybackRevision = entity.revision;
      this.contraptions.deleteDormantContraption?.(entity.id);
    } catch (error) {
      console.warn(`Space entity ${entity.id} could not be loaded.`, error);
    } finally {
      this.loading.delete(entity.id);
    }
  }

  /**
   * Apply a server snapshot-only change to an existing contraption in place.
   * Returns false when the snapshot cannot be fetched/projected, in which case
   * the caller falls back to the remove-and-rebuild path.
   */
  private async applySnapshotInPlace(active: any, entity: SpaceWorldEntityRecord) {
    if (typeof this.contraptions.restoreContraptionStreamingState !== 'function') return false;
    if (this.isWrenchManipulating(active)) {
      // Never fight an active wrench drag with a remote pose: accept the digest
      // (so the revision is not retried) but keep the locally held transform.
      this.applyRecordMetadata(active, entity);
      return true;
    }
    const manipulationRevision = active.wrenchManipulationRevision || 0;
    try {
      const snapshot = await this.client.getSnapshot(entity);
      if (this.stopped || this.isStale(entity) || !this.contraptions.contraptions?.includes(active)) return true;
      if (this.isWrenchManipulating(active)
        || (active.wrenchManipulationRevision || 0) !== manipulationRevision) {
        this.applyRecordMetadata(active, entity, { preserveStoppedIntent: true });
        return true;
      }
      if (!snapshot) return false;
      // Durable checkpoints are recovery data, not a second pose timeline.
      // Applying an older six-second save over a live stream causes jumps.
      const stream = this.poseBuffers.get(entity.id);
      const liveCodeOrPhysics = entity.desired_run_state === 'running'
        || entity.execution_lease_kind === 'physics'
        || active.serverExecutionLeaseKind === 'physics';
      if (liveCodeOrPhysics && (active.serverExecutesLocally
        || (stream && stream.frame.execution_epoch === entity.execution_epoch
          && Date.now() - stream.receivedAt < 500))) {
        // The pose stream carries rigid bodies only. Remote visual overrides
        // still need the checkpoint, without rewinding streamed body poses or
        // the local executor's more recent animation state.
        if (!active.serverExecutesLocally) active.restoreRuntimeDecorations?.(snapshot.runtimeDecorations ?? []);
        this.applyRecordMetadata(active, entity);
        return true;
      }
      this.contraptions.restoreContraptionStreamingState(active, {
        ...snapshot,
        ...this.metadata(entity),
      });
      this.applyRecordMetadata(active, entity);
      return true;
    } catch (error) {
      console.warn(`Space entity ${entity.id} snapshot could not be applied in place; rebuilding.`, error);
      return false;
    }
  }

  /** Merge server metadata and re-apply playback only when the revision changed. */
  private applyRecordMetadata(active: any, entity: SpaceWorldEntityRecord,
    options: { preserveStoppedIntent?: boolean } = {}) {
    if (this.isStale(entity)) return;
    this.latestRevisions.set(entity.id, entity.revision);
    const revisionChanged = Number(active.serverPlaybackRevision) !== entity.revision;
    const metadata = this.metadata(entity);
    const executionChanged = active.serverExecutesLocally !== metadata.serverExecutesLocally;
    if (options.preserveStoppedIntent || this.isWrenchManipulating(active)
      || (active.serverDesiredRunState === 'stopped' && Number(active.serverRevision) >= entity.revision)) {
      metadata.serverDesiredRunState = 'stopped';
    }
    Object.assign(active, metadata);
    // An entity may stop itself without changing the owner's durable Wrench
    // intent. Re-apply playback only when that intent revision changes.
    if (revisionChanged || executionChanged) {
      this.applyPlayback(active, entity);
      active.serverPlaybackRevision = entity.revision;
    }
  }

  private snapshotPayload(record: any) {
    const snapshot = { ...record };
    delete snapshot.slot;
    delete snapshot.serverManaged;
    delete snapshot.serverExecutionMode;
    delete snapshot.serverHostingEnabled;
    delete snapshot.serverOwnerUserId;
    delete snapshot.serverOwnerName;
    delete snapshot.serverHostingCoreId;
    delete snapshot.serverCanManageHosting;
    delete snapshot.serverExecutorName;
    delete snapshot.serverExecutionLeaseExpiresAt;
    delete snapshot.serverExecutionLeaseKind;
    delete snapshot.serverCanControl;
    delete snapshot.serverCanEdit;
    delete snapshot.serverExecutesLocally;
    delete snapshot.serverExecutionEpoch;
    delete snapshot.serverReplicaEpoch;
    delete snapshot.serverRevision;
    delete snapshot.serverAuthoredRevision;
    delete snapshot.serverPlaybackRevision;
    delete snapshot.serverDesiredRunState;
    delete snapshot.serverDefinitionDigest;
    delete snapshot.serverSnapshotDigest;
    const position = Array.isArray(record.position) ? record.position : [0, 0, 0];
    const scriptActive = record.scriptStatus !== undefined
      ? record.scriptStatus === 'running' && record.physicsSimulationEnabled !== false
      : record.physicsSimulationEnabled !== false;
    const desiredRunState = record.serverManaged
      ? (record.serverDesiredRunState === 'running' && scriptActive ? 'running' : 'stopped')
      : (record.scriptStatus !== undefined
        ? (record.scriptStatus === 'running' ? 'running' : 'stopped')
        : (record.physicsSimulationEnabled === false ? 'stopped' : 'running'));
    return {
      snapshot,
      position: {
        x_cm: wrappedCentimetres(Number(position[0]) || 0, wrapX, TORUS_SIZE_X),
        y_cm: Math.round((Number(position[1]) || 0) * 100),
        z_cm: wrappedCentimetres(Number(position[2]) || 0, wrapZ, TORUS_SIZE_Z),
      },
      desired_run_state: desiredRunState,
    } as const;
  }

  private queueKey(publicId: string) {
    return this.localIdByServerId.get(publicId) || publicId;
  }

  private schedulePendingSaves() {
    if (this.stopped || this.saveRetryTimer || !this.pendingSaves.size) return;
    this.saveRetryTimer = setTimeout(() => {
      this.saveRetryTimer = null;
      for (const pending of this.pendingSaves.values()) {
        void this.queueSave(pending.record, {
          definitionChanged: pending.definitionChanged,
          releaseExecutionLease: pending.releaseExecutionLease,
        });
      }
    }, Math.max(1, Math.min(2_147_483_647, this.saveRetryAt - Date.now())));
    this.saveRetryTimer.unref?.();
  }

  private queueSave(
    record: EntityStreamState,
    options: { definitionChanged?: boolean; releaseExecutionLease?: boolean } = {},
  ) {
    if (this.stopped) return;
    if (!record?.publicId || !record?.slot) return;
    const publicId = String(record.publicId);
    const holdsLeaseForSettle = options.releaseExecutionLease === true
      && (this.leasedUntil.get(publicId) || 0) > Date.now();
    if (record.serverManaged === true && record.serverCanEdit !== true && !holdsLeaseForSettle) return;
    const key = this.queueKey(publicId);
    if (this.deletingKeys.has(key) || this.deletedEntityIds.has(publicId)) return;
    if (record.serverManaged !== true) {
      this.pendingLocalRecords.set(publicId, record);
      if (!this.initialCreateRecords.has(publicId)) this.initialCreateRecords.set(publicId, record);
    }
    const previousPending = this.pendingSaves.get(key);
    this.pendingSaves.set(key, {
      record,
      definitionChanged: previousPending?.definitionChanged === true || options.definitionChanged !== false,
      releaseExecutionLease: options.releaseExecutionLease === true || (previousPending?.releaseExecutionLease === true
        && previousPending.record.serverExecutionEpoch === record.serverExecutionEpoch),
    });
    if (this.retryTimers.has(key)) return this.saveChains.get(key);
    if (Date.now() < this.saveRetryAt) {
      this.schedulePendingSaves();
      return this.saveChains.get(key);
    }
    if (this.savingKeys.has(key)) return this.saveChains.get(key);
    this.savingKeys.add(key);
    const previous = this.saveChains.get(key) || Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      try {
        while (!this.stopped && !this.deletingKeys.has(key) && this.pendingSaves.has(key)) {
          if (Date.now() < this.saveRetryAt) { this.schedulePendingSaves(); break; }
          const pending = this.pendingSaves.get(key)!;
          this.pendingSaves.delete(key);
          try {
            await this.persistRecord(pending.record, pending.definitionChanged, pending.releaseExecutionLease === true);
            this.saveFailures.delete(key);
          } catch (error) {
            const attempts = (this.saveFailures.get(key) ?? 0) + 1;
            const limited = error instanceof SpaceEntityApiError && error.status === 429;
            const temporary = error instanceof SpaceEntityApiError
              ? !error.status || error.status === 408 || error.status >= 500
              : error instanceof TypeError || pending.releaseExecutionLease;
            if (!limited && !this.deletingKeys.has(key)) this.saveFailures.set(key, attempts);
            if (!this.deletingKeys.has(key) && (limited || (temporary && attempts <= 5))) {
              // The route budget is shared by all entities for this credential.
              // Retain the latest pose and any authored edits without accumulating retries.
              const latest = this.pendingSaves.get(key);
              if (!this.deletingKeys.has(key)) this.pendingSaves.set(key, {
                record: latest?.record || pending.record,
                definitionChanged: latest?.definitionChanged === true || pending.definitionChanged,
                releaseExecutionLease: latest?.releaseExecutionLease === true || (pending.releaseExecutionLease === true
                  && (!latest || latest.record.serverExecutionEpoch === pending.record.serverExecutionEpoch)),
              });
              if (limited) {
                this.saveRetryAt = Math.max(this.saveRetryAt, Date.now() + Math.max(1000, error.retryAfterMs ?? 60_000));
                this.schedulePendingSaves();
              } else if (!this.stopped) {
                const timer = setTimeout(() => {
                  this.retryTimers.delete(key);
                  const retry = this.pendingSaves.get(key);
                  if (retry) void this.queueSave(retry.record, retry);
                }, 1000 * 2 ** (attempts - 1));
                timer.unref?.();
                this.retryTimers.set(key, timer);
              }
              break;
            }
            console.warn(`Space entity ${publicId} could not be persisted.`, error);
          }
        }
      } finally {
        this.savingKeys.delete(key);
      }
    });
    this.saveChains.set(key, next);
    void next.finally(() => {
      if (this.saveChains.get(key) === next) this.saveChains.delete(key);
    });
    return next;
  }

  private encodeDefinition(slot: object) {
    // Only the engine's frozen checkpoint values are safe identity cache keys.
    // Mutable legacy/caller-owned slots are always encoded afresh.
    const cacheable = Object.isFrozen(slot);
    const cached = cacheable ? this.encodedDefinitions.get(slot) : undefined;
    if (cached) return cached;
    const encoded = (async () => {
      // World playback has one entity-wide running/stopped state. Start enables
      // every component; Stop's temporary disabled mask belongs to playback,
      // not the authored definition. Persisting that mask changes the digest on
      // Start and makes every subsequent live checkpoint fail MUST_BE_STOPPED.
      const source = slot as { enabled?: Array<{ id: string; enabled: boolean }> };
      const authored = Array.isArray(source.enabled)
        ? { ...slot, enabled: source.enabled.map(entry => ({ ...entry, enabled: true })) }
        : slot;
      const definition = this.controller.encodeInventoryItem?.('entity', authored);
      if (!(definition instanceof Uint8Array)) throw new Error('Entity definition could not be encoded.');
      return { definition, digest: await sha256Hex(definition) };
    })();
    if (cacheable) {
      this.encodedDefinitions.set(slot, encoded);
      void encoded.catch(() => this.encodedDefinitions.delete(slot));
    }
    return encoded;
  }

  private async persistRecord(record: any, _definitionChanged: boolean, releaseExecutionLease = false) {
    const originalPublicId = String(record.publicId);
    const serverId = this.entityAliases.get(originalPublicId)
      || (record.serverManaged === true ? originalPublicId : null);

    if (!serverId) {
      // Retries must reuse byte-identical create input. If the first response
      // was lost after commit, changing the body would correctly trip the
      // backend's operation-id reuse guard and could orphan the created row.
      const initial = this.initialCreateRecords.get(originalPublicId) || record;
      let createRecord = initial;
      if (initial.scriptStatus === 'running' && !this.createOperationIds.has(originalPublicId)) {
        // Hammer placement can queue its first save before worker compilation
        // finishes. Resolve that intent before sealing the create request.
        const live: Contraption | undefined = this.contraptions.findActiveContraptionByPublicId?.(originalPublicId);
        const version = live?.definitionVersion;
        if (live?.scriptRuntimeClient?.compiling.size) await live.scriptRuntimeClient.ready();
        if (live && (live.definitionVersion !== version || live.scriptStatus !== 'running'
          || live.getScriptCompileFailure?.() || live.hasRunnableScripts?.() === false)) {
          createRecord = { ...initial, scriptStatus: 'stopped' };
          this.initialCreateRecords.set(originalPublicId, createRecord);
        }
      }
      const payload = this.snapshotPayload(createRecord);
      const snapshotJson = JSON.stringify(payload.snapshot);
      const { definition } = await this.encodeDefinition(createRecord.slot);
      let createOperationId = this.createOperationIds.get(originalPublicId);
      if (!createOperationId) {
        createOperationId = globalThis.crypto.randomUUID();
        this.createOperationIds.set(originalPublicId, createOperationId);
      }
      const created = await this.client.createBrowser({ ...payload, definition }, createOperationId);
      this.entityAliases.set(originalPublicId, created.id);
      this.localIdByServerId.set(created.id, originalPublicId);
      this.adoptServerIdentity(originalPublicId, created);
      this.initialCreateRecords.delete(originalPublicId);
      this.pendingLocalRecords.delete(originalPublicId);
      this.lastSnapshotJson.set(created.id, snapshotJson);
      // Coalescing can replace the queued pose while the first immutable create
      // input is retained for retries. Publish that newer state after adoption.
      if (initial !== record) await this.persistRecord(record, true);
      return;
    }

    const now = Date.now();
    const executing = (this.leasedUntil.get(serverId) || 0) > now;
    // Frozen replicas keep the durable running intent. They must never publish
    // their local stopped pose as an owner/admin checkpoint.
    if (record.serverDesiredRunState === 'running' && !executing) return;
    const payload = this.snapshotPayload(record);
    const snapshotJson = JSON.stringify(payload.snapshot);
    const { definition, digest: definitionDigest } = await this.encodeDefinition(record.slot);
    const active = this.contraptions.findActiveContraptionByPublicId?.(serverId);
    const revision = Number(active?.serverRevision ?? record.serverRevision);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      return;
    }
    const currentDefinitionDigest = active?.serverDefinitionDigest || record.serverDefinitionDigest;
    // Live checkpoints only publish execution state: the server rejects authored
    // replacements until Stop. This also permits older saved disabled masks to
    // resume without requiring an immediate definition migration while running.
    // A coalesced or retried release must never publish an old pose using a newer lease.
    const releaseEpoch = record.serverExecutionEpoch;
    if (releaseExecutionLease && (this.leaseKinds.get(serverId) !== 'physics'
      || this.executionEpochs.get(serverId) !== releaseEpoch || (this.leasedUntil.get(serverId) || 0) <= Date.now())) return;
    const sendDefinition = record.serverDesiredRunState !== 'running'
      && (!currentDefinitionDigest || definitionDigest !== currentDefinitionDigest);
    if (record.serverDesiredRunState === 'running' && (this.leasedUntil.get(serverId) || 0) <= Date.now()) return;
    if (record.serverDesiredRunState !== 'running' && !sendDefinition && !releaseExecutionLease) {
      // L1 physics leases stream live poses over realtime and only checkpoint
      // once when settling to sleep (or unloading), preserving checkpoint quota.
      if ((executing && this.leaseKinds.get(serverId) === 'physics') || this.physicsClaimInFlight.has(serverId)) {
        return;
      }
      const remoteLeaseKind = active?.serverExecutionLeaseKind ?? record.serverExecutionLeaseKind;
      const remoteLeaseExpiry = active?.serverExecutionLeaseExpiresAt ?? record.serverExecutionLeaseExpiresAt;
      if (!executing && remoteLeaseKind === 'physics' && Date.parse(remoteLeaseExpiry || '') > now) {
        return;
      }
    }
    if (!sendDefinition && !releaseExecutionLease && this.lastSnapshotJson.get(serverId) === snapshotJson) return;
    let updated: SpaceWorldEntityRecord;
    try {
      updated = await this.client.checkpointBrowser(serverId, revision, {
        ...payload,
        ...(executing ? { execution_instance_id: this.instanceId, execution_epoch: this.executionEpochs.get(serverId) } : {}),
        ...(sendDefinition ? { definition } : {}),
        ...(releaseExecutionLease ? { release_execution_lease: true } : {}),
      });
    } catch (error: any) {
      if (error?.code === 'ENTITY_REVISION_CONFLICT' && error?.detail?.current) {
        await this.applyRecord(error.detail.current as SpaceWorldEntityRecord);
        if (sendDefinition) throw error;
        return;
      }
      throw error;
    }
    if (this.isStale(updated)) return;
    if (releaseExecutionLease) {
      if (this.executionEpochs.get(serverId) !== releaseEpoch) return;
      this.clearLocalLease(serverId);
      if (updated.execution_epoch !== undefined) this.latestEpochs.set(serverId, updated.execution_epoch);
    }
    this.applyServerMetadata(serverId, updated);
    this.lastSnapshotJson.set(serverId, snapshotJson);
  }

  private adoptServerIdentity(localPublicId: string, entity: SpaceWorldEntityRecord) {
    this.latestRevisions.set(entity.id, entity.revision);
    const active = this.contraptions.findActiveContraptionByPublicId?.(localPublicId);
    if (active) {
      active.publicId = entity.id;
      Object.assign(active, this.metadata(entity));
      this.enforceExecutionLeases();
      return;
    }
    for (const records of this.contraptions.dormantContraptions?.values?.() || []) {
      const record = records.get(localPublicId);
      if (!record) continue;
      records.delete(localPublicId);
      record.publicId = entity.id;
      Object.assign(record, this.dormantMetadata(entity));
      records.set(entity.id, record);
      const proxies = this.contraptions.dormantRenderProxies;
      const proxy = proxies?.get(localPublicId);
      if (proxy) {
        proxies.delete(localPublicId);
        proxies.set(entity.id, proxy);
      }
      return;
    }
  }

  private applyServerMetadata(entityId: string, entity: SpaceWorldEntityRecord) {
    if (this.isStale(entity)) return;
    this.latestRevisions.set(entityId, entity.revision);
    const active = this.contraptions.findActiveContraptionByPublicId?.(entityId);
    if (active) Object.assign(active, this.metadata(entity));
    else this.contraptions.updateDormantServerEntity?.(entityId, this.dormantMetadata(entity));
  }

  private queueDelete(publicId: string, reportErrors = false, disassembly?: {
    revision: number; epoch: number; placements: DisassemblyPlacement[];
  }) {
    const id = String(publicId || '');
    if (!id) return;
    const key = this.queueKey(id);
    this.deletingKeys.add(key);
    const unsaved = this.pendingSaves.get(key);
    clearTimeout(this.retryTimers.get(key));
    this.retryTimers.delete(key);
    this.pendingSaves.delete(key);
    const previous = this.saveChains.get(key) || Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        if (!this.entityAliases.has(id) && id.startsWith('ent_')) {
          const pendingRecord = this.pendingLocalRecords.get(id);
          if (pendingRecord) await this.persistRecord(pendingRecord, true);
        }
        const serverId = this.entityAliases.get(id) || (id.startsWith('ent_') ? null : id);
        if (!serverId) {
          if (disassembly) throw new Error('Entity is still syncing.');
          return;
        }
        if (disassembly) {
          // Never let the ordinary DELETE retry loop adopt this operation.
          await this.client.disassemble(serverId, disassembly.revision, disassembly.epoch, disassembly.placements);
        } else {
          this.pendingDeletes.add(serverId);
          try {
            await this.client.delete(serverId, this.instanceId, this.executionEpochs.get(serverId));
          } catch (error: any) {
            if (error?.status !== 404) throw error;
          } finally {
            this.pendingDeletes.delete(serverId);
          }
        }
        this.clearLocalLease(serverId);
        this.saveFailures.delete(key);
        this.deletedEntityIds.add(serverId);
        this.previousAoiIds.delete(serverId);
        this.lastAoiRecords.delete(serverId);
        this.lastSnapshotJson.delete(serverId);
        this.contraptions.deleteDormantContraption?.(serverId);
        this.poseBuffers.delete(serverId);
        const localId = this.localIdByServerId.get(serverId) || id;
        this.localIdByServerId.delete(serverId);
        this.entityAliases.delete(localId);
        this.createOperationIds.delete(localId);
        this.initialCreateRecords.delete(localId);
        this.pendingLocalRecords.delete(localId);
      })
      .catch(error => {
        this.deletingKeys.delete(key);
        if (unsaved && !this.pendingSaves.has(key)) void this.queueSave(unsaved.record, unsaved);
        if (reportErrors) throw error;
        console.warn(`Space entity ${id} could not be deleted.`, error);
      });
    this.saveChains.set(key, next);
    const cleanup = () => {
      if (this.saveChains.get(key) === next) this.saveChains.delete(key);
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  private aoiRadiusCm() {
    return Math.max(3, Math.min(24, Number(this.world?.renderDistance) || 8) + 2) * CHUNK_SIZE_X * 100;
  }

  private isPositionInAoi(position: readonly number[], center: { x: number; z: number }, radiusCm: number) {
    return Math.hypot(
      unwrapPeriodicNear(position[0], center.x, TORUS_SIZE_X) - center.x,
      unwrapPeriodicNear(position[2], center.z, TORUS_SIZE_Z) - center.z,
    ) <= radiusCm / 100;
  }

  private isEntityInCurrentAoi(entity: SpaceWorldEntityRecord) {
    const stream = this.poseBuffers.get(entity.id);
    const position = (stream && Date.now() - stream.receivedAt <= 500 ? stream.frame.bodies[0]?.position : null)
      || [entity.position.x_cm / 100, entity.position.y_cm / 100, entity.position.z_cm / 100];
    // The REST/realtime AOI includes padding beyond the loaded terrain. A
    // checkpoint in that ring must not rebuild a frozen visual only for the
    // next simulation tick to unload it again. Recheck after downloads too.
    return this.isPositionInAoi(position, this.getPlayerPosition(), this.aoiRadiusCm())
      && this.contraptions.isEntityPositionLoaded?.(position[0], position[2]) !== false;
  }

  private removeEntitiesOutsideAoi(currentIds: Set<string>, position: { x: number; z: number }, radiusCm: number) {
    const now = Date.now();
    for (const entityId of this.previousAoiIds) {
      if (currentIds.has(entityId)) continue;
      const active = this.contraptions.findActiveContraptionByPublicId?.(entityId);
      if (active?.serverManaged === true
        && (this.leasedUntil.get(entityId) || 0) > now
        && this.leaseKinds.get(entityId) === 'physics') {
        void this.settleLocalPhysicsLease(active, entityId);
      } else if (this.leaseKinds.get(entityId) !== 'physics') {
        this.clearLocalLease(entityId);
      }
      this.poseBuffers.delete(entityId);
      this.closeEntityMessageConnection(entityId);
      if (active?.serverManaged === true) {
        this.contraptions.unloadContraption?.(active, { skipSave: true });
      }
    }
    // Absence is authoritative only inside the queried area. Keep distant
    // cached structures until the player revisits their last known location.
    for (const records of this.contraptions.dormantContraptions?.values?.() || []) {
      for (const [id, cached] of records) {
        if (cached.serverManaged && !currentIds.has(id) && cached.position
          && this.contraptions.isEntityPositionLoaded?.(cached.position[0], cached.position[2]) !== false
          && this.isPositionInAoi(cached.position, position, radiusCm)) {
          this.contraptions.deleteDormantContraption?.(id);
        }
      }
    }
  }

  private async setRunState(contraption: any, desiredState: SpaceEntityRunState) {
    if (desiredState === 'running') {
      const key = this.queueKey(String(contraption.publicId));
      await this.saveChains.get(key);
      if (this.saveFailures.has(key)) throw new Error('Entity changes have not been saved. Save again before starting.');
      if (this.pendingSaves.has(key)) throw new Error('Entity code is still saving; try Start again shortly');
      const revision = contraption.serverRevision;
      const digest = contraption.serverDefinitionDigest;
      const localVersion = contraption.definitionVersion;
      if (contraption.prepareScriptStart) await contraption.prepareScriptStart();
      if (contraption.definitionVersion !== localVersion || contraption.serverRevision !== revision || contraption.serverDefinitionDigest !== digest
        || this.deletingKeys.has(key) || this.saveFailures.has(key) || this.saveChains.has(key) || this.pendingSaves.has(key)) {
        throw new Error('Entity changed during compilation. Try Start again.');
      }
    }
    const requestedAt = Date.now();
    const id = String(contraption.publicId);
    const retainPhysicsLease = desiredState === 'stopped'
      && contraption.serverExecutesLocally === true
      && !this.isWrenchManipulating(contraption)
      && this.hasAwakeDynamicMotion(contraption);
    const stopPose = desiredState === 'stopped' && contraption.serverExecutesLocally === true && !retainPhysicsLease
      ? { position: contraption.position.toArray(), quaternion: contraption.quaternion.toArray() }
      : undefined;
    const updated = retainPhysicsLease
      ? await this.client.setRunState(
        id,
        desiredState,
        Number(contraption.serverRevision),
        this.instanceId,
        this.executionEpochs.get(id),
        undefined,
        { retainPhysicsLease: true },
      )
      : await this.client.setRunState(
        id,
        desiredState,
        Number(contraption.serverRevision),
        this.instanceId,
        this.executionEpochs.get(id),
        stopPose,
      );
    // A failed request must leave the current intent and valid execution lease
    // untouched. A delayed old Stop must not revoke a newer Start's lease.
    if (this.isStale(updated)) return updated;
    if (updated.execution_epoch !== undefined) this.latestEpochs.set(updated.id, updated.execution_epoch);
    this.leaseRequestsAt.set(updated.id, requestedAt);
    if (updated.desired_run_state === 'running') {
      if (updated.execution_epoch !== undefined) {
        this.acceptLeases([{
          entity_id: updated.id, granted: true,
          lease_kind: 'code',
          execution_epoch: updated.execution_epoch,
          lease_expires_at: updated.execution_lease_expires_at || null,
          executor_name: updated.executor_name || null
        }], requestedAt, 'code');
      } else {
        // Compatibility with older servers during a rolling deployment.
        this.acceptLeases(await this.client.claimExecutionLeases(this.instanceId, [updated.id]), requestedAt, 'code');
      }
    } else if (retainPhysicsLease
      && (updated.execution_lease_kind === 'physics' || Date.parse(updated.execution_lease_expires_at || '') > Date.now())) {
      this.acceptLeases([{
        entity_id: updated.id,
        granted: true,
        lease_kind: 'physics',
        execution_epoch: updated.execution_epoch ?? (this.executionEpochs.get(updated.id) || 1),
        lease_expires_at: updated.execution_lease_expires_at || new Date(requestedAt + 8_000).toISOString(),
        executor_name: updated.executor_name || null,
      }], requestedAt, 'physics');
    } else {
      this.clearLocalLease(updated.id);
    }
    if (this.isStale(updated)) return updated;
    this.latestRevisions.set(updated.id, updated.revision);
    Object.assign(contraption, this.metadata(updated));
    if (!contraption.isWrenchGrabbed && this.controller?.wrenchGrab?.contraption !== contraption) {
      this.applyPlayback(contraption, updated);
    }
    contraption.serverPlaybackRevision = updated.revision;
    return updated;
  }

  pollHosting(): Promise<void> {
    if (this.hostingPollInFlight) return this.hostingPollInFlight;
    this.hostingPollInFlight = (async () => {
      const state = await this.client.listHosting();
      if (!this.stopped) this.onHostingUpdate?.(state);
    })().catch(error => {
      if (!this.stopped) this.onHostingError?.();
      throw error;
    }).finally(() => { this.hostingPollInFlight = null; });
    return this.hostingPollInFlight;
  }

  getHosting(entityId: string) { return this.client.getHosting(entityId); }

  async hostEntity(contraption: any, maxCredits: number) {
    if (contraption.serverManaged !== true) throw new Error('Wait until this entity has finished saving before hosting it.');
    if (contraption.serverExecutionMode !== 'hosted' && contraption.serverDesiredRunState === 'running') {
      // Only our own live endpoint may hand execution to the server.
      if (contraption.serverExecutesLocally !== true) throw new Error('This entity is occupied by another endpoint.');
      await this.setRunState(contraption, 'stopped');
    }
    const result = await this.client.setHosting(String(contraption.publicId), true, maxCredits, undefined,
      Number(contraption.serverExecutionEpoch) || 0);
    await this.refreshAfterHosting(result.entity_id);
    return result;
  }

  async stopHosting(entityId: string) {
    const current = await this.client.getHosting(entityId);
    const result = await this.client.setHosting(entityId, false, 0, undefined, current.execution_epoch);
    await this.refreshAfterHosting(entityId);
    return result;
  }

  private async refreshAfterHosting(entityId: string) {
    // Mutation success must not be reported as failure if a later metadata read
    // fails: retrying a new paid operation would grant an unintended budget.
    this.clearLocalLease(entityId);
    try {
      const record = await this.client.get(entityId);
      if (!this.isStale(record)) {
        this.latestEpochs.set(entityId, record.execution_epoch || 0);
        await this.applyRecord(record);
      }
    } catch { /* The independent polls will converge. */ }
    try { await this.pollHosting(); } catch { /* Preserve a successful receipt. */ }
  }
}
