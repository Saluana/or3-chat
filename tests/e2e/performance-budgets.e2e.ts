import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

type BrowserMetrics = {
    fcpMs: number;
    lcpMs: number;
    cls: number;
    inpMs: number;
    totalBlockingTimeMs: number;
    domContentLoadedMs: number;
};

const budgets = {
    fcpMs: Number(process.env.OR3_PERF_MAX_FCP_MS || 1_800),
    lcpMs: Number(process.env.OR3_PERF_MAX_LCP_MS || 2_500),
    cls: Number(process.env.OR3_PERF_MAX_CLS || 0.1),
    inpMs: Number(process.env.OR3_PERF_MAX_INP_MS || 200),
    totalBlockingTimeMs: Number(process.env.OR3_PERF_MAX_TBT_MS || 300),
    domContentLoadedMs: Number(process.env.OR3_PERF_MAX_DCL_MS || 2_500),
};

test.skip(
    process.env.OR3_E2E_PERFORMANCE !== 'true',
    'Performance budgets require OR3_E2E_PERFORMANCE=true'
);

test('streaming DOM changes keep inactive UI out of document-wide style invalidation', async ({ page, context }, info) => {
    await context.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1'
        ? route.continue() : route.abort('blockedbyclient'));
    await page.goto('/chat');
    await page.getByRole('textbox', { name: 'Message input' }).waitFor();
    // Exercise the shipped stylesheet independently of any Markdown parser.
    // These are Nuxt UI's public group/utility classes, including an unmatched
    // target to ensure the optimized rule doesn't broaden its focus effect.
    await page.evaluate(() => {
        const fixture = document.createElement('section');
        fixture.id = 'style-scope-fixture';
        fixture.style.cssText = 'position:fixed;top:0;left:0;z-index:9999;background:white;';
        fixture.innerHTML = '<div id="style-scope-content"><span>Initial content</span></div>'
            + '<div class="group/user"><button id="style-user-focus">User focus</button><span id="style-user-target" class="group-has-focus-visible/user:scale-115">Avatar</span></div>'
            + '<div class="group/changelog-version-image"><button id="style-changelog-focus">Changelog focus</button><span id="style-changelog-target" class="group-has-focus-visible/changelog-version-image:scale-105">Image</span></div>'
            + '<span id="style-unmatched-target" class="group-has-focus-visible/user:scale-115">Outside</span>';
        document.body.append(fixture);
    });
    await page.waitForTimeout(300);
    const cdp = await context.newCDPSession(page);
    let tracing = false;
    try {
        await cdp.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline.invalidationTracking', transferMode: 'ReturnAsStream' });
        tracing = true;
        await page.locator('#style-scope-content').evaluate(async element => {
            for (let index = 0; index < 12; index++) {
                const next = document.createElement('span'); next.textContent = `Stream chunk ${index}`;
                element.replaceChildren(next);
                await new Promise(requestAnimationFrame);
            }
        });
        const completed = new Promise<{ stream: string }>(resolve => cdp.once('Tracing.tracingComplete', resolve));
        await cdp.send('Tracing.end');
        tracing = false;
        const { stream } = await completed;
        let trace = '';
        for (;;) {
            const chunk = await cdp.send('IO.read', { handle: stream }); trace += chunk.data;
            if (chunk.eof) break;
        }
        await cdp.send('IO.close', { handle: stream });
        const events = (JSON.parse(trace) as { traceEvents: Array<{ name: string; args?: { data?: {
            nodeName?: string; reason?: string; selectors?: Array<{ selector: string }>;
        } } }> }).traceEvents;
        const styleUpdates = events.filter(event => event.name === 'UpdateLayoutTree').length;
        expect(styleUpdates, 'the trace must observe the mutations being styled').toBeGreaterThan(0);
        const globalInvalidations = events.filter(event => event.name === 'StyleInvalidatorInvalidationTracking'
            && event.args?.data?.nodeName?.startsWith('HTML')
            && event.args.data.reason === 'Invalidation set invalidates subtree'
            && event.args.data.selectors?.some(rule => rule.selector.includes('group-has-focus-visible')));
        const moreInvalidations = events.filter(event => event.name === 'StyleInvalidatorInvalidationTracking'
            && event.args?.data?.selectors?.some(rule => rule.selector.includes('.more-sheet-root')));
        await info.attach('stream-style-scope', { contentType: 'application/json', body: JSON.stringify({
            mutationFrames: 12, styleUpdates, globalInvalidations: globalInvalidations.map(event => event.args!.data),
            moreInvalidations: moreInvalidations.map(event => event.args!.data),
        }) });
        expect(globalInvalidations).toHaveLength(0);
        expect(moreInvalidations, 'the closed mobile sheet must not restyle unrelated controls').toHaveLength(0);
    } finally {
        if (tracing) await cdp.send('Tracing.end').catch(() => {});
        await cdp.detach();
    }

    const scale = (id: string) => page.locator(`#${id}`).evaluate(element => getComputedStyle(element).scale);
    await page.locator('#style-user-focus').focus();
    await expect(page.locator('#style-user-focus')).toBeFocused();
    expect(await page.locator('#style-user-focus').evaluate(element => element.matches(':focus-visible'))).toBe(true);
    await expect.poll(() => scale('style-user-target')).toBe('1.15');
    expect(await scale('style-changelog-target')).toBe('none');
    expect(await scale('style-unmatched-target')).toBe('none');
    await page.keyboard.press('Tab');
    await expect(page.locator('#style-changelog-focus')).toBeFocused();
    await expect.poll(() => scale('style-changelog-target')).toBe('1.05');
    expect(await scale('style-user-target')).toBe('none');
    expect(await scale('style-unmatched-target')).toBe('none');
});

