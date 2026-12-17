import { sseFrame, toolResponse } from './fixtures/chat-tool-script';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { openCalendarMember } from './fixtures/workspace-chat-home-member';
import { registerAccount } from './fixtures/workspace-chat-home-account';

test.skip(process.env.OR3_WORKSPACE_CHAT_HOME_E2E !== 'true', 'Use the disposable workspace cloud runner with --chat-home.');
test.beforeEach(async ({ page }) => {
    await page.route('**/api/openrouter/title', route => route.fulfill({ json: { title: 'Widget test' } }));
    await page.route('**/api/openrouter/models', route => route.fulfill({ json: [{
        id: '~openai/gpt-luna-latest', name: 'Fixture model', context_length: 100000, supported_parameters: ['tools'],
        architecture: { input_modalities: ['text'], output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' },
    }] }));
});
test('generated home widget isolates markup, remembers progress and drafts prompts', async ({ page, browser }, info) => {
    test.setTimeout(150_000);
    const origin = new URL(info.project.use.baseURL!).origin;
    await registerAccount(page.request, origin);
    const { session } = await (await page.request.get('/api/auth/session')).json();
    const workspaceId = session.workspace.id;
    const assetId = randomUUID();
    const html = '<script>document.body.textContent="blocked"</script><input><a href="/bad">bad</a>' +
        '<strong data-field="event"></strong><button data-check="email">Launch email</button>';
    const block = { id: randomUUID(), kind: 'generated', assetId, title: 'Launch prep',
        fields: [{ key: 'event', type: 'text', value: 'Studio', label: 'Event' }],
        action: { label: 'Plan launch', prompt: 'Help me launch {{event}}' } };
    const layout = { version: 1, rows: [{ id: 'row', columns: 1, cells: [{ id: 'cell', span: 1, blocks: [block] }] }] };
    const headers = { origin, 'x-or3-cloud-intent': 'mutation' };
    const data = { workspaceId, revision: 0, layout, uploads: [{ id: assetId, data: 'data:text/plain;base64,' + Buffer.from(html).toString('base64') }] };
    const invalid = await page.request.post('/api/workspaces/home', { headers, data: {
        ...data, uploads: [{ id: assetId, data: 'data:text/plain;base64,' + Buffer.alloc(65537, 65).toString('base64') }],
    } });
    expect(invalid.status()).toBe(400);
    const save = await page.request.post('/api/workspaces/home', { headers, data });
    expect(save.ok(), await save.text()).toBe(true);
    expect((await page.request.post('/api/workspaces/home', { headers, data })).status()).toBe(409);
    const media = await page.request.get('/api/workspaces/home-media/' + assetId);
    expect(media.headers()['content-type']).toContain('text/plain');
    expect(await media.text()).toBe(html);
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
    await page.goto('/chat');
    const frame = page.frameLocator('iframe[title="Launch prep"]');
    const check = frame.getByRole('button', { name: /Launch email/ });
    await expect(frame.getByText('Studio')).toBeVisible({ timeout: 60000 });
    await expect(frame.locator('input,a[href],main script')).toHaveCount(0);
    await expect(page.locator('iframe[title="Launch prep"]')).toHaveAttribute('sandbox', 'allow-scripts');
    expect(await frame.locator('main').evaluate(() => {
        try { return window.parent.document.title; } catch { return 'isolated'; }
    })).toBe('isolated');
    await check.click({ timeout: 6000 });
    await expect(check).toHaveAttribute('aria-pressed', 'true');
    // A display scale mismatch can make the sandbox viewport wider than the
    // visible frame. The host must communicate its slot size after a resize.
    const slot = page.locator('iframe[title="Launch prep"]');
    await slot.evaluate(el => { el.style.width = '247px'; });
    await expect.poll(() => frame.locator('main').evaluate(el => el.style.maxWidth)).toBe('247px');
    await expect(check).toHaveAttribute('aria-pressed', 'true');
    await slot.evaluate(el => { el.style.removeProperty('width'); });
    const handle = await slot.elementHandle();
    await slot.evaluate(el => { el.style.transform = 'translateY(200vh)'; });
    await expect(slot).not.toBeInViewport();
    await slot.evaluate(el => { el.style.removeProperty('transform'); });
    await expect(slot).toBeInViewport();
    expect(await handle!.evaluate(el => el.isConnected)).toBe(true);
    await page.getByRole('button', { name: 'Customize start screen', exact: true }).click();
    const editor = page.getByRole('region', { name: 'Customize start screen', exact: true });
    await editor.locator('.tile-grip').first().click({ timeout: 8000 });
    await page.getByRole('toolbar', { name: 'Block tools' }).getByRole('button', { name: 'Settings' }).click({ timeout: 5000 });
    const event = page.getByLabel('Event', { exact: true });
    await event.fill('Orion', { timeout: 5000 });
    await event.press('Tab');
    await page.keyboard.press('Escape');
    await editor.getByRole('button', { name: 'Publish', exact: true }).click({ timeout: 5000 });
    await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish' }).click();
    await expect(editor).toBeHidden();
    await page.reload();
    await expect(frame.getByText('Orion')).toBeVisible({ timeout: 45000 });
    await expect(check).toHaveAttribute('aria-pressed', 'true');
    const composer = page.getByRole('textbox', { name: 'Message input', exact: true });
    await composer.fill('Draft');
    await expect(page.getByRole('button', { name: 'Plan launch' })).toHaveCount(0);
    await page.locator('iframe[title="Launch prep"]').hover();
    await page.getByRole('button', { name: 'Options for Launch prep' }).click();
    await page.getByRole('button', { name: 'Plan launch' }).click();
    await expect(composer).toContainText('Help me launch Orion');
    await expect(composer).toContainText('Draft');
    const admin = await page.request.post('/api/admin/auth/login', {
        headers: { origin, 'x-or3-admin-intent': 'admin' },
        data: { username: 'workspace-e2e-admin', password: 'DisposableAdminE2e!123' },
    });
    expect(admin.ok(), await admin.text()).toBe(true);
    const member = await openCalendarMember({ browser, owner: page, origin, workspaceId });
    try {
        await member.route('**/api/openrouter/models', route => route.fulfill({ json: [] }));
        await member.goto('/chat');
        const memberWidget = member.frameLocator('iframe[title="Launch prep"]');
        await expect(memberWidget.getByText('Orion')).toBeVisible({ timeout: 30000 });
        await expect(memberWidget.getByRole('button', { name: /Launch email/ })).toHaveAttribute('aria-pressed', 'false');
        expect((await member.request.post('/api/workspaces/home', { headers, data })).status()).toBe(403);
    } finally { await member.context().close(); }
    await page.locator('iframe[title="Launch prep"]').hover();
    await page.getByRole('button', { name: 'Options for Launch prep' }).click();
    page.once('dialog', dialog => dialog.accept());
    await page.getByText('Reset my data').click();
    await expect(check).toHaveAttribute('aria-pressed', 'false');
});

test('generated home widget previews in chat before owner publishing', async ({ page }, info) => {
    test.setTimeout(105000);
    const origin = new URL(info.project.use.baseURL!).origin;
    await registerAccount(page.request, origin);
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
    const live = process.env.OR3_TEST_LIVE_RSS === 'true';
    const headline = live ? /bbc\./i : /A fresh headline/;
    let reads = 0;
    const source = { url: 'https://feeds.bbci.co.uk/news/england/london/rss.xml', format: 'feed' };
    await page.route('**/api/workspaces/home-source', route => {
        expect(route.request().postDataJSON().source).toEqual(source);
        reads++;
        if (live) return route.continue();
        return route.fulfill({ json: { rows: [{ title: 'A fresh headline', link: 'https://www.bbc.com/news' }] } });
    });
    const design = { title: 'Daily focus', source, fields: [], html: '<p>One thing at a time.</p><div data-weather="animated"></div>' };
    const requests: string[] = [];
    await page.route('https://geocoding-api.open-meteo.com/**', route => {
        requests.push(route.request().url());
        return route.fulfill({ json: { results: [{ name: 'London', country: 'United Kingdom', latitude: 51.5, longitude: -0.1 }] } });
    });
    await page.route('https://api.open-meteo.com/**', route => {
        requests.push(route.request().url());
        return route.fulfill({ json: {
            current: { temperature_2m: 15, apparent_temperature: 13, time: '2026-12-01T11:00', weather_code: 2, is_day: 1 },
            hourly: { time: [], temperature_2m: [] },
            daily: { time: ['2026-12-01'], temperature_2m_min: [6], temperature_2m_max: [16], weather_code: [2] },
        } });
    });
    let advertised = false;
    let described = false;
    let checked = false;
    let receivedGuide = false;
    let receivedValidation = false;
    await page.route('**/api/openrouter/stream', async route => {
        const request = route.request().postDataJSON();
        const offer = request.tools?.some((tool: { function: { name: string } }) => tool.function.name === 'create_home_widget');
        const routed = request.tools?.some((tool: { function: { name: string } }) => tool.function.name === 'or3_find_or_use');
        if (routed && !described) {
            described = true;
            return route.fulfill({ contentType: 'text/event-stream', body: toolResponse(
                ['create_home_widget', 'get_widget_guide', 'validate_widget'].map(name => ({
                    id: 'discover-' + name, name: 'or3_find_or_use',
                    args: JSON.stringify({ action: 'describe', name }),
                }))) });
        }
        if (!checked) {
            checked = true;
            return route.fulfill({ contentType: 'text/event-stream', body: toolResponse(
                [{ name: 'get_widget_guide', args: { topic: 'animation' } }, { name: 'validate_widget', args: design }]
                    .map(({ name, args }) => ({
                        id: 'check-' + name, name: routed ? 'or3_find_or_use' : name,
                        args: JSON.stringify(routed ? { action: 'call', name, arguments: args } : args),
                    }))) });
        }
        for (const message of request.messages ?? []) {
            if (message.role !== 'tool') continue;
            const content = Array.isArray(message.content)
                ? message.content.map((part: { text?: string }) => part.text).join('')
                : String(message.content);
            if (content.includes('prefers-reduced-motion')) receivedGuide = true;
            if (content.includes('"valid":true')) receivedValidation = true;
        }
        const create = (offer || routed) && !advertised;
        if (create) advertised = true;
        await route.fulfill({ contentType: 'text/event-stream', body: create
            ? toolResponse([design, { title: 'Sibling', fields: [], html: '<strong>Second draft</strong>' }].map((args, index) => ({
                id: 'widget-demo-' + index, name: routed ? 'or3_find_or_use' : 'create_home_widget',
                args: JSON.stringify(routed ? { action: 'call', name: 'create_home_widget', arguments: args } : args),
            })))
            : sseFrame({ content: 'Preview ready.' }, 'stop') + 'data: [DONE]\n\n' });
    });
    await page.goto('/chat');
    const composer = page.getByRole('textbox', { name: 'Message input', exact: true });
    await expect(composer).toBeVisible({ timeout: 45000 });
    await composer.click();
    await page.keyboard.type('Create a daily focus home widget.');
    await page.keyboard.press('Enter');
    await expect.poll(() => advertised, { timeout: 18000 }).toBe(true);
    expect(receivedGuide).toBe(true);
    expect(receivedValidation).toBe(true);
    const widget = page.frameLocator('iframe[title="Daily focus"]').getByText('One thing at a time.');
    await expect(widget).toBeVisible({ timeout: 15000 });
    expect((await (await page.request.get('/api/workspaces/home')).json()).revision).toBe(0);
    const region = page.getByRole('region', { name: 'Daily focus' });
    await expect(region).toHaveCSS('margin-bottom', /^(1[2-9]|2[0-4])px$/);
    await expect(region).toHaveCSS('margin-top', /^(1[2-9]|2[0-4])px$/);
    await expect(page.locator('[data-tool-card]').filter({ has: region })).toHaveAttribute('data-card-chrome', 'none');
    await expect(region.getByText(source.url)).toBeVisible();
    expect(reads).toBe(0);
    await region.getByRole('button', { name: 'Always allow' }).click();
    await expect(region.getByRole('link', { name: headline }).first()).toBeVisible({ timeout: 12000 });
    const previewHeadline = region.getByRole('link', { name: headline }).first();
    await expect(previewHeadline).toHaveCSS('text-align', /^(start|left)$/);
    const previewWeight = await previewHeadline.evaluate(el => getComputedStyle(el).fontWeight);
    expect(reads).toBe(1);
    expect(requests).toEqual([]);
    await page.getByLabel('Weather city', { exact: true }).fill('London');
    await page.getByRole('button', { name: 'Show weather' }).click();
    await expect(region.getByText('Feels like 13°C')).toBeVisible();
    const motion = region.locator('[data-condition="cloud"]');
    await expect(motion).toBeVisible();
    await expect.poll(() => motion.evaluate(el => el.getAnimations({ subtree: true }).some(a => Number(a.currentTime) > 0))).toBe(true);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect.poll(() => motion.evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0);
    expect(requests).toHaveLength(2);
    await page.locator('iframe[title="Daily focus"]').hover();
    await page.getByRole('button', { name: 'Pin Daily focus' }).click();
    await page.getByRole('button', { name: 'Add to home' }).click();
    await expect(page.getByText('Published to workspace home', { exact: true })).toBeVisible();
    // Both previews were generated from revision zero. Pinning the second
    // should preserve the first and use the latest revision for the write.
    await page.locator('iframe[title="Sibling"]').hover();
    await page.getByRole('button', { name: 'Pin Sibling' }).click();
    await page.getByRole('button', { name: 'Add to home' }).click();
    await expect.poll(async () => (await (await page.request.get('/api/workspaces/home')).json()).revision).toBe(2);
    const saved = await (await page.request.get('/api/workspaces/home')).json();
    expect(JSON.stringify(saved.layout)).toContain('Sibling');
    expect(JSON.stringify(saved.layout)).not.toContain('London');
    await page.getByRole('button', { name: 'New chat', exact: true }).first().click();
    const home = page.getByRole('region', { name: 'Workspace start screen' });
    await expect(home.getByText('Feels like 13°C')).toBeVisible({ timeout: 30000 });
    const published = home.frameLocator('iframe[title="Daily focus"]');
    await expect(published.getByText('One thing at a time.')).toBeVisible();
    await expect(published.locator('main')).not.toContainText('London');
    await expect(home.getByRole('link', { name: headline }).first()).toBeVisible({ timeout: 12000 });
    const homeHeadline = home.getByRole('link', { name: headline }).first();
    await expect(homeHeadline).toHaveCSS('text-align', /^(start|left)$/);
    await expect(homeHeadline).toHaveCSS('font-weight', previewWeight);
    await expect(page.locator('iframe[title="Daily focus"]:visible')).toHaveCount(1);
    const frameBeforeTheme = await home.locator('iframe[title="Daily focus"]').elementHandle();
    const readsBeforeTheme = reads;
    const weatherBeforeTheme = requests.length;
    await page.getByRole('button', { name: /Switch to (dark|light) mode/ }).click();
    await expect(homeHeadline).toBeVisible();
    await expect(home.getByText('Feels like 13°C')).toBeVisible();
    expect(await frameBeforeTheme!.evaluate(el => el.isConnected)).toBe(true);
    expect(reads).toBe(readsBeforeTheme);
    expect(requests).toHaveLength(weatherBeforeTheme);
    await page.reload();
    await expect(homeHeadline).toBeVisible({ timeout: 15000 });
    await home.getByRole('button', { name: 'Disconnect' }).click();
    await expect(home.getByRole('button', { name: 'Always allow' })).toBeVisible();
    await expect(home.getByRole('link', { name: headline })).toHaveCount(0);
    await home.getByRole('button', { name: 'Change weather city' }).click();
    await home.getByRole('button', { name: 'Forget city' }).click();
    await expect(home.getByLabel('Weather city', { exact: true })).toHaveValue('');
});

test('a full grid keeps every widget reachable within the frame budget', async ({ page }, info) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width: 1600, height: 1200 });
    const origin = new URL(info.project.use.baseURL!).origin;
    await registerAccount(page.request, origin);
    const { session } = await (await page.request.get('/api/auth/session')).json();
    const assetId = randomUUID();
    const layout = { version: 1, rows: Array.from({ length: 4 }, (_, row) => ({
        id: randomUUID(), columns: 4, cells: Array.from({ length: 4 }, (_, column) => ({
            id: randomUUID(), span: 1, blocks: [{
                kind: 'generated', id: randomUUID(), title: 'Tile ' + (4 * row + column), fields: [], assetId,
            }],
        })),
    })) };
    const save = await page.request.post('/api/workspaces/home', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation' },
        data: { workspaceId: session.workspace.id, revision: 0, layout, uploads: [{
            id: assetId, data: 'data:text/plain;base64,' + Buffer.from('<strong>Ready</strong>').toString('base64'),
        }] },
    });
    expect(save.ok(), await save.text()).toBe(true);
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), b => b.click());
    await page.goto('/chat');
    const home = page.getByRole('region', { name: 'Workspace start screen' });
    const active = home.locator('iframe[title^="Tile "]:visible');
    const waiting = home.getByRole('button', { name: /^Activate Tile / });
    await expect(active).toHaveCount(12, { timeout: 45000 });
    await expect(waiting).toHaveCount(4);
    const target = (await waiting.first().innerText()).replace(/^Activate /, '');
    await waiting.first().click();
    await expect(home.frameLocator('iframe[title="' + target + '"]').getByText('Ready')).toBeVisible();
    await expect(active).toHaveCount(12);
    await expect(waiting).toHaveCount(4);
});
