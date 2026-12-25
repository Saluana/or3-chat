import { defineConfig } from '@playwright/test';
import original from '../../../playwright.config';

export default defineConfig({
    ...original, testDir: '.', testMatch: process.env.OR3_HERMES_MODEL ? 'hermes.pw.ts' : 'signed-in.pw.ts', timeout: 90000,
    webServer: { ...original.webServer as { command: string }, cwd: process.cwd() },
});
