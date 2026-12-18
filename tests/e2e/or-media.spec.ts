import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { picture, clipTool } from '../../shared/or-media/__tests__/fixture-names';
import { prepareMediaArgs } from '../../shared/or-media/tools';
import { sseFrame, toolResponse } from './fixtures/chat-tool-script';

test.skip(process.env.OR3_TOOL_CARDS_TEST_HARNESS !== 'true', 'Uses the tool cards journey');
// The isolated journey harness points the chat client at a local API.
const router = /^(?:https:\/\/(?:[^/]+\.)?openrouter\.ai\/|https?:\/\/127\.0\.0\.1:\d+\/api\/__or3-e2e\/)/;
const banana = 'google/gemini-nano-banana-3';
const veo = 'google/veo-3.1-fast';
const catalog = (kind: string) => ({ models: (kind === 'image' ? [banana, picture.defaultModel] :
    [veo, clipTool.defaultModel]).map(id => ({ id, name: id, created: 123, required: [],
        inputs: ['text', 'image', 'video'], frames: ['first_frame'], inlineVideo: id === clipTool.defaultModel,
        parameters: { task: { type: 'enum', values: ['generate', 'extend'] } } })) });
test('media plugins create, edit, animate and reuse Files across reloads', async ({ page }, info) => {
    test.setTimeout(150000);
    // Keep all four replies mounted in the virtualized transcript.
    await page.setViewportSize({ width: 1280, height: 2300 });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const output = readFileSync(process.env.OR3_MEDIA_PREVIEW_PNG || 'public/logos/app-icon-512.png');
    await page.addInitScript(() => {
        Object.defineProperty(navigator, 'canShare', { value: ({ files }: ShareData) => files?.length === 1 });
        Object.defineProperty(navigator, 'share', { value: async ({ files }: ShareData) => {
            document.documentElement.dataset.sharedFile = String(files?.[0]?.size);
        } });
        Object.defineProperty(navigator.clipboard, 'write', { value: async (items: ClipboardItem[]) => {
            const blob = await items[0]!.getType('image/png');
            document.documentElement.dataset.copiedImageBytes = String(blob.size);
        } });
    });
    const calls: { name: string; args: { prompt: string; references?: string[]; [key: string]: unknown } }[] = [
        { name: picture.name, args: { prompt: 'cabin', references: ['attachment:1'] } },
        { name: picture.name, args: { prompt: 'snow', action: 'edit', references: ['latest:image'] } },
        { name: clipTool.name, args: { prompt: 'animate', source: 'latest:image' } },
        { name: clipTool.name, args: { prompt: 'continue', action: 'extend', source: 'latest:video' } },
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
                expect(JSON.stringify(tools)).toContain('Never resubmit');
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
                // Hosted requests carry the declared fields. The server normalizes them after validation.
                const raw = route.request().postDataJSON().args;
                expect(raw.source).toBe('latest:image');
                const model = catalog('video').models.find(m => m.id === raw.model)!;
                const normalized = prepareMediaArgs('video', model, raw);
                expect(normalized.firstFrame).toBe('latest:image');
                expect(normalized.source).toBeUndefined();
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
    await expect(toggle).toBeChecked();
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
        await expect(page.locator('[data-tool-card] .media-footer')).toHaveCount(index + 1);
    }
    await expect(page.locator('.media-loading')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveAttribute('data-media-flash', 'true');
    await page.reload();
    await expect(page.locator(`[data-tool-card="${clipTool.name}"] video`)).toHaveCount(2, { timeout: 30000 });
    await expect(page.locator(`[data-tool-card="${picture.name}"] img`)).toHaveCount(2);
    await expect.poll(() => page.locator('video').last().evaluate(video => video.videoWidth)).toBe(160);
    await expect(page.locator('.media-loading')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveAttribute('data-media-flash', 'true');
    await expect(page.getByText(/Media tool references for this message|workspace-file-sha256-/)).toHaveCount(0);
    expect(submits).toBe(4);
    await page.screenshot({ path: info.outputPath('media-reload.png') });
    const photo = page.locator(`[data-tool-card="${picture.name}"]`).first();
    const clip = page.locator(`[data-tool-card="${clipTool.name}"]`).first();
    const playerWidth = () => clip.locator('video').evaluate(el => el.clientWidth);
    await expect.poll(playerWidth).toBeGreaterThan(500);
    await expect(photo).toHaveAttribute('data-card-chrome', 'none');
    await expect(clip).toHaveAttribute('data-card-chrome', 'none');
    await expect(page.getByText(/Copy file reference/)).toHaveCount(0);
    await expect(clip.getByRole('button', { name: 'Copy image' })).toHaveCount(0);
    await expect(photo.getByRole('button', { name: 'Modify', exact: true })).toBeVisible();
    await photo.locator('figure').screenshot({ path: info.outputPath('actions-desktop.png') });
    await photo.getByRole('button', { name: 'Image options' }).click();
    await page.getByRole('button', { name: 'Share image' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-shared-file', String(output.length));
    await expect(photo.getByRole('button', { name: 'Modify' })).toBeVisible();
    await photo.getByRole('button', { name: 'Image options' }).click();
    await page.getByRole('button', { name: 'Copy image' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-copied-image-bytes', String(output.length));
    const rename = async (kind: 'image' | 'video') => {
        const card = kind === 'image' ? photo : clip;
        const original = await card.locator(kind === 'image' ? 'img' : 'video').getAttribute('src');
        await card.getByRole('button', { name: /^(Image|Video) options$/ }).click();
        await page.getByRole('button', { name: 'Rename', exact: true }).click();
        const field = page.getByRole('textbox', { name: 'File name' });
        await field.fill('  ');
        await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
        await field.fill('Studio ' + kind);
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(field).toBeHidden();
        await expect(card.getByLabel('Download ' + kind)).toHaveAttribute('download', kind === 'image' ? 'Studio image.png' : 'Studio video.mp4');
        await expect(card.locator(kind === 'image' ? 'img' : 'video')).toHaveAttribute('src', original!);
    };
    await rename('image');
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
    await page.locator(`[data-tool-card="${picture.name}"] figure`).nth(1)
        .screenshot({ path: info.outputPath('actions-mobile.png') });

    await rename('video');
    // A submitted job survives reload even when the transcript still says running.
    calls.push({ name: clipTool.name, args: { prompt: 'recover', videoReference: 'attachment:1' } });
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
    await expect(page.locator(`[data-tool-card="${clipTool.name}"] video`)).toHaveCount(3, { timeout: 20000 });
    await page.reload();
    await expect(page.locator(`[data-tool-card="${clipTool.name}"] video`)).toHaveCount(3, { timeout: 20000 });
    expect(submits).toBe(5);

    await expect(photo.getByLabel('Download image')).toHaveAttribute('download', 'Studio image.png');
    await expect(clip.getByLabel('Download video')).toHaveAttribute('download', 'Studio video.mp4');
    // Force actual virtual row teardown and return at phone width. The same
    // URLs must survive both directions, including a still for the video.
    const list = page.locator('.chat-message-list.or3-scroll');
    const firstImage = photo.locator('img');
    const lastVideo = page.locator(`[data-tool-card="${clipTool.name}"] video`).last();
    await expect.poll(() => lastVideo.evaluate(el => el.readyState)).toBeGreaterThanOrEqual(2);
    const videoSrc = await lastVideo.getAttribute('src');
    const imageSrc = await firstImage.getAttribute('src');
    await page.setViewportSize({ width: 390, height: 620 });
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(firstImage).toHaveCount(0);
    await list.evaluate(el => { el.scrollTop = 0; });
    await expect(firstImage).toHaveAttribute('src', imageSrc!);
    await expect(lastVideo).toHaveCount(0);
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(lastVideo).toHaveAttribute('src', videoSrc!);
    await expect(lastVideo).toHaveAttribute('poster', /^data:image\/jpeg/);
    await page.setViewportSize({ width: 390, height: 2300 });

    // A completed image rejected by Files must be downloadable without another POST.
    await page.evaluate(() => Object.defineProperty(navigator.storage, 'estimate', {
        value: async () => ({ usage: 100, quota: 100 }),
    }));
    calls.push({ name: picture.name, args: { prompt: 'full' } });
    await input.fill('full');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    const fallback = page.getByLabel('Download unsaved image').or(page.getByText('Download unsaved image', { exact: true })).first();
    await expect(fallback).toBeVisible({ timeout: 15000 });
    const unsaved = page.waitForEvent('download');
    await fallback.click();
    expect(readFileSync(await (await unsaved).path())).toEqual(output);
    expect(submits).toBe(6);
    await page.reload();
    await expect(photo.locator('img')).toBeVisible({ timeout: 20000 });
    await input.fill('Keep this draft');
    await photo.getByRole('button', { name: 'Modify' }).click();
    await page.getByRole('button', { name: 'Animate', exact: true }).click();
    await expect(input).toContainText('Animate the attached image');
    await expect(input).toContainText('Keep this draft');
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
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
        const calls = turn === 3 ? [{ id: 'guided', name: clipTool.name,
            args: JSON.stringify({ prompt: 'same style', model: 'meta/muse-video-2',
                duration: 6, aspectRatio: '3:4', generateAudio: false, references: guidance }) }]
            : turn === 1 ? [{ id: 'base', name: picture.name, args: JSON.stringify({ prompt: 'base' }) }]
            : [1, 2, 3, 4, 5, 3].map((imageIndex, i) => ({
                id: 'mockup-' + i, name: picture.name, args: JSON.stringify({
                    prompt: 'a new variation', action: 'edit', references: ['latest:image'], imageIndex,
                }),
            }));
        return route.fulfill({ contentType: 'text/event-stream', body: toolResponse(calls) });
    });
    await page.route('**/api/openrouter/media', async route => {
        const { catalog: list, args, refs, kind } = route.request().postDataJSON();
        const muse = {
            id: 'meta/muse-video-2', name: 'Muse Video 2', inputs: ['text', 'image'], required: ['text'],
            frames: [], audio: 'automatic' as const, inlineVideo: false, created: 123,
            parameters: { duration: { type: 'enum', values: [6] }, aspect_ratio: { type: 'enum', values: ['3:4'] } },
        };
        if (list) return route.fulfill({ json: kind === 'video' ? { models: [muse] } : catalog(kind) });
        if (kind === 'video') {
            expect(args).toMatchObject({ model: muse.id, duration: 6, aspectRatio: '3:4', generateAudio: false });
            expect(prepareMediaArgs('video', muse, args)).not.toHaveProperty('generateAudio');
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
    await expect(settings.getByRole('switch', { name: 'Select all', exact: true })).toBeChecked();
    await settings.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    for (const [i, text] of ['Draw a base', 'Make five mockups of that image'].entries()) {
        await input.fill(text);
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        await expect(page.getByText('Finished round ' + (i + 1), { exact: false }).first()).toBeVisible({ timeout: 20000 });
    }
    expect([...submissions].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    const previews = page.locator(`[data-tool-card="${picture.name}"] img`);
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
    const failure = page.locator(`[data-tool-card="${clipTool.name}"]`);
    await expect(failure.getByText('Video unavailable')).toBeVisible({ timeout: 15000 });
    await expect(failure.getByText(/Guidance verified/)).toBeHidden();
    await failure.locator('summary').click();
    await expect(failure.getByText(/Guidance verified/)).toBeVisible();
});

test('long video prompt returns validation details to the model and a compact disclosure to the user', async ({ page }, info) => {
    test.setTimeout(90000);
    let submissions = 0;
    let feedback = '';
    await page.route(router, async route => {
        if (!route.request().url().includes('/chat/completions')) return route.fulfill({ json: { data: [] } });
        const { messages, tools } = route.request().postDataJSON();
        const last = messages.at(-1);
        if (last.role === 'tool') {
            feedback = JSON.stringify(last.content);
            return route.fulfill({ contentType: 'text/event-stream',
                body: sseFrame({ content: 'Prompt hit the length cap.' }, 'stop') + 'data: [DONE]\n\n' });
        }
        const video = tools.find((t: { function: { name: string } }) => t.function.name === clipTool.name);
        expect(video.function.parameters.properties.prompt.maxLength).toBe(4000);
        return route.fulfill({ contentType: 'text/event-stream', body: toolResponse([{
            id: 'long-video', name: clipTool.name, args: JSON.stringify({ prompt: 'x'.repeat(4443) }),
        }]) });
    });
    await page.route('**/api/openrouter/media', route => {
        const { kind, catalog: list } = route.request().postDataJSON();
        if (!list) submissions++;
        return route.fulfill({ json: catalog(kind) });
    });
    await page.goto('/__or3-tool-cards-test?scenario=media-long-prompt');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 60000 });
    await input.fill('now redo the video.. And make it creepier');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect(page.getByText('Prompt hit the length cap.').first()).toBeVisible({ timeout: 15000 });
    expect(feedback).toContain('4443 > 4000');
    expect(submissions).toBe(0);
    const card = page.locator(`[data-tool-card="${clipTool.name}"]`);
    const summary = card.locator('summary');
    await expect(summary).toHaveText('Video · Prompt too long');
    await expect(card.getByText(/No generation request/)).toBeHidden();
    await expect(card).not.toContainText('Files');
    expect((await card.boundingBox())!.height).toBeLessThan(60);
    await page.screenshot({ path: info.outputPath('failure.png') });
    await summary.press('Enter');
    await expect(card.getByText(/4,443 characters.*4,000.*No generation request/)).toBeVisible();
    await summary.click();
    await expect(card.getByText(/No generation request/)).toBeHidden();
});

test('independent image and video calls overlap, preserving model order', async ({ page }) => {
    test.setTimeout(90000);
    const output = readFileSync('public/logos/app-icon-512.png');
    const calls = ['video', 'image'].map(kind => ({
        id: 'mixed-' + kind, name: kind === 'image' ? picture.name : clipTool.name, args: JSON.stringify({ prompt: 'a ' + kind }),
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
        await expect(page.locator(`[data-tool-card="${picture.name}"] img`)).toBeVisible();
        return route.fulfill({ status: 402, json: { mediaError: 'OpenRouter HTTP 402: Insufficient credits.' } });
    });
    await page.goto('/__or3-tool-cards-test?scenario=media-mixed');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 60000 });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.locator('.chat-settings-popover');
    await settings.getByRole('button', { name: 'Plugins & Connectors', exact: true }).click();
    await settings.getByRole('button', { name: /^Media/ }).click();
    await expect(settings.getByRole('switch', { name: 'Select all', exact: true })).toBeChecked();
    await settings.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    await input.fill('Make an image and an unrelated video');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect(page.getByText('Finished mixed batch').first()).toBeVisible({ timeout: 20000 });
    const failure = page.locator(`[data-tool-card="${clipTool.name}"]`);
    await expect(failure.locator('summary')).toHaveText('Video · Insufficient credits');
    await expect(failure.getByText(/Check your OpenRouter credits/)).toBeHidden();
    await failure.locator('summary').click();
    await expect(failure.getByText(/Check your OpenRouter credits/)).toBeVisible();
    await expect(failure.getByText(/HTTP 402/)).toBeVisible();
    await page.reload();
    await expect(page.locator(`[data-tool-card="${picture.name}"] img`)).toBeVisible({ timeout: 20000 });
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
        [1, 2, 3].map(i => ({ name: picture.name, args: { prompt: 'attempt ' + i } })),
        [{ name: 'get_media_model_rules', args: { kind: 'video' } },
            { name: clipTool.name, args: { prompt: 'clip' } }],
        [{ name: picture.name, args: { prompt: 'override', model: picture.defaultModel } }],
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
    await expect(settings.getByRole('switch', { name: 'Select all', exact: true })).toBeChecked();
    await settings.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    for (const [index, text] of ['Find Nano Banana', 'Default to Banana', 'Default to Veo', 'Draw', 'Animate', 'Use ' + picture.defaultModel + ' once'].entries()) {
        if (index === 3) {
            expect(lists).toEqual(['image', 'video']);
            await page.reload();
            await expect(input).toBeVisible({ timeout: 30000 });
        }
        await input.fill(text);
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        await expect(page.getByText('Done turn ' + (index + 1), { exact: false }).first()).toBeVisible({ timeout: 15000 });
        if (index === 3) await expect(page.getByText('Image · Insufficient credits').first()).toBeVisible();
    }
    expect(posts).toEqual([banana, veo, picture.defaultModel]);
});

for (const status of [410, 422]) {
    test('stops offering a terminal video after HTTP ' + status + ' even across reload', async ({ page }) => {
        await page.route(router, route => route.fulfill({ json: { data: [] } }));
        let attempts = 0;
        await page.route('**/api/openrouter/media', route => {
            expect(route.request().postDataJSON().recovery).toBe('sealed-job');
            attempts++;
            return route.fulfill({ status, json: { mediaError: 'Job ended' } });
        });
        await page.goto('/__or3-tool-cards-test?scenario=media-closed');
        const button = page.getByRole('button', { name: 'Retrieve existing video' });
        const message = page.getByText(/This video job failed or expired/);
        await expect(message).toBeVisible({ timeout: 30000 });
        await expect(button).toHaveCount(0);
        await page.reload();
        await expect(message).toBeVisible({ timeout: 20000 });
        await expect(button).toHaveCount(0);
        expect(attempts).toBe(1);
    });
}

test('only auto-retrieves once on a transient failure, leaving a manual recovery action', async ({ page }) => {
    await page.route(router, route => route.fulfill({ json: { data: [] } }));
    let attempts = 0;
    await page.route('**/api/openrouter/media', route => {
        expect(route.request().postDataJSON()).toMatchObject({ recovery: 'sealed-job', args: {}, refs: {} });
        attempts++;
        return route.fulfill({ status: 503, headers: { 'Retry-After': '300' }, json: { mediaError: 'temporary' } });
    });
    await page.goto('/__or3-tool-cards-test?scenario=media-closed');
    await expect(page.getByText(/Could not retrieve this video/)).toBeVisible({ timeout: 30000 });
    expect(attempts).toBe(1);
    await expect(page.getByRole('button', { name: 'Retrieve existing video' })).toBeVisible();
});

for (const [action, text] of [['Edit image', 'Edit the attached image'], ['Animate', 'Animate the attached image'], ['Create variation', 'Create a new variation']] as const) {
    test(action + ' attaches the selected file to a draft without sending', async ({ page }) => {
        await page.route(router, route => route.fulfill({ json: { data: [] } }));
        let paid = 0;
        await page.route('**/api/openrouter/media', route => {
            const body = route.request().postDataJSON();
            if (!body.catalog) paid++;
            return route.fulfill({ json: catalog(body.kind) });
        });
        await page.goto('/__or3-tool-cards-test?scenario=media-actions');
        const photo = page.locator(`[data-tool-card="${picture.name}"]`);
        const button = photo.getByRole('button', { name: 'Modify', exact: true });
        await expect(photo.locator('img')).toBeVisible({ timeout: 30000 });
        await expect(button).toBeVisible();
        await photo.getByRole('button', { name: 'Image options' }).click();
        await page.getByRole('button', { name: 'Show in Files' }).click();
        await expect(page.locator('[data-reveal]')).toHaveText(/^workspace-file-/);
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        const settings = page.locator('.chat-settings-popover');
        await settings.getByRole('button', { name: 'Plugins & Connectors', exact: true }).click();
        await settings.getByRole('button', { name: /^Media/ }).click();
        await expect(settings.getByRole('switch', { name: 'Select all', exact: true })).toBeChecked();
        await settings.getByRole('button', { name: 'Close chat settings', exact: true }).click();
        await expect(button).toBeVisible({ timeout: 7000 });
        const original = await photo.locator('img').elementHandle();
        await button.click();
        await page.getByRole('button', { name: action, exact: true }).click();
        const composer = page.getByRole('textbox', { name: 'Message input' });
        await expect(composer).toContainText(text);
        await expect(composer).toBeFocused();
        // Replacing the preview on a metadata write replays its loading animation.
        expect(await original.evaluate(image => image.isConnected)).toBe(true);
        await expect(page.getByText('portable-result.png', { exact: true }).first()).toBeVisible();
        expect(paid).toBe(0);
    });
}

test('turning on Media after a bird upload drops only the temporary index and edits the original once', async ({ page }) => {
    test.setTimeout(90000);
    const source = readFileSync('public/logos/app-icon-512.png');
    const prompt = 'Make a character sheet based on this bird';
    const followup = 'try again. tool should be available now';
    const reply = 'I do not have an image generation tool available in this chat.';
    let prefix: unknown[] = [];
    let label = '';
    let submissions = 0;
    let turns = 0;
    await page.route(router, async route => {
        if (!route.request().url().includes('/chat/completions'))
            return route.fulfill({ json: { data: [], links: { next: null } } });
        const { messages, tools = [] } = route.request().postDataJSON();
        const last = messages.at(-1);
        const imageTool = tools.some((t: { function: { name: string } }) => t.function.name === picture.name);
        if (last.role === 'user' && turns++ === 0) {
            expect(imageTool).toBe(false);
            const content = JSON.stringify(last.content);
            expect(content).toContain(prompt);
            expect(content).toContain('image.png');
            expect(content).toContain('image/png');
            expect(content).toContain('data:image/');
            label = content.match(/upload:[a-f0-9]{12}/)?.[0] ?? '';
            expect(label).toBeTruthy();
            // Only the current turn may use attachment:N. Every other part of the
            // prefix, including the image bytes and upload label, must match.
            const hint = '[image attachment:1 ' + label + ' image/png 512x512 "image.png"]';
            expect(last.content).toContainEqual({ type: 'text', text: hint });
            prefix = [...messages.slice(0, -1), {
                ...last, content: last.content.map((part: { text?: string }) =>
                    part.text === hint ? { ...part, text: hint.replace(' attachment:1', '') } : part),
            }];
            return route.fulfill({ contentType: 'text/event-stream', body: sseFrame({ content: reply }, 'stop') + 'data: [DONE]\n\n' });
        }
        if (last.role === 'user') {
            expect(imageTool).toBe(true);
            expect(messages.slice(0, prefix.length)).toEqual(prefix);
            expect(JSON.stringify(last.content)).toContain(followup);
            expect(JSON.stringify(last.content)).not.toMatch(/upload:|data:image/);
            return route.fulfill({ contentType: 'text/event-stream', body: toolResponse([{
                name: picture.name, id: 'bird', args: JSON.stringify({ action: 'edit', prompt, references: [label] }),
            }]) });
        }
        return route.fulfill({ contentType: 'text/event-stream', body: sseFrame({ content: 'Character sheet ready.' }, 'stop') + 'data: [DONE]\n\n' });
    });
    await page.route('**/api/openrouter/media', route => {
        const { kind, refs, catalog: list } = route.request().postDataJSON();
        if (list) return route.fulfill({ json: catalog(kind) });
        submissions++;
        expect(refs).toEqual({ [label]: 'data:image/png;base64,' + source.toString('base64') });
        return route.fulfill({ contentType: 'image/png', body: source });
    });
    await page.goto('/__or3-tool-cards-test?scenario=media-followup');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 40000 });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const initial = page.locator('.chat-settings-popover');
    await initial.getByRole('button', { name: 'Plugins & Connectors', exact: true }).click();
    await initial.getByRole('button', { name: /^Media/ }).click();
    const all = initial.getByRole('switch', { name: 'Select all', exact: true });
    await expect(all).toBeChecked();
    await all.click();
    await expect(all).not.toBeChecked();
    await initial.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    await input.fill(prompt);
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
    await (await chooser).setFiles({ name: 'image.png', mimeType: 'image/png', buffer: source });
    const send = page.getByRole('button', { name: 'Send message', exact: true });
    await send.click();
    await expect(page.getByText(reply)).toBeVisible({ timeout: 15000 });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.locator('.chat-settings-popover');
    await settings.getByRole('button', { name: 'Plugins & Connectors', exact: true }).click();
    await settings.getByRole('button', { name: /^Media/ }).click();
    await settings.getByRole('switch', { name: 'Select all', exact: true }).click();
    await settings.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    await input.fill(followup);
    await send.click();
    await expect(page.getByText('Character sheet ready.')).toBeVisible({ timeout: 20000 });
    await expect(page.locator(`[data-tool-card="${picture.name}"] img`)).toHaveCount(1);
    await expect(page.getByText(/Image unavailable|No generation request was sent|upload:[a-f0-9]{12}/)).toHaveCount(0);
    expect(submissions).toBe(1);
    expect(turns).toBe(2);
});

test('AI Settings saves plugin defaults across reloads and applies them to the next chat', async ({ page }) => {
    await page.route(router, route => route.fulfill({ json: { data: [] } }));
    await page.goto('/__or3-tool-cards-test?scenario=media-settings');
    const open = page.getByRole('button', { name: /Default tools/ });
    await open.click({ timeout: 45000 });
    await page.locator('summary').filter({ hasText: 'Media' }).click();
    const images = page.getByRole('switch', { name: picture.label, exact: true });
    const videos = page.getByRole('switch', { name: clipTool.label, exact: true });
    await expect(images).toBeChecked();
    await expect(videos).toBeChecked();
    await videos.click();
    await expect(videos).not.toBeChecked();
    await page.reload();
    await open.click();
    await page.getByPlaceholder('Search tools').fill('Media');
    await expect(videos).not.toBeChecked();
    await expect(images).toBeChecked();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(videos).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await expect(page.locator('#dashboard-ai-tools-row')).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('tool-defaults.png'), animations: 'disabled' });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/__or3-tool-cards-test?scenario=media-new-chat');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.locator('.chat-settings-popover');
    await settings.getByRole('button', { name: 'Plugins & Connectors', exact: true }).click();
    await settings.getByRole('button', { name: /^Media/ }).click();
    await expect(settings.getByRole('switch', { name: 'Enable ' + picture.label })).toBeChecked();
    await expect(settings.getByRole('switch', { name: 'Enable ' + clipTool.label })).not.toBeChecked();
    await expect(settings.getByRole('switch', { name: /Search media models/ })).toBeChecked();
    await page.goto('/__or3-tool-cards-test?scenario=media-settings');
    await open.click();
    await page.locator('summary').filter({ hasText: 'Media' }).click();
    const all = page.getByRole('switch', { name: 'Select all in Media' });
    await all.click();
    await expect(all).toBeChecked();
    await all.click();
    await expect(images).not.toBeChecked();
    await expect(videos).not.toBeChecked();
    await page.getByRole('button', { name: 'Reset tool choices' }).click();
    await expect(images).toBeChecked();
    await expect(videos).toBeChecked();
});