for (const [name, viewport] of [
    ['desktop', { width: 1280, height: 720 }],
    ['mobile', { width: 390, height: 844 }],
] as const) for (const theme of ['blank', 'retro', 'cyberpunk']) {
    test(`initial ${name} ${theme} shell reserves responsive geometry before hydration`, async ({ browser }, testInfo) => {
        const context = await browser.newContext({
            baseURL: String(testInfo.project.use.baseURL),
            viewport,
            javaScriptEnabled: false,
        });
        try {
            await context.addCookies([{ name: 'or3_active_theme', value: theme, domain: '127.0.0.1', path: '/' }]);
            const page = await context.newPage();
            await page.goto('/', { waitUntil: 'load' });
            await page.locator('#main-content').waitFor({ state: 'attached' });
            const geometry = await page.evaluate(() => {
                const rectangle = (id: string) => document.getElementById(id)!.getBoundingClientRect().toJSON();
                const sidebar = getComputedStyle(document.getElementById('sidebar')!);
                const bootProgress = document.querySelector<HTMLElement>('.or3-boot-progress')!;
                return {
                    theme: document.documentElement.dataset.theme,
                    bootProgress: {
                        height: bootProgress.getBoundingClientRect().height,
                        position: getComputedStyle(bootProgress).position,
                    },
                    zoom: Number(getComputedStyle(document.body).zoom),
                    root: rectangle('page-container'),
                    sidebar: rectangle('sidebar'),
                    main: rectangle('main-content'),
                    sidebarWidth: sidebar.width,
                    sidebarMaxWidth: sidebar.maxWidth,
                    directDivs: Array.from(document.querySelectorAll<HTMLElement>('#__nuxt > div')).map((element) => ({
                        id: element.id,
                        empty: element.matches(':empty'),
                        bootProgress: element === bootProgress,
                        rectangle: element.getBoundingClientRect().toJSON(),
                        display: getComputedStyle(element).display,
                        height: getComputedStyle(element).height,
                    })),
                };
            });
            await testInfo.attach('initial-shell-geometry', {
                body: Buffer.from(JSON.stringify({ viewport, theme, geometry }, null, 2)),
                contentType: 'application/json',
            });
            await testInfo.attach('initial-shell', {
                body: await page.screenshot(), contentType: 'image/png',
            });
            // These are the documented theme defaults, including before JS runs.
            const scale = theme === 'blank' ? (name === 'desktop' ? 0.9 : 0.95) : 1;
            expect(geometry.theme).toBe(theme);
            expect(geometry.zoom).toBe(scale);
            expect(geometry.root.width, 'SSR shell must fill the viewport').toBeCloseTo(viewport.width, 0);
            expect(geometry.root.height).toBeCloseTo(viewport.height, 0);
            expect(geometry.root.x).toBeCloseTo(0, 0);
            expect(geometry.root.y, 'empty SSR placeholders must not displace the application').toBeCloseTo(0, 0);
            // The intentional SSR progress bar has a 2px painted height, but
            // must stay out of flow. Empty client placeholders still take no space.
            expect(geometry.bootProgress.position).toBe('fixed');
            expect(geometry.bootProgress.height).toBeCloseTo(2 * scale, 1);
            for (const placeholder of geometry.directDivs.filter((element) => element.empty && !element.bootProgress)) {
                expect(placeholder.display, 'empty client placeholders retain their normal display').toBe('block');
                expect(placeholder.rectangle.height, 'empty client placeholders reserve no content height').toBe(0);
            }
            if (name === 'desktop') {
                expect(parseFloat(geometry.sidebarWidth), 'the default logical width stays 320px').toBeCloseTo(320, 0);
                expect(geometry.sidebar.width, 'scaled desktop width must be reserved before JavaScript').toBeCloseTo(320 * scale, 0);
                expect(geometry.main.x).toBeCloseTo(320 * scale, 0);
                expect(geometry.main.width, 'main content must have its final initial width').toBeCloseTo(viewport.width - 320 * scale, 0);
            } else {
                expect(geometry.sidebar.width, 'mobile drawer must retain full viewport width').toBeCloseTo(viewport.width, 0);
                expect(geometry.main.x).toBeCloseTo(0, 0);
                expect(geometry.main.width).toBeCloseTo(viewport.width, 0);
            }
        } finally {
            await context.close();
        }
    });
}

