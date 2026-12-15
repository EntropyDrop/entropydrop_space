import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

// Exercise the same compile-time flag as Vite's offline mode, in an isolated test process.
const featureUrl = new URL('../src/bootstrap/SpaceFeatures.ts', import.meta.url).href;
const hook = registerHooks({ load(url, context, nextLoad) {
  if (url !== featureUrl && !url.endsWith('.tsx')) return nextLoad(url, context);
  const source = readFileSync(new URL(url), 'utf8')
    .replaceAll('import.meta.env?.VITE_SPACE_OFFLINE', "'1'")
    .replaceAll('import.meta.env.DEV', 'false');
  return { format: 'module', shortCircuit: true, source: ts.transpileModule(source, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText };
} });
after(() => hook.deregister());

const { SPACE_OFFLINE_BUILD, SPACE_HOSTING_UI_ENABLED } = await import('../src/bootstrap/SpaceFeatures.ts');
const {
  OFFLINE_DATABASE_NAME,
  OFFLINE_PREFERENCE_KEY_PREFIX,
  OFFLINE_SURFACE_CACHE_DATABASE_NAME,
  spaceDatabaseName,
  spacePreferenceKey,
  surfaceCacheDatabaseName,
} = await import('../src/bootstrap/SpaceStorageNamespace.ts');
const {
  GRAPHICS_BENCHMARK_STORAGE_KEY,
  GRAPHICS_SETTING_STORAGE_KEYS,
  needsFirstEntryGraphicsBenchmark,
  readStoredBenchmarkRecord,
} = await import('../src/engine/render/PerformanceBenchmark.ts');
const { DEFAULT_LIGHTING_QUALITY } = await import('../src/engine/render/LightingQuality.ts');
const { DEFAULT_MUSIC_ENABLED } = await import('../src/engine/audio/SoundManager.ts');
const { DEFAULT_DISTANT_SURFACE_SETTINGS } = await import('@entropydrop/space-engine/render/DistantSurfaceLayer.ts');
const { SpaceUiStore, spaceUiStore } = await import('../src/ui/react/store/SpaceUiStore.ts');
const { ONLINE_SPACE_FEATURES, onlineSpaceUrl, onlinePanelSettingsTab } = await import('../src/bootstrap/SpaceSiteLinks.ts');
const { GlobalSettingsModal, SpaceApiKeysSettings } = await import('../src/ui/react/components/SimpleModals.tsx');
const { AgentBuildModal } = await import('../src/ui/react/components/AgentBuildModal.tsx');
const { InventoryModal } = await import('../src/ui/react/components/InventoryModal.tsx');
const { CodeEditorModal, ApiDocsModal } = await import('../src/ui/react/components/EditorModal.tsx');
const { EntityContextMenu } = await import('../src/ui/react/components/EntityMenus.tsx');
assert.equal(SPACE_OFFLINE_BUILD, true);
assert.equal(SPACE_HOSTING_UI_ENABLED, false);

function render(component: React.ComponentType, state: Record<string, unknown> = {}) {
  const original = spaceUiStore.getSnapshot();
  try {
    (spaceUiStore as any).patch(state);
    return renderToStaticMarkup(React.createElement(component));
  } finally { (spaceUiStore as any).patch(original); }
}

test('offline policy rejects account clients and does not read or save model credentials', async t => {
  const stored = new Map([
    ['space.agent.config.v1', JSON.stringify({ apiKey: 'test-model-key', rememberApiKey: true })],
    ['space.agent.api-key.session.v1', 'test-session-key'],
  ]);
  const reads: string[] = [];
  const original = new Map<string, PropertyDescriptor | undefined>();
  for (const key of ['localStorage', 'sessionStorage', 'fetch']) {
    original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  const storage = { getItem(key: string) { reads.push(key); return stored.get(key) ?? null; },
    setItem() { assert.fail('offline model settings must not write credentials'); }, removeItem() {} };
  for (const key of ['localStorage', 'sessionStorage']) {
    Object.defineProperty(globalThis, key, { configurable: true, value: storage });
  }
  Object.defineProperty(globalThis, 'fetch', { configurable: true, value: () => assert.fail('offline actions must not fetch') });
  t.after(() => {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const store = new SpaceUiStore();
  store.setAuthenticatedSession('https://space.entropydrop.com', 'test-token', true, 'test-world');
  assert.equal(store.getMarketClient(), null);
  assert.equal(store.getApiKeyClient(), null);
  assert.equal(store.getSnapshot().isAdmin, false);
  store.toggleAdminMonitoring(true);
  assert.notEqual(store.getSnapshot().activeModal, 'monitoring');
  assert.equal(store.getSnapshot().agentConfig.apiKey, '');
  assert.ok(!reads.some(key => key.startsWith('space.agent.')));
  store.toggleAgentSetup(true);
  store.saveAgentSettings({ apiKey: 'new-test-key', rememberApiKey: true });
  await store.sendAgentMessage('follow me');
  assert.equal(store.getSnapshot().agentConfig.apiKey, '');
  assert.equal(store.getSnapshot().agentSetupOpen, false);
  assert.equal(store.getSnapshot().agentBusy, false);
});

test('offline policy cannot install hosting network handlers', async () => {
  const store = new SpaceUiStore();
  const forbidden = async (): Promise<never> => assert.fail('offline handler must not run');
  store.setEntityHostingHandlers({ host: forbidden, stop: forbidden, get: forbidden, refresh: forbidden });
  assert.equal(await store.hostEntity({ publicId: 'local' }, 1), false);
  assert.equal(await store.stopHostedEntity('local'), false);
  await store.refreshHosting();
});

test('offline API keys and Agent Build expose separate online links without key controls', () => {
  const keys = render(SpaceApiKeysSettings);
  assert.match(keys, /API Keys &amp; Account Usage/);
  assert.match(keys, /https:\/\/space\.entropydrop\.com\/\?panel=api-keys/);
  assert.doesNotMatch(keys, /<input|Revoke|Copy the Agent Prompt/);
  const agent = render(AgentBuildModal, { activeModal: 'agent-build' });
  assert.match(agent, /\?panel=agent-build/);
  assert.doesNotMatch(agent, /<input|Revoke/);
});

test('offline market renders an online invitation instead of market queries and filters', () => {
  const markup = render(InventoryModal, { activeModal: 'inventory' });
  assert.match(markup, /\?panel=market/);
  assert.match(markup, /Open Online Market/);
  assert.doesNotMatch(markup, /Loading market resources|market-scope-buttons|market-sort-buttons/);
});

test('offline entity editor retains local scripting and replaces model setup with online guidance', () => {
  const markup = render(CodeEditorModal, { activeModal: 'code', editingContraption: {
    id: 1, publicId: 'offline-test', blocks: [], entityNodes: new Map(), bodyType: 'dynamic',
  } });
  assert.match(markup, /id="script-textarea"/);
  assert.match(markup, /AI Assistant Online/);
  assert.match(markup, /\?panel=agent-build/);
  assert.doesNotMatch(markup, /id="agent-api-key"|id="agent-api-base"|id="agent-api-model"|id="agent-chat-send-btn"/);
  const docs = render(ApiDocsModal, { apiDocsOpen: true });
  assert.match(docs, /https:\/\/space\.entropydrop\.com\/space\/agent/);
  assert.doesNotMatch(docs, /localhost|127\.0\.0\.1/);
});

test('offline entity menu offers online hosting instead of a local credit form', () => {
  const markup = render(EntityContextMenu, { entityContextMenu: {
    contraption: { id: 1, publicId: 'offline-test', blocks: [], mode: 'building' }, x: 100, y: 100,
  } });
  assert.match(markup, /Server Hosting Online/);
  assert.match(markup, /\?panel=hosting/);
  assert.doesNotMatch(markup, /aria-label="Host on server"|Hosting credit budget|Confirm hosting/);
});

test('every offline online-only feature opens the production Space in the intended settings or panel', () => {
  for (const feature of Object.values(ONLINE_SPACE_FEATURES)) {
    const url = new URL(onlineSpaceUrl(feature.panel));
    assert.equal(url.origin, 'https://space.entropydrop.com');
    assert.equal(url.searchParams.get('panel'), feature.panel);
  }
  assert.equal(onlinePanelSettingsTab('api-keys'), 'api');
  assert.equal(onlinePanelSettingsTab('hosting'), 'api');
  assert.equal(onlinePanelSettingsTab('character'), 'character');
  assert.equal(onlinePanelSettingsTab('worlds'), 'graphics');
  assert.equal(onlinePanelSettingsTab('unknown'), null);
});

test('offline build isolates IndexedDB names, preference keys, and renders the 3-world offline switcher', t => {
  assert.equal(spaceDatabaseName(), OFFLINE_DATABASE_NAME);
  assert.equal(surfaceCacheDatabaseName(), OFFLINE_SURFACE_CACHE_DATABASE_NAME);
  assert.equal(spacePreferenceKey('space_palette_colors'), `${OFFLINE_PREFERENCE_KEY_PREFIX}space_palette_colors`);

  const stored = new Map<string, string>([
    ['space_setting_fov', '99'],
    ['space_palette_colors', '[]'],
  ]);
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, String(value)); },
      removeItem: (key: string) => { stored.delete(key); },
    },
  });
  t.after(() => {
    if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });

  const store = new SpaceUiStore();
  store.setFov(88, true);
  assert.equal(stored.get('space_setting_fov'), '99');
  assert.equal(stored.get(`${OFFLINE_PREFERENCE_KEY_PREFIX}space_setting_fov`), '88');

  const settingsMarkup = render(GlobalSettingsModal, { activeModal: 'settings' });
  assert.match(settingsMarkup, /OFFLINE WORLDS/);
  assert.match(settingsMarkup, /Hide HUD for entities without code/);
  assert.match(settingsMarkup, /type="checkbox" id="setting-hide-codeless-entity-hud"[^>]*checked/);
  store.setHideCodelessEntityHud(false);
  assert.equal(stored.get(`${OFFLINE_PREFERENCE_KEY_PREFIX}space_setting_hide_codeless_entity_hud`), 'false');
  assert.equal(new SpaceUiStore().getSnapshot().hideCodelessEntityHud, false);
  assert.equal(stored.has('space_setting_hide_codeless_entity_hud'), false);
  assert.match(settingsMarkup, /Aether Archipelago/);
  assert.match(settingsMarkup, /Nature/);
  assert.match(settingsMarkup, /Copper Metropolis/);
});

