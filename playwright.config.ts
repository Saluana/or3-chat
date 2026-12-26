import { defineConfig, devices } from '@playwright/test';

const skipWebServer = process.env.PW_SKIP_WEB_SERVER === 'true';
const requestedPort = Number(process.env.PW_PORT || 3000);
const port = Number.isInteger(requestedPort) ? requestedPort : 3000;
const restartHttps = process.env.OR3_RESTART_E2E === 'true' && process.env.PW_HTTPS_PORT;
const restartSpki = restartHttps && /^[A-Za-z0-9+/]{43}=$/.test(process.env.PW_RESTART_TLS_SPKI ?? '') ? process.env.PW_RESTART_TLS_SPKI : undefined;
const baseURL = restartHttps ? `https://127.0.0.1:${restartHttps}` : `http://127.0.0.1:${port}`;
const isProductionJourneyHarness =
  process.env.OR3_PRODUCTION_JOURNEY_TEST_HARNESS === 'true';
const isDelegationLiveHarness = process.env.OR3_DELEGATION_LIVE_E2E === 'true';
const shopFreeOnly = process.env.OR3_WORKSPACE_CLOUD_E2E === 'true' && Boolean(process.env.OR3_MARKETPLACE_RELEASE_KEYS)
    && process.env.OR3_HOSTED_BILLING_ENABLED === 'false';

// CI, production journeys and timing budgets need one worker. Locally every
// extra worker is another Chromium instance on the same machine.
const serialRun = Boolean(process.env.CI) || isProductionJourneyHarness || process.env.OR3_E2E_PERFORMANCE === 'true';
const requestedWorkers = Number(process.env.PW_WORKERS);
const workers = serialRun ? 1 : Number.isInteger(requestedWorkers) && requestedWorkers > 0 ? requestedWorkers : 2;
// Stop a broken local run early. PW_MAX_FAILURES=0 removes the limit.
const requestedMaxFailures = process.env.PW_MAX_FAILURES?.trim() ? Number(process.env.PW_MAX_FAILURES) : NaN;
const maxFailures = Number.isInteger(requestedMaxFailures) && requestedMaxFailures >= 0
  ? requestedMaxFailures
  : process.env.CI ? undefined : 10;

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: ['**/*.spec.ts', '**/*.e2e.ts'],
  testIgnore: [
    ...process.env.CONNECTORS_E2E_FIXTURES ? [] : ['**/connectors-static.spec.ts'],
    ...isDelegationLiveHarness ? [] : ['**/chat-delegation-live.spec.ts'],
    // Needs the signed test marketplace from bun run test:e2e:shop.
    ...process.env.OR3_MARKETPLACE_RELEASE_KEYS && process.env.OR3_WORKSPACE_CLOUD_E2E === 'true' ? [] : ['**/shop.spec.ts', '**/shop-admin.spec.ts'],
    ...process.env.OR3_HOSTED_BILLING_ENABLED === 'true' ? [] : ['**/hosted-billing.spec.ts'],
  ],
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers,
  maxFailures,
  reporter: 'html',
  use: {
    baseURL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    // Context TLS exceptions do not reliably reach Vite's SharedWorker. Trust
    // only this disposable certificate in the fixture's Chromium process.
    ...(restartHttps ? { ignoreHTTPSErrors: true,
      ...(restartSpki ? { launchOptions: { args: [`--ignore-certificate-errors-spki-list=${restartSpki}`] } } : {}),
    } : {}),
  },

  projects: [
    {
      name: shopFreeOnly ? 'webkit' : 'chromium',
      use: { ...devices[shopFreeOnly ? 'Desktop Safari' : 'Desktop Chrome'], ...(!shopFreeOnly && process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}), headless: process.env.PW_HEADED !== 'true' },
    },
  ],

  webServer: skipWebServer
    ? undefined
    : {
        // Local journey fixtures must not inherit personal Cloud/vault settings.
        // Cloud harnesses that reuse the fixture enable SSR auth explicitly.
        command: `bun run dev -- ${(isDelegationLiveHarness || isProductionJourneyHarness && process.env.SSR_AUTH_ENABLED !== 'true') ? '--or3-offline ' : ''}--host 127.0.0.1 --port ${port}`,
        url: baseURL,
        timeout: 120 * 1000,
        // Tests must exercise the checkout and configuration they started,
        // not an unrelated process that happens to occupy this port.
        // Deliberate externally managed servers use PW_SKIP_WEB_SERVER instead.
        reuseExistingServer: false,
        // Let the dev supervisor stop its detached Nuxt child before exiting.
        // Killing only the supervisor leaves inherited output pipes open.
        gracefulShutdown: { signal: 'SIGTERM' as const, timeout: 30_000 },
        env: {
          // Names this runner as the dev server's owner.
          OR3_DEV_OWNER_PID: String(process.pid),
          // Qualify a normal development server, independently of runner hints.
          // The installed Nitro dev worker skips awaited cleanup in CI/test mode.
          ...(process.env.OR3_FILE_BACKUP_E2E_DIR || process.env.OR3_RESTART_E2E === 'true'
            ? { CI: '', TEST: '' }
            : {}),
        },
        ...(process.env.OR3_RESTART_E2E === 'true' ? {
          ignoreHTTPSErrors: Boolean(restartHttps),
          stdout: 'pipe' as const,
        } : {}),
      },
});
