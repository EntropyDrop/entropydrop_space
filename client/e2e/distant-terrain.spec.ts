import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.route('**/terrain-probe.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto('terrain-probe.html');
});

test('offline and verified online snapshots prepare identical brick bounds in the codec worker', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const url = new URL('./e2e/distant-terrain-scene.ts', location.href);
    const probe: typeof import('./distant-terrain-scene.ts') = await import(url.href);
    return probe.decodeDistantProbe();
  });
  const bounds = [0, 64, 0, 16, 88, 16];
  expect(result).toEqual({
    cachedInputIntact: true, rawReturned: true, transferred: true, exactStream: true,
    rejected: true, mismatch: true, summaries: [bounds, bounds, bounds],
  });
});

test('packed distant terrain matches unmerged pixels through torus seams, turns and handoff', async ({ page }) => {
  const samples = await page.evaluate(async () => {
    const url = new URL('./e2e/distant-terrain-scene.ts', location.href);
    const probe: typeof import('./distant-terrain-scene.ts') = await import(url.href);
    return probe.renderDistantProbe();
  });
  for (const sample of samples) {
    expect(sample.colored).toBeGreaterThan(1_000);
    expect(sample.drawnFaces).toBeGreaterThan(0);
    expect(sample.drawnFaces).toBeLessThan(sample.residentFaces);
    expect(sample.maxDelta).toBe(0);
    expect(sample.changed).toBe(0);
  }
});
