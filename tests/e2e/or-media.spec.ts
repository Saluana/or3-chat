import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sseFrame, toolResponse } from './fixtures/chat-tool-script';

test.skip(process.env.OR3_TOOL_CARDS_TEST_HARNESS !== 'true', 'Uses the tool cards journey');
// The isolated journey harness points the chat client at a local API.
const router = /^(?:https:\/\/(?:[^/]+\.)?openrouter\.ai\/|https?:\/\/127\.0\.0\.1:\d+\/api\/__or3-e2e\/)/;
const banana = 'google/gemini-nano-banana-3';
const veo = 'google/veo-3.1-fast';
const catalog = (kind: string) => ({ models: (kind === 'image' ? [banana, 'bytedance-seed/seedream-4.5'] :
    [veo, 'google/gemini-omni-1.2-flash']).map(id => ({ id, name: id, created: 123, required: [],
        inputs: ['text', 'image', 'video'], frames: ['first_frame'], inlineVideo: id.includes('omni'),
        parameters: { task: { values: ['generate', 'extend'] } } })) });
test('media plugins create, edit, animate and reuse Files across reloads', async ({ page }, info) => {
    test.setTimeout(150000);
    // Keep all four replies mounted in the virtualized transcript.
    await page.setViewportSize({ width: 1280, height: 2300 });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const output = readFileSync(process.env.OR3_MEDIA_PREVIEW_PNG || 'public/logos/app-icon-512.png');
    await page.addInitScript(() => {
        Object.defineProperty(navigator.clipboard, 'write', { value: async (items: ClipboardItem[]) => {
            const blob = await items[0]!.getType('image/png');
            document.documentElement.dataset.copiedImageBytes = String(blob.size);
        } });
    });
    const calls: { name: string; args: { prompt: string; references?: string[]; [key: string]: unknown } }[] = [
        { name: 'generate_image', args: { prompt: 'cabin', references: ['attachment:1'] } },
        { name: 'generate_image', args: { prompt: 'snow', action: 'edit', references: ['latest:image'] } },
        { name: 'generate_video', args: { prompt: 'animate', source: 'latest:image' } },
        { name: 'generate_video', args: { prompt: 'continue', action: 'extend', source: 'latest:video' } },
    ];
    let round = 0;
    let submits = 0;
    await page.route(router, async route => {
        if (!route.request().url().includes('/chat/completions')) return route.fulfill({ json: { data: [], links: { next: null } } });
        const { messages, tools } = route.request().postDataJSON();
        const last = messages.at(-1);
        const call = calls[round];
        if (last.role !== 'tool' && call) {
            if (round === 0) {
                expect(JSON.stringify(last.content)).not.toContain('workspace-file-');
                expect(JSON.stringify(last.content)).not.toContain('data:image');
                expect(JSON.stringify(last.content)).toContain(call.args.references![0]);
            }
            if (call.args.videoReference) {
                expect(JSON.stringify(last.content)).toContain('video attachment:1');
                expect(JSON.stringify(last.content)).not.toMatch(/data:video|workspace-file-/);
            }
            expect(tools.map((t: { function: { name: string } }) => t.function.name)).toContain(call.name);
            round++;
            return route.fulfill({ contentType: 'text/event-stream', body: toolResponse([{
                name: call.name, id: 'media-' + round, args: JSON.stringify(call.args),
            }]) });
        }
        return route.fulfill({ contentType: 'text/event-stream', body: sseFrame({ content: 'Saved result ' + round }, 'stop') + 'data: [DONE]\n\n' });
    });
    const holds = new Map([1, 3].map(n => [n, Promise.withResolvers<void>()]));
    await page.addInitScript(() => {
        const observer = new MutationObserver(() => {
            if (document.body?.innerText.includes('Media unavailable.') || document.body?.innerText.includes('This file is unavailable.'))
                document.documentElement.dataset.mediaFlash = 'true';
        });
        observer.observe(document, { childList: true, subtree: true, characterData: true });
    });
    let mp4: Buffer;
    await page.route('**/api/openrouter/media', async route => {
        const { refs, kind, receipt, catalog: list } = route.request().postDataJSON();
        if (list) return route.fulfill({ json: catalog(kind) });
        if (!receipt) {
            submits++;
            if (submits === 3) {
                expect(route.request().postDataJSON().args.firstFrame).toBe('latest:image');
                expect(route.request().postDataJSON().args.source).toBeUndefined();
            }
            if (submits === 5) expect(refs['attachment:1']).toBe('data:video/mp4;base64,' + mp4.toString('base64'));
            await holds.get(submits)?.promise;
            if (submits <= 4) expect(Object.values(refs)[0]).toMatch(submits === 4 ? /^data:video\/mp4/ : /^data:image\/png/);
        }
        if (kind === 'image') return route.fulfill({ contentType: 'image/png', body: output });
        if (!receipt) return route.fulfill({ json: { poll: 'fixture', proof: 'test', expires: Date.now() + 30000 } });
        return route.fulfill({ contentType: 'video/mp4', body: mp4 });
    });
    await page.goto('/__or3-tool-cards-test?scenario=media');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 60000 });
    mp4 = Buffer.from(await page.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 160;
        canvas.height = 90;
        const ctx = canvas.getContext('2d')!;
        const stream = canvas.captureStream(12);
        const recorder = new MediaRecorder(stream, { mimeType: 'video/mp4;codecs=vp9' });
        const chunks: Blob[] = [];
        recorder.ondataavailable = e => chunks.push(e.data);
        const done = new Promise<void>(resolve => { recorder.onstop = () => resolve(); });
        recorder.start();
        for (const color of ['teal', 'navy', 'purple']) {
            ctx.fillStyle = color;
            ctx.fillRect(0, 0, 160, 90);
            await new Promise(resolve => setTimeout(resolve, 120));
        }
        recorder.stop();
        await done;
        stream.getTracks().forEach(track => track.stop());
        return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
    }));
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.locator('.chat-settings-popover');
    await settings.getByRole('button', { name: 'Plugins & Connectors', exact: true }).click();
    await settings.getByRole('button', { name: /^Media/ }).click();
    const toggle = settings.getByRole('switch', { name: 'Select all', exact: true });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await settings.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    for (const [index, call] of calls.entries()) {
        await input.fill(call.args.prompt);
        if (!index) {
            const chooser = page.waitForEvent('filechooser');
            await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
            await (await chooser).setFiles({ name: 'source.png', mimeType: 'image/png', buffer: png });
            await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
            await expect(page.getByText('Save as tool references')).toHaveCount(0);
            await expect(page.getByText('Attachment needs another model')).toHaveCount(0);
            await expect(input).toHaveText(call.args.prompt);
            await page.setViewportSize({ width: 390, height: 844 });
            await expect(input).toHaveText(call.args.prompt);
            await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeInViewport();
            await page.screenshot({ path: info.outputPath('automatic-reference.png') });
            await page.setViewportSize({ width: 1280, height: 2300 });
        }
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        const hold = holds.get(index + 1);
        if (hold) {
            const kind = index === 0 ? 'image' : 'video';
            const loading = page.locator('.media-loading.' + kind);
            try {
                await expect(loading).toBeVisible({ timeout: 15000 });
                await expect(loading).toContainText('Generating ' + kind);
                await expect(loading.locator('time')).toHaveText(/^\d+:[0-5]\d$/);
                await expect(loading.locator('time')).not.toHaveText('0:00');
                await loading.screenshot({ path: info.outputPath('loading-' + kind + '.png') });
                await page.emulateMedia({ reducedMotion: 'reduce' });
                expect(await loading.evaluate(el => getComputedStyle(el, '::before').animationName)).toBe('none');
                await page.emulateMedia({ reducedMotion: 'no-preference' });
            } finally { hold.resolve(); }
        }
        await expect(page.getByText('Saved result ' + (index + 1), { exact: false }).first()).toBeVisible({ timeout: 20000 });
        await expect(page.getByText('Saved in Files', { exact: true })).toHaveCount(index + 1);
    }
    await expect(page.locator('.media-loading')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveAttribute('data-media-flash', 'true');
    await page.reload();
    await expect(page.locator('[data-tool-card="generate_video"] video')).toHaveCount(2, { timeout: 30000 });
    await expect(page.locator('[data-tool-card="generate_image"] img')).toHaveCount(2);
    await expect.poll(() => page.locator('video').last().evaluate(video => video.videoWidth)).toBe(160);
    await expect(page.locator('.media-loading')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveAttribute('data-media-flash', 'true');
    await expect(page.getByText(/Media tool references for this message|workspace-file-sha256-/)).toHaveCount(0);
    expect(submits).toBe(4);
    await page.screenshot({ path: info.outputPath('media-reload.png') });
    const photo = page.locator('[data-tool-card="generate_image"]').first();
    const clip = page.locator('[data-tool-card="generate_video"]').first();
    const playerWidth = () => clip.locator('video').evaluate(el => el.clientWidth);
    await expect.poll(playerWidth).toBeGreaterThan(500);
    await expect(photo).toHaveAttribute('data-card-chrome', 'none');
    await expect(clip).toHaveAttribute('data-card-chrome', 'none');
    await expect(page.getByText(/Copy file reference/)).toHaveCount(0);
    await expect(clip.getByRole('button', { name: 'Copy image' })).toHaveCount(0);
    await photo.getByRole('button', { name: 'Copy image' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-copied-image-bytes', String(output.length));
    const download = page.waitForEvent('download', { timeout: 6000 });
    await photo.getByLabel('Download image').click();
    expect((await download).suggestedFilename()).toMatch(/\.png$/);
    await photo.getByRole('button', { name: 'Open image preview' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('img')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await clip.locator('video').evaluate(video => { video.currentTime = 0.1; });
    await clip.getByRole('button', { name: 'View video full screen' }).click();
    await expect(dialog.locator('video')).toBeVisible();
    await expect.poll(() => dialog.locator('video').evaluate(el => el.currentTime)).toBeGreaterThan(0.05);
    await expect.poll(() => dialog.locator('video').evaluate(el => el.clientWidth)).toBeGreaterThan(1100);
    await dialog.getByRole('button', { name: 'Close preview' }).click();
    await expect(dialog).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 2300 });
    await expect.poll(playerWidth).toBeGreaterThan(330);
    expect(await clip.locator('video').evaluate(el => el.clientWidth / el.clientHeight)).toBeCloseTo(16 / 9, 1);
    for (const media of [photo, clip]) {
        await expect.poll(() => media.evaluate(card => {
            const box = card.getBoundingClientRect();
            const preview = card.querySelector('img,video')!.getBoundingClientRect();
            return Math.abs(box.left + box.right - preview.left - preview.right);
        })).toBeLessThan(3);
        expect(await media.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    }
    await page.screenshot({ path: info.outputPath('media-mobile.png') });

    // A submitted job survives reload even when the transcript still says running.
    calls.push({ name: 'generate_video', args: { prompt: 'recover', videoReference: 'attachment:1' } });
    await input.fill('recover');
    const clipChooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
    await (await clipChooser).setFiles({ name: 'guide.mp4', mimeType: 'video/mp4', buffer: mp4 });
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
    await expect(input).toHaveText('recover');
    await expect(page.getByText('Save as tool references')).toHaveCount(0);
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await page.waitForFunction(() => Object.keys(sessionStorage).some(k =>
        k.startsWith('or-media:') && sessionStorage.getItem(k)?.includes('"poll":"fixture"')));
    await page.reload();
    const retrieve = page.getByRole('button', { name: 'Retrieve existing video' });
    await expect(retrieve).toBeVisible({ timeout: 20000 });
    await retrieve.click();
    await expect(page.locator('[data-tool-card="generate_video"] video')).toHaveCount(3);
    await page.reload();
    await expect(page.locator('[data-tool-card="generate_video"] video')).toHaveCount(3, { timeout: 20000 });
    expect(submits).toBe(5);

    // A completed image rejected by Files must be downloadable without another POST.
    await page.evaluate(() => Object.defineProperty(navigator.storage, 'estimate', {
        value: async () => ({ usage: 100, quota: 100 }),
    }));
    calls.push({ name: 'generate_image', args: { prompt: 'full' } });
    await input.fill('full');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    const fallback = page.getByLabel('Download unsaved image').or(page.getByText('Download unsaved image', { exact: true })).first();
    await expect(fallback).toBeVisible({ timeout: 15000 });
    const unsaved = page.waitForEvent('download');
    await fallback.click();
    expect(readFileSync(await (await unsaved).path())).toEqual(output);
    expect(submits).toBe(6);
});

test('five mockups use the original image, reject a duplicate and persist in one reply', async ({ page }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width: 1280, height: 2400 });
    let turn = 0;
    const submissions: number[] = [];
    let guidance: string[] = [];
    // No generation can finish until all five distinct requests are in flight.
    let release!: () => void;
    const allStarted = new Promise<void>(resolve => { release = resolve; });
    const output = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 100;
        canvas.height = 80;
        const ctx = canvas.getContext('2d')!;
        return ['black', 'green', 'red', 'blue', 'pink', 'gold'].map(color => {
            ctx.fillStyle = color;
            ctx.fillRect(0, 0, 100, 80);
            return canvas.toDataURL();
        });
    });
    await page.route(router, async route => {
        if (!route.request().url().includes('/chat/completions')) return route.fulfill({ json: { data: [], links: { next: null } } });
        const { messages } = route.request().postDataJSON();
        if (messages.at(-1).role === 'tool') {
            return route.fulfill({ contentType: 'text/event-stream',
                body: sseFrame({ content: 'Finished round ' + turn }, 'stop') + 'data: [DONE]\n\n' });
        }
        turn++;
        const calls = turn === 3 ? [{ id: 'guided', name: 'generate_video',
            args: JSON.stringify({ prompt: 'same style', model: 'meta/muse-video-2',
                duration: 6, aspectRatio: '3:4', generateAudio: false, references: guidance }) }]
            : turn === 1 ? [{ id: 'base', name: 'generate_image', args: JSON.stringify({ prompt: 'base' }) }]
            : [1, 2, 3, 4, 5, 3].map((imageIndex, i) => ({
                id: 'mockup-' + i, name: 'generate_image', args: JSON.stringify({
                    prompt: 'a new variation', action: 'edit', references: ['latest:image'], imageIndex,
                }),
            }));
        return route.fulfill({ contentType: 'text/event-stream', body: toolResponse(calls) });
    });
    await page.route('**/api/openrouter/media', async route => {
        const { catalog: list, args, refs, kind } = route.request().postDataJSON();
        if (list && kind === 'video') return route.fulfill({ json: { models: [{
            id: 'meta/muse-video-2', name: 'Muse Video 2', inputs: ['text', 'image'], required: ['text'],
            frames: [], audio: 'automatic', inlineVideo: false, created: 123,
            parameters: { duration: { type: 'enum', values: [6] }, aspect_ratio: { type: 'enum', values: ['3:4'] } },
        }] } });
        if (list) return route.fulfill({ json: catalog(kind) });
        if (kind === 'video') {
            expect(args).toMatchObject({ model: 'meta/muse-video-2', duration: 6, aspectRatio: '3:4' });
            expect(args).not.toHaveProperty('generateAudio');
            expect(args.firstFrame).toBeUndefined();
            expect(args.references).toEqual(guidance);
            expect(guidance.map(id => refs[id])).toEqual(output.slice(1, 5));
            return route.fulfill({ status: 400, json: { mediaError: 'Guidance verified' } });
        }
        const index = args.imageIndex ?? 0;
        submissions.push(index);
        if (index) {
            expect(refs['latest:image']).toBe(output[0]);
            if (submissions.length === 6) release();
            await allStarted;
        }
        return route.fulfill({ contentType: 'image/png', body: Buffer.from(output[index]!.split(',')[1]!, 'base64') });
    });
    await page.goto('/__or3-tool-cards-test?scenario=media-mockups');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 60000 });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.locator('.chat-settings-popover');
    await settings.getByRole('button', { name: 'Plugins & Connectors', exact: true }).click();
    await settings.getByRole('button', { name: /^Media/ }).click();
    await settings.getByRole('switch', { name: 'Select all', exact: true }).click();
    await settings.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    for (const [i, text] of ['Draw a base', 'Make five mockups of that image'].entries()) {
        await input.fill(text);
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        await expect(page.getByText('Finished round ' + (i + 1), { exact: false }).first()).toBeVisible({ timeout: 20000 });
    }
    expect([...submissions].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    const previews = page.locator('[data-tool-card="generate_image"] img');
    await expect(previews).toHaveCount(6);
    await page.reload();
    await expect(previews).toHaveCount(6, { timeout: 20000 });
    await expect.poll(() => previews.evaluateAll(images => images.map(img => {
        if (!(img instanceof HTMLImageElement) || !img.naturalWidth) return '';
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        canvas.getContext('2d')!.drawImage(img, 0, 0);
        return canvas.toDataURL();
    }))).toEqual(output);
    expect(submissions).toHaveLength(6);
    guidance = output.slice(1, 5).map(url => 'workspace-file-sha256-' +
        createHash('sha256').update(Buffer.from(url.split(',')[1]!, 'base64')).digest('hex'));
    await input.fill('Use the first four mockups as style references for a video');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect(page.getByText(/Guidance verified/).first()).toBeVisible({ timeout: 15000 });
});

