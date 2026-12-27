import type { Appearance } from './CompanionView.ts';
import { isSiteHostedOfflineLocation } from './SpaceSiteLinks.ts';

const KEY = 'space.offline.pet.v1';

// A same-tab, one-use transfer from My Pets. Never read account storage,
// contact a service, or persist the pet in a world or the shared backpack.
export function takeOfflinePet(): Appearance | null {
  if (!isSiteHostedOfflineLocation()) return null;
  try {
    const url = new URL(window.location.href);
    const nonce = /^#pet=([0-9a-f-]{36})$/.exec(url.hash)?.[1];
    if (!nonce) return null;
    url.hash = '';
    window.history.replaceState(window.history.state, '', url.href);
    const raw = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return parseOfflinePet(raw, nonce, Date.now());
  } catch {
    return null;
  }
}

export function parseOfflinePet(raw: string | null, nonce: string, now: number): Appearance | null {
  if (!raw || raw.length > 32768) return null;
  try {
    const pet = JSON.parse(raw);
    if (pet?.is_public !== true || pet.nonce !== nonce || !Number.isSafeInteger(pet.expires) || pet.expires <= now
      || pet.expires > now + 120000 || pet.schema_version !== 1
      || !['cat', 'dog'].includes(pet.species) || !pet.config || typeof pet.config !== 'object'
      || Array.isArray(pet.config)) return null;
    return { species: pet.species, config: pet.config };
  } catch {
    return null;
  }
}