for (const theme of ['blank', 'retro']) for (const preference of [
    { name: 'wide', width: '480', collapsed: false, expected: 480 },
    { name: 'collapsed', width: '400', collapsed: true, expected: 64 },
    { name: 'oversized', width: '999999', collapsed: false, expected: 480 },
    { name: 'invalid', width: 'not-a-width', collapsed: false, expected: 320 },
]) {
    test(`${theme} ${preference.name} saved sidebar geometry stays stable through hydration`, async ({ page, context }, testInfo) => {
        await page.setViewportSize({ width: 1280, height: 720 });
        await context.addCookies([{ name: 'or3_active_theme', value: theme, domain: '127.0.0.1', path: '/' }]);
        await page.addInitScript(({ theme, preference }) => {
            localStorage.setItem('activeTheme', theme);
            localStorage.setItem('theme', 'light');
            localStorage.setItem('sidebar:width', preference.width);
            localStorage.setItem('sidebar:width:collapsed', String(preference.collapsed));
        }, { theme, preference });
        let resumeScripts!: () => void;
        const scriptsReady = new Promise<void>(resolve => { resumeScripts = resolve; });
        await context.route('**/*', async route => {
            const url = new URL(route.request().url());
            if (url.hostname !== '127.0.0.1') return route.abort();
            if (/\/_nuxt\/.*\.js$/.test(url.pathname)) await scriptsReady;
            return route.continue();
        });
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        page.on('console', message => { if (/hydration/i.test(message.text())) errors.push(message.text()); });
        const geometry = () => page.getByTestId('sidebar').evaluate(element => ({
            sidebar: element.getBoundingClientRect().toJSON(),
            main: document.getElementById('main-content')!.getBoundingClientRect().toJSON(),
        }));
        try {
            await page.goto('/chat?welcome=1', { waitUntil: 'commit' });
            await expect(page.locator('.chat-input-main').first()).toBeVisible();
            const initial = await geometry();
            // Observe real paints across hydration, not just matching endpoints.
            await page.evaluate(() => {
                const widths: number[] = [];
                Object.assign(window, { __sidebarStartupWidths: widths, __sidebarStartupStop: false });
                const sample = () => {
                    widths.push(document.getElementById('sidebar')!.getBoundingClientRect().width);
                    if (!(window as typeof window & { __sidebarStartupStop: boolean }).__sidebarStartupStop) requestAnimationFrame(sample);
                };
                requestAnimationFrame(sample);
            });
            resumeScripts();
            await page.waitForFunction(() => (window as typeof window & { __OR3_APP_INIT_FIRED__?: boolean }).__OR3_APP_INIT_FIRED__ === true);
            await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
            const ready = await geometry();
            const widths = await page.evaluate(() => {
                const target = window as typeof window & { __sidebarStartupStop: boolean; __sidebarStartupWidths: number[] };
                target.__sidebarStartupStop = true;
                return target.__sidebarStartupWidths;
            });
            const report = { theme, preference, initial, ready, widths, errors };
            writeFileSync(testInfo.outputPath('saved-sidebar-geometry.json'), JSON.stringify(report, null, 2));
            await testInfo.attach('saved-sidebar-geometry', { contentType: 'application/json', body: JSON.stringify(report) });
            const expected = preference.expected * (theme === 'blank' ? 0.9 : 1);
            expect(initial.sidebar.width, 'saved geometry applies before application bundles load').toBeCloseTo(expected, 0);
            expect(widths.length).toBeGreaterThan(0);
            expect(Math.max(...widths.map(width => Math.abs(width - expected))), 'hydration never paints the default width over the saved choice').toBeLessThanOrEqual(1);
            expect(ready.sidebar.width).toBeCloseTo(expected, 0);
            expect(ready.main.x).toBeCloseTo(initial.main.x, 0);
            expect(ready.main.width).toBeCloseTo(initial.main.width, 0);
            expect(errors).toEqual([]);
            if (preference.collapsed) {
                await waitForFunctionalChat(page);
                await page.getByRole('button', { name: 'Expand sidebar', exact: true }).click();
                await expect.poll(async () => (await geometry()).sidebar.width).toBeCloseTo(400 * (theme === 'blank' ? 0.9 : 1), 0);
                expect(await page.evaluate(() => localStorage.getItem('sidebar:width'))).toBe('400');
            }
        } finally {
            resumeScripts();
        }
    });
}