test('offline mode uses identical default settings and first-entry performance calibration logic as online mode', async t => {
  const stored = new Map<string, string>([
    // Pre-seed online benchmark & settings to verify offline runs its own calibration cleanly.
    [GRAPHICS_BENCHMARK_STORAGE_KEY, JSON.stringify({
      version: 1, completedAt: 1, deviceClass: 'desktop', tier: 'low', score: 10,
      gpuPassMs: 50, cpuTaskMs: 50, gpuMeasured: true,
    })],
    [GRAPHICS_SETTING_STORAGE_KEYS.lightingQuality, 'low'],
    [GRAPHICS_SETTING_STORAGE_KEYS.renderDistance, '4'],
  ]);
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, String(value)); },
    removeItem: (key: string) => { stored.delete(key); },
  };
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  t.after(() => {
    if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });

  const store = new SpaceUiStore();
  const initial = store.getSnapshot();
  assert.equal(initial.fov, 75);
  assert.equal(initial.perspective, 'first_person');
  assert.equal(initial.cameraDistance, 4);
  assert.equal(initial.renderDistance, 12);
  assert.equal(initial.minimapEnabled, false);
  assert.equal(initial.particlesEnabled, true);
  assert.equal(initial.distantSurfaceEnabled, true);
  assert.deepEqual(initial.distantSurfaceSettings, DEFAULT_DISTANT_SURFACE_SETTINGS);
  assert.equal(initial.worldProjection, 'torus');
  assert.equal(initial.resolutionScaleMode, '1');
  assert.equal(initial.shadowsEnabled, false);
  assert.equal(initial.lightingQuality, DEFAULT_LIGHTING_QUALITY);
  assert.equal(initial.musicEnabled, DEFAULT_MUSIC_ENABLED);
  assert.equal(initial.effectsEnabled, true);
  assert.equal(initial.graphicsBenchmarkRecord, null);
  assert.equal(needsFirstEntryGraphicsBenchmark(), true);

  // Run first-entry auto-calibration (no GPU device -> deterministic CPU+environment fallback).
  let tick = 0;
  const calibrated = await store.runGraphicsPerformanceBenchmark({
    force: false,
    overwriteExisting: false,
    notify: false,
    benchmarkOptions: {
      gpuContext: null,
      environment: {
        deviceClass: 'desktop',
        viewportWidth: 1920,
        viewportHeight: 1080,
        devicePixelRatio: 1,
        hardwareConcurrency: 8,
        deviceMemoryGiB: 16,
        maxTextureSize: 8192,
        maxBufferSize: 256 * 1024 * 1024,
        isFallbackAdapter: false,
      },
      isVisible: () => true,
      now: () => { tick += 0.2; return tick; },
      yieldToMain: async () => {},
    },
  });

  assert.ok(calibrated, 'first offline entry must execute performance calibration');
  assert.equal(needsFirstEntryGraphicsBenchmark(), false);
  assert.deepEqual(readStoredBenchmarkRecord(), calibrated.record);
  assert.equal(store.getSnapshot().lightingQuality, calibrated.preset.lightingQuality);
  assert.equal(store.getSnapshot().shadowsEnabled, calibrated.preset.shadowsEnabled);
  assert.equal(store.getSnapshot().renderDistance, calibrated.preset.renderDistance);
  assert.equal(store.getSnapshot().particlesEnabled, calibrated.preset.particlesEnabled);
  assert.equal(store.getSnapshot().distantSurfaceEnabled, calibrated.preset.distantSurfaceEnabled);

  // Every calibrated setting & benchmark record is persisted behind the offline prefix,
  // leaving pre-existing online settings completely untouched.
  assert.equal(stored.get(GRAPHICS_SETTING_STORAGE_KEYS.lightingQuality), 'low');
  assert.equal(stored.get(GRAPHICS_SETTING_STORAGE_KEYS.renderDistance), '4');
  assert.equal(
    stored.get(`${OFFLINE_PREFERENCE_KEY_PREFIX}${GRAPHICS_SETTING_STORAGE_KEYS.lightingQuality}`),
    calibrated.preset.lightingQuality,
  );
  assert.ok(stored.has(`${OFFLINE_PREFERENCE_KEY_PREFIX}${GRAPHICS_BENCHMARK_STORAGE_KEY}`));

  // Second entry skips re-running the benchmark and restores the saved offline record.
  const secondStore = new SpaceUiStore();
  assert.deepEqual(secondStore.getSnapshot().graphicsBenchmarkRecord, calibrated.record);
  assert.equal(await secondStore.runGraphicsPerformanceBenchmark({ force: false }), null);
});
