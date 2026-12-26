/** Offline distribution links always leave the embedded game for the online Space. */
export type OnlineSpacePanel = 'market' | 'agent-build' | 'api-keys' | 'character' | 'worlds' | 'hosting';

export const OFFLINE_WORLD_CHOICES = [
  { slug: 'aether-archipelago', name: 'Aether Archipelago' },
  { slug: 'nature', name: 'Nature' },
  { slug: 'copper-metropolis', name: 'Copper Metropolis' },
] as const;

export const DEV_OFFLINE_WORLD_CHOICES = [
  { slug: 'atomic', name: 'Atomic' },
  { slug: 'aether-citadels', name: 'Aether Citadels' },
  { slug: 'atomic-transit', name: 'Atomic Transit' },
] as const;

export type PublishedOfflineWorldSlug = typeof OFFLINE_WORLD_CHOICES[number]['slug'];
export type DevOfflineWorldSlug = typeof DEV_OFFLINE_WORLD_CHOICES[number]['slug'];
export type OfflineWorldSlug = PublishedOfflineWorldSlug | DevOfflineWorldSlug;

export function allowDevOfflineWorlds(loc?: Pick<Location, 'hostname'>): boolean {
  if (!import.meta.env?.DEV) return false;
  const hostname = loc?.hostname ?? (typeof window !== 'undefined' ? window.location?.hostname : '');
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname || '');
}

export function offlineWorldChoices(
  includeDev = allowDevOfflineWorlds(),
): ReadonlyArray<{ readonly slug: OfflineWorldSlug; readonly name: string }> {
  return includeDev ? [...OFFLINE_WORLD_CHOICES, ...DEV_OFFLINE_WORLD_CHOICES] : OFFLINE_WORLD_CHOICES;
}

export function resolveOfflineWorldSlug(
  requested?: string | null,
  options?: { includeDevWorlds?: boolean },
): OfflineWorldSlug {
  const choices = offlineWorldChoices(options?.includeDevWorlds ?? allowDevOfflineWorlds());
  return choices.some(world => world.slug === requested)
    ? requested as OfflineWorldSlug
    : 'aether-archipelago';
}

/** Keep a stale local bookmark consistent with the world that actually loaded. */
export function replaceUnavailableWorldLink(requested: string | null, actual?: string | null): void {
  if (!requested || requested === 'default' || !actual || requested === actual || !window.history?.replaceState) return;
  const url = new URL(window.location.href);
  url.searchParams.set('world', actual);
  url.searchParams.delete('site');
  url.searchParams.delete('ring');
  window.history.replaceState(window.history.state, '', url);
}

export function offlineWorldHref(
  slug: OfflineWorldSlug,
  currentHref?: string,
  options?: { includeDevWorlds?: boolean },
): string {
  const target = resolveOfflineWorldSlug(slug, options);
  const base = currentHref
    ?? (typeof window !== 'undefined' && window.location?.href ? window.location.href : 'https://entropydrop.com/space/offline/');
  try {
    const url = new URL(base);
    url.searchParams.set('world', target);
    url.searchParams.delete('tutorial');
    url.searchParams.delete('site');
    url.searchParams.delete('ring');
    url.searchParams.delete('token');
    url.searchParams.delete('panel');
    url.searchParams.delete('sso_attempted');
    url.hash = '';
    return url.href;
  } catch {
    return `?world=${encodeURIComponent(target)}`;
  }
}

export function isSiteHostedOfflineLocation(loc?: Pick<Location, 'hostname' | 'pathname'>): boolean {
  const target = loc ?? (typeof window !== 'undefined' ? window.location : undefined);
  const hostname = target?.hostname || '';
  const pathname = target?.pathname || '';
  if (!pathname.startsWith('/space/offline')) return false;
  return hostname === 'entropydrop.com'
    || hostname.endsWith('.entropydrop.com')
    || hostname === 'localhost'
    || hostname === '127.0.0.1'
    || hostname === '[::1]';
}

