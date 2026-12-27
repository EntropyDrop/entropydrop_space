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
    game.playerPhysics.isFlying = true;
    game.companion = new mod.SpaceCompanion(game.sceneRenderer.scene, game.world, location.origin,
      'test-owner', (name, failed) => document.body.dataset.companion = failed ? 'failed' : name ?? 'none');
  });
  const pets = () => page.evaluate(() => (window as TestWindow).game.sceneRenderer.scene.children
    .filter(child => child.name === 'VoxelPet' && child.visible).map(child => child.position.toArray()));
  const onLeftShoulder = () => page.evaluate(() => {
    const { sceneRenderer: renderer } = (window as TestWindow).game;
    const root = renderer.scene.children.find(child => child.name === 'VoxelPet' && child.visible);
    if (!root || !renderer.playerAvatarCharacter) return false;
    const local = renderer.playerAvatar.worldToLocal(root.position.clone());
    return local.x < -.35 && local.x > -.6 && local.y > 1 && local.y < 1.35 && Math.abs(local.z) < .25;
  });
  await expect(page.locator('body')).toHaveAttribute('data-companion', 'Maple');
  await expect.poll(onLeftShoulder).toBe(true);
  const scale = () => page.evaluate(() => (window as TestWindow).game.sceneRenderer.scene.children
    .find(child => child.name === 'VoxelPet' && child.visible)?.scale.x ?? 0);
  const seatedScale = await scale();
  if (process.env.SPACE_PET_SCREENSHOTS) {
    await page.screenshot({ style, path: process.env.SPACE_PET_SCREENSHOTS + '/shoulder-dog.png' });
  }
  await page.evaluate(() => { (window as TestWindow).game.controller.setPerspective('first_person', false); });
  await expect.poll(async () => (await pets()).length).toBe(0);
  await page.evaluate(() => {
    const game = (window as TestWindow).game;
    game.controller.setPerspective('third_person_front', false);
    game.playerPhysics.isFlying = false;
  });
  await page.waitForFunction(() => (window as TestWindow).game.controller.physics.isOnGround);
  // The landing spot can be a full block above the owner's feet. Wait for
  // the scale to settle before measuring the effect of turning in place.
  let previousScale = seatedScale;
  await expect.poll(async () => {
    const current = await scale();
    const landed = current > seatedScale * 1.9 && current === previousScale;
    previousScale = current;
    return landed;
  }).toBe(true);
  await expect.poll(async () => (await pets()).length).toBe(1);
  const start = (await pets())[0];
  await page.evaluate(async () => {
    const { controller } = (window as TestWindow).game;
    controller.yaw += Math.PI;
    for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
  });
  const turned = (await pets())[0];
  expect(turned[0]).toBeCloseTo(start[0], 5);
  expect(turned[2]).toBeCloseTo(start[2], 5);
  await page.evaluate(() => {
    const { controller, playerPhysics } = (window as TestWindow).game;
    controller.yaw -= Math.PI;
    playerPhysics.position.x += 5;
  });
  await expect.poll(async () => (await pets())[0]?.[0]).toBeGreaterThan(start[0] + 1);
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
  await page.evaluate(() => {
    const { playerPhysics, controller } = (window as TestWindow).game;
    playerPhysics.position.y += 5;
    playerPhysics.isFlying = true;
    controller.yaw += Math.PI / 2;
  });
  await expect.poll(onLeftShoulder).toBe(true);
  if (process.env.SPACE_PET_SCREENSHOTS) {
    await page.waitForTimeout(500);
    await page.screenshot({ style, path: process.env.SPACE_PET_SCREENSHOTS + '/shoulder-cat.png' });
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
