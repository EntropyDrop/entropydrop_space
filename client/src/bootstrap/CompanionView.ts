import type { PerspectiveCamera, Scene, Vector3 } from 'three/webgpu';
import type { World } from '@entropydrop/space-engine/voxel/World.ts';
import { hookSceneMaterials } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import type { Companion } from '../../vendor/voxel-pet.js';
import { CompanionMotion } from '../engine/render/CompanionMotion.ts';

export type Appearance = { species: 'cat' | 'dog'; config: Record<string, unknown> };

export class CompanionView {
  private readonly motion = new CompanionMotion();
  private readonly rig: Companion;
  private readonly world: World;

  static async create(scene: Scene, world: World, design: Appearance, signal?: AbortSignal) {
    const { createCompanion } = await import('../../vendor/voxel-pet.js');
    if (signal?.aborted) return null;
    return new CompanionView(scene, world, createCompanion(design.species, design.config));
  }

  private constructor(scene: Scene, world: World, rig: Companion) {
    this.world = world;
    this.rig = rig;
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
    camera: PerspectiveCamera) {
    const { rig, motion } = this;
    const viewSlope = firstPerson ? camera.aspect * Math.tan(camera.fov * Math.PI / 360) : 1;
    rig.root.visible = motion.update(dt, player, yaw, flying, firstPerson, this.world, rig.height, viewSlope);
    if (!rig.root.visible) return;
    rig.root.position.set(motion.x, motion.y, motion.z);
    rig.root.rotation.y = motion.yaw;
    rig.update(Math.min(dt, .1), motion.speed);
  }
}
