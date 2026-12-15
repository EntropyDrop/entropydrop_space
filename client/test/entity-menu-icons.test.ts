import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readClientStyleCss } from './style-css.ts';
import { registerHooks } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { spaceUiStore } from '../src/ui/react/store/SpaceUiStore.ts';

// Node's built-in type stripping does not handle JSX. Compile the UI modules
// in memory so these assertions cover rendered React, not source strings.
const componentUrl = new URL('../src/ui/react/components/EntityMenus.tsx', import.meta.url).href;
const componentsUrl = new URL('../src/ui/react/components/', import.meta.url).href;
const hook = registerHooks({ load(url, context, nextLoad) {
  if (!url.startsWith(componentsUrl) || !url.endsWith('.tsx')) return nextLoad(url, context);
  return { format: 'module', shortCircuit: true, source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
  }).outputText };
} });
const { EntityContextMenu, EntityNameplates } = await import(componentUrl);
hook.deregister();

function render(entity: any, component: any, componentId?: string, state = {}) {
  const original = spaceUiStore.getSnapshot();
  try {
    (spaceUiStore as any).patch({ hasStarted: true, activeModal: null, apiDocsOpen: false,
      currentUserName: 'Alice <Engineer>', contraptions: { contraptions: [entity] }, ...state,
      entityContextMenu: { contraption: entity, x: 1, y: 2, ...(componentId ? { componentId } : {}) } });
    return renderToStaticMarkup(React.createElement(component));
  } finally { (spaceUiStore as any).patch(original); }
}

