import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  outputDir: './test-results',
  workers: 2,
  fullyParallel: true,
  use: {
    baseURL: 'http://127.0.0.1:6007',
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'npm run preview:smoke',
    cwd: new URL('.', import.meta.url).pathname,
    url: 'http://127.0.0.1:6007/index.json',
    reuseExistingServer: false,
  },
});
