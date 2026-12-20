import { expect, test } from '@playwright/test';
import type { SpaceStorage } from '../src/engine/storage/BrowserStorage.ts';

type StoragePage = typeof window & { store: SpaceStorage };

test('offline pages merge separate edits and reject conflicting entity transfers atomically', async ({ context, page }) => {
  await context.route('**/storage-probe.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  const second = await context.newPage();
  const keys = { terrain: 'space.world-edits.v3.test', entities: 'entropydrop_space_entities.test' };
  async function open(tab: typeof page) {
    await tab.goto('storage-probe.html');
    await tab.evaluate(async () => {
      const url = new URL('./src/engine/storage/BrowserStorage.ts', location.href);
      const api: typeof import('../src/engine/storage/BrowserStorage.ts') = await import(url.href);
      const store = await api.createSpacePersistentStorage({ namespace: 'offline' });
      if (!store?.commit || store.degraded) throw new Error('IndexedDB unavailable');
      (window as StoragePage).store = store;
    });
  }
  await Promise.all([open(page), open(second)]);
  for (const [i, tab] of [page, second].entries()) {
    await tab.evaluate(async ({ i, terrain }) => {
      const store = (window as StoragePage).store;
      const data = { version: 3, worldId: 'test', standard: [[i, 180, 1, 1, 123]], micro: [], pendingBatches: [] };
      await store.commit!(new Map([[terrain, JSON.stringify(data)]]));
    }, { i, ...keys });
  }
  await open(second);
  await page.evaluate(async ({ entities }) => {
    await (window as StoragePage).store.commit!(new Map([[entities, 'updated']]));
  }, keys);
  const error = await second.evaluate(async ({ terrain, entities }) => {
    try {
      await (window as StoragePage).store.commit!(new Map([[terrain, null], [entities, 'lost']]));
    } catch (failure) {
      return String(failure);
    }
    return '';
  }, keys);
  expect(error).toContain('Another tab');
  await open(second);
  const result = await second.evaluate(({ terrain, entities }) => {
    const { store } = window as StoragePage;
    return {
      entities: store.getItem(entities),
      cells: JSON.parse(store.getItem(terrain)!).standard.map((cell: number[]) => cell[0]).sort(),
    };
  }, keys);
  expect(result.entities).toBe('updated');
  expect(result.cells).toEqual([0, 1]);
});
