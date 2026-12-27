import { Vector3, type PerspectiveCamera, type Scene } from 'three/webgpu';
import type { World } from '@entropydrop/space-engine/voxel/World.ts';
import { hookSceneMaterials, TORUS_SIZE_X, TORUS_SIZE_Z, unwrapPeriodicNear } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import type { Companion } from '../../vendor/voxel-pet.js';
import { CompanionMotion } from '../engine/render/CompanionMotion.ts';
import type { CuteCharacter } from '../engine/render/CuteCharacter.ts';

export type Appearance = { species: 'cat' | 'dog'; config: Record<string, unknown> };
export type CompanionRider = { grounded: boolean; driving: boolean; avatar: CuteCharacter | null };

export class CompanionView {
  private readonly motion = new CompanionMotion();
  private readonly rig: Companion;
  private readonly world: World;
  private readonly shoulder = new Vector3();
  private readonly normalScale: number;

  static async create(scene: Scene, world: World, design: Appearance, signal?: AbortSignal) {
    const { createCompanion } = await import('../../vendor/voxel-pet.js');
    if (signal?.aborted) return null;
    return new CompanionView(scene, world, createCompanion(design.species, design.config));
  }

  private constructor(scene: Scene, world: World, rig: Companion) {
    this.world = world;
    this.rig = rig;
    this.normalScale = rig.root.scale.x;
    rig.root.visible = false;
    try {
      hookSceneMaterials(rig.root);
      scene.add(rig.root);
    } catch (error) {
      rig.dispose();
      throw error;
    }
  }

  dispose() {
    this.rig.dispose();
  }

  update(dt: number, player: Vector3, yaw: number, flying: boolean, firstPerson: boolean,
    camera: PerspectiveCamera, rider: CompanionRider) {
    const { rig, motion } = this;
    const viewSlope = firstPerson ? camera.aspect * Math.tan(camera.fov * Math.PI / 360) : 1;
    const shoulder = (flying || motion.shoulderBlend > 0) ? rider.avatar?.getLeftShoulder(this.shoulder) : undefined;
    const visible = motion.update(dt, player, yaw, flying, firstPerson, this.world, rig.height, viewSlope,
      { grounded: rider.grounded, driving: rider.driving, shoulder });
    // Hide the passenger along with the body near the first-person camera.
    rig.root.visible = visible && (!motion.shoulderBlend || !!rider.avatar);
    if (!rig.root.visible) return;
    // Keep CPU facial projection in the same local copy of the world as the camera.
    rig.root.position.set(unwrapPeriodicNear(motion.x, camera.position.x, TORUS_SIZE_X),
      motion.y, unwrapPeriodicNear(motion.z, camera.position.z, TORUS_SIZE_Z));
    rig.root.rotation.y = motion.yaw;
    const perchedScale = Math.min(.52, .32 / rig.height);
    rig.root.scale.setScalar(this.normalScale * (1 + (perchedScale - 1) * motion.shoulderBlend));
    rig.update(Math.min(dt, .1), motion.speed, camera, motion.shoulderBlend === 1 && !motion.air, motion.air);
  }
}
