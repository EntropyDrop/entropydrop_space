import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { Contraption } from '@entropydrop/space-engine/contraption/Contraption.ts';
import { executeBasicAction } from '@entropydrop/space-engine/actions/BasicActions.ts';
import { PlayerController, SpecialTool } from '../src/engine/controls/PlayerController.ts';
import { SpaceUiStore } from '../src/ui/react/store/SpaceUiStore.ts';

const originalAnimationFrame = globalThis.requestAnimationFrame;
test.before(() => { globalThis.requestAnimationFrame = () => 0; });
test.after(() => { globalThis.requestAnimationFrame = originalAnimationFrame; });

function fixture() {
  const entity = new Contraption(1, [0, 1].map(localX => ({ localX, localY: 0, localZ: 0, block: 1 })),
    new THREE.Vector3(), new THREE.Scene(), { rootComponentId: 'root' });
  assert.ok(entity.createChildEntity('root', [entity.blocks[1]], 'arm'));
  entity.stopAllNodeScripts();
  const store = new SpaceUiStore();
  const compiled: string[] = [];
  const compile = entity.scriptRuntimeClient.setScript.bind(entity.scriptRuntimeClient);
  entity.scriptRuntimeClient.setScript = (id, code) => { if (code.trim()) compiled.push(code); return compile(id, code); };
  let saves = 0;
  (store as any).patch({ hasStarted: true, contraptions: { contraptions: [entity], saveEntitiesToStorage() { saves++; },
    performBasicAction: (command: any) => executeBasicAction({ contraption: entity }, command) } });
  store.showToast = () => {};
  return { entity, store, compiled, saves: () => saves };
}

test('only authored code anywhere in the hierarchy keeps an idle HUD after assembly', async t => {
  const { entity, store } = fixture();
  t.after(() => entity.dispose());
  const labels = () => store.getSnapshot().entityLabels;
  assert.equal(labels().length, 0);
  const controller = Object.assign(Object.create(PlayerController.prototype), {
    contraptions: store.getSnapshot().contraptions, ui: store,
  });
  controller.showAssemblyToast(entity);
  store.refresh();
  assert.equal(labels()[0].brief, true);
  assert.ok(entity.highlightBox.material.opacity > 0);
  entity.assemblyHighlightUntil = performance.now() - 1;
  entity.update(.01);
  store.refresh();
  assert.equal(entity.highlightBox.material.opacity, 0);
  assert.equal(labels().length, 0);
  assert.equal(await store.toggleEntityRun(entity), false);

  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  } });
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  store.setHideCodelessEntityHud(false);
  assert.equal(labels()[0].hasCode, false);
  assert.equal(new SpaceUiStore().getSnapshot().hideCodelessEntityHud, false);
  store.setHideCodelessEntityHud(true);
  assert.equal(labels().length, 0);
  assert.equal(new SpaceUiStore().getSnapshot().hideCodelessEntityHud, true);

  store.openCodeEditor(entity, 'arm');
  store.setScriptDraft('ctx.log("child");');
  assert.equal(labels()[0].hasCode, true);
  assert.equal(entity.getNodeScript('root'), '');
  assert.equal(entity.getNodeScript('arm'), 'ctx.log("child");');
  store.setScriptDraft('   ');
  assert.equal(labels().length, 0);
});

test('pointer-locked Code opens the selected child and compile errors take priority over aim', async t => {
  const { entity, store } = fixture();
  t.after(() => entity.dispose());
  const originalWindow = globalThis.window, originalDocument = globalThis.document;
  t.after(() => { globalThis.window = originalWindow; globalThis.document = originalDocument; });
  globalThis.window = { innerWidth: 800, innerHeight: 500 } as any;
  globalThis.document = { elementFromPoint(x: number, y: number) {
    assert.deepEqual([x, y], [400, 250]);
    return { closest: () => ({ dataset: { entityCodeId: String(entity.publicId || entity.id) } }) };
  } } as any;
  const controller = { activeTool: SpecialTool.WRENCH, isLocked: true,
    wrenchPivotTarget: { contraption: entity, nodeId: 'arm' },
    contraptions: store.getSnapshot().contraptions, ui: store,
    openCodeEditorForTarget: PlayerController.prototype.openCodeEditorForTarget };
  (store as any).patch({ controller });
  const clickCode = () => store.tryActivateEntityNameplateAtPointer({ clientX: 7, clientY: 9 });
  assert.equal(clickCode(), true);
  assert.equal(store.getSnapshot().selectedComponentNodeId, 'arm');
  store.setScriptDraft('const invalid = ;');
  await store.setGlobalPlayback('play');
  store.closeAllModals();
  controller.wrenchPivotTarget.nodeId = 'root';
  assert.equal(store.getSnapshot().entityLabels[0].status.errorNodeId, 'arm');
  assert.equal(clickCode(), true);
  assert.equal(store.getSnapshot().selectedComponentNodeId, 'arm');
  assert.equal(store.getSnapshot().scriptDraft, 'const invalid = ;');
});

