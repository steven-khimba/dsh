import { defineConfig, devices } from '@playwright/test';

const port = 4387;
const chromiumChannel = process.env["PLAYWRIGHT_CHROMIUM_CHANNEL"];

export default defineConfig({
  testDir: './tests/frontend-browser',
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  reporter: 'line',
  use: {
    baseURL: `http://localhost:${port}`,
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], ...(chromiumChannel ? { channel: chromiumChannel } : {}) } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
    { name: 'iphone', testMatch: /(?:email|people|staff|properties|calendar|live-voice)\.spec\.ts/u, use: { ...devices['iPhone 13'] } },
  ],
  webServer: {
    command: `node tests/frontend-browser/server.mjs ${port}`,
    url: `http://localhost:${port}/health`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
