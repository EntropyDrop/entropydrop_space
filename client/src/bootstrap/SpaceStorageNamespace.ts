import { SPACE_OFFLINE_BUILD } from './SpaceFeatures.ts';

export type SpaceStorageNamespace = 'online' | 'offline';

export const ONLINE_DATABASE_NAME = 'entropydrop-space';
export const OFFLINE_DATABASE_NAME = 'entropydrop-space-offline';
export const ONLINE_SURFACE_CACHE_DATABASE_NAME = 'space-surface-cache-v1';
export const OFFLINE_SURFACE_CACHE_DATABASE_NAME = 'space-surface-cache-offline-v1';
export const OFFLINE_STORAGE_KEY_PREFIX = 'space.offline.store.';
export const OFFLINE_PREFERENCE_KEY_PREFIX = 'space.offline.pref.';

export function defaultSpaceStorageNamespace(): SpaceStorageNamespace {
  return SPACE_OFFLINE_BUILD ? 'offline' : 'online';
}

export function spaceDatabaseName(
  namespace: SpaceStorageNamespace = defaultSpaceStorageNamespace(),
): string {
  return namespace === 'offline' ? OFFLINE_DATABASE_NAME : ONLINE_DATABASE_NAME;
}

export function surfaceCacheDatabaseName(
  namespace: SpaceStorageNamespace = defaultSpaceStorageNamespace(),
): string {
  return namespace === 'offline'
    ? OFFLINE_SURFACE_CACHE_DATABASE_NAME
    : ONLINE_SURFACE_CACHE_DATABASE_NAME;
}

export function spacePreferenceKey(
  key: string,
  offline: boolean = SPACE_OFFLINE_BUILD,
): string {
  return offline ? `${OFFLINE_PREFERENCE_KEY_PREFIX}${key}` : key;
}
