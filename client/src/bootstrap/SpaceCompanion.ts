import type { PerspectiveCamera, Scene, Vector3 } from 'three/webgpu';
import type { World } from '@entropydrop/space-engine/voxel/World.ts';
import { CompanionView, type CompanionRider } from './CompanionView.ts';
import { readJsonResponse } from './NetworkSafety.ts';

interface Design {
  id: string;
  is_public: true;
  revision: number;
  species: 'dog' | 'cat';
  name: string;
  schema_version: 1;
  config: Record<string, unknown>;
}

export async function fetchCompanion(origin: string, owner: string, signal: AbortSignal,
  request: typeof fetch = fetch): Promise<Design | null> {
  // The existing Space auth interceptor authenticates the account origin and
  // refreshes the bearer token. Never hand credentials to a world or asset URL.
  const response = await request(new URL('/api/pets/primary', origin), {
    signal, cache: 'no-store', redirect: 'error', headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error('Companion unavailable');
  const data = await readJsonResponse<{ owner_id: string; pet: Design | null }>(response, 32 * 1024);
  if (!data || data.owner_id !== owner) throw new Error('Companion account changed');
  const pet = data.pet;
  if (pet?.is_public !== true) return null;
  if (pet.schema_version !== 1 || !['dog', 'cat'].includes(pet.species) || !pet.config
    || typeof pet.id !== 'string' || !Number.isSafeInteger(pet.revision)
    || typeof pet.name !== 'string' || !pet.name || pet.name.length > 64) {
    throw new Error('Unsupported companion');
  }
  return pet;
}

/** Local-only visual attached to the scene, never to replicated entity data. */
export class SpaceCompanion {
  private current: { key: string; view: CompanionView } | null = null;
  private pending?: AbortController;
  private readonly lifecycle = new AbortController();

  private readonly scene: Scene;
  private readonly world: World;
  private readonly origin: string;
  private readonly owner: string;
  private readonly onChange: (name: string | null, unavailable: boolean) => void;

  constructor(scene: Scene, world: World, origin: string, owner: string,
    onChange: (name: string | null, unavailable: boolean) => void) {
    this.scene = scene;
    this.world = world;
    this.origin = origin;
    this.owner = owner;
    this.onChange = onChange;
    const options = { signal: this.lifecycle.signal };
    window.addEventListener('focus', this.refresh, options);
    window.addEventListener('pageshow', this.refresh, options);
    window.addEventListener('storage', event => {
      if (event.key === 'token' || event.key === null) {
        this.clear();
        if (event.newValue) void this.refresh();
      }
    }, options);
    window.addEventListener('logout', this.clear, options);
    window.addEventListener('pagehide', event => {
      if (event.persisted) this.clear();
      else this.dispose();
    }, options);
    void this.refresh();
  }

  private clear = () => {
    this.pending?.abort();
    this.pending = undefined;
    this.current?.view.dispose();
    this.current = null;
    this.onChange(null, false);
  };

  dispose() {
    this.lifecycle.abort();
    this.clear();
  }

  private refresh = async () => {
    this.pending?.abort();
    const controller = this.pending = new AbortController();
    const timeout = setTimeout(() => {
      if (controller === this.pending) {
        this.clear();
        this.onChange(null, true);
      }
    }, 8000);
    try {
      const pet = await fetchCompanion(this.origin, this.owner, controller.signal);
      if (controller.signal.aborted) return;
      if (!pet) return this.clear();
      const key = pet.id + '/' + pet.revision;
      if (this.current?.key === key) return;
      this.current?.view.dispose();
      this.current = null;
      const view = await CompanionView.create(this.scene, this.world, pet, controller.signal);
      if (!view) return;
      if (controller.signal.aborted) return view.dispose();
      this.current = { key, view };
      this.onChange(pet.name, false);
    } catch {
      if (controller === this.pending && !this.lifecycle.signal.aborted) {
        this.clear();
        this.onChange(null, true);
      }
    } finally {
      clearTimeout(timeout);
      if (this.pending === controller) this.pending = undefined;
    }
  };

  update(dt: number, player: Vector3, yaw: number, flying: boolean, firstPerson: boolean,
    camera: PerspectiveCamera, rider: CompanionRider) {
    this.current?.view.update(dt, player, yaw, flying, firstPerson, camera, rider);
  }
}