test('independent image and video calls overlap, preserving model order', async ({ page }) => {
    test.setTimeout(90000);
    const output = readFileSync('public/logos/app-icon-512.png');
    const calls = ['video', 'image'].map(kind => ({
        id: 'mixed-' + kind, name: 'generate_' + kind, args: JSON.stringify({ prompt: 'a ' + kind }),
    }));
    const posts: string[] = [];
    let release!: () => void;
    const bothStarted = new Promise<void>(resolve => { release = resolve; });
    await page.route(router, async route => {
        if (!route.request().url().includes('/chat/completions')) return route.fulfill({ json: { data: [] } });
        const { messages } = route.request().postDataJSON();
        if (messages.at(-1).role !== 'tool')
            return route.fulfill({ contentType: 'text/event-stream', body: toolResponse(calls) });
        expect(messages.slice(-2).map((m: { tool_call_id: string }) => m.tool_call_id)).toEqual(calls.map(c => c.id));
        return route.fulfill({ contentType: 'text/event-stream',
            body: sseFrame({ content: 'Finished mixed batch' }, 'stop') + 'data: [DONE]\n\n' });
    });
    await page.route('**/api/openrouter/media', async route => {
        const { catalog: list, kind } = route.request().postDataJSON();
        if (list) return route.fulfill({ json: catalog(kind) });
        posts.push(kind);
        if (posts.length === 2) release();
        await bothStarted;
        if (kind === 'image') return route.fulfill({ contentType: 'image/png', body: output });
        // The second result must become visible while the first is still running.
        await expect(page.locator('[data-tool-card="generate_image"] img')).toBeVisible();
        return route.fulfill({ status: 402, json: { mediaError: 'OpenRouter HTTP 402: Insufficient credits.' } });
    });
    await page.goto('/__or3-tool-cards-test?scenario=media-mixed');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 60000 });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.locator('.chat-settings-popover');
    await settings.getByRole('button', { name: 'Plugins & Connectors', exact: true }).click();
    await settings.getByRole('button', { name: /^Media/ }).click();
    await settings.getByRole('switch', { name: 'Select all', exact: true }).click();
    await settings.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    await input.fill('Make an image and an unrelated video');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect(page.getByText('Finished mixed batch').first()).toBeVisible({ timeout: 20000 });
    const failure = page.locator('[data-tool-card="generate_video"] [role="alert"]');
    await expect(failure.getByText(/Check your OpenRouter credits/)).toBeVisible();
    await expect(failure.getByText(/Insufficient credits/)).toBeHidden();
    await failure.locator('summary').click();
    await expect(failure.getByText(/Insufficient credits/)).toBeVisible();
    await page.reload();
    await expect(page.locator('[data-tool-card="generate_image"] img')).toBeVisible({ timeout: 20000 });
    expect(posts.sort()).toEqual(['image', 'video']);
});

