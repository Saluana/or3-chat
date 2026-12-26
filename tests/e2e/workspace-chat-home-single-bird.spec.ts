import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { readFileSync } from 'node:fs';
import art from '../../app/components/agents/bird-art.json' with { type: 'json' };
import type { BirdPreference } from '../../shared/agents/types';
import { registerAccount } from './fixtures/workspace-chat-home-account';

test.skip(process.env.OR3_WORKSPACE_CHAT_HOME_E2E !== 'true', 'Run the disposable workspace cloud harness with --chat-home.');
test.use({
    viewport: { width: 1280, height: 900 }, colorScheme: 'dark', deviceScaleFactor: 2,
    launchOptions: async ({ browserName, launchOptions }, use) => {
        await use(browserName === 'chromium' ? {
            ...launchOptions, args: [...(launchOptions.args ?? []), '--enable-unsafe-swiftshader'],
        } : launchOptions);
    },
});
test.describe.configure({ timeout: 150_000 });

type StandIns = {
    or3StandIns: { bridge: { crash(): void }; upgraded?: boolean; upgradedReads?: number; host: { agents: {
        connect(key: string): { displayName: string; avatar?: string; bird?: BirdPreference; status: string };
        request(caller: unknown, request: { method: string; path: string }): Promise<{ status: number; body: unknown }>;
        reset(): void;
    } } };
};

const layout = {
    version: 1,
    rows: [{ id: 'row', columns: 1, cells: [{ id: 'cell', span: 1, blocks: [
        { id: 'group', kind: 'widget', pluginId: 'or3-agents', widgetId: 'agents' },
        { id: 'single', kind: 'widget', pluginId: 'or3-agents', widgetId: 'single-agent' },
    ] }] }],
    grid: [
        { id: 'group', x: 0, y: 0, w: 3, h: 6, fixed: true },
        { id: 'single', x: 3, y: 0, w: 9, h: 6, fixed: true },
    ],
};

// Sample the composited bitmap in the real tile. After presentation WebGL can
// clear its drawing buffer, so canvas.toDataURL() would not reliably capture it.
async function capture(bird: Locator, info: TestInfo, name: string) {
    const path = info.outputPath(name + '.png');
    const png = await bird.screenshot({ path });
    await info.attach(name, { path, contentType: 'image/png' });
    return bird.evaluate(async (_, data) => {
        const shot = new Image();
        shot.src = 'data:image/png;base64,' + data;
        await shot.decode();
        const canvas = document.createElement('canvas');
        const width = canvas.width = 100;
        const height = canvas.height = 100;
        const context = canvas.getContext('2d')!;
        context.drawImage(shot, 0, 0, width, height);
        const pixels = context.getImageData(0, 0, width, height).data;
        let left = width, right = -1, top = height, bottom = -1, red = 0, purple = 0, white = 0, sumY = 0;
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const i = (y * width + x) * 4;
                const r = pixels[i]!, g = pixels[i + 1]!, b = pixels[i + 2]!;
                if (Math.min(r, g, b) > 180) white++;
                if (b > 90 && r > g + 12 && b > r + 22) purple++;
                if (r < 100 || r < g + 45 || r < b + 25) continue;
                left = Math.min(left, x);
                right = Math.max(right, x);
                top = Math.min(top, y);
                bottom = Math.max(bottom, y);
                sumY += y;
                red++;
            }
        }
        return { width: right - left + 1, height: bottom - top + 1, red, purple, white, center: sumY / red };
    }, png.toString('base64'));
}

async function checkBerry(card: Locator, info: TestInfo, name: string) {
    const bird = card.locator('img.strip');
    await expect(bird).toHaveAttribute('src', /berry-full-/);
    await bird.evaluate((img: HTMLImageElement) => img.decode());
    const bounds = await capture(bird, info, name);
    // A contained strip spans almost the full width, but less than 1/11 of the height.
    expect(bounds.height, name).toBeGreaterThan(40);
    expect(bounds.width, name).toBeGreaterThan(40);
    expect(bounds.width, name).toBeLessThan(80);
    expect(bounds.red, name).toBeGreaterThan(1000);
    expect((await bird.boundingBox())!.height).toBeGreaterThan(100);
}