for (const theme of ['blank', 'retro', 'cyberpunk']) for (const mode of ['light', 'dark'] as const) for (const dpr of (theme === 'blank' ? [1, 2] : [1])) {
    test(`${theme} ${mode} ${dpr}x mobile startup keeps the composer and navigation stable while JavaScript loads`, async ({ page, context }, testInfo) => {
        await page.setViewportSize({ width: 390, height: 844 });
        const cdp = await context.newCDPSession(page);
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: dpr, mobile: true });
        // The saved choice must win over the device setting before first paint.
        await page.emulateMedia({ colorScheme: mode === 'dark' ? 'light' : 'dark' });
        const colorFrames: Array<{ dark: boolean; classes: string }> = [];
        // Keep evidence outside the document: Vite can replace it when newly
        // discovered dependencies finish optimizing during the first startup.
        await page.exposeFunction('__recordStartupColorFrame', (frame: { dark: boolean; classes: string }) => {
            colorFrames.push(frame);
        });
        await page.addInitScript(mode => {
            if (window !== window.top) return;
            localStorage.setItem('theme', mode);
            const sample = () => {
                void (window as typeof window & {
                    __recordStartupColorFrame: (frame: { dark: boolean; classes: string }) => Promise<void>;
                }).__recordStartupColorFrame({
                    dark: document.documentElement.classList.contains('dark'),
                    classes: document.documentElement.className,
                });
                if (!(window as typeof window & { __OR3_APP_INIT_FIRED__?: boolean }).__OR3_APP_INIT_FIRED__) requestAnimationFrame(sample);
            };
            requestAnimationFrame(sample);
        }, mode);
        await context.addCookies([
            { name: 'or3_active_theme', value: theme, domain: '127.0.0.1', path: '/' },
        ]);
        await page.route(/(?:openrouter\.ai\/|\/api\/openrouter\/)/, route =>
            route.request().method() === 'POST'
                ? route.abort('blockedbyclient')
                : route.fulfill({ json: { data: [] } })
        );
        let resumeScripts!: () => void;
        const scriptsReady = new Promise<void>(resolve => { resumeScripts = resolve; });
        await page.route(/\/_nuxt\/.*\.js(?:\?|$)/, async route => {
            await scriptsReady;
            await route.continue();
        });
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        page.on('console', message => {
            if (/hydration/i.test(message.text())) errors.push(message.text());
        });
        const geometry = () => page.locator('.chat-input-main').first().evaluate(element => {
            const rect = (target: Element | null) => target?.getBoundingClientRect().toJSON() ?? null;
            return {
                dark: document.documentElement.classList.contains('dark'),
                background: getComputedStyle(document.body).backgroundColor,
                composer: rect(element),
                editor: rect(element.querySelector('.chat-input-editor')),
                settings: rect(element.querySelector('[aria-label="Settings"]')),
                navigation: rect(document.querySelector('#main-content [aria-label="Open sidebar"]')),
                artwork: rect(document.querySelector('.chat-empty-artwork')),
            };
        });
        try {
            const navigation = await page.goto('/chat', { waitUntil: 'commit' });
            expect(navigation?.headers()['content-encoding'], 'the rendered page uses negotiated compression').toBe('gzip');
            await expect(page.locator('.chat-input-main').first()).toBeVisible();
            // WebKit's fonts.ready also waits for the held module scripts.
            // Load the visible text faces independently of document completion.
            await page.evaluate(() => Promise.all(
                Array.from(document.querySelectorAll('.chat-input-main, .workspace-chrome-active-label'))
                    .map(element => document.fonts.load(getComputedStyle(element).font))
            ));
            if (theme === 'blank') {
                // Public artwork must paint without waiting for application JS,
                // while the saved preference wins over the opposite device mode.
                const hero = page.locator('.chat-empty-hero:visible');
                await expect(hero).toHaveAttribute('src', mode === 'dark'
                    ? '/bird-on-cloud-dark.webp' : '/bird-on-cloud.webp');
                await expect.poll(() => hero.evaluate(image =>
                    (image as HTMLImageElement).complete &&
                    (image as HTMLImageElement).naturalWidth > 0
                )).toBe(true);
                expect(await hero.evaluate(image => new URL((image as HTMLImageElement).currentSrc).pathname))
                    .toBe(`/chat-artwork/bird-on-cloud${mode === 'dark' ? '-dark' : ''}-${dpr === 1 ? 480 : 960}.webp`);
                const background = page.locator('.chat-empty-background-image:visible');
                await expect.poll(() => background.evaluate(image =>
                    (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0
                )).toBe(true);
                expect(await background.evaluate(image => new URL((image as HTMLImageElement).currentSrc).pathname))
                    .toBe(`/chat-artwork/${mode === 'dark' ? 'blank-chat-bg-dark' : 'blank-chat-background'}-${dpr === 1 ? 768 : 1448}.avif`);
                const artworkRequests = await page.evaluate(() => performance.getEntriesByType('resource')
                    .map(entry => new URL(entry.name).pathname).filter(path => path.startsWith('/chat-artwork/')));
                if (dpr === 1) expect(artworkRequests.some(path => /-1448\./.test(path)), 'phone preloads must wait for the viewport meta').toBe(false);
            }
            const initial = await geometry();
            await testInfo.attach('before-javascript', { body: await page.screenshot({ path: testInfo.outputPath('before-javascript.png') }), contentType: 'image/png' });
            // Require live paint samples before releasing the application.
            await expect.poll(() => colorFrames.length).toBeGreaterThan(0);
            resumeScripts();
            await page.waitForFunction(() => (window as typeof window & { __OR3_APP_INIT_FIRED__?: boolean }).__OR3_APP_INIT_FIRED__ === true);
            await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
            const dismiss = page.getByRole('button', { name: 'Dismiss welcome' });
            if (await dismiss.isVisible()) await dismiss.click();
            const ready = await geometry();
            await testInfo.attach('after-hydration', { body: await page.screenshot({ path: testInfo.outputPath('after-hydration.png') }), contentType: 'image/png' });
            const themeSheets = await page.locator('link[data-theme-stylesheet]').evaluateAll(links =>
                links.map(link => (link as HTMLLinkElement).href));
            expect(themeSheets.length, 'hydration reuses the parsed SSR stylesheet').toBe(new Set(themeSheets).size);
            writeFileSync(testInfo.outputPath('startup-geometry.json'), JSON.stringify({ theme, initial, ready, errors }, null, 2));
            await testInfo.attach('startup-geometry', {
                body: Buffer.from(JSON.stringify({ theme, initial, ready, errors }, null, 2)),
                contentType: 'application/json',
            });
            expect(initial.dark, 'saved color scheme applies before JavaScript bundles').toBe(mode === 'dark');
            expect(ready.dark).toBe(initial.dark);
            if (theme === 'blank') {
                expect(initial.artwork).not.toBeNull();
                expect(ready.artwork!.y, 'early artwork keeps its final position').toBeCloseTo(initial.artwork!.y, 0);
                expect(ready.artwork!.height).toBeCloseTo(initial.artwork!.height, 0);
            }
            await testInfo.attach('hydration-color-frames', { body: Buffer.from(JSON.stringify(colorFrames, null, 2)), contentType: 'application/json' });
            expect(colorFrames.length).toBeGreaterThan(0);
            expect(colorFrames.filter(frame => frame.dark !== initial.dark), 'saved color scheme stays stable throughout hydration').toEqual([]);
            expect(ready.background, 'the surface color must not flash during hydration').toBe(initial.background);
            for (const part of ['composer', 'editor', 'settings', 'navigation'] as const) {
                expect(initial[part], `${part} is present before JavaScript`).not.toBeNull();
                expect(initial[part]!.width, `${part} is visible before JavaScript`).toBeGreaterThan(0);
                for (const dimension of ['x', 'y', 'width', 'height']) {
                    expect(Math.abs(initial[part]![dimension] - ready[part]![dimension]), `${part}.${dimension} stays stable`).toBeLessThanOrEqual(1);
                }
            }
            expect(errors).toEqual([]);
            const input = page.getByRole('textbox', { name: 'Message input' });
            await input.fill('Mobile startup draft');
            await expect(input).toHaveText('Mobile startup draft');
            await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
            await expect(page.getByRole('dialog', { name: 'Navigation', exact: true })).toBeVisible();
        } finally {
            resumeScripts();
        }
    });
}