export function onlineSpaceUrl(panel?: OnlineSpacePanel): string {
  const url = new URL('https://space.entropydrop.com/');
  if (panel) url.searchParams.set('panel', panel);
  return url.href;
}

export function onlinePanelSettingsTab(panel: string | null): 'character' | 'graphics' | 'api' | null {
  if (panel === 'api-keys' || panel === 'hosting') return 'api';
  if (panel === 'character') return 'character';
  if (panel === 'worlds') return 'graphics';
  return null;
}

export const ONLINE_SPACE_FEATURES = {
  market: { title: 'Community Market', panel: 'market', action: 'Open Online Market',
    description: 'Browse, download, like and share community creations in Space Online.' },
  publish: { title: 'Publish to Market Online', panel: 'market', action: 'Open Market to Publish',
    description: 'Publishing requires an online account. Export this item or color set as Protobuf, then import it into your online backpack to publish it. Opening Space Online does not upload anything automatically.' },
  'agent-build': { title: 'Agent Build', panel: 'agent-build', action: 'Build with an Agent Online',
    description: 'Connect your coding agent to Space Online to build and program entities with natural language.' },
  'api-keys': { title: 'API Keys & Account Usage', panel: 'api-keys', action: 'Manage API Keys Online',
    description: 'Create, view and revoke Space API keys, check credits and API allowances, and connect external agents in Space Online. This offline edition does not connect to your account.' },
  'ai-assistant': { title: 'AI Assistant Online', panel: 'agent-build', action: 'Open AI Tools Online',
    description: 'Model API keys, model discovery and AI chat require an online connection. Use Space Online for AI assistance. You can still edit, compile and run entity scripts locally in this offline edition.' },
  hosting: { title: 'Server Hosting Online', panel: 'hosting', action: 'Open Server Hosting Online',
    description: 'Run entities on a server after you leave the game in Space Online. Copy your offline entity to the backpack and export it as Protobuf, then import and place it in an online world to host it.' },
  character: { title: 'Your Online Character', panel: 'character', action: 'Customize Character Online',
    description: 'This offline edition uses the included character skin. Sign in to Space Online to select, upload or generate your own skins.' },
  worlds: { title: 'Shared Worlds Online', panel: 'worlds', action: 'Explore Shared Worlds Online',
    description: 'Multiplayer, shared world saves, and distant server snapshots are available in Space Online. This edition generates nearby terrain locally.' },
} as const satisfies Record<string, { title: string; panel: OnlineSpacePanel; action: string; description: string }>;

export type OnlineSpaceFeature = keyof typeof ONLINE_SPACE_FEATURES;

export function homePageUrl(): string {
  return mainSiteUrl('/');
}

/** Main-site navigation is explicit when Space runs on its own origin. */
export function mainSiteUrl(path: string): string {
  const configured = import.meta.env?.VITE_MAIN_SITE_ORIGIN;
  if (configured) {
    return new URL(path, configured).href;
  }
  const hostname = typeof window !== 'undefined' ? window.location?.hostname : '';
  if (hostname && (hostname === 'space.entropydrop.com' || hostname.endsWith('.entropydrop.com'))) {
    return new URL(path, 'https://entropydrop.com').href;
  }
  return path;
}

export function spaceLoginUrl(options: { silent?: boolean; reauthenticate?: boolean } = {}): string {
  const target = mainSiteUrl('/space/login');
  if (typeof window !== 'undefined') {
    try {
      const url = new URL(target, window.location.href);
      if (window.location?.href) {
        const destination = new URL(window.location.href);
        destination.searchParams.delete('token');
        const hash = new URLSearchParams(destination.hash.slice(1));
        hash.delete('token');
        destination.hash = hash.toString();
        if (options.silent) {
          destination.searchParams.set('sso_attempted', '1');
          url.searchParams.set('silent', '1');
        }
        if (options.reauthenticate) url.searchParams.set('reauth', '1');
        url.searchParams.set('destination', destination.href);
      }
      return url.href;
    } catch {
      return target;
    }
  }
  return target;
}
