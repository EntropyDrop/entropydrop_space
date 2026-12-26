import type { Group } from 'three/webgpu';

export interface Companion {
  root: Group;
  height: number;
  update(dt: number, speed: number): void;
  dispose(): void;
}

export function createCompanion(species: 'cat' | 'dog', config: object): Companion;
