import { expect, type Locator, type Page, type TestInfo } from '@playwright/test';

export async function measureChatHomeComposer(input: Locator) {
    await expect(input).toBeVisible();
    await expect(input).toBeEditable();
    return input.evaluate(element => ({
        readyMs: Math.round(performance.now()),
        top: element.getBoundingClientRect().top,
    }));
}

export async function submitWithPendingWidget(options: {
    page: Page;
    info: TestInfo;
    composer: Locator;
    pluginId: string;
    baseline: Awaited<ReturnType<typeof measureChatHomeComposer>>;
}) {
    const { page, info, composer, pluginId, baseline } = options;
    const activationUrl = '**/api/plugins/isolation/activation';
    const streamUrl = '**/api/openrouter/stream';
    const routeIsCalendar = (request: { method(): string; postDataJSON(): unknown }) =>
        request.method() === 'POST' && (request.postDataJSON() as { pluginId?: string }).pluginId === pluginId;
    let releaseWidget!: () => void;
    let releaseReply!: () => void;
    const widgetPending = new Promise<void>(resolve => { releaseWidget = resolve; });
    const replyPending = new Promise<void>(resolve => { releaseReply = resolve; });
    const firstReply = 'The local model accepted your first message.';
    const streamResponse = `data: ${JSON.stringify({ choices: [{ delta: { content: firstReply }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
    let submitted = 0;
    await page.route(activationUrl, async route => {
        if (routeIsCalendar(route.request())) await widgetPending;
        await route.continue();
    });
    await page.route(streamUrl, async route => {
        submitted++;
        await replyPending;
        await route.fulfill({
            headers: { 'content-type': 'text/event-stream', 'x-or3-stream-route': '1', 'x-or3-credential-source': 'server' },
            body: streamResponse,
        });
    });
    await page.route('**/api/openrouter/title', route => route.fulfill({ json: { title: 'Chat started with a pending widget' } }));
    await page.emulateMedia({ reducedMotion: 'reduce' });
    try {
        const activation = page.waitForRequest(request => request.url().endsWith('/api/plugins/isolation/activation') && routeIsCalendar(request));
        await page.reload({ waitUntil: 'domcontentloaded' });
        const pending = await measureChatHomeComposer(composer);
        await activation;
        const home = page.getByRole('region', { name: 'Workspace start screen' });
        await expect(home.locator('[aria-busy="true"]')).toHaveCount(2);
        const leavingTransitions = await home.evaluateHandle(element => {
            const transitions: string[] = [];
            const container = element.parentElement!;
            container.addEventListener('transitionrun', (event) => {
                if (event.target === container) transitions.push(event.propertyName);
            });
            return transitions;
        });
        await composer.fill('Can I send while the calendar is loading?');
        await expect(composer).toBeFocused();
        const beforeSubmit = (await composer.boundingBox())!.y;
        const requestSent = page.waitForRequest(request => request.url().endsWith('/api/openrouter/stream') && request.method() === 'POST');
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        await expect(home).toHaveCount(0);
        await requestSent;
        expect(await leavingTransitions.jsonValue()).toEqual([]);
        await leavingTransitions.dispose();
        const afterHide = (await composer.boundingBox())!.y;
        expect(Math.abs(afterHide - beforeSubmit)).toBeLessThan(2);
        await info.attach('composer-timing.json', { contentType: 'application/json', body: JSON.stringify({
            themeDefaultReadyMs: baseline.readyMs,
            homeWithPendingWidgetReadyMs: pending.readyMs,
            themeDefaultComposerTop: baseline.top,
            pendingWidgetComposerTop: pending.top,
            beforeSubmitTop: beforeSubmit,
            homeHiddenBeforeResponseTop: afterHide,
            reducedMotion: true,
            widgetStillPendingWhenStreamRequestStarted: true,
        }, null, 2) });
        releaseReply();
        await expect(page.getByText(firstReply, { exact: true })).toBeVisible();
        expect(submitted).toBe(1);
        const path = info.outputPath('12-first-message-with-widget-pending.png');
        await page.screenshot({ path, animations: 'disabled', style: '[id^="nuxt-devtools"], nuxt-devtools-frame { display: none !important; }' });
        await info.attach('12-first-message-with-widget-pending', { path, contentType: 'image/png' });
    } finally {
        releaseWidget();
        releaseReply();
        await page.unroute(activationUrl);
        await page.unroute(streamUrl);
        await page.emulateMedia({ reducedMotion: 'no-preference' });
    }
}
