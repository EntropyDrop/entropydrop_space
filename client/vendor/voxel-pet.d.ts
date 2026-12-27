import type { Group, PerspectiveCamera } from 'three/webgpu';

export interface CompanionAir {
  phase: 'launch' | 'rise' | 'fall' | 'land';
  progress: number;
}

export interface Companion {
  root: Group;
  height: number;
  update(dt: number, speed: number, camera?: PerspectiveCamera, seated?: boolean, air?: CompanionAir): void;
  dispose(): void;
}

export function createCompanion(species: 'cat' | 'dog', config: object): Companion;