async function waitForFunctionalChat(page: Page, options: { expectWelcome?: boolean } = {}): Promise<void> {
    // Dev imports can still be optimizing after load; interact with the mounted
    // editor only after its visible DOM and dependency graph are ready.
    await page.waitForFunction(() =>
        (window as typeof window & { __OR3_APP_INIT_FIRED__?: boolean }).__OR3_APP_INIT_FIRED__ === true
    );
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.waitFor({ state: 'visible' });
    await page.waitForLoadState('networkidle');
    await expect(input).toBeVisible();
    // First visits explicitly request the welcome preview. A reload restores
    // the chat view and need not show onboarding again to test sidebar state.
    const dismiss = page.getByRole('button', { name: 'Dismiss welcome' });
    if (options.expectWelcome !== false) {
        await dismiss.waitFor({ state: 'visible' });
    }
    if (await dismiss.isVisible()) {
        await dismiss.click();
    }
    await expect(page.locator('[data-welcome-backdrop]')).toBeHidden();
}

test('attachment rejection remains visible and chat stays usable after shell sizing', async ({ page }, testInfo) => {
    await page.route(/(?:openrouter\.ai\/|\/api\/openrouter\/)/, (route) =>
        route.request().method() === 'POST'
            ? route.abort('blockedbyclient')
            : route.fulfill({ json: { data: [] } })
    );
    await page.goto('/chat?welcome=1');
    await waitForFunctionalChat(page);
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible();
    const chooserPromise = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
    const chooser = await chooserPromise;
    await chooser.setFiles({ name: 'rejected-fixture.zip', mimeType: 'application/zip', buffer: Buffer.from('Disposable unsupported attachment') });
    const notification = page.getByRole('region', { name: 'Notifications (F8)' });
    await expect(notification.getByText('Attachment not accepted', { exact: true })).toBeVisible();
    await expect(notification.getByText('Unsupported file type', { exact: true })).toBeVisible();
    await expect(notification).toBeInViewport({ ratio: 1 });
    await testInfo.attach('client-error-recovery', {
        body: await page.screenshot(), contentType: 'image/png',
    });
    await input.fill('Recovered locally');
    await expect(input).toHaveText('Recovered locally');
    const root = await page.locator('#page-container').boundingBox();
    const viewport = page.viewportSize()!;
    expect(root!.x).toBeCloseTo(0, 0);
    expect(root!.y).toBeCloseTo(0, 0);
    expect(root!.width).toBeCloseTo(viewport.width, 0);
    expect(root!.height, 'the populated application wrapper retains full height after recovery').toBeCloseTo(viewport.height, 0);
});

