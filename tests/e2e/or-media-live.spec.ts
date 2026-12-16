import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { parse } from 'dotenv';

// Opt-in paid journey. Use a disposable local context, one submission and no traces.
test.skip(process.env.OR3_MEDIA_LIVE_E2E !== 'true', 'Paid OpenRouter media test');
test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' });
test.describe.configure({ retries: 0, mode: 'serial' });
for (const kind of ['image', 'video'] as const) {
    test('live ' + kind + ' from chat and Files after reload', async ({ page, baseURL }, info) => {
        test.setTimeout(235000);
        if (!baseURL || !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseURL)) throw new Error('Local dev server required');
        const key = parse(readFileSync(process.env.OR3_LIVE_ENV_PATH!)).OPENROUTER_API_KEY;
        if (!key) throw new Error('Missing live test credential.');
        const image = kind === 'image';
        const model = image ? 'meta/muse-image' : 'heygen/heygen-video-1';
        let requests = 0;
        let submitted = false;
        let polls = 0;
        await page.route('**/api/v1/chat/completions', async route => {
            if (route.request().method() !== 'POST') return route.continue();
            if (route.request().url() !== 'https://openrouter.ai/api/v1/chat/completions') return route.abort();
            const body = route.request().postDataJSON();
            if (++requests > 8 || Buffer.byteLength(JSON.stringify(body)) > 48000) return route.abort();
            body.model = 'deepseek/deepseek-v4.1-flash';
            body.provider = { max_price: { prompt: 0.1, completion: 0.8 } };
            body.max_tokens = 1024;
            delete body.models;
            return route.continue({ postData: JSON.stringify(body) });
        });
        await page.route('**/api/openrouter/media', async route => {
            const request = route.request();
            if (request.url() !== baseURL + '/api/openrouter/media') return route.abort();
            const { args, refs, kind: target, receipt, catalog } = request.postDataJSON();
            if (catalog) return route.continue();
            if (target !== kind || Object.keys(refs).length) return route.abort();
            if (receipt) {
                if (image || !submitted || ++polls > 32) return route.abort();
            } else {
                if (submitted || args.model !== model || (!image && (args.duration !== 5 || args.resolution !== '480p')))
                    return route.abort();
                submitted = true;
                console.log('Submitting once', model);
            }
            await route.continue();
        });
        await page.route('**/api/openrouter/stream', route => route.abort());
        await page.goto('/');
        await page.getByRole('button', { name: 'Use an existing API key' }).click();
        const field = page.getByRole('textbox', { name: 'OpenRouter API key' });
        await field.fill(key).catch(() => { throw new Error('Unable to connect in isolated browser'); });
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(field).toHaveCount(0);
        const input = page.getByRole('textbox', { name: 'Message input' });
        await expect(input).toBeVisible({ timeout: 30000 });
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        const settings = page.locator('.chat-settings-popover');
        await settings.getByRole('button', { name: 'Plugins & Connectors', exact: true }).click();
        await settings.getByRole('button', { name: /^Media/ }).click();
        const toggle = settings.getByRole('switch', { name: 'Select all', exact: true });
        if (!(await toggle.isChecked())) await toggle.click();
        await settings.getByRole('button', { name: 'Close chat settings', exact: true }).click();
        const prompt = 'A small orange felt cat on a blue cushion in warm sunlight' + (image ? '.' : ', slowly blinking.');
        await input.fill('Use search_media_models then generate_' + kind + ' from Media to make exactly one ' + kind +
            ' with model ' + model + (image ? '. No resolution.' : ' at 480p for 5 seconds.') +
            ' ' + prompt + ' Do not retry or switch models. Reply briefly.');
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        const output = page.locator(image ? 'img[alt^="ORImages-"]' : 'video[aria-label^="ORVideos-"]');
        try {
            await expect(output).toBeVisible({ timeout: 180000 });
            await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible({ timeout: 25000 });
            await page.reload();
            await expect(output).toBeVisible({ timeout: 25000 });
            await expect(page.getByText('Saved in Files', { exact: true })).toBeVisible();
            await expect(page.getByText(prompt, { exact: false }).first()).toBeVisible();
            if (image) await expect.poll(() => output.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(100);
            else {
                await expect.poll(() => output.evaluate(el => (el as HTMLVideoElement).videoWidth)).toBeGreaterThan(100);
                await output.evaluate(async el => { const video = el as HTMLVideoElement; video.muted = true; await video.play(); });
                await expect.poll(() => output.evaluate(el => (el as HTMLVideoElement).currentTime)).toBeGreaterThan(0.15);
            }
            await output.screenshot({ path: info.outputPath(kind + '.png') });
        } finally {
            console.log({ kind, requests, submitted, polls });
            console.log((await page.locator('[role="status"]').allTextContents()).filter(s => /OpenRouter|media|generation/i.test(s)).map(s => s.slice(0,280)));
        }
    });
}
