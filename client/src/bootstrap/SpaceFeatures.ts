export function isLocalTutorialHost(hostname: string): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}

/** Local Vite dev servers mount the offline entry under /space/offline/. */
export function isLocalOfflineRoute(loc?: Pick<Location, 'hostname' | 'pathname'>): boolean {
  const target = loc ?? (typeof window !== 'undefined' ? window.location : undefined);
  return Boolean(target && isLocalTutorialHost(target.hostname || '')
    && (target.pathname || '').startsWith('/space/offline'));
}

/** Selected by Vite's offline build mode, or the loopback dev /space/offline/ route. */
export const SPACE_DEV_OFFLINE_ROUTE = Boolean(import.meta.env?.DEV) && isLocalOfflineRoute();
export const SPACE_OFFLINE_BUILD = import.meta.env?.VITE_SPACE_OFFLINE === '1' || SPACE_DEV_OFFLINE_ROUTE;

/** A fresh page gives tutorial sessions no authenticated runtime to inherit. */
export function isTutorialRoute(search: string): boolean {
  return new URLSearchParams(search).get('tutorial') === '1';
}

export const SPACE_TUTORIAL = typeof window !== 'undefined' && isTutorialRoute(window.location?.search || '');
export const SPACE_LOCAL_SESSION = SPACE_OFFLINE_BUILD || SPACE_TUTORIAL;

/** Published builds never expose the development server's source-file writer. */
export const SPACE_TUTORIAL_AUTHORING = Boolean(import.meta.env?.DEV) && SPACE_TUTORIAL
  && typeof window !== 'undefined' && isLocalTutorialHost(window.location.hostname);

// Server capability/worker/core checks remain authoritative in online builds.
export const SPACE_HOSTING_UI_ENABLED = !SPACE_LOCAL_SESSION;
