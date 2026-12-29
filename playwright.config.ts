// Playwright runs the browser tests against the built server (milestone M7).
// `npm run test:e2e` builds first. Each project starts its own server on its
// own port and fixture folder under the system temp folder.
//   1. "core" covers Home, the queue, the project page, the task page, and
//      Settings.
//   2. "sessions" covers the prompt, chat, and usage panels and takes the
//      screenshots. Its server state stays apart from the core tests.
// Both servers run the real session manager with the scripted fake agent in
// test/e2e/fake-sdk.mjs (see server.mjs).
import { defineConfig, devices } from '@playwright/test';

const CORE = 4398;
const SESSIONS = 4399;

export default defineConfig({
  testDir: 'test/e2e',
  testMatch: '*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  reporter: [['list']],
  outputDir: '/tmp/acc-e2e-results',
  use: {
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'core',
      testIgnore: ['sessions.spec.ts', 'home.spec.ts', 'screenshots.spec.ts'],
      use: { baseURL: `http://127.0.0.1:${CORE}` },
    },
    {
      name: 'sessions',
      testMatch: ['sessions.spec.ts', 'home.spec.ts', 'screenshots.spec.ts'],
      use: { baseURL: `http://127.0.0.1:${SESSIONS}` },
    },
  ],
  webServer: [
    {
      command: 'node test/e2e/server.mjs',
      url: `http://127.0.0.1:${CORE}/api/health`,
      env: { ACC_E2E_PORT: String(CORE) },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: 'node test/e2e/server.mjs',
      url: `http://127.0.0.1:${SESSIONS}/api/health`,
      env: { ACC_E2E_PORT: String(SESSIONS) },
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