for (const scale of [80, 90, 100, 120]) for (const motion of ['no-preference', 'reduce'] as const) {
    test(`sidebar drag tracks the pointer at ${scale}% scale with ${motion} motion`, async ({ page, context }, testInfo) => {
        await context.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
        await page.setViewportSize({ width: 1280, height: 720 });
        await page.emulateMedia({ reducedMotion: motion });
        await context.addCookies([{ name: 'or3_active_theme', value: 'blank', domain: '127.0.0.1', path: '/' }]);
        await page.addInitScript(scale => {
            localStorage.setItem('activeTheme', 'blank');
            localStorage.setItem('theme', 'light');
            localStorage.setItem('or3:user-theme-overrides:light', JSON.stringify({ typography: { uiScale: scale } }));
        }, scale);
        await page.goto('/chat?welcome=1');
        await waitForFunctionalChat(page);
        await expect(page.locator('body')).toHaveCSS('zoom', String(scale / 100));
        const sidebar = page.getByTestId('sidebar');
        const handle = page.getByRole('separator', { name: 'Resize sidebar', exact: true });
        const before = (await sidebar.boundingBox())!;
        const box = (await handle.boundingBox())!;
        // WebKit quantizes native pointer coordinates. Use integers for both
        // native movement and the same-task synthetic release below.
        const x = Math.round(box.x + box.width / 2);
        const y = Math.round(box.y + box.height / 2);
        await page.mouse.move(x, y);
        await page.mouse.down();
        const errors: number[] = [];
        try {
            for (let step = 1; step <= 8; step++) {
                await page.mouse.move(x + step * 12, y);
                // Allow the existing coalesced rAF update and one rendered frame.
                await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
                errors.push((await sidebar.boundingBox())!.width - before.width - step * 12);
            }
            // A final move and release can reach the owner before its queued rAF.
            // Keep both standard DOM events in one task to exercise that flush.
            await page.evaluate(({ x, y }) => {
                window.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y, buttons: 1 }));
                window.dispatchEvent(new PointerEvent('pointerup', { clientX: x, clientY: y }));
            }, { x: x + 108, y });
        } finally {
            await page.mouse.up();
        }
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const releaseError = (await sidebar.boundingBox())!.width - before.width - 108;
        await page.waitForTimeout(250);
        const after = (await sidebar.boundingBox())!;
        const stored = await page.evaluate(() => localStorage.getItem('sidebar:width'));
        await testInfo.attach('sidebar-pointer-tracking', { contentType: 'application/json', body: JSON.stringify({ scale, motion, before, errors, releaseError, after, stored }) });
        expect(Math.max(...errors.map(Math.abs)), 'the edge follows each pointer update without a width tween').toBeLessThanOrEqual(1);
        expect(Math.abs(releaseError), 'a final pending update paints without a release tween').toBeLessThanOrEqual(1);
        expect(Math.abs(after.width - before.width - 108), 'screen-pixel movement is preserved at every interface scale').toBeLessThanOrEqual(1);
        await page.reload();
        await waitForFunctionalChat(page, { expectWelcome: false });
        await expect.poll(async () => Math.abs((await sidebar.boundingBox())!.width - after.width), 'the completed drag persists without a release/reload jump').toBeLessThanOrEqual(1);
    });
}