async function openEditor(page: Page, info: TestInfo) {
    const origin = new URL(info.project.use.baseURL!).origin;
    await registerAccount(page.request, origin);
    const { session } = await (await page.request.get('/api/auth/session')).json();
    const workspaceId = session.workspace.id;
    const { revision } = await (await page.request.get('/api/workspaces/home?workspaceId=' + workspaceId)).json();
    const response = await page.request.post('/api/workspaces/home', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation' }, data: { workspaceId, revision, layout },
    });
    expect(response.ok(), await response.text()).toBe(true);
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
    await page.goto('/chat?or3-agents=desktop', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => 'or3StandIns' in window);
    await page.evaluate(() => {
        const { agents } = (window as unknown as StandIns).or3StandIns.host;
        agents.connect('openclaw').displayName = 'strawbz';
        agents.reset();
    });
    await page.locator('details[aria-label^="Stand-ins"] button').getByText('Turn on Agents', { exact: true })
        .evaluate((button: HTMLElement) => button.click());
    const home = page.getByRole('region', { name: 'Single agent', exact: true });
    await expect(home.locator('.name')).toHaveText('Codex', { timeout: 60_000 });
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    const customize = page.getByRole('button', { name: 'Customize start screen', exact: true });
    const editor = page.getByRole('region', { name: 'Customize start screen', exact: true });
    const tile = editor.getByRole('region', { name: 'Single agent', exact: true });
    const done = page.getByRole('toolbar', { name: 'Start screen editing' }).getByRole('button', { name: 'Done', exact: true });
    const choose = async (name: string) => {
        await tile.getByRole('button', { name: /^(Choose|Change) agent$/ }).click();
        const option = page.locator('.picker').getByRole('button', { name, exact: true });
        // Warm the exact asset via the real picker before mounting it in the large tile.
        await option.locator('img').evaluate((img: HTMLImageElement) => img.decode());
        await option.click();
        await expect(option).toBeHidden();
        await expect(tile.locator('.name')).toHaveText(name);
        await page.mouse.move(0, 0);
    };
    await customize.click();
    return { home, editor, tile, choose, done, customize };
}

test('a warmed OpenClaw pose strip shows one large bird after switching agents in Customize and on Home', async ({ page }, info) => {
    await page.addInitScript(() => {
        const get = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...options: unknown[]) {
            if (type === 'webgl2') return null;
            return Reflect.apply(get, this, [type, ...options]);
        } as typeof get;
    });
    const { home, editor, tile, choose, done, customize } = await openEditor(page, info);
    await choose('Codex');
    await choose('strawbz');
    await checkBerry(tile, info, '01-customize');
    await choose('Hermes');
    await expect(tile.locator('img.strip')).toHaveAttribute('src', /barry-full-/);
    // Exercise a missed load notification deterministically on the return trip.
    // The browser still fetches, decodes and paints the unmodified asset.
    await page.evaluate(() => document.addEventListener('load', event => {
        if (event.target instanceof HTMLImageElement && event.target.matches('.single img.strip[src*="berry-full-"]'))
            event.stopImmediatePropagation();
    }, true));
    await choose('strawbz');
    await checkBerry(tile, info, '02-warm-return');
    await expect(done).toBeEnabled();
    await expect(done).toBeInViewport();
    const path = info.outputPath('02-editor-done.png');
    await page.screenshot({
        path, animations: 'disabled',
        style: '[id^="nuxt-devtools"], nuxt-devtools-frame, details[aria-label^="Stand-ins"] { display: none !important; }',
    });
    await info.attach('02-editor-done', { path, contentType: 'image/png' });
    await done.click();
    await expect(editor).toHaveCount(0);
    await expect(home.locator('.name')).toHaveText('strawbz');
    await checkBerry(home, info, '03-home');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await customize.click();
    await checkBerry(tile, info, '04-reopened-reduced-motion');
});

