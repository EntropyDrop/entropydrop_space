import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

const [profile, statePath, entry] = process.argv.slice(2);
const { cookies } = JSON.parse(await readFile(statePath, 'utf8'));
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chrome',
  headless: false,
  viewport: null,
});
try {
  await context.addCookies(cookies);
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto(entry, { waitUntil: 'domcontentloaded' });
  await context.waitForEvent('close', { timeout: 0 });
} finally {
  await context.close();
}
