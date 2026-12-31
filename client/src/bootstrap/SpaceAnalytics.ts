import { isMonitoringRoute } from './MonitoringRoute.ts';
import { SPACE_TUTORIAL } from './SpaceFeatures.ts';
import { OFFLINE_WORLD_CHOICES } from './SpaceSiteLinks.ts';

type EntryFailure = 'webgpu' | 'login' | 'world' | 'bootstrap';
type PlayTime = 'lt1m' | '1to5m' | '5to15m' | '15to30m' | 'gte30m';
type Signal = { name: 'space_ready' | 'space_play_5m' }
  | { name: 'space_play_duration'; duration: PlayTime }
  | { name: 'space_load_failed'; reason: EntryFailure };

const milestone = 300_000;
const localSummary = 'space.offline.metrics.v1';

interface PlayState {
  hasStarted: boolean;
  activeModal: string | null;
  landscapeBlocked: boolean;
  mobileMenuOpen: boolean;
  isAdmin: boolean;
}

interface PlayStore {
  getSnapshot(): PlayState;
  subscribe(fn: () => void): () => void;
}

function playTime(ms: number): PlayTime {
  return ms < 60_000 ? 'lt1m' : ms < milestone ? '1to5m' : ms < 900_000 ? '5to15m'
    : ms < 1_800_000 ? '15to30m' : 'gte30m';
}

export function allowSpaceMetrics(offline: boolean) {
  try {
    const site = window.location;
    if (offline ? site.origin !== 'https://entropydrop.com' || !/^\/space\/offline\/(index\.html)?$/.test(site.pathname)
      : site.origin !== 'https://space.entropydrop.com' || !/^\/(index\.html)?$/.test(site.pathname)) return false;
    return !navigator.webdriver && !SPACE_TUTORIAL && !isMonitoringRoute() && window.top === window
      && !['1', 'yes'].includes(navigator.doNotTrack || '')
      && !(navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl
      && !window.localStorage.getItem('umami.disabled');
  } catch { return false; }
}

// Only enum values cross the host boundary. No game URL, object id, session,
// title, browser referrer, account state, input or exception text is forwarded.
export function spaceSignalSink(offline: boolean, requested: string | null | undefined, website: string) {
  const world = OFFLINE_WORLD_CHOICES.find(entry => entry.slug === requested)?.slug;
  const summary: { world?: string; ready?: boolean; played?: boolean; duration?: PlayTime; failure?: EntryFailure } = { world };
  return (signal: Signal) => {
    try {
      if (!allowSpaceMetrics(offline)) return;
      if (offline) {
        // No external requests from offline Space. The main site consumes this
        // summary only on a same-tab return, including back/forward cache restores.
        if (signal.name === 'space_ready') summary.ready = true;
        if (signal.name === 'space_play_5m') summary.played = true;
        if (signal.name === 'space_play_duration') summary.duration = signal.duration;
        if (signal.name === 'space_load_failed') summary.failure = signal.reason;
        window.sessionStorage.setItem(localSummary, JSON.stringify({ ...summary, updated: Date.now() }));
        return;
      }
      if (!website || import.meta.env?.VITE_SPACE_OFFLINE === '1') return;
      const data = {
        mode: 'online', world,
        reason: signal.name === 'space_load_failed' ? signal.reason : undefined,
        duration: signal.name === 'space_play_duration' ? signal.duration : undefined,
      };
      const hostname = 'space.entropydrop.com';
      const payload = { website, hostname, url: '/space/play', name: signal.name, data };
      void fetch('https://analytics.entropydrop.com/api/send', {
        method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true,
        headers: { 'Content-Type': 'application/json', 'x-umami-website-id': website, 'x-umami-hostname': hostname },
        body: JSON.stringify({ type: 'event', payload }),
      }).catch(() => {});
    } catch { /* Analytics must not affect rendering or entry. */ }
  };
}

function metrics(requested?: string | null) {
  if (!import.meta.env?.PROD) return;
  const offline = import.meta.env.VITE_SPACE_OFFLINE === '1';
  if (!allowSpaceMetrics(offline)) return;
  const world = requested ?? new URLSearchParams(window.location.search).get('world');
  return spaceSignalSink(offline, world || 'aether-archipelago', offline ? '' : import.meta.env.VITE_UMAMI_WEBSITE_ID);
}

export function reportEntryFailure(code?: string) {
  const emit = metrics();
  if (!emit) return;
  const reason = code === 'BROWSER_UNSUPPORTED' || !('gpu' in navigator) ? 'webgpu'
    : code === 'LOGIN_REQUIRED' ? 'login' : code === 'WORLD_UNAVAILABLE' ? 'world' : 'bootstrap';
  emit({ name: 'space_load_failed', reason });
}

export function reportGameReady(world: string | null | undefined, store: PlayStore) {
  if (store.getSnapshot().isAdmin) return;
  const emit = metrics(world);
  if (emit) observePlayTime(store, emit);
}

// Timers run only after entering play, pause behind menus or hidden tabs, and
// never run in the render loop. No controls or gameplay input are recorded.
export function observePlayTime(store: PlayStore, emit: (signal: Signal) => void) {
  let started: number | undefined;
  let total = 0;
  let reported = false;
  let timer: number | undefined;
  const check = () => {
    const elapsed = total + (started === undefined ? 0 : performance.now() - started);
    if (reported) return;
    if (elapsed >= milestone) {
      reported = true;
      emit({ name: 'space_play_5m' });
    } else if (started !== undefined) timer = window.setTimeout(check, Math.ceil(milestone - elapsed));
  };
  const pause = () => {
    if (started === undefined) return;
    total += performance.now() - started;
    started = undefined;
    window.clearTimeout(timer);
    check();
  };
  const update = () => {
    const ui = store.getSnapshot();
    if (!ui.hasStarted || ui.activeModal || ui.landscapeBlocked || ui.mobileMenuOpen || document.hidden) pause();
    else if (started === undefined) {
      started = performance.now();
      check();
    }
  };
  emit({ name: 'space_ready' });
  const unsubscribe = store.subscribe(update);
  document.addEventListener('visibilitychange', update);
  window.addEventListener('pagehide', () => {
    unsubscribe();
    document.removeEventListener('visibilitychange', update);
    pause();
    if (total > 0) emit({ name: 'space_play_duration', duration: playTime(total) });
  }, { once: true });
  update();
}