test('sidebar resizing persists through collapse and responsive changes', async ({ page }, testInfo) => {
    await page.route(/(?:openrouter\.ai\/|\/api\/openrouter\/)/, (route) =>
        route.request().method() === 'POST'
            ? route.abort('blockedbyclient')
            : route.fulfill({ json: { data: [] } })
    );
    await page.goto('/chat?welcome=1');
    await waitForFunctionalChat(page);
    const sidebar = page.getByTestId('sidebar');
    const expectLogicalWidth = (width: number) => expect.poll(() => sidebar.evaluate((element, width) =>
        Math.abs(parseFloat(getComputedStyle(element).width) - width), width)).toBeLessThan(0.1);
    const handle = page.getByRole('separator', { name: 'Resize sidebar', exact: true });
    await expect(handle).toHaveAttribute('aria-valuenow', '320');
    await handle.focus();
    await handle.press('ArrowRight');
    await expect(handle).toBeFocused();
    await expect(handle).toHaveAttribute('aria-valuenow', '336');
    await expectLogicalWidth(336);
    await page.reload();
    await waitForFunctionalChat(page, { expectWelcome: false });
    await expect(handle).toHaveAttribute('aria-valuenow', '336');
    await expectLogicalWidth(336);
    await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click();
    await expectLogicalWidth(64);
    await page.getByRole('button', { name: 'Expand sidebar', exact: true }).click();
    await expectLogicalWidth(336);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(async () => Math.abs((await sidebar.boundingBox())!.width - 390)).toBeLessThan(1);
    await expect(sidebar).toHaveAttribute('inert', '');
    const open = page.getByRole('button', { name: 'Open sidebar', exact: true });
    await open.click();
    await expect(sidebar).not.toHaveAttribute('inert', '');
    await expect.poll(() => sidebar.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await testInfo.attach('resized-mobile-sidebar', { body: await page.screenshot(), contentType: 'image/png' });
    await page.keyboard.press('Escape');
    await expect(sidebar).toHaveAttribute('inert', '');
    await expect(open).toBeFocused();
    await page.setViewportSize({ width: 1280, height: 720 });
    await expectLogicalWidth(336);
    await expect(handle).toHaveAttribute('aria-valuenow', '336');
});

test('browser Core Web Vitals stay inside release budgets', async ({
    page,
    context,
}, testInfo) => {
    let metrics: BrowserMetrics | null = null;
    let passed = false;
    const events: Array<Record<string, unknown>> = [];
    const documents: string[] = [];
    const record = (phase: string, event: string, detail: unknown) => {
        events.push({ at: new Date().toISOString(), phase, event, detail });
    };
    const capture = (target: Page, phase: string) => {
        target.on('console', (message) => record(phase, 'console', {
            type: message.type(), text: message.text(),
        }));
        target.on('pageerror', (error) => record(phase, 'pageerror', String(error)));
        target.on('request', (request) => {
            record(phase, 'resource', { url: request.url(), type: request.resourceType() });
            if (phase === 'measurement' && request.isNavigationRequest() && request.frame() === target.mainFrame()) {
                documents.push(request.url());
            }
        });
        target.on('requestfailed', (request) => record(phase, 'requestfailed', {
            url: request.url(), failure: request.failure(),
        }));
        target.on('framenavigated', (frame) => {
            if (frame === target.mainFrame()) record(phase, 'navigation', frame.url());
        });
        target.on('websocket', (socket) => {
            socket.on('framereceived', ({ payload }) => {
                if (String(payload).includes('full-reload')) record(phase, 'reload', String(payload));
            });
        });
    };
    capture(page, 'measurement');
    await page.addInitScript(() => {
        const state = {
            fcpMs: 0,
            lcpMs: 0,
            cls: 0,
            inpMs: 0,
            totalBlockingTimeMs: 0,
            observerErrors: [] as string[],
            layoutShifts: [] as unknown[],
        };
        Object.defineProperty(window, '__or3PerformanceMetrics', {
            value: state,
            configurable: true,
        });

        const observe = (
            type: string,
            callback: (entries: PerformanceEntry[]) => void,
            init: PerformanceObserverInit = { type, buffered: true }
        ) => {
            try {
                new PerformanceObserver((list) => {
                    callback(list.getEntries());
                }).observe(init);
            } catch (error) {
                state.observerErrors.push(`${type}: ${String(error)}`);
                // Unsupported entry types stay at zero and fail the evidence check.
            }
        };
        observe('paint', (entries) => {
            for (const entry of entries) {
                if (entry.name === 'first-contentful-paint') {
                    state.fcpMs = entry.startTime;
                }
            }
        });
        observe('largest-contentful-paint', (entries) => {
            for (const entry of entries) {
                state.lcpMs = entry.startTime;
            }
        });
        observe('layout-shift', (entries) => {
            for (const entry of entries as Array<
                PerformanceEntry & { value?: number; hadRecentInput?: boolean }
            >) {
                if (!entry.hadRecentInput) {
                    state.cls += entry.value || 0;
                    state.layoutShifts.push(entry.toJSON());
                }
            }
        });
        observe('longtask', (entries) => {
            for (const entry of entries) {
                state.totalBlockingTimeMs += Math.max(0, entry.duration - 50);
            }
        });
        observe('event', (entries) => {
            for (const entry of entries) {
                state.inpMs = Math.max(state.inpMs, entry.duration);
            }
        }, {
            type: 'event',
            buffered: true,
            durationThreshold: 16,
        } as PerformanceObserverInit);
    });

    const warmPage = await context.newPage();
    capture(warmPage, 'warmup');
    try {
        // DCL precedes hydration and lazy dependency optimization. Warm the actual
        // mounted UI through any dev reloads, then measure an independent document.
        await warmPage.goto('/', { waitUntil: 'domcontentloaded' });
        await warmPage.waitForFunction(() =>
            (window as typeof window & { __OR3_APP_INIT_FIRED__?: boolean }).__OR3_APP_INIT_FIRED__ === true
            && performance.getEntriesByName('first-contentful-paint').length > 0
        );
        await expect(warmPage.getByRole('textbox', { name: 'Message input' })).toBeVisible();
        await warmPage.waitForLoadState('networkidle');
        record('warmup', 'ready', await warmPage.evaluate(() => ({
            url: location.href, timeOrigin: performance.timeOrigin,
            visibility: document.visibilityState, readyState: document.readyState,
        })));
        await warmPage.close();
        await page.goto('/?performance-gate=1', {
            waitUntil: 'domcontentloaded',
        });
        const measuredTimeOrigin = await page.evaluate(() => performance.timeOrigin);
        await page.waitForFunction(() => {
            const state = (window as typeof window & {
                __or3PerformanceMetrics?: { fcpMs: number; lcpMs: number };
                __OR3_APP_INIT_FIRED__?: boolean;
            });
            return state.__OR3_APP_INIT_FIRED__ === true
                && document.visibilityState === 'visible'
                && (state.__or3PerformanceMetrics?.fcpMs ?? 0) > 0
                && (state.__or3PerformanceMetrics?.lcpMs ?? 0) > 0;
        });
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
        await page.waitForLoadState('networkidle');
        await page.mouse.click(20, 20);
        await page.evaluate(() => new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done()))
        ));
        await expect(page.locator('body')).not.toBeEmpty();
        expect(documents, 'measurement must retain its one fresh document').toHaveLength(1);
        expect(await page.evaluate(() => performance.timeOrigin), 'measured document must not reload').toBe(measuredTimeOrigin);

        metrics = await page.evaluate<BrowserMetrics>(() => {
            const observed = (
                window as typeof window & {
                    __or3PerformanceMetrics: Omit<
                        BrowserMetrics,
                        'domContentLoadedMs'
                    >;
                }
            ).__or3PerformanceMetrics;
            const navigation = performance.getEntriesByType(
                'navigation'
            )[0] as PerformanceNavigationTiming | undefined;
            const fcp = performance.getEntriesByName(
                'first-contentful-paint'
            )[0];
            return {
                ...observed,
                fcpMs: observed.fcpMs || fcp?.startTime || 0,
                domContentLoadedMs:
                    navigation?.domContentLoadedEventEnd ||
                    performance.now(),
            };
        });

        expect(metrics.fcpMs, 'FCP evidence must be observed').toBeGreaterThan(0);
        expect(metrics.lcpMs, 'LCP evidence must be observed').toBeGreaterThan(0);
        expect(
            metrics.domContentLoadedMs,
            'navigation evidence must be observed'
        ).toBeGreaterThan(0);
        expect(metrics.fcpMs, 'First Contentful Paint').toBeLessThanOrEqual(
            budgets.fcpMs
        );
        expect(metrics.lcpMs, 'Largest Contentful Paint').toBeLessThanOrEqual(
            budgets.lcpMs
        );
        expect(metrics.cls, 'Cumulative Layout Shift').toBeLessThanOrEqual(
            budgets.cls
        );
        expect(metrics.inpMs, 'Interaction to Next Paint').toBeLessThanOrEqual(
            budgets.inpMs
        );
        expect(metrics.totalBlockingTimeMs, 'Total Blocking Time').toBeLessThanOrEqual(
            budgets.totalBlockingTimeMs
        );
        expect(
            metrics.domContentLoadedMs,
            'DOM Content Loaded'
        ).toBeLessThanOrEqual(budgets.domContentLoadedMs);
        // Only the complete evidence and budget assertions can qualify this attempt.
        passed = true;
    } catch (error) {
        record('test', 'failure', String(error));
        throw error;
    } finally {
        if (!warmPage.isClosed()) await warmPage.close();
        const diagnostics = await page.evaluate(() => ({
            url: location.href, timeOrigin: performance.timeOrigin,
            visibility: document.visibilityState, readyState: document.readyState,
            observer: (window as typeof window & { __or3PerformanceMetrics?: unknown }).__or3PerformanceMetrics,
            navigation: performance.getEntriesByType('navigation').map((entry) => entry.toJSON()),
            paint: performance.getEntriesByType('paint').map((entry) => entry.toJSON()),
        })).catch((error: unknown) => ({ error: String(error) }));
        const report = {
            schemaVersion: 2,
            generatedAt: new Date().toISOString(),
            commit: process.env.GITHUB_SHA || null,
            browser: testInfo.project.name,
            profile: process.env.NODE_ENV || 'development',
            retry: testInfo.retry,
            repeat: testInfo.repeatEachIndex,
            metrics, budgets, passed, documents, diagnostics, events,
        };
        const outputDir = resolve(process.cwd(), 'output/playwright');
        mkdirSync(outputDir, { recursive: true });
        const filename = `browser-performance-vitals-${testInfo.project.name}-${testInfo.repeatEachIndex}-${testInfo.retry}-${Date.now()}.json`;
        const contents = `${JSON.stringify(report, null, 2)}\n`;
        writeFileSync(resolve(outputDir, filename), contents, 'utf8');
        writeFileSync(testInfo.outputPath('browser-performance-vitals.json'), contents, 'utf8');
        await testInfo.attach('browser-performance-vitals', {
            body: Buffer.from(contents), contentType: 'application/json',
        });
    }
});
