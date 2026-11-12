import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/hosting',
  testMatch: 'hosting.spec.mjs',
  timeout: 180_000,
  expect: { timeout: 30_000 },
  workers: 1,
  use: {
    browserName: 'chromium',
    headless: true,
    viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure',
  },
});
