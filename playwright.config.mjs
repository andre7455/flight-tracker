import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  outputDir: './.artifacts/test-results',
  testMatch: '**/*.spec.mjs',
  timeout: 20000,
  fullyParallel: true,
  use: { baseURL: 'http://127.0.0.1:3099', headless: true },
  webServer: {
    command: 'node backend/server.mjs',
    url: 'http://127.0.0.1:3099/api/health',
    env: { PORT: '3099', HOST: '127.0.0.1' },
    reuseExistingServer: false,
    timeout: 10000,
  },
});