function button(markup: string, label: string) {
  const result = [...markup.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
    .find(match => match[1].includes(`aria-label="${label}"`));
  assert.ok(result, `button must retain the accessible name: ${label}`);
  return { attributes: result[1], content: result[2] };
}

test('codeless labels are hidden at rest, appear on inspection and never offer playback', () => {
  const entity = { id: 'crate', rootComponentName: 'Crate', hasRunnableScripts: () => false };
  for (const activeTool of ['selector', 'hammer', 'brush']) {
    const controller = { activeTool, hoveredContraption: entity };
    assert.doesNotMatch(render(entity, EntityNameplates, undefined, { controller }), /Crate/);
  }
  for (const state of [
    { hideCodelessEntityHud: false },
    { controller: { activeTool: 'wrench', hoveredContraption: entity } },
    { controller: { activeTool: 'wrench', wrenchPivotTarget: { contraption: entity } } },
    { controller: { activeTool: 'wrench', wrenchGrab: { contraption: entity } } },
    { controller: { selectedSubtree: { contraption: entity } } },
    { controller: { selectedBlockSelection: { contraption: entity } } },
  ]) {
    const plate = render(entity, EntityNameplates, undefined, state);
    assert.match(button(plate, 'Add code').attributes, /data-entity-code-id="crate"/);
    assert.match(button(plate, 'Entity actions: Crate').attributes, /data-entity-menu-id="crate"/);
    assert.doesNotMatch(plate, /entity-run-status|data-entity-playback-id/);
  }
  const menu = render(entity, EntityContextMenu);
  assert.doesNotMatch(menu, /Start entity|Stop entity|entity-run-status/);
  assert.doesNotMatch(button(menu, 'Open programming interface').attributes, /disabled=/);
  assert.doesNotMatch(button(menu, 'Disassemble entity').attributes, /disabled=/);
  const assembled = render({ ...entity, assemblyHighlightUntil: performance.now() + 1500 }, EntityNameplates);
  assert.match(assembled, /is-assembled[^]*Crate/);
  assert.doesNotMatch(assembled, /<button/);
});

test('remote execution stays visible without local source while a physics lease stays quiet', () => {
  const entity = { id: 'remote', rootComponentName: 'Crate', hasRunnableScripts: () => false,
    serverManaged: true, serverCanEdit: false, serverCanControl: false, serverExecutorName: 'Bob',
    serverExecutionLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString() };
  const physics = { ...entity, serverExecutionLeaseKind: 'physics', serverDesiredRunState: 'stopped' };
  assert.doesNotMatch(render(physics, EntityNameplates), /Crate|Bob/);
  const code = { ...entity, serverExecutionLeaseKind: 'code', serverDesiredRunState: 'running' };
  const plate = render(code, EntityNameplates);
  assert.match(plate, /In use by Bob/);
  assert.match(plate, /data-entity-playback-id="remote"[^>]*disabled/);
  assert.doesNotMatch(plate, /Add code/);
});

test('a compile failure replaces the nameplate playback control with the failing component', () => {
  const entity = { id: 'car', rootComponentName: 'Car', hasRunnableScripts: () => true,
    nodeScriptErrors: new Map([['wheel', 'Syntax error']]), getScriptCompileFailure: () => ({ id: 'wheel' }) };
  const plate = render(entity, EntityNameplates);
  assert.match(button(plate, 'Compile error · wheel').attributes, /data-entity-code-id="car"/);
  assert.doesNotMatch(plate, /data-entity-playback-id/);
});

test('a captured child is identified in the menu and Delete opens a component-or-entity choice', () => {
  const markup = render({ id: 'car', rootComponentId: 'root', scriptStatus: 'stopped',
    getEntityNode: (id: string) => id === 'wheel' ? { id, parentId: 'root' } : null,
    getComponentName: (id: string) => id === 'wheel' ? 'Front wheel' : 'Car',
  }, EntityContextMenu, 'wheel');
  assert.match(markup, /Selected component: Front wheel/);
  assert.doesNotMatch(button(markup, 'Delete component or entity…').attributes, /disabled=/);
  assert.doesNotMatch(markup, /aria-label="Delete entity…"/);
});

test('every entity action retains a shortened visible caption alongside its icon and descriptive hover title', () => {
  const markup = render({ id: 'one', rootComponentName: 'Walker', scriptStatus: 'stopped' }, EntityContextMenu);
  for (const [label, caption] of [['Start entity', 'Start'], ['Stop entity', 'Stop'], ['Duplicate entity', 'Duplicate'], ['Copy entity to backpack', 'Copy to backpack'], ['Cut entity to backpack', 'Cut to backpack'],
    ['Reset entity rotation', 'Reset rotation'], ['Disassemble entity', 'Disassemble'], ['Host on server', 'Host…'],
    ['Open programming interface', 'Program'], ['Select all root blocks', 'Select all'], ['Copy entity ID', 'Copy ID'], ['Delete entity…', 'Delete…']]) {
    const action = button(markup, label);
    assert.match(action.attributes, /title="[^"]+"/);
    assert.match(action.content, /^<svg\b/);
    assert.match(action.content, /aria-hidden="true"/);
    assert.equal(action.content.replace(/<[^>]*>/g, ''), caption, 'actions must not become icon-only');
  }
  assert.equal(button(markup, 'Close entity menu').content.replace(/<[^>]*>/g, ''), '');
  assert.match(markup, /class="entity-run-caption">Stopped</, 'menu keeps the full written status');
  assert.doesNotMatch(button(markup, 'Start entity').attributes, /disabled=/);
  assert.match(button(markup, 'Stop entity').attributes, /disabled=/);
  assert.doesNotMatch(button(markup, 'Host on server').attributes, /128|maximum/);
});

test('iconifying actions preserves remote occupancy and server-hosting availability restrictions', () => {
  const markup = render({ id: 'hosted', rootComponentName: 'Beacon', serverManaged: true,
    serverExecutionMode: 'hosted', serverHostingEnabled: true, serverDesiredRunState: 'running',
    serverCanControl: false, serverCanEdit: false }, EntityContextMenu);
  for (const label of ['Start entity', 'Stop entity', 'Reset entity rotation', 'Disassemble entity', 'Open programming interface', 'Select all root blocks', 'Delete entity…', 'Duplicate entity', 'Copy entity to backpack', 'Cut entity to backpack']) {
    assert.match(button(markup, label).attributes, /disabled=/);
  }
  for (const label of ['Copy entity ID']) {
    assert.doesNotMatch(button(markup, label).attributes, /disabled=/);
  }
  assert.match(markup, /class="entity-run-status hosted"/);
  assert.match(markup, /aria-label="Server hosting · running"/);
  assert.match(button(markup, 'Stop hosting').attributes, /disabled=/);
});

test('entity menu shows the current body type, accessible help and edit restrictions', () => {
  for (const bodyType of ['kinematic', 'dynamic']) {
    const markup = render({ id: 'one', bodyType, scriptStatus: 'stopped' }, EntityContextMenu);
    for (const option of ['kinematic', 'dynamic']) {
      const action = button(markup, `Set entity type to ${option}`);
      assert.match(action.attributes, /role="menuitemradio"/);
      assert.ok(action.attributes.includes(`aria-checked="${option === bodyType}"`));
      assert.doesNotMatch(action.attributes, /disabled=/);
    }
    assert.match(button(markup, 'About entity body types').attributes, /aria-describedby="entity-body-type-tooltip"/);
    assert.match(markup, /id="entity-body-type-tooltip"[^>]*role="tooltip"/);
    assert.match(markup, /<b>kinematic<\/b>: Moved by scripts/);
    assert.match(markup, /<b>dynamic<\/b>: Simulated by physics/);
  }
  for (const properties of [
    { serverManaged: true, serverCanEdit: false, serverCanControl: true },
    { serverManaged: true, serverCanEdit: true, serverCanControl: false, serverDesiredRunState: 'running' },
    { serverManaged: true, serverCanEdit: true, serverCanControl: true, serverExecutionMode: 'hosted' }
  ]) {
    const markup = render({ id: 'one', bodyType: 'dynamic', scriptStatus: 'stopped', ...properties }, EntityContextMenu);
    for (const option of ['kinematic', 'dynamic']) assert.match(button(markup, `Set entity type to ${option}`).attributes, /disabled=/);
    assert.doesNotMatch(button(markup, 'About entity body types').attributes, /disabled=/);
  }
});

test('hosting initiator gets an English early Stop control with an icon, independently of author permissions', () => {
  const markup = render({ id: 'hosted', publicId: 'hosted', rootComponentName: 'Beacon', serverManaged: true,
    serverExecutionMode: 'hosted', serverHostingEnabled: true, serverDesiredRunState: 'running',
    serverCanControl: false, serverCanEdit: false, serverCanManageHosting: true, serverHostingCoreId: 127 }, EntityContextMenu);
  assert.doesNotMatch(button(markup, 'Stop hosting').attributes, /disabled=/);
  assert.match(button(markup, 'Stop hosting').content, /^<svg/);
  assert.equal(button(markup, 'Stop hosting').content.replace(/<[^>]*>/g, ''), 'Stop hosting');
  assert.match(markup, /Dedicated core 128/);
});

test('nameplates show square breathing light for running and static red for stopped, executor below the entity name, and distinct server-hosted icons/caption', () => {
  const stopped = render({ id: 'one', rootComponentName: 'Walker', scriptStatus: 'stopped' }, EntityNameplates);
  assert.match(stopped, /class="entity-playback-icon stop[^"]*"[^>]*data-entity-nameplate-control="playback"[^>]*><span class="entity-status-dot stopped"/);
  assert.doesNotMatch(stopped, />Stopped</);
  assert.doesNotMatch(stopped, /class="entity-nameplate-executor"/);
  const running = render({ id: 'one', rootComponentName: 'Walker', scriptStatus: 'running' }, EntityNameplates);
  assert.match(running, /Running · Alice &lt;Engineer&gt;/);
  assert.match(running, /class="entity-playback-icon play[^"]*"[^>]*data-entity-nameplate-control="playback"[^>]*><span class="entity-status-dot running"/);
  assert.match(running, /class="entity-nameplate-labels"><span class="entity-nameplate-name" title="Walker">Walker<\/span><span class="entity-nameplate-executor" title="Executor: Alice &lt;Engineer&gt;">Alice &lt;Engineer&gt;<\/span><\/div>/);
  assert.doesNotMatch(running, /class="entity-run-caption"/, 'executor is not duplicated beside the status icon');
  assert.match(button(running, 'Entity actions: Walker').attributes, /data-entity-menu-id="one"/);
  assert.match(running, /class="entity-playback-icon play[\s\S]*?class="entity-nameplate-labels"/, 'breathing light is to the left of the entity name');
  assert.match(stopped, /class="entity-playback-icon stop[\s\S]*?class="entity-nameplate-labels"/, 'stopped light is to the left of the entity name');
  const hosted = render({ id: 'two', rootComponentName: 'Beacon', serverManaged: true,
    serverExecutionMode: 'hosted', serverHostingEnabled: true, serverDesiredRunState: 'running' }, EntityNameplates);
  const badge = hosted.match(/class="entity-run-status hosted[^"]*"([\s\S]*?)<\/span><div/);
  assert.ok(badge);
  assert.equal((badge[1].match(/<svg\b/g) || []).length, 1, 'server icon distinguishes hosting alongside breathing light');
  assert.match(badge[1], /class="entity-run-caption">Server hosting</);
  assert.doesNotMatch(badge[1], /Alice/);
  assert.doesNotMatch(hosted, /class="entity-nameplate-executor"/);
});

test('clicking entity status indicator toggles running state between play and stop', async () => {
  let performedAction = '';
  const fakeController = {
    performEntityMenuAction: async (_contraption: any, action: string) => {
      performedAction = action;
      return true;
    }
  };
  const original = spaceUiStore.getSnapshot();
  try {
    (spaceUiStore as any).patch({ controller: fakeController });
    const stoppedEntity = { id: 'test-1', scriptStatus: 'stopped' };
    const success1 = await spaceUiStore.toggleEntityRun(stoppedEntity);
    assert.equal(success1, true);
    assert.equal(performedAction, 'start');

    const runningEntity = { id: 'test-1', scriptStatus: 'running' };
    const success2 = await spaceUiStore.toggleEntityRun(runningEntity);
    assert.equal(success2, true);
    assert.equal(performedAction, 'stop');
  } finally {
    (spaceUiStore as any).patch(original);
  }
});

test('entity menu offers Cut only for stopped editable entities', () => {
  const stopped = { id: 'wheel', scriptStatus: 'stopped' };
  assert.doesNotMatch(button(render(stopped, EntityContextMenu), 'Cut entity to backpack').attributes, /disabled=/);
  for (const entity of [
    { ...stopped, scriptStatus: 'running' },
    { ...stopped, serverManaged: true, serverCanEdit: false, serverCanControl: true },
    { ...stopped, serverManaged: true, serverCanEdit: true, serverCanControl: false },
    { ...stopped, serverExecutionMode: 'hosted' },
  ]) assert.match(button(render(entity, EntityContextMenu), 'Cut entity to backpack').attributes, /disabled=/);
  const nameplate = render(stopped, EntityNameplates);
  assert.doesNotMatch(nameplate, /Merge|Detach|Locked · XYZ/);
});

test('the smaller second nameplate line uses the actual remote executor, while menu status remains unchanged', () => {
  const entity = { id: 'remote', rootComponentName: 'Rover', serverManaged: true,
    serverDesiredRunState: 'running', serverOwnerName: 'Owner', serverExecutorName: 'Bob',
    serverExecutionLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString() };
  const nameplate = render(entity, EntityNameplates);
  assert.match(nameplate, /class="entity-nameplate-executor" title="Executor: Bob">Bob</);
  assert.doesNotMatch(nameplate, /class="entity-nameplate-executor"[^>]*>Owner</);
  const menu = render(entity, EntityContextMenu);
  assert.match(menu, /class="entity-run-caption">Running · Bob</);
  assert.doesNotMatch(menu, /class="entity-nameplate-labels"/);
});

test('nameplate ellipsis and playback use the same height and stay vertically centered beside two-line labels', () => {
  const css = readClientStyleCss();
  const row = css.match(/\.entity-nameplate \{([^}]+)\}/)![1];
  const playback = css.match(/\.entity-playback-icon \{([^}]+)\}/)![1];
  const trigger = css.match(/\.entity-menu-trigger \{([^}]+)\}/)![1];
  assert.match(row, /--entity-nameplate-control-height: 22px;/);
  assert.match(row, /align-items: center;/);
  assert.match(playback, /height: var\(--entity-nameplate-control-height, 22px\);/);
  assert.match(trigger, /height: var\(--entity-nameplate-control-height\);/);
  assert.match(trigger, /padding: 0;/, 'native button padding must not shrink or offset the ellipsis');
  assert.match(trigger, /align-items: center;/);
});

test('playback and ellipsis highlight both cursor hover and crosshair aim without stale pointer-lock hover', () => {
  const css = readClientStyleCss();
  for (const control of ['entity-playback-icon', 'entity-menu-trigger']) {
    assert.ok(css.includes(`.entity-nameplates:not(.is-pointer-locked) .${control}:hover,`));
    assert.ok(css.includes(`.entity-nameplates .${control}.is-aimed {`));
    const rule = css.match(new RegExp(`\\.${control}\\.is-aimed \\{([^}]+)\\}`))![1];
    assert.match(rule, /background:/);
    assert.match(rule, /box-shadow:/);
  }
});
