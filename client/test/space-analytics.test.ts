import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { allowSpaceMetrics, observePlayTime, spaceSignalSink } from '../src/bootstrap/SpaceAnalytics.ts';

function setup(t: TestContext, url = 'https://space.entropydrop.com/') {
  const store = new Map<string, string>();
  const requests: { url: string; init: RequestInit }[] = [];
  const browser = Object.assign(new EventTarget(), {
    location: new URL(url), localStorage: { getItem: (key: string) => store.get(key) },
    sessionStorage: { setItem: (k: string, v: string) => store.set(k, v) },
    setTimeout: () => 1, clearTimeout: () => {},
  });
  Object.assign(browser, { top: browser });
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const nav = { doNotTrack: '0', globalPrivacyControl: false, webdriver: false };
  const mockGlobal = (key: string, value: unknown) => {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else Reflect.deleteProperty(globalThis, key);
    });
  };
  mockGlobal('window', browser);
  mockGlobal('document', doc);
  mockGlobal('navigator', nav);
  mockGlobal('fetch', async (url: string, init: RequestInit) => { requests.push({ url, init }); });
  let now = 0;
  mockGlobal('performance', { now: () => now });
  return { store, requests, browser, doc, nav, pass: (minutes: number) => { now += minutes * 60_000; } };
}

test('online emits a fixed path, never credentials, dynamic URLs or unknown worlds', t => {
  const { requests } = setup(t, 'https://space.entropydrop.com/?world=private&session_id=secret#token=credential');
  const send = spaceSignalSink(false, 'private', 'test-site');
  send({ name: 'space_ready' });
  assert.equal(requests.length, 1);
  const { url, init } = requests[0];
  assert.equal(url, 'https://analytics.entropydrop.com/api/send');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.referrerPolicy, 'no-referrer');
  assert.equal(init.keepalive, true);
  assert.deepEqual(JSON.parse(String(init.body)), { type: 'event', payload: {
    website: 'test-site', hostname: 'space.entropydrop.com', url: '/space/play',
    name: 'space_ready', data: { mode: 'online' },
  } });
});

test('production origin, admin routes, automated clients and privacy opt-outs gate each send', t => {
  const { store, browser, nav, requests } = setup(t);
  const send = spaceSignalSink(false, 'nature', 'test-site');
  assert.equal(allowSpaceMetrics(false), true);
  assert.equal(allowSpaceMetrics(true), false);
  nav.webdriver = true;
  send({ name: 'space_ready' });
  nav.webdriver = false;
  nav.doNotTrack = '1';
  send({ name: 'space_ready' });
  nav.doNotTrack = '0';
  nav.globalPrivacyControl = true;
  send({ name: 'space_ready' });
  nav.globalPrivacyControl = false;
  store.set('umami.disabled', '1');
  send({ name: 'space_ready' });
  store.clear();
  for (const href of ['https://space.entropydrop.com/?admin=monitoring',
    'https://space.entropydrop.com/monitor', 'https://space.entropydrop.com/#monitoring',
    'https://space.entropydrop.com.test/', 'http://localhost/space/offline/']) {
    browser.location = new URL(href);
    send({ name: 'space_ready' });
    assert.equal(allowSpaceMetrics(true), false);
  }
  assert.equal(requests.length, 0);
});

test('hosted offline writes only a fixed summary with no network, standalone writes nothing', t => {
  const { browser, store, requests } = setup(t, 'https://entropydrop.com/space/offline/?world=nature#pet=secret');
  const send = spaceSignalSink(true, 'nature', '');
  send({ name: 'space_ready' });
  send({ name: 'space_play_5m' });
  send({ name: 'space_play_duration', duration: '5to15m' });
  const summary = JSON.parse(store.get('space.offline.metrics.v1')!);
  assert.deepEqual(summary, {
    world: 'nature', ready: true, played: true, duration: '5to15m', updated: summary.updated,
  });
  assert.ok(Date.now() - summary.updated < 1_000);
  store.clear();
  browser.location = new URL('https://localhost/space/offline/');
  send({ name: 'space_load_failed', reason: 'webgpu' });
  assert.equal(store.size, 0);
  assert.equal(requests.length, 0);
});

test('five-minute milestone counts only visible play, skips welcome and menus, fires once', t => {
  const { pass, browser, doc } = setup(t);
  const signals: unknown[] = [];
  const ui = { hasStarted: false, activeModal: null as string | null, mobileMenuOpen: false,
    landscapeBlocked: false, isAdmin: false };
  let notify = () => {};
  let timer = () => {};
  let unsubscribed = false;
  Object.assign(browser, { setTimeout: (fn: () => void) => { timer = fn; return 1; } });
  observePlayTime({
    getSnapshot: () => ui, subscribe(fn) { notify = fn; return () => { unsubscribed = true; }; },
  }, signal => signals.push(signal));
  pass(12);
  ui.hasStarted = true;
  notify();
  pass(2);
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  pass(20);
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  pass(1);
  ui.activeModal = 'menu';
  notify();
  pass(5);
  ui.activeModal = null;
  notify();
  assert.deepEqual(signals, [{ name: 'space_ready' }]);
  pass(2);
  timer();
  pass(1);
  timer();
  browser.dispatchEvent(new Event('pagehide'));
  browser.dispatchEvent(new Event('pagehide'));
  assert.equal(unsubscribed, true);
  assert.deepEqual(signals, [
    { name: 'space_ready' }, { name: 'space_play_5m' }, { name: 'space_play_duration', duration: '5to15m' },
  ]);
});
