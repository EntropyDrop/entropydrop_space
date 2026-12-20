import { expect, test } from '@playwright/test';
import type { SceneRenderer } from '../src/engine/render/SceneRenderer.ts';

test('Ultra RT traces hidden voxel edits across both seams and lights the receiving surface', async ({ page }) => {
  await page.route('**/ray-probe.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto('ray-probe.html');
  const result = await page.evaluate(async () => {
    const url = new URL('./e2e/voxel-ray-scene.ts', location.href);
    const probe: typeof import('./voxel-ray-scene.ts') = await import(url.href);
    return probe.renderRayProbe();
  });
  for (const { empty, red, both, second, green, glass, removed } of result.reflections) {
    expect(red[0]).toBeGreaterThan(red[1] + 40);
    expect(both).toEqual(red);
    expect(second[1]).toBeGreaterThan(second[0] + 40);
    expect(green[1]).toBeGreaterThan(green[0] + 40);
    expect(glass).toEqual(empty);
    expect(removed).toEqual(empty);
  }
  expect(result.blocked[0]).toBeLessThan(result.unlit[0]);
  expect(result.disabled).toEqual(result.unlit);
  expect(result.bounce[0] - result.bounce[1]).toBeGreaterThan(result.unlit[0] - result.unlit[1]);
  expect(result.sunVisible).toBeGreaterThan(0);
  expect(result.maxDelta).toBeLessThanOrEqual(2);
});

test('graphics settings switch Ultra RT on and off without changing resolution or terrain', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('?dev_offline=1&world=nature');
  await expect(page.locator('#space-entry-gate')).toBeHidden({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(page.locator('#canvas-container > canvas')).toBeVisible();
  await page.keyboard.press('o');
  await page.locator('#settings-tab-graphics').click();
  const group = page.locator('#setting-lighting-quality-group');
  const read = () => page.evaluate(() => {
    const { sceneRenderer: scene, world } = (window as typeof window & {
      game: { sceneRenderer: SceneRenderer; world: { renderDistance: number } };
    }).game;
    return {
      quality: scene.getLightingQuality(), stored: localStorage.getItem('space_setting_lighting_quality'),
      rt: !!scene.cinematicEffects?.rayTracing, scale: scene.getResolutionScaleState().scale,
      radius: world.renderDistance, shadows: scene.getShadowsEnabled(),
    };
  });
  const before = await read();
  for (const label of ['Ultra', 'Ultra RT', 'Ultra', 'High']) {
    const option = group.getByRole('button', { name: label, exact: true });
    await option.click();
    await expect(option).toHaveAttribute('aria-pressed', 'true');
    const quality = label.toLowerCase().replace(' ', '-');
    await expect.poll(read).toEqual({ ...before, quality, stored: quality, rt: label === 'Ultra RT' });
    if (label === 'Ultra RT') {
      await expect(page.locator('#setting-lighting-description')).toContainText('ray-traced');
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(option).toBeVisible();
      expect(await group.evaluate(el => [el, ...el.children].every(node => node.scrollWidth <= node.clientWidth))).toBe(true);
    }
  }
  expect(errors).toEqual([]);
});