test('Studio starts strawbz idle, blinks and waits 30–60 seconds between pecks in Customize and Home', async ({ page, browserName }, info) => {
    await page.clock.install();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const { home, editor, tile, choose, done } = await openEditor(page, info);
    await choose('strawbz');
    await checkBerry(tile, info, '05-static');
    await expect(tile.locator('canvas')).toHaveCount(0);
    const supported = await page.evaluate(() => !!document.createElement('canvas').getContext('webgl2'));
    if (!supported && browserName === 'webkit') {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await checkBerry(tile, info, '06-no-webgl');
        return;
    }
    expect(supported).toBe(true);
    const canvas = tile.locator('canvas');
    // Start at zero, then advance the actual presentation clock to Studio's contact and blink.
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)));
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    // Shader compilation is asynchronous and its completion poll also uses the clock.
    await expect.poll(async () => {
        if (!await canvas.isVisible()) await page.clock.fastForward(16);
        return canvas.isVisible();
    }, { timeout: 30_000, intervals: [25, 50, 100] }).toBe(true);
    await expect(tile.locator('img.strip')).toBeHidden();
    // The tile shares its phase with the WebP fallback's staggered 20s clock.
    const phase = await canvas.evaluate(el => -parseFloat(getComputedStyle(el).getPropertyValue('--delay')) / 20);
    const contact = Math.round(30_000 * (1 + phase));
    expect(contact).toBeGreaterThanOrEqual(30_000);
    expect(contact).toBeLessThanOrEqual(60_000);
    let elapsed = 0;
    const at = async (ms: number, pose: string) => {
        if (ms > elapsed) await page.clock.fastForward(ms - elapsed);
        elapsed = ms;
        return capture(canvas, info, pose);
    };
    const neutral = await at(0, '06-neutral');
    const early = await at(850, '07-idle');
    const open = await at(3340, '08-open');
    const blink = await at(3560, '09-blink');
    const resting = await at(28_000, '10-idle');
    const peck = await at(contact, '11-peck');
    const recovered = await at(contact + 2000, '12-recovered');
    await page.clock.resume();
    expect(neutral.red).toBeGreaterThan(1000);
    expect(blink.white).toBeLessThan(open.white * 0.6);
    for (const idle of [neutral, early, resting, recovered]) {
        expect(peck.center).toBeGreaterThan(idle.center + 5);
    }
    await choose('Hermes');
    await expect(tile.locator('img.strip')).toHaveAttribute('src', /barry-full-/);
    await expect(canvas).toBeVisible();
    await choose('strawbz');
    await expect(canvas).toBeVisible();
    await done.click();
    await expect(editor).toHaveCount(0);
    await expect(home.locator('.name')).toHaveText('strawbz');
    await expect(home.locator('canvas')).toBeVisible();
    const animate = (animated: boolean) => page.evaluate(enabled => {
        const { agents } = (window as unknown as StandIns).or3StandIns.host;
        agents.connect('openclaw').bird = { mode: 'auto', animated: enabled };
        agents.reset();
    }, animated);
    await animate(false);
    await expect(home.locator('canvas')).toHaveCount(0);
    await expect(home.locator('img.strip')).toHaveCSS('animation-name', 'none');
    await checkBerry(home, info, '13-disabled');
    await animate(true);
    await expect(home.locator('canvas')).toBeVisible();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(home.locator('canvas')).toHaveCount(0);
    await checkBerry(home, info, '14-home-static');
});

