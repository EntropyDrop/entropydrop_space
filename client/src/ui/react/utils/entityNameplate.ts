import * as THREE from 'three';
import { bendPoint } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { SPACE_TUTORIAL } from '../../../bootstrap/SpaceFeatures.ts';

// Keep later lessons' HUD controls out of the current tutorial work area.
const NAMEPLATE_DISTANCE = SPACE_TUTORIAL ? 32 : Infinity;

export function entityDisplayName(entity: any): string {
  return entity.getComponentName?.() || entity.rootComponentName || entity.rootComponentId || `Entity #${entity.id}`;
}

export interface EntityRunStatus {
  running: boolean;
  tone: 'hosted' | 'stopped' | 'waiting' | 'running';
  icon: 'play' | 'stop' | 'pause' | 'waiting';
  errorNodeId?: string;
  caption: string;
  text: string;
}

export function entityRunStatus(entity: any, currentUserName: string | null = null, now = Date.now()): EntityRunStatus {
  const running = entity.serverManaged
    ? entity.serverDesiredRunState === 'running' && !entity.isWrenchGrabbed
    : !entity.isWrenchGrabbed && entity.scriptStatus === 'running';
  if (entity.serverExecutionMode === 'hosted') {
    return { running, tone: 'hosted', icon: !running ? 'stop' : entity.serverHostingEnabled ? 'play' : 'pause',
      caption: 'Server hosting', text: running && entity.serverHostingEnabled
      ? 'Server hosting · running' : running ? 'Server hosting · paused' : 'Server hosting · stopped' };
  }
  const failure = (!running || entity.serverExecutesLocally) && entity.nodeScriptErrors?.size && entity.getScriptCompileFailure?.();
  if (failure) {
    return { running: false, tone: 'stopped', icon: 'stop', errorNodeId: failure.id,
      caption: 'Compile error', text: 'Stopped · compile error' };
  }
  if (!running) return { running: false, tone: 'stopped', icon: 'stop', caption: '', text: 'Stopped' };
  if (entity.serverManaged && !entity.serverExecutesLocally
    && (entity.serverExecutionLeaseKind === 'physics' || !(Date.parse(entity.serverExecutionLeaseExpiresAt || '') > now))) {
    return { running: true, tone: 'waiting', icon: 'waiting', caption: 'Waiting for executor', text: 'Starting · waiting for an execution endpoint' };
  }
  const executor = entity.serverExecutorName || (entity.serverExecutesLocally ? currentUserName : null)
    || (entity.serverManaged ? 'execution endpoint' : currentUserName || 'Local player');
  return { running: true, tone: 'running', icon: 'play', caption: executor, text: `Running · ${executor}` };
}

/** CSS handles the unlocked cursor; this handles pointer-locked crosshair aim.
 * One topmost DOM hit after projection avoids per-control rect reads/rerenders. */
export class EntityNameplateAimHighlighter {
  private highlighted: HTMLElement | null = null;

  update(root: HTMLElement, locked: boolean, viewport: { width: number; height: number }, blocked = false): void {
    root.classList.toggle('is-pointer-locked', locked);
    let control: HTMLElement | null = null;
    if (locked && !blocked && viewport.width > 0 && viewport.height > 0) {
      const hit = root.ownerDocument.elementFromPoint?.(viewport.width / 2, viewport.height / 2);
      control = hit?.closest<HTMLElement>('[data-entity-nameplate-control]') || null;
      if (control && (!root.contains(control) || (control as HTMLButtonElement).disabled)) control = null;
    }
    if (control === this.highlighted) return;
    this.clear();
    this.highlighted = control;
    control?.classList.add('is-aimed');
  }

  clear(root?: HTMLElement | null): void {
    this.highlighted?.classList.remove('is-aimed');
    this.highlighted = null;
    root?.classList.remove('is-pointer-locked');
  }
}

/** Use the entity's precomputed authored height, so animated components never
 * move the anchor. The label stays half that height above the root pivot. */
export class EntityNameplateProjector {
  private point = new THREE.Vector3();
  private cameraPosition = new THREE.Vector3();
  private readonly maxDistanceSquared: number;

  constructor(maxDistance = NAMEPLATE_DISTANCE) {
    this.maxDistanceSquared = maxDistance * maxDistance;
  }

  project(entity: any, camera: THREE.Camera, viewport: { width: number; height: number }) {
    const rootGroup = entity.rootGroup;
    // size is maintained by construction/voxel edits, independent of runtime poses.
    const height = entity.size?.y;
    if (!rootGroup || !entity.blocks?.length || !Number.isFinite(height)
      || viewport.width <= 0 || viewport.height <= 0) return null;
    rootGroup.updateWorldMatrix(true, false);
    this.point.setFromMatrixPosition(rootGroup.matrixWorld);
    this.point.y += height / 2;
    bendPoint(this.point.x, this.point.y, this.point.z, this.point);
    if (Number.isFinite(this.maxDistanceSquared)) {
      // The overlay camera is already bent; compare in its rendered world space.
      this.cameraPosition.setFromMatrixPosition(camera.matrixWorld);
      if (this.point.distanceToSquared(this.cameraPosition) > this.maxDistanceSquared) return null;
    }
    this.point.project(camera);
    if (![this.point.x, this.point.y, this.point.z].every(Number.isFinite)
      || this.point.z < -1 || this.point.z > 1 || Math.abs(this.point.x) > 1 || Math.abs(this.point.y) > 1) return null;
    return { x: (this.point.x + 1) * viewport.width / 2,
      y: (1 - this.point.y) * viewport.height / 2, depth: this.point.z };
  }
}
