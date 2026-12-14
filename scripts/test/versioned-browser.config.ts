import { resolve } from 'node:path';
import { defineConfig } from '@playwright/test';
import base from '../../playwright.config';

if (!base.webServer || Array.isArray(base.webServer)) throw new Error('A dedicated fixture server is required.');

export default defineConfig({
    ...base,
    testDir: resolve('tests/e2e'),
    use: { ...base.use, screenshot: 'off', video: 'off', trace: 'off' },
    webServer: {
        ...base.webServer,
        cwd: process.cwd(),
        command: 'node --import tsx scripts/cli/dev.ts --host 127.0.0.1 --port "$PW_PORT" --dotenv "$DOTENV_CONFIG_PATH"',
        url: base.webServer.url + '/api/health',
        timeout: 180_000,
        reuseExistingServer: false,
        stdout: 'ignore',
        stderr: 'ignore',
    },
});
