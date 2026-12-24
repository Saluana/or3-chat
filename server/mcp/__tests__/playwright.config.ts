import { defineConfig } from '@playwright/test';
import original from '../../../playwright.config';

export default defineConfig({
    ...original, testDir: '.', testMatch: 'signed-in.pw.ts', timeout: 90000,
    webServer: { ...original.webServer as { command: string }, cwd: process.cwd() },
});
