import { defineConfig, devices } from '@playwright/test';

// Set BASE_PATH=/lemma/ to test the GitHub Pages layout (app in a sub-folder).
const base = process.env.BASE_PATH ?? '/';

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:4173${base}`,
    trace: 'off',
    serviceWorkers: 'block',
    ...devices['Desktop Chrome'],
  },
  webServer: {
    command: 'npx vite build && npx vite preview --port 4173 --strictPort',
    url: `http://localhost:4173${base}`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: { VITE_GOOGLE_CLIENT_ID: '123456789012-abcdefghijklmnop0123456789abcdef.apps.googleusercontent.com', BASE_PATH: base },
  },
});
