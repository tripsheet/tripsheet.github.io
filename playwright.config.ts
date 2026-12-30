import { defineConfig } from '@playwright/test';

// The browser test of the main flow (issue #537), on the production build: run `npm run build` first.
const url = 'http://localhost:4173';

export default defineConfig({
  testDir: 'tests/browser',
  testMatch: '*.browser.ts', // vitest takes *.test.ts
  outputDir: 'node_modules/.cache/playwright',
  forbidOnly: true,
  timeout: 60_000,
  expect: { timeout: 20_000 },
  use: { baseURL: url, actionTimeout: 20_000 },
  webServer: {
    command: 'npm run preview -- --port 4173 --strictPort',
    url,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 }, // killed outright, Vite leaves a record that blocks the next start
  },
});
