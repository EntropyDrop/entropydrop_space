import * as THREE from 'three';
import { bendPoint } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import type { HammerPlacementHudInfo } from '../../../engine/controls/HammerPlacementSession.ts';

export interface HammerPlacementView extends HammerPlacementHudInfo {
  active: boolean;
}

export const EMPTY_HAMMER_PLACEMENT: HammerPlacementView = Object.freeze({
  active: false,
  itemName: '',
  gridMode: 'std',
  gridStepLabel: '1 m',
  targetName: null,
  targetUnavailable: false,
  actionLabel: 'Place',
});

export interface ProjectedHammerPlacementHud {
  x: number;
  y: number;
  depth: number;
  docked: boolean;
}

const VIEWPORT_EDGE_MARGIN = 12;
const FLOATING_VERTICAL_GAP = 10;
const NARROW_VIEWPORT_WIDTH = 860;
const WIDE_DOCK_TOP = 16;
const NARROW_DOCK_TOP = 68;
const DEFAULT_HUD_HEIGHT = 48;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function isFinitePoint(point: THREE.Vector3): boolean {
  return Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z);
}

/** Projects the Hammer pre-placement HUD above the pinned ghost in world space,
 * falling back to a docked top position when tall, close, or out of view. */
export class HammerPlacementHudProjector {
  private point = new THREE.Vector3();
  private centerPoint = new THREE.Vector3();

  project(
    anchor: THREE.Vector3 | null | undefined,
    center: THREE.Vector3 | null | undefined,
    camera: THREE.Camera,
    viewport: { width: number; height: number },
    hudSize?: { width: number; height: number } | null
  ): ProjectedHammerPlacementHud | null {
    if (!anchor || viewport.width <= 0 || viewport.height <= 0 || !isFinitePoint(anchor)) return null;

    const hudWidth = Math.max(0, Number(hudSize?.width) || 0);
    const hudHeight = Math.max(0, Number(hudSize?.height) || 0);
    const halfWidth = Math.min(Math.max(0, viewport.width / 2 - VIEWPORT_EDGE_MARGIN), hudWidth / 2);
    const minX = VIEWPORT_EDGE_MARGIN + halfWidth;
    const maxX = Math.max(minX, viewport.width - VIEWPORT_EDGE_MARGIN - halfWidth);
    const dockTopEdge = viewport.width >= NARROW_VIEWPORT_WIDTH ? WIDE_DOCK_TOP : NARROW_DOCK_TOP;
    const dockedY = Math.min(
      viewport.height - VIEWPORT_EDGE_MARGIN,
      dockTopEdge + Math.max(hudHeight, DEFAULT_HUD_HEIGHT)
    );

    bendPoint(anchor.x, anchor.y, anchor.z, this.point);
    this.point.project(camera);
    const anchorInFront = isFinitePoint(this.point) && this.point.z >= -1 && this.point.z <= 1;
    if (anchorInFront && Math.abs(this.point.x) <= 1 && Math.abs(this.point.y) <= 1) {
      const rawX = (this.point.x + 1) * viewport.width / 2;
      const rawY = (1 - this.point.y) * viewport.height / 2;
      const minY = VIEWPORT_EDGE_MARGIN + (hudHeight > 0 ? hudHeight + FLOATING_VERTICAL_GAP : 0);
      const maxY = Math.max(minY, viewport.height - VIEWPORT_EDGE_MARGIN);
      return {
        x: clamp(rawX, minX, maxX),
        y: clamp(rawY, minY, maxY),
        depth: this.point.z,
        docked: false,
      };
    }

    if (center && isFinitePoint(center)) {
      bendPoint(center.x, center.y, center.z, this.centerPoint);
      this.centerPoint.project(camera);
      const centerInFront = isFinitePoint(this.centerPoint) && this.centerPoint.z >= -1 && this.centerPoint.z <= 1;
      if (centerInFront && Math.abs(this.centerPoint.x) <= 1 && (!anchorInFront || this.point.y > 1)) {
        const rawCenterX = (this.centerPoint.x + 1) * viewport.width / 2;
        return {
          x: clamp(rawCenterX, minX, maxX),
          y: dockedY,
          depth: this.centerPoint.z,
          docked: true,
        };
      }
    }

    return {
      x: viewport.width / 2,
      y: dockedY,
      depth: -1,
      docked: true,
    };
  }
}