test('empty component scripts stay empty through editor navigation, structure refresh and Start', async () => {
  const { entity, store, compiled } = fixture();
  try {
    store.openCodeEditor(entity);
    assert.equal(store.getSnapshot().scriptDraft, '');
    store.selectComponentTreeNode('arm');
    assert.equal(store.getSnapshot().scriptDraft, '');
    store.notifyContraptionStructureChanged(entity);
    assert.equal(store.getSnapshot().scriptDraft, '');
    store.closeAllModals();
    store.openCodeEditor(entity);
    assert.equal(store.getSnapshot().scriptDraft, '');
    const messages: string[] = [];
    store.showToast = message => { messages.push(String(message)); };
    await store.setGlobalPlayback('play');
    assert.ok(messages.some(message => message.includes('no runnable code')));
    assert.equal(entity.scriptStatus, 'stopped');
    assert.equal(entity.canEditInternalSelection(), true);
    assert.equal(entity.isPhysicsSimulationEnabled(), true);
    assert.deepEqual(compiled, [], 'placeholder instructions never become compiled source');
    assert.equal(entity.getNodeScript('root'), '');
    assert.equal(entity.getNodeScript('arm'), '');
    assert.ok(entity.serializeSubtree()!.scripts.every(script => script.code === ''),
      'portable entities contain no placeholder instructions');
  } finally { entity.dispose(); }
});

test('existing player code and comments remain intact when opening and switching editor tabs', () => {
  const { entity, store } = fixture();
  const rootCode = '// My chassis\nctx.log("drive");';
  const armCode = '// My wheel\nself.setLocalSpin([0, 1, 0], -30);';
  try {
    entity.setNodeScriptDraft('root', rootCode);
    entity.setNodeScriptDraft('arm', armCode);
    store.openCodeEditor(entity);
    assert.equal(store.getSnapshot().scriptDraft, rootCode);
    store.selectComponentTreeNode('arm');
    assert.equal(store.getSnapshot().scriptDraft, armCode);
    store.notifyContraptionStructureChanged(entity);
    assert.equal(store.getSnapshot().scriptDraft, armCode);
    store.closeAllModals();
    assert.equal(entity.getNodeScript('root'), rootCode);
    assert.equal(entity.getNodeScript('arm'), armCode);
  } finally { entity.dispose(); }
});

test('legacy generated help becomes empty without stripping help that players extended', () => {
  const { entity, store } = fixture();
  const rootHelp = `// [root component controller]
// Unified API: self (every component has the same surface)
// Rigid body: self.applyForce([fx, fy, fz]), self.applyTorque([...])
// Drive children: self.child('child_name')
// Held key: ctx.input.down('KeyW')
// Edge: ctx.input.pressed('Space'), ctx.input.released('KeyW')

`;
  const childHelp = `// [arm child component controller]
// Unified API: self (every component has the same surface)
// Kinematics: self.setLocalPosition([x, y, z]), self.setLocalSpin(axis, rpm)
// Thrust: self.applyThrust([fx, fy, fz]) — direction decoupled from spin
// self.setLocalPosition([0, Math.sin(ctx.time * 2) * 0.5, 0]);
`;
  try {
    entity.setNodeScriptDraft('root', rootHelp);
    entity.setNodeScriptDraft('arm', childHelp);
    store.openCodeEditor(entity);
    assert.equal(store.getSnapshot().scriptDraft, '');
    store.selectComponentTreeNode('arm');
    assert.equal(store.getSnapshot().scriptDraft, '');
    store.notifyContraptionStructureChanged(entity);
    assert.equal(store.getSnapshot().scriptDraft, '');
    store.closeAllModals();
    assert.equal(entity.getNodeScript('root'), '');
    assert.equal(entity.getNodeScript('arm'), '');
    const extended = childHelp + 'self.setLocalSpin([0, 1, 0], 30);';
    entity.setNodeScriptDraft('arm', extended);
    store.openCodeEditor(entity);
    store.selectComponentTreeNode('arm');
    assert.equal(store.getSnapshot().scriptDraft, extended);
    store.closeAllModals();
    assert.equal(entity.getNodeScript('arm'), extended);
  } finally { entity.dispose(); }
});

