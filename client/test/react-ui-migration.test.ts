import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { compareComponentIds } from '@entropydrop/space-engine/contraption/Contraption.ts';

const inputUrl = new URL('../src/ui/react/components/CodeInput.tsx', import.meta.url).href;
const inputHook = registerHooks({ load(url, context, nextLoad) {
  if (url !== inputUrl) return nextLoad(url, context);
  return { format: 'module', shortCircuit: true, source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText };
} });
const { CodeInput } = await import(inputUrl);
inputHook.deregister();

const COMPONENT_FILES = [
  '../src/ui/react/SpaceRoot.tsx',
  '../src/ui/react/components/Hud.tsx',
  '../src/ui/react/components/WorldWidgets.tsx',
  '../src/ui/react/components/SimpleModals.tsx',
  '../src/ui/react/components/InventoryModal.tsx',
  '../src/ui/react/components/EditorModal.tsx'
];

const componentSource = COMPONENT_FILES
  .map(file => readFileSync(new URL(file, import.meta.url), 'utf8'))
  .join('\n');

const REQUIRED_UI_IDS = [
  'canvas-container', 'crosshair', 'hud-overlay', 'fps-val', 'ping-val', 'pos-val',
  'hud-entities-list', 'home-btn', 'help-btn', 'discord-btn', 'global-settings-btn', 'color-palette-bar', 'inventory-bar',
  'selector-panel-wrapper', 'hotbar', 'toast', 'code-editor-modal',
  'global-playback-group', 'component-tree-list', 'component-inspector-panel',
  'inspector-tab-defaults', 'inspector-tab-runtime',
  'prop-node-anchor-quaternion', 'prop-node-local-quaternion', 'prop-node-world-quaternion',
  'runtime-body-quaternion', 'entity-authority-grid',
  'code-tab-bar', 'script-textarea', 'entity-preview-canvas', 'tele-console-logs',
  'agent-chat-box', 'inventory-modal',
  'inventory-grid', 'api-docs-modal', 'api-docs-body', 'global-settings-modal',
  'pause-screen', 'start-btn', 'minimap-container', 'nav-system-container', 'nav-start-btn'
];

