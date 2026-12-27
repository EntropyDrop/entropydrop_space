import { expect, test } from '@playwright/test';
import type { World } from '@entropydrop/space-engine/voxel/World.ts';
import type { SpaceCompanion } from '../src/bootstrap/SpaceCompanion.ts';
import type { PlayerController } from '../src/engine/controls/PlayerController.ts';
import type { SceneRenderer } from '../src/engine/render/SceneRenderer.ts';

type TestWindow = Window & typeof globalThis & { game: {
  sceneRenderer: SceneRenderer;
  world: World;
  controller: PlayerController;
  companion?: SpaceCompanion;
  playerPhysics: { position: { x: number; y: number; z: number }; isFlying: boolean };
} };

test('the selected companion follows the avatar, changes on focus and leaves no duplicate', async ({ page }) => {
  const errors: string[] = [];
  const style = '#dev-render-diagnostics, #canvas-container ~ * {display:none !important}';
  page.on('pageerror', error => errors.push(error.message));
  const dog = { id: 'd', revision: 1, is_public: true, name: 'Maple', species: 'dog', schema_version: 1, config: { preset: 'corgi' } };
  const cat = { ...dog, id: 'c', name: 'Plum', species: 'cat', config: { preset: 'calico' } };
  let pet: typeof dog | null = dog;
  let calls = 0;
  await page.route('**/api/pets/primary', route => {
    calls++;
    return route.fulfill({ json: { owner_id: 'test-owner', pet } });
  });
  await page.goto('?dev_offline=1&world=nature');
  await expect(page.locator('#space-entry-gate')).toBeHidden({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  expect(calls).toBe(0);
  // Inject the account boundary only into the loopback test world.
  await page.evaluate(async () => {
    const game = (window as TestWindow).game;
    const url = new URL('src/bootstrap/SpaceCompanion.ts', location.href);
    const mod: typeof import('../src/bootstrap/SpaceCompanion.ts') = await import(url.href);
    game.controller.setPerspective('third_person_front', false);
    game.controller.setFov(49);
    game.controller.pitch = .19;
    game.sceneRenderer.setShadowsEnabled(true);
    game.controller.yaw = .42;
    game.companion = new mod.SpaceCompanion(game.sceneRenderer.scene, game.world, location.origin,
      'test-owner', (name, failed) => document.body.dataset.companion = failed ? 'failed' : name ?? 'none');
  });
  const pets = () => page.evaluate(() => (window as TestWindow).game.sceneRenderer.scene.children
    .filter(child => child.name === 'VoxelPet' && child.visible).map(child => child.position.toArray()));
  await expect(page.locator('body')).toHaveAttribute('data-companion', 'Maple');
  await expect.poll(async () => (await pets()).length).toBe(1);
  const start = (await pets())[0];
  await page.evaluate(() => { (window as TestWindow).game.playerPhysics.position.x += 2; });
  await expect.poll(async () => (await pets())[0]?.[0]).toBeGreaterThan(start[0] + 1);
  await page.evaluate(() => { (window as TestWindow).game.playerPhysics.isFlying = false; });
  await page.waitForFunction(() => (window as TestWindow).game.controller.physics.isOnGround);
  await expect.poll(async () => (await pets()).length).toBe(1);
  if (process.env.SPACE_PET_SCREENSHOTS) {
    await page.waitForTimeout(950);
    await page.screenshot({ style, path: process.env.SPACE_PET_SCREENSHOTS + '/space-dog.png' });
  }
  pet = cat;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('body')).toHaveAttribute('data-companion', 'Plum');
  await expect.poll(async () => (await pets()).length).toBe(1);
  if (process.env.SPACE_PET_SCREENSHOTS) {
    await page.waitForTimeout(950);
    await page.screenshot({ style, path: process.env.SPACE_PET_SCREENSHOTS + '/space-cat.png' });
  }
  pet = { ...cat, is_public: false };
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('body')).toHaveAttribute('data-companion', 'none');
  expect(await pets()).toHaveLength(0);
  pet = dog;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('body')).toHaveAttribute('data-companion', 'Maple');
  await expect.poll(async () => (await pets()).length).toBe(1);
  pet = null;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('body')).toHaveAttribute('data-companion', 'none');
  expect(await pets()).toHaveLength(0);
  expect(errors).toEqual([]);
});