test('editing, switching components and closing only save; Start compiles the newest drafts', async () => {
  const { entity, store, compiled, saves } = fixture();
  try {
    store.openCodeEditor(entity);
    store.setScriptDraft('unfinished syntax !!!');
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.deepEqual(compiled, [], 'there is no debounced background compilation');
    assert.equal(entity.nodeScriptErrors.size, 0, 'unfinished text is not compiled');
    store.setScriptDraft('ctx.log("latest root");');
    store.selectComponentTreeNode('arm');
    store.setScriptDraft('ctx.log("latest arm");');
    store.closeAllModals();
    assert.deepEqual(compiled, [], 'switching nodes and closing the editor must not compile');
    assert.ok(saves() > 0);
    assert.equal(entity.scriptStatus, 'stopped');
    assert.equal(entity.isPhysicsSimulationEnabled(), true);
    store.openCodeEditor(entity);
    await store.setGlobalPlayback('play');
    assert.deepEqual(compiled.sort(), ['ctx.log("latest arm");', 'ctx.log("latest root");']);
    entity.update(0.05, null, {});
    assert.deepEqual(entity.output.entries.filter(entry => entry.kind === 'console').map(entry => [entry.nodeId, entry.text]),
      [['root', 'latest root'], ['arm', 'latest arm']]);
    await store.setGlobalPlayback('stop');
    await store.setGlobalPlayback('play');
    assert.equal(compiled.length, 2, 'unchanged code reuses compiled programs');
  } finally { entity.dispose(); }
});

test('AI Apply saves without compiling, and errors appear only when Start is requested', async () => {
  const { entity, store, compiled } = fixture();
  try {
    store.openCodeEditor(entity);
    await store.applyAgentCode('const broken: MissingType = 1;', 'arm');
    assert.equal(entity.getNodeScript('arm'), 'const broken: MissingType = 1;');
    assert.deepEqual(compiled, []);
    assert.equal(entity.nodeScriptErrors.size, 0);
    await store.setGlobalPlayback('play');
    assert.ok(entity.nodeScriptErrors.has('arm'));
    assert.ok(entity.output.entries.some(entry => entry.kind === 'error' && entry.text.includes('Compile error')));
  } finally { entity.dispose(); }
});

test('renaming a component preserves its pending draft and clearing it never revives old code', async () => {
  const { entity, compiled } = fixture();
  try {
    entity.setNodeScriptDraft('arm', 'ctx.log("renamed");');
    entity.renameChildEntity('arm', 'tip');
    assert.deepEqual(compiled, []);
    entity.enableAllNodeScripts();
    await entity.scriptRuntimeClient.ready();
    entity.update(0.05, null, {});
    assert.ok(entity.output.entries.some(entry => entry.nodeId === 'tip' && entry.text === 'renamed'));
    entity.stopAllNodeScripts();
    entity.setNodeScriptDraft('tip', '');
    entity.enableAllNodeScripts();
    entity.update(0.05, null, {});
    assert.equal(entity.compiledNodeScripts.has('tip'), false);
    assert.equal(compiled.length, 1);
  } finally { entity.dispose(); }
});


for (const [badId, source] of [['root', 'const x = ;'], ['arm', 'const x: MissingType = 1;']]) {
  test(`one invalid ${badId} script blocks the entire tree until fixed`, async t => {
    const { entity, store } = fixture();
    t.after(() => entity.dispose());
    const goodId = badId === 'arm' ? 'root' : 'arm';
    entity.setNodeScriptDraft(goodId, 'ctx.log("sibling ran");');
    entity.setNodeScriptDraft(badId, source);
    store.openCodeEditor(entity);
    for (let attempt = 0; attempt < 2; attempt++) {
      await store.setGlobalPlayback('play');
      entity.update(.05, null, {});
      assert.equal(entity.getScriptCompileFailure()?.id, badId);
      assert.equal(entity.scriptStatus, 'stopped');
      assert.equal(entity.tickCount, 0);
      assert.ok(!entity.output.entries.some(entry => entry.text === 'sibling ran'));
    }
    store.selectComponentTreeNode(badId);
    store.setScriptDraft('ctx.log("fixed");');
    await store.setGlobalPlayback('play');
    entity.update(.05, null, {});
    assert.equal(entity.getScriptCompileFailure(), null);
    assert.equal(entity.scriptStatus, 'running');
    assert.ok(entity.output.entries.some(entry => entry.text === 'sibling ran'));
    assert.ok(entity.output.entries.some(entry => entry.text === 'fixed'));
  });
}
