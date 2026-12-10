import fs from 'fs';
import os from 'os';
import path from 'path';
import { expect, request as playwrightRequest } from '@playwright/test';

const LOCK_PATH = path.join(os.tmpdir(), 'treelab-playwright-env.lock');
const STALE_LOCK_MS = 60_000;

/**
 * Acquires an inter-process file lock so Playwright workers do not mutate `.env` concurrently.
 */
export async function acquireEnvLock(timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(LOCK_PATH, 'wx');
      fs.writeFileSync(fd, `${process.pid}:${Date.now()}`, 'utf8');
      fs.closeSync(fd);
      return;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;

      // Break stale locks left behind by crashed test processes
      try {
        const stat = fs.statSync(LOCK_PATH);
        if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
          fs.unlinkSync(LOCK_PATH);
          continue;
        }
      } catch {
        // Lock was already removed by another worker
        continue;
      }

      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for env lock at ${LOCK_PATH}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/**
 * Releases the inter-process `.env` lock.
 */
export function releaseEnvLock(): void {
  try {
    fs.unlinkSync(LOCK_PATH);
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

/**
 * Updates `ENABLE_API` in `.env` (or JSON config) and polls `/api/v1` until the running
 * Next.js server reflects the updated flag.
 */
export async function setApiEnabledAndWait(
  configPath: string,
  originalContent: string,
  enabled: boolean,
): Promise<void> {
  if (configPath.endsWith('.env') || configPath.endsWith('.txt')) {
    const nextContent = enabled
      ? originalContent
      : originalContent.replace(/ENABLE_API=true/g, 'ENABLE_API=false');
    fs.writeFileSync(configPath, nextContent, 'utf8');
  } else {
    const configObj = JSON.parse(originalContent);
    configObj.ENABLE_API = enabled;
    fs.writeFileSync(configPath, JSON.stringify(configObj, null, 2), 'utf8');
  }

  const expectedStatus = enabled ? 200 : 404;
  const ctx = await playwrightRequest.newContext({
    baseURL: 'http://localhost:9002',
  });
  try {
    await expect(async () => {
      const res = await ctx.get('/api/v1');
      expect(res.status()).toBe(expectedStatus);
    }).toPass({ timeout: 15_000, intervals: [100, 200, 500] });
  } finally {
    await ctx.dispose();
  }
}