test('React components own every stable game UI contract', () => {
  // The extracted input owns its textarea. Check its rendered contract without
  // mistaking the temporary caret-measurement mirror for imperative UI ownership.
  const inputMarkup = renderToStaticMarkup(createElement(CodeInput, {
    value: '', placeholder: 'Write code', onChange() {},
  }));
  for (const id of REQUIRED_UI_IDS) {
    assert.match(`${componentSource}\n${inputMarkup}`, new RegExp(`id=[{]?['\"]${id}['\"]`), `missing React UI contract #${id}`);
  }
  assert.doesNotMatch(componentSource, /getElementById|querySelector|\.innerHTML\s*=|createElement\(/);
});

test('palette gradient stops use direct manipulation on the color strip', () => {
  const hudSource = readFileSync(
    new URL('../src/ui/react/components/Hud.tsx', import.meta.url),
    'utf8',
  );
  const storeSource = readFileSync(
    new URL('../src/ui/react/store/SpaceUiStore.ts', import.meta.url),
    'utf8',
  );

  assert.match(hudSource, /className="gradient-stop-rail"[\s\S]{0,500}addPaletteStop\(/);
  assert.match(hudSource, /onPointerMove=\{event => updateDraggedStop\(event, index\)\}/);
  assert.match(hudSource, /index > 0[\s\S]{0,160}className="gradient-stop-delete"/);
  assert.doesNotMatch(hudSource, /<span>Position<\/span>|\+ Add stop/);
  assert.match(hudSource, /EyeDropperConstructor[\s\S]{0,500}\.sRGBHex/);
  assert.match(hudSource, /className="palette-fallback-color-picker"[\s\S]{0,100}type="color"/);
  assert.match(storeSource, /stopIndex <= 0/);
});

test('legacy UIManager is removed and the engine uses the DOM-free store', () => {
  const managerUrl = new URL('../src/ui/UIManager.ts', import.meta.url);
  const mainSource = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  const storeSource = readFileSync(new URL('../src/ui/react/store/SpaceUiStore.ts', import.meta.url), 'utf8');
  assert.equal(existsSync(managerUrl), false);
  assert.doesNotMatch(mainSource, /UIManager|uiManager/);
  assert.match(mainSource, /spaceUiStore/);
  assert.doesNotMatch(storeSource, /getElementById|querySelector|\.innerHTML\s*=|createElement\(/);
});

test('index.html contains only the auth gate and React host', () => {
  const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(indexHtml, /id="space-entry-gate"/);
  assert.match(indexHtml, /id="space-entry-progress"[^>]*role="progressbar"/s);
  assert.match(indexHtml, /aria-valuemin="0"/);
  assert.match(indexHtml, /aria-valuemax="100"/);
  assert.match(indexHtml, /id="space-react-root"/);
  assert.doesNotMatch(indexHtml, /id="canvas-container"|id="hud-overlay"|id="pause-screen"|id="inventory-modal"/);
});

test('Space entry progress follows real bootstrap stages and exposes percentage state', () => {
  const bootstrapSource = readFileSync(new URL('../src/bootstrap/SpaceBootstrap.ts', import.meta.url), 'utf8');
  const mainSource = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  const progressSource = readFileSync(new URL('../src/bootstrap/SpaceEntryAuth.ts', import.meta.url), 'utf8');
  const styleSource = readFileSync(new URL('../src/entry.css', import.meta.url), 'utf8');
  assert.match(bootstrapSource, /prepareOnlineSpace\(auth, reportProgress\)/);
  assert.match(bootstrapSource, /completeOnlineSpace\(prepared, reportProgress\)/);
  assert.match(progressSource, /progress\.setAttribute\('aria-valuenow'/);
  assert.match(progressSource, /progressFill\.style\.width/);
  assert.match(mainSource, /await game\.preloadInitialTerrain\(reportProgress\)/);
  assert.match(mainSource, /game\.start\(\)/);
  assert.match(styleSource, /\.space-entry-progress-fill/);
  assert.match(styleSource, /prefers-reduced-motion/);
});

test('global settings remains English-only', () => {
  const settingsSource = readFileSync(
    new URL('../src/ui/react/components/SimpleModals.tsx', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(settingsSource, /Earth Mode|Donut Mode|setting-world-shape-group/);
  assert.match(settingsSource, />PERFORMANCE</);
  assert.match(settingsSource, /id="setting-shadows-group"/);
  assert.match(settingsSource, /id="setting-minimap-group"/);
  assert.match(settingsSource, /id="setting-music-group"/);
  assert.match(settingsSource, /id="setting-effects-group"/);
  assert.match(settingsSource, />Background Music</);
  assert.match(settingsSource, />Sound Effects</);
  assert.doesNotMatch(settingsSource, /setting-mute-group|>Mute Audio</);
  assert.match(settingsSource, /may reduce performance while moving/);
  assert.match(settingsSource, /Set as My Skin/);
  assert.ok(settingsSource.includes("mainSiteUrl('/skin/collection')"));
  assert.ok(settingsSource.includes("mainSiteUrl('/skin/generate')"));
  assert.ok(settingsSource.includes("mainSiteUrl('/pet/mine')"));
  assert.match(settingsSource, /Follow me in Space/);
  assert.doesNotMatch(settingsSource, /private pets?|primary pet/i);
  assert.doesNotMatch(settingsSource, /Entity Gravity|setting-gravity-group|setGravity/);
  assert.doesNotMatch(settingsSource, /[\u3400-\u9fff]/);
});

test('home button in HUD links to frontend space intro', () => {
  const hudSource = readFileSync(
    new URL('../src/ui/react/components/Hud.tsx', import.meta.url),
    'utf8',
  );
  const homeButton = hudSource.match(/id="home-btn"[\s\S]*?<\/button>/)?.[0] || '';
  assert.match(homeButton, /mainSiteUrl\('\/space\/intro'\)/);
  assert.match(homeButton, /SPACE_TUTORIAL\) void spaceUiStore\.navigateTutorial\(false\)/);
});

test('help button in HUD toggles controls help popup', () => {
  const hudSource = readFileSync(
    new URL('../src/ui/react/components/Hud.tsx', import.meta.url),
    'utf8',
  );
  const pauseSource = readFileSync(
    new URL('../src/ui/react/components/SimpleModals.tsx', import.meta.url),
    'utf8',
  );
  assert.match(hudSource, /id="help-btn"[\s\S]{0,200}toggleHelpModal\(true\)/);
  assert.match(pauseSource, /activeModal === 'help'/);
  assert.match(pauseSource, /id="close-help-btn"/);
  const pauseScreenSource = pauseSource.slice(pauseSource.indexOf('export function PauseScreen()'));
  assert.match(pauseScreenSource, /<ul className="controls-guide"(?:\s+tabIndex=\{0\})?\s+aria-label="Controls">/);
  assert.doesNotMatch(pauseScreenSource, /<details|hero-controls|quick-controls/);
  assert.ok(
    pauseScreenSource.indexOf('className="controls-guide"') < pauseScreenSource.indexOf('className="hero-actions"'),
    'controls guide should appear above the Play/Tutorial action buttons',
  );
});

test('React mounts synchronously before Game construction', () => {
  const mainSource = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  const mountIndex = mainSource.indexOf('mountSpaceUi();');
  const gameClassIndex = mainSource.indexOf('class Game');
  assert.ok(mountIndex >= 0 && mountIndex < gameClassIndex);
});

test('component-facing UI uses the shared ASCII id order', () => {
  assert.deepEqual(
    ['z', 'root', 'a', 'B'].sort(compareComponentIds),
    ['B', 'a', 'root', 'z']
  );

  const editorSource = readFileSync(
    new URL('../src/ui/react/components/EditorModal.tsx', import.meta.url),
    'utf8'
  );
  const storeSource = readFileSync(
    new URL('../src/ui/react/store/SpaceUiStore.ts', import.meta.url),
    'utf8'
  );
  assert.match(
    editorSource,
    /const nodes =[\s\S]{0,240}compareComponentIds/,
    'code tabs must sort entity node values explicitly'
  );
  assert.match(
    editorSource,
    /const childIds = nodes[\s\S]{0,320}\.sort\(compareComponentIds\)/,
    'the runtime title must sort child ids explicitly'
  );
  assert.match(
    storeSource,
    /allComponents:[^\n]*\.sort\(compareComponentIds\)/,
    'Agent component context must not expose Map insertion order'
  );
});
