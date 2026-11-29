import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';

export async function connectorScreenshots(page: Page, name: string, target: Locator, reopen?: () => Promise<void>) {
    const output = resolve('test-results/connectors-status-preset');
    await mkdir(output, { recursive: true });
    const original = page.viewportSize();
    // End on desktop so returning to the original desktop viewport keeps the picker open.
    for (const width of [320, 1440]) {
        await page.setViewportSize({ width, height: width === 320 ? 850 : 960 });
        for (const scheme of ['light', 'dark'] as const) {
            await page.emulateMedia({ colorScheme: scheme });
            await expect(page.locator('html')).toHaveClass(new RegExp('\\b' + scheme + '\\b'));
            if (reopen && !await target.isVisible()) await reopen();
            await target.scrollIntoViewIfNeeded();
            await expect(target).toBeInViewport();
            const bounds = await target.boundingBox();
            expect(bounds!.x).toBeGreaterThanOrEqual(0);
            expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1);
            await page.screenshot({ path: resolve(output, name + '-' + width + '-' + scheme + '.png'), animations: 'disabled' });
        }
    }
    if (original) await page.setViewportSize(original);
    await page.emulateMedia({ colorScheme: 'light' });
}
