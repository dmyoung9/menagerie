import { defineConfig } from '@playwright/test';

const port = Number(process.env.MENAGERIE_TEST_PORT ?? 8049);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error('MENAGERIE_TEST_PORT must be an integer from 1024 to 65535');
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests/browser',
  fullyParallel: true,
  workers: 3,
  timeout: 30000,
  use: {
    baseURL,
    viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure',
    serviceWorkers: 'block',
  },
  webServer: {
    command: `node tests/serve-fixtures.mjs ${port}`,
    url: baseURL,
    reuseExistingServer: false,
  },
});
