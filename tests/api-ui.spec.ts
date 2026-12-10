import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { acquireEnvLock, releaseEnvLock, setApiEnabledAndWait } from './env-lock';

test.describe('API UI Enablement in Settings', () => {
  let originalConfigContent: string;
  let configPath: string;
  let lockAcquired = false;

  test.beforeAll(async () => {
    await acquireEnvLock();
    lockAcquired = true;

    const envPath = path.join(process.cwd(), '.env');
    configPath = fs.existsSync(envPath) ? envPath : '';
    if (!configPath) {
      throw new Error('No .env file found');
    }
    originalConfigContent = fs.readFileSync(configPath, 'utf8');
  });

  test.afterAll(() => {
    try {
      if (configPath && originalConfigContent) {
        fs.writeFileSync(configPath, originalConfigContent, 'utf8');
      }
    } finally {
      if (lockAcquired) {
        releaseEnvLock();
        lockAcquired = false;
      }
    }
  });

  test('should hide or show PAT key management in settings page based on configuration', async ({ page }) => {
    // 1. Register a user
    const username = `apiui_${Date.now()}`;
    const password = 'password123';
    await page.goto('/register');
    await page.getByLabel('Username').fill(username);
    await page.getByLabel('Password').fill(password);
    await page.getByRole('button', { name: 'Create an account' }).click();
    await expect(page).toHaveURL('/');

    // 2. Set API to disabled and wait for Next.js to reload .env
    await setApiEnabledAndWait(configPath, originalConfigContent, false);

    // Go to settings and check that Personal Access Tokens card is not visible
    await expect(async () => {
      await page.goto('/settings');
      await expect(page.locator('text=Personal Access Tokens')).not.toBeVisible();
    }).toPass({ timeout: 15_000 });

    // 3. Set API to enabled and wait for Next.js to reload .env
    await setApiEnabledAndWait(configPath, originalConfigContent, true);

    // Reload settings page and check that Personal Access Tokens card is visible
    await expect(async () => {
      await page.goto('/settings');
      await expect(page.locator('text=Personal Access Tokens').first()).toBeVisible();
    }).toPass({ timeout: 15_000 });
  });
});