test('Hermes keeps its own changing photo, preset and custom hatch across Customize, picker and Home', async ({ page, browserName }, info) => {
    const sent: string[] = [];
    page.on('request', request => sent.push(request.url() + ' ' + (request.postData() ?? '')));
    const { home, editor, tile, choose, done, customize } = await openEditor(page, info);
    await choose('Hermes');
    const hatch = 'custom-12345678-1234-4123-8123-123456789abc';
    const portrait = 'data:image/webp;base64,' + readFileSync('public/agent-birds/' + art.birds.lilac.portrait).toString('base64');
    const photo = await page.evaluate(({ hatch, portrait }) => {
        const mock = (window as unknown as StandIns).or3StandIns;
        const { agents } = mock.host;
        // Only the mock computer answers the portrait read. Older versions return no 3D appearance.
        const request = agents.request.bind(agents);
        agents.request = async (caller, message) => {
            if (message.method === 'GET' && message.path.endsWith('/birds/' + hatch + '/portrait')) {
                if (!mock.upgraded) return { status: 200, body: { birdImage: portrait } };
                mock.upgradedReads = (mock.upgradedReads ?? 0) + 1;
                return { status: 200, body: { birdImage: portrait, birdAppearance: {
                    bodyColor: '#7758bc', hat: 'wingedCap', hatColor: '#795ca7', irises: true, irisColor: '#8451c4',
                } } };
            }
            return request(caller, message);
        };
        const image = document.createElement('canvas');
        image.width = 120;
        image.height = 60;
        const ctx = image.getContext('2d')!;
        ctx.fillStyle = '#dd1414';
        ctx.fillRect(0, 0, 120, 60);
        const agent = agents.connect('hermes');
        agent.avatar = image.toDataURL();
        agent.bird = { mode: 'auto' };
        agents.reset();
        return agent.avatar;
    }, { hatch, portrait });
    const change = (preference: BirdPreference) => page.evaluate(bird => {
        const { agents } = (window as unknown as StandIns).or3StandIns.host;
        agents.connect('hermes').bird = bird;
        agents.reset();
    }, preference);
    const list = editor.locator('.home-agents[data-view="agents"]');
    await expect(list.locator('.agent-identity__name')).toHaveText(['Codex', 'Hermes', 'strawbz']);
    await expect(list.locator('button, .agent-identity__preview, [data-agent]')).toHaveCount(0);
    await expect(list.locator('img.picture')).toHaveAttribute('src', photo);
    await expect(tile.locator('img.picture')).toHaveAttribute('src', photo);
    const photoBounds = await capture(tile.locator('img.picture'), info, '15-auto-photo');
    expect(photoBounds.width).toBeGreaterThan(95);
    expect(photoBounds.height).toBeGreaterThan(47);
    expect(photoBounds.height).toBeLessThan(53);
    await expect(tile.locator('canvas')).toHaveCount(0);
    await change({ mode: 'preset', id: 'quill' });
    await expect(tile.locator('img.strip')).toHaveAttribute('src', /quill-full-/);
    await expect(list.locator('img.picture')).toHaveCount(0);
    const checkPortrait = async (widget: Locator) => {
        const image = widget.locator('img.portrait');
        await expect(image).toBeVisible();
        await expect(image).toHaveAttribute('src', portrait);
        await image.evaluate((img: HTMLImageElement) => img.decode());
        const bounds = await image.evaluate(img => {
            const box = img.getBoundingClientRect();
            const stage = img.parentElement!.getBoundingClientRect();
            return {
                size: box.width, height: box.height, stage: stage.width,
                dx: Math.abs(box.left + box.width / 2 - stage.left - stage.width / 2),
                dy: Math.abs(box.top + box.height / 2 - stage.top - stage.height / 2),
            };
        });
        expect(bounds.stage).toBeGreaterThan(100);
        expect(bounds.size).toBeGreaterThanOrEqual(48);
        expect(bounds.size).toBeLessThanOrEqual(64);
        expect(bounds.height).toBeCloseTo(bounds.size, 0);
        expect(Math.max(bounds.dx, bounds.dy)).toBeLessThan(1);
        await expect(image).toHaveCSS('border-radius', '50%');
    };
    await change({ mode: 'hatched', lastHatch: hatch, animated: true });
    await checkPortrait(tile);
    await expect(tile.locator('canvas')).toHaveCount(0);
    await capture(tile, info, '15-legacy-portrait');
    await expect(list.locator('.bird.portrait')).toHaveCSS('background-image', /data:image\/webp/);
    await tile.getByRole('button', { name: 'Change agent', exact: true }).click();
    const option = page.locator('.picker').getByRole('button', { name: 'Hermes', exact: true });
    const thumbnail = option.locator('img.portrait');
    await expect(thumbnail).toHaveAttribute('src', portrait);
    await expect(thumbnail).toHaveCSS('object-fit', 'cover');
    // WebKit rounds computed dimensions at fractional UI zoom.
    const dimensions = await thumbnail.evaluate(img => {
        const style = getComputedStyle(img);
        return [parseFloat(style.width), parseFloat(style.height)];
    });
    for (const size of dimensions) expect(size).toBeCloseTo(38, 1);
    await option.click();
    await expect(option).toBeHidden();
    await editor.getByRole('button', { name: 'Preview', exact: true }).click();
    await expect(editor.locator('.home-agents[data-view="sample"] .agent-identity__name')).toHaveText(['Codex', 'Hermes', 'OpenClaw']);
    await expect(editor.locator('.single')).toHaveText('Single agent');
    await expect(editor.locator('img.portrait, img.picture, .bird.portrait')).toHaveCount(0);
    await editor.getByRole('button', { name: 'Edit', exact: true }).click();
    await checkPortrait(tile);
    // Restart the mock Mac's actual event stream, keeping the binding, hatch ID,
    // portrait bytes and mounted tile unchanged across the host upgrade.
    await page.evaluate(() => {
        const mock = (window as unknown as StandIns).or3StandIns;
        mock.upgraded = true;
        mock.bridge.crash();
    });
    await page.waitForFunction(() => (window as unknown as StandIns).or3StandIns.upgradedReads === 1);
    const supported = await page.evaluate(() => !!document.createElement('canvas').getContext('webgl2'));
    if (browserName === 'chromium') expect(supported).toBe(true);
    const checkHatch = async (widget: Locator, name: string) => {
        await expect(widget.locator('.name')).toHaveText('Hermes');
        await expect(widget.locator('img.portrait')).toHaveAttribute('src', portrait);
        await expect(widget.locator('img.strip')).toHaveCount(0);
        if (supported) {
            await expect(widget.locator('canvas')).toBeVisible({ timeout: 15_000 });
            expect((await capture(widget.locator('canvas'), info, name)).purple).toBeGreaterThan(350);
        } else await checkPortrait(widget);
    };
    await checkHatch(tile, '16-customize-hatch');
    await done.click();
    await expect(editor).toHaveCount(0);
    await checkHatch(home, '17-home-hatch');
    await page.evaluate(() => {
        const { agents } = (window as unknown as StandIns).or3StandIns.host;
        agents.connect('hermes').status = 'offline';
        agents.reset();
    });
    await expect(home.locator('.face')).toBeDisabled();
    if (supported) {
        await expect(home.locator('.stage.resting.live canvas')).toBeVisible();
        await capture(home, info, '18-sleeping-hatch');
        await home.locator('canvas').dispatchEvent('webglcontextlost');
    }
    await checkPortrait(home);
    await expect(home.locator('img.portrait')).toHaveCSS('object-position', '100% 50%');
    await page.evaluate(() => {
        const { agents } = (window as unknown as StandIns).or3StandIns.host;
        agents.connect('hermes').status = 'connected';
        agents.reset();
    });
    await expect(home.locator('.face')).toBeEnabled();
    await change({ mode: 'auto' });
    await expect(home.locator('img.picture')).toHaveAttribute('src', photo);
    await expect(home.locator('canvas')).toHaveCount(0);
    await change({ mode: 'preset', id: 'raven' });
    await expect(home.locator('img.strip')).toHaveAttribute('src', /raven-full-/);
    await customize.click();
    await expect(tile.locator('img.strip')).toHaveAttribute('src', /raven-full-/);
    expect(sent.filter(request => /custom-12345678|strawbz|#7758bc|data:image\/(webp|png);base64,/.test(request))).toEqual([]);
});