test('search, save defaults, reload, override and refuse paid retries', async ({ page }) => {
    test.setTimeout(150000);
    const posts: string[] = [];
    const lists: string[] = [];
    const rounds = [
        [{ name: 'search_media_models', args: { kind: 'image', query: 'Nano Banana' } }],
        [{ name: 'set_media_default', args: { kind: 'image', model: banana } }],
        [{ name: 'set_media_default', args: { kind: 'video', model: veo } }],
        [1, 2, 3].map(i => ({ name: 'generate_image', args: { prompt: 'attempt ' + i } })),
        [{ name: 'get_media_model_rules', args: { kind: 'video' } },
            { name: 'generate_video', args: { prompt: 'clip' } }],
        [{ name: 'generate_image', args: { prompt: 'override', model: 'bytedance-seed/seedream-4.5' } }],
    ];
    let turn = 0;
    let step = 0;
    await page.route(router, async route => {
        if (!route.request().url().includes('/chat/completions')) return route.fulfill({ json: { data: [], links: { next: null } } });
        const { messages, tools } = route.request().postDataJSON();
        const call = rounds[turn]?.[step];
        if (call) {
            if (turn === 4 && step === 1) {
                expect(JSON.stringify(messages.at(-1))).toContain(veo);
                expect(JSON.stringify(messages.at(-1))).toContain('inlineVideo');
            }
            expect(tools.map((t: { function: { name: string } }) => t.function.name)).toContain(call.name);
            return route.fulfill({ contentType: 'text/event-stream', body: toolResponse([{
                id: 'catalog-' + turn + '-' + step++, name: call.name, args: JSON.stringify(call.args),
            }]) });
        }
        if (!turn) {
            expect(JSON.stringify(messages.at(-1))).toContain(banana);
            expect(JSON.stringify(messages.at(-1))).toContain('maxCombinedReferenceMiB');
            expect(JSON.stringify(messages.at(-1))).toContain('actions');
            expect(JSON.stringify(messages.at(-1))).toContain('references');
        }
        step = 0;
        await route.fulfill({ contentType: 'text/event-stream', body: sseFrame({ content: 'Done turn ' + ++turn }, 'stop') + 'data: [DONE]\n\n' });
    });
    await page.route('**/api/openrouter/media', route => {
        const { args, kind, catalog: list } = route.request().postDataJSON();
        if (list) {
            lists.push(kind);
            return route.fulfill({ json: catalog(kind) });
        }
        posts.push(args.model);
        return route.fulfill({ status: 402, json: { mediaError: 'OpenRouter HTTP 402: Insufficient credits.' } });
    });
    await page.goto('/__or3-tool-cards-test?scenario=media-defaults');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 60000 });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.locator('.chat-settings-popover');
    await settings.getByRole('button', { name: 'Plugins & Connectors', exact: true }).click();
    await settings.getByRole('button', { name: /^Media/ }).click();
    await settings.getByRole('switch', { name: 'Select all', exact: true }).click();
    await settings.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    for (const [index, text] of ['Find Nano Banana', 'Default to Banana', 'Default to Veo', 'Draw', 'Animate', 'Use Seedream once'].entries()) {
        if (index === 3) {
            expect(lists).toEqual(['image', 'video']);
            await page.reload();
            await expect(input).toBeVisible({ timeout: 30000 });
        }
        await input.fill(text);
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        await expect(page.getByText('Done turn ' + (index + 1), { exact: false }).first()).toBeVisible({ timeout: 15000 });
        if (index === 3) await expect(page.getByText(/Check your OpenRouter credits/).first()).toBeVisible();
    }
    expect(posts).toEqual([banana, veo, 'bytedance-seed/seedream-4.5']);
});
