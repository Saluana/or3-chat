import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { parse } from 'dotenv';
import { picture, clipTool } from '../../shared/or-media/__tests__/fixture-names';
import { sseFrame, toolResponse } from './fixtures/chat-tool-script';

// Opt-in paid journey. Use a disposable local context, one submission and no traces.
test.skip(process.env.OR3_MEDIA_LIVE_E2E !== 'true', 'Paid OpenRouter media test');
test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' });
test.describe.configure({ retries: 0, mode: 'serial' });
for (const kind of ['image', 'video'] as const) {
    test('live ' + kind + ' from chat and Files after reload', async ({ page, baseURL }, info) => {
        test.skip(process.env.OR3_TOOL_CARDS_TEST_HARNESS === 'true', 'Use the standalone journey for installed plugins');
        test.setTimeout(235000);
        if (!baseURL || !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseURL)) throw new Error('Local dev server required');
        const key = parse(readFileSync(process.env.OR3_LIVE_ENV_PATH!)).OPENROUTER_API_KEY;
        if (!key) throw new Error('Missing live test credential.');
        // Explicit names keep this paid test bound to the intended installed tool.
        const setting = 'OR3_MEDIA_' + kind.toUpperCase() + '_TOOL';
        const tool = process.env[setting];
        if (!tool || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool)) throw new Error('Set ' + setting + ' to the installed tool name.');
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
        await input.fill('Use search_media_models then ' + tool + ' from Media to make exactly one ' + kind +
            ' with model ' + model + (image ? '. No resolution.' : ' at 480p for 5 seconds.') +
            ' ' + prompt + ' Do not retry or switch models. Reply briefly.');
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        const output = page.locator(`[data-tool-card="${tool}"] ${image ? 'img' : 'video'}`);
        try {
            await expect(output).toBeVisible({ timeout: 180000 });
            await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible({ timeout: 25000 });
            await page.reload();
            await expect(output).toBeVisible({ timeout: 25000 });
            await expect(page.getByLabel('Download ' + kind)).toBeVisible();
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

// Script only the chat model so the exact regression arguments are reproducible.
// The server catalog, generation, download, Files and playback paths are real.
test('Muse 2 live image to video with empty guidance and automatic audio', async ({ page, baseURL }, info) => {
    test.skip(process.env.OR3_MEDIA_LIVE_MUSE_2 !== 'true' || process.env.OR3_TOOL_CARDS_TEST_HARNESS !== 'true');
    test.setTimeout(360000);
    if (!baseURL || !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseURL)) throw new Error('Local dev server required');
    const key = parse(readFileSync(process.env.OR3_LIVE_ENV_PATH!)).OPENROUTER_API_KEY;
    if (!key) throw new Error('Missing live test credential.');
    const steps = [
        { kind: 'image', tool: picture.name, model: 'meta/muse-image-2', prompt: 'A small orange felt cat on a blue cushion in warm sunlight.' },
        { kind: 'video', tool: clipTool.name, model: 'meta/muse-video-2', prompt: 'The small felt cat slowly blinks and wiggles its ears.' },
    ];
    let round = 0;
    let polls = 0;
    const submissions = new Set<string>();
    await page.route(/^https:\/\/(?:[^/]+\.)?openrouter\.ai\//, async route => {
        if (!route.request().url().includes('/chat/completions')) return route.fulfill({ json: { data: [] } });
        const { messages } = route.request().postDataJSON();
        const step = steps[round];
        if (messages.at(-1).role === 'tool' || !step)
            return route.fulfill({ contentType: 'text/event-stream', body: sseFrame({ content: 'Finished turn ' + round }, 'stop') + 'data: [DONE]\n\n' });
        round++;
        const { kind, model, prompt } = step;
        const args = kind === 'image' ? { model, prompt, aspectRatio: '1:1' }
            : { model, prompt, duration: 4, resolution: '720p', firstFrame: 'latest:image', references: [], generateAudio: false };
        return route.fulfill({ contentType: 'text/event-stream', body: toolResponse([{
            id: 'live-' + kind, name: step.tool, args: JSON.stringify(args),
        }]) });
    });
    await page.route('**/api/openrouter/stream', route => route.abort());
    await page.route('**/api/openrouter/media', async route => {
        const request = route.request();
        if (request.url() !== baseURL + '/api/openrouter/media') return route.abort();
        const { kind, args, refs, receipt, catalog } = request.postDataJSON();
        if (catalog) return route.continue();
        if (receipt) {
            if (kind !== 'video' || !submissions.has(kind) || ++polls > 40) return route.abort();
        } else {
            const step = steps[submissions.size];
            if (!step || kind !== step.kind || args.model !== step.model || args.prompt !== step.prompt ||
                Object.keys(refs).length !== submissions.size || (kind === 'video' && (args.duration !== 4 ||
                args.resolution !== '720p' || args.generateAudio !== undefined || args.firstFrame !== undefined ||
                args.references?.[0] !== 'latest:image' || !refs['latest:image']?.startsWith('data:image/')))) return route.abort();
            submissions.add(kind);
            console.log('Submitting once', step.model);
        }
        const response = await route.fetch({ headers: { ...request.headers(), 'x-or3-openrouter-key': key },
            maxRedirects: 0, timeout: 185000 }).catch(() => { throw new Error('Local media route interrupted'); });
        console.log('Media response', kind, response.status(), polls);
        await route.fulfill({ response });
    });
    await page.goto('/__or3-tool-cards-test?scenario=media');
    await page.setViewportSize({ width: 1100, height: 1800 });
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 60000 });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.locator('.chat-settings-popover');
    await settings.getByRole('button', { name: 'Plugins & Connectors', exact: true }).click();
    await settings.getByRole('button', { name: /^Media/ }).click();
    await expect(settings.getByRole('switch', { name: 'Select all', exact: true })).toBeChecked();
    await settings.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    for (const [i, step] of steps.entries()) {
        await input.fill(step.prompt);
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        await expect(page.getByText('Finished turn ' + (i + 1)).first()).toBeVisible({ timeout: 225000 });
        const card = page.locator(`[data-tool-card="${step.tool}"]`);
        await expect(card.getByLabel('Download ' + step.kind)).toBeVisible({ timeout: 20000 });
    }
    await page.reload();
    const photo = page.locator(`[data-tool-card="${picture.name}"] img`).first();
    const clip = page.locator(`[data-tool-card="${clipTool.name}"] video`).first();
    await expect(photo).toBeVisible({ timeout: 30000 });
    await expect(clip).toBeVisible({ timeout: 30000 });
    await expect.poll(() => photo.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(100);
    await clip.evaluate(async el => { const v = el as HTMLVideoElement; v.muted = true; await v.play(); });
    await expect.poll(() => clip.evaluate(el => (el as HTMLVideoElement).currentTime)).toBeGreaterThan(0.15);
    expect([...submissions]).toEqual(['image', 'video']);
    await page.screenshot({ path: info.outputPath('media-reload.png') });
});
