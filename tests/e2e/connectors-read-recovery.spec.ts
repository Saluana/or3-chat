import { randomUUID } from 'node:crypto';
import { expect, request, test, type Locator, type Page } from '@playwright/test';

const fixture = process.env.OR3_CONNECTORS_E2E_ORIGIN;
const control = process.env.OR3_CONNECTORS_E2E_CONTROL;
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
const dashboard = (page: Page) => page.getByRole('dialog').filter({ has: button(page, 'Close dashboard') });
const connector = (page: Page, name: string) => dashboard(page).getByRole('group', { name, exact: true });
const input = (page: Page) => page.getByRole('textbox', { name: 'Message input' });
async function expectSourceTitleExpanded(message: Locator, title: string) {
    const disclosure = message.locator('details.connector-source');
    await expect(disclosure).toBeVisible();
    await disclosure.locator('summary').click();
    await expect(disclosure.getByText(title, { exact: true })).toBeVisible();
}
const recover = (page: Page) => button(page, 'Sign in and resume read');
const paused = (page: Page) => page.getByText('The submitted read is paused.', { exact: true });
const messages = (page: Page) => page.locator('[data-msg-id]');
const callback = (page: Page) => page.waitForResponse(response => new URL(response.url()).pathname === '/api/connectors/oauth' &&
    response.request().method() === 'GET');

async function openConnectors(page: Page) {
    await page.goto('/chat?dashboard=core%3Aconnectors&page=connectors', { waitUntil: 'domcontentloaded' });
    await expect(dashboard(page)).toBeVisible({ timeout: 30_000 });
}

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    actionTimeout: 15_000, navigationTimeout: 20_000 });
test.setTimeout(150_000);

async function upstream(action?: string): Promise<string[]> {
    const url = new URL('/control', fixture!);
    if (action) url.searchParams.set('action', action);
    const response = await fetch(url, { headers: { 'x-fixture-control': control! } });
    expect(response.ok).toBe(true);
    return (await response.json()).calls;
}

async function signIntoOr3(page: Page, baseURL: string) {
    // The app keeps its real per-account request limits. Give each journey its
    // own owner so successive reloads and callbacks do not share that allowance.
    const bootstrap = await request.newContext({ baseURL });
    const email = `recovery-${randomUUID()}@example.test`;
    const password = 'DisposableConnectors!123';
    const mutation = { origin: baseURL, 'x-or3-cloud-intent': 'mutation' };
    const admin = { origin: baseURL, 'x-or3-admin-intent': 'admin' };
    try {
        const login = await bootstrap.post('/api/basic-auth/sign-in', {
            headers: mutation, data: { email: 'connectors-owner@example.test', password },
        });
        expect(login.ok(), await login.text()).toBe(true);
        const session = await bootstrap.get('/api/auth/session');
        expect(session.ok()).toBe(true);
        const workspaceId = (await session.json()).session.workspace.id;
        const adminLogin = await bootstrap.post('/api/admin/auth/login', {
            headers: admin, data: { username: 'connector-admin', password: 'DisposableConnectorsAdmin!123' },
        });
        expect(adminLogin.ok()).toBe(true);
        const invite = await bootstrap.post('/api/admin/workspace/invites/create', {
            headers: admin, data: { email, workspaceId, role: 'owner' },
        });
        expect(invite.ok(), await invite.text()).toBe(true);
        const inviteToken = new URL((await invite.json()).invite.inviteUrl, baseURL).searchParams.get('invite');
        const registration = await page.request.post('/api/basic-auth/register', {
            headers: mutation, data: { email, password, confirmPassword: password, inviteToken },
        });
        expect(registration.ok(), await registration.text()).toBe(true);
    } finally { await bootstrap.dispose(); }
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(input(page)).toBeVisible({ timeout: 30_000 });
}

async function addConnector(page: Page, name: string, resource: string) {
    const dialog = dashboard(page);
    await dialog.getByRole('button', { name: /Add a custom connector/ }).click();
    await dialog.getByLabel('Name', { exact: true }).fill(name);
    await dialog.getByLabel('Web address', { exact: true }).fill(fixture + resource);
    await dialog.getByRole('button', { name: 'Sign-in settings' }).click();
    await dialog.getByLabel('Sign-in client ID').fill('fixture-client');
    await dialog.getByLabel('I trust this service', { exact: true }).check();
    await dialog.getByRole('button', { name: 'Add ' + name, exact: true }).click();
    await expect(connector(page, name)).toBeVisible();
}

async function enable(page: Page, name: string) {
    await page.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
    await button(page, /^Plugins & Connectors/).click();
    await page.getByRole('switch', { name: 'Use ' + name + ' in this chat' }).click();
    await button(page, 'Close chat settings').click();
}

async function setupChat(page: Page, baseURL: string, name: string, resource: string) {
    await signIntoOr3(page, baseURL);
    await openConnectors(page);
    await addConnector(page, name, resource);
    // Sign-in happens on the connector's Configure page.
    await connector(page, name).getByRole('button', { name: 'Configure ' + name }).click();
    await connector(page, name).getByRole('button', { name: 'Sign in to ' + name }).click();
    await finishSignIn(page);
    await expect(input(page)).toBeVisible();
    await openConnectors(page);
    await connector(page, name).getByRole('button', { name: 'More for ' + name }).click();
    await page.getByRole('menuitem', { name: 'Test', exact: true }).click();
    await connector(page, name).getByRole('button', { name: 'Configure ' + name }).click();
    // The first successful check turns on every read.
    await expect(connector(page, name).getByRole('combobox', { name: 'Search notes' })).toHaveValue('auto');
    await button(page, 'Close dashboard').click();
    await enable(page, name);
}

async function send(page: Page, text: string) {
    await input(page).fill(text);
    await button(page, 'Send message').click();
}

async function interruptedMessage(page: Page) {
    const row = messages(page).filter({ has: page.locator('.tool-call-indicator') }).last();
    await expect(row).toBeVisible();
    const id = await row.getAttribute('data-msg-id');
    expect(id).toBeTruthy();
    return page.locator('[data-msg-id="' + id + '"]');
}

async function finishSignIn(page: Page) {
    await page.getByRole('link', { name: 'Continue as alice' }).click();
    await expect(page).toHaveURL(/connector-sign-in=connected/);
}
test('mobile reconnect resumes one submitted read and preserves the next draft', async ({ page, baseURL }, info) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    await setupChat(page, baseURL!, 'Team Notes', '/mcp');
    const initialCalls = await upstream();
    // Establish the chat/grant while the credential works.
    await send(page, 'Find the kickoff notes');
    await expect(page.locator('[data-msg-id]').getByText('Finished the notes check.', { exact: true })).toBeVisible();
    expect(await upstream()).toEqual([...initialCalls, 'alice:search_notes']);
    const chat = new URL(page.url()).pathname;
    const resumedCalls: string[] = [];
    let inferenceRequests = 0;
    page.on('request', request => {
        if (new URL(request.url()).pathname === '/api/openrouter/stream') inferenceRequests++;
        if (new URL(request.url()).pathname === '/api/connectors' && request.method() === 'POST') {
            const data = request.postDataJSON();
            if (data?.operation === 'call') resumedCalls.push(data.threadId);
        }
    });

    await upstream('expire-permanently');
    const submitted = 'Find the Friday project decision';
    const draft = 'A newer unsent draft with its own wording';
    await send(page, submitted);
    await expect(recover(page)).toBeVisible();
    const original = await interruptedMessage(page);
    const inferenceBeforeSignIn = inferenceRequests;
    await input(page).fill(draft);
    const filename = 'unsent-reference.png';
    // Delay the browser read used to hash this file so its pending state
    // persists through the sign-in click and any attempted navigation.
    await page.evaluate(name => {
        const original = Blob.prototype.arrayBuffer;
        const hold = Promise.withResolvers<void>();
        Blob.prototype.arrayBuffer = async function () {
            if (this instanceof File && this.name === name) await hold.promise;
            return original.call(this);
        };
        window.addEventListener('release-test-attachment', () => {
            Blob.prototype.arrayBuffer = original;
            hold.resolve();
        }, { once: true });
    }, filename);
    const chooser = page.waitForEvent('filechooser');
    await button(page, 'Add attachments').click();
    const attachment = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jv1sAAAAASUVORK5CYII=', 'base64');
    await (await chooser).setFiles({ name: filename, mimeType: 'image/png', buffer: attachment });
    await expect(button(page, 'Remove image')).toBeVisible();
    // Allow any legacy unload warning to proceed so it cannot mask data loss.
    page.on('dialog', dialog => dialog.accept());
    await recover(page).click();
    await expect(page.getByText('Wait for draft attachments to finish saving or remove files that could not be saved.')).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(chat);
    await expect(recover(page)).toBeEnabled();
    await expect(input(page)).toHaveText(draft);
    await page.evaluate(() => window.dispatchEvent(new Event('release-test-attachment')));
    await expect(async () => {
        if (await recover(page).isVisible()) await recover(page).click();
        await expect(page.getByRole('link', { name: 'Continue as alice' })).toBeVisible({ timeout: 800 });
    }).toPass({ timeout: 15_000 });
    await finishSignIn(page);
    const callbackPage = page.url();
    await expect(input(page)).toHaveText(draft);
    await expect(page.locator('[data-msg-id]').getByText(submitted, { exact: true })).toHaveCount(1);
    await expectSourceTitleExpanded(original, 'Friday decision');
    const preview = page.getByAltText('Uploaded Image 1');
    await expect(preview).toBeVisible();
    const restored = await preview.evaluate(async image =>
        Array.from(new Uint8Array(await (await fetch((image as HTMLImageElement).src)).arrayBuffer())));
    expect(restored).toEqual([...attachment]);
    expect(await upstream()).toEqual([...initialCalls, 'alice:search_notes', 'alice:search_notes']);
    expect(inferenceRequests).toBe(inferenceBeforeSignIn);
    expect(new URL(page.url()).pathname).toBe(chat);
    await page.screenshot({ path: info.outputPath('mobile-recovered.png') });

    await page.goto(callbackPage, { waitUntil: 'domcontentloaded' });
    await expect(input(page)).toHaveText(draft);
    await expectSourceTitleExpanded(original, 'Friday decision');
    await expect(button(page, 'Remove image')).toBeVisible();
    expect(resumedCalls).toEqual([chat.split('/').at(-1), chat.split('/').at(-1)]);
    await button(page, 'Remove image').click();

    await upstream('expire-permanently');
    await send(page, 'Check the architecture notes after a second failure');
    await expect(recover(page)).toBeVisible();
    let refuseResumedRead = true;
    await page.route('**/api/connectors', async route => {
        if (refuseResumedRead && route.request().postDataJSON()?.operation === 'call') {
            refuseResumedRead = false;
            await upstream('expire-permanently');
        }
        await route.continue();
    });
    await recover(page).click();
    await page.getByRole('link', { name: 'Continue as alice' }).click();
    await expect(paused(page)).toBeVisible();
    expect(refuseResumedRead).toBe(false);
    expect(await upstream()).toHaveLength(initialCalls.length + 2);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(paused(page)).toBeVisible();
    await expect(recover(page)).toHaveCount(0);

    await send(page, 'Check the planning notes after cancellation');
    await expect(recover(page)).toBeVisible();
    await button(page, 'Leave read paused').click();
    await expect(paused(page)).toBeVisible();
    await expect(recover(page)).toHaveCount(0);
    expect(await upstream()).toHaveLength(initialCalls.length + 2);

    await send(page, 'Check the notes after declining sign-in');
    await expect(recover(page)).toBeVisible();
    await recover(page).click();
    await expect(page.getByRole('link', { name: 'Continue as alice' })).toBeVisible();
    const authorization = new URL(page.url());
    const denied = new URL(authorization.searchParams.get('redirect_uri')!);
    denied.search = new URLSearchParams({ error: 'access_denied', state: authorization.searchParams.get('state')! }).toString();
    await page.goto(denied.href, { waitUntil: 'domcontentloaded' });
    await expect(paused(page)).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(chat);
    expect(await upstream()).toHaveLength(initialCalls.length + 2);

    await send(page, 'Check the discussion notes after switching accounts');
    await expect(recover(page)).toBeVisible();
    await recover(page).click();
    await page.getByRole('link', { name: 'Continue as bob' }).click();
    await expect(paused(page)).toBeVisible();
    await expect(recover(page)).toHaveCount(0);
    expect(await upstream()).toHaveLength(initialCalls.length + 2);
    expect(resumedCalls).toHaveLength(7);
    await info.attach('read-recovery-observations', {
        contentType: 'application/json',
        body: JSON.stringify({ mobileViewport: page.viewportSize(), upstreamCalls: await upstream(),
            connectorRequests: resumedCalls.length, draft, attachment: filename, repeatedCallback: true, cancel: true, providerDeclined: true, upstreamAccountSwitch: true, secondFailure: true }),
    });
});

test('a canceled browser navigation leaves read sign-in retryable', async ({ page, baseURL }) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    await setupChat(page, baseURL!, 'Retry Notes', '/mcp-retry');
    const initialCalls = await upstream();
    await upstream('expire-permanently');
    await send(page, 'Find the notes after a canceled browser navigation');
    await expect(recover(page)).toBeVisible();
    const original = await interruptedMessage(page);
    const chat = new URL(page.url()).pathname;
    await input(page).fill('Keep this draft through a canceled navigation.');
    const filename = 'recovery-reference.md';
    await page.evaluate(name => {
        const original = File.prototype.slice;
        const hold = Promise.withResolvers<void>();
        File.prototype.slice = function (...args) {
            const slice = original.apply(this, args);
            if (this.name === name) {
                slice.arrayBuffer = async () => {
                    document.documentElement.dataset.importHeld = 'true';
                    await hold.promise;
                    return Blob.prototype.arrayBuffer.call(slice);
                };
            }
            return slice;
        };
        window.addEventListener('release-text-import', () => {
            File.prototype.slice = original;
            hold.resolve();
        }, { once: true });
    }, filename);
    const chooser = page.waitForEvent('filechooser');
    await button(page, 'Add attachments').click();
    await (await chooser).setFiles({ name: filename, mimeType: 'text/markdown', buffer: Buffer.from('Meeting notes') });
    await expect(page.locator('html')).toHaveAttribute('data-import-held', 'true');
    await recover(page).click();
    await expect(page.getByText('Wait for draft attachments to finish saving or remove files that could not be saved.')).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(chat);
    await page.evaluate(() => window.dispatchEvent(new Event('release-text-import')));
    await expect(input(page)).toContainText(filename);
    const reference = input(page).locator('.mention').filter({ hasText: filename });
    const referenceId = await reference.getAttribute('id');
    expect(referenceId).toBeTruthy();

    const dismissed = page.waitForEvent('dialog').then(async dialog => {
        expect(dialog.type()).toBe('beforeunload');
        await dialog.dismiss();
    });
    await page.evaluate(() => window.addEventListener('beforeunload', event => event.preventDefault(), { once: true }));
    await recover(page).click();
    await dismissed;
    expect(new URL(page.url()).pathname).toBe(chat);
    await expect(recover(page)).toBeEnabled();
    await expect(button(page, 'Leave read paused')).toBeEnabled();
    expect(await upstream()).toEqual(initialCalls);
    await recover(page).click();
    await finishSignIn(page);
    await expectSourceTitleExpanded(original, 'Friday decision');
    await expect(input(page)).toContainText('Keep this draft through a canceled navigation.');
    await expect(reference).toHaveAttribute('id', referenceId!);
    expect(await upstream()).toEqual([...initialCalls, 'alice:search_notes']);
});

for (const order of ['oldest', 'newest'] as const) {
    test(`two same-host connector sign-ins complete ${order} callback first`, async ({ page, context, baseURL }) => {
        test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
        await signIntoOr3(page, baseURL!);
        const first = 'First ' + order + ' Notes';
        const second = 'Second ' + order + ' Notes';
        await openConnectors(page);
        await addConnector(page, first, '/mcp-first' + order);
        await addConnector(page, second, '/mcp-second' + order);
        const other = await context.newPage();
        await other.goto('/', { waitUntil: 'domcontentloaded' });
        await expect(input(other)).toBeVisible();
        await openConnectors(other);
        await expect(connector(other, second)).toBeVisible();
        await connector(page, first).getByRole('button', { name: 'Configure ' + first }).click();
        await connector(page, first).getByRole('button', { name: 'Sign in to ' + first }).click();
        await expect(page.getByRole('link', { name: 'Continue as alice' })).toBeVisible();
        await connector(other, second).getByRole('button', { name: 'Configure ' + second }).click();
        await connector(other, second).getByRole('button', { name: 'Sign in to ' + second }).click();
        await expect(other.getByRole('link', { name: 'Continue as bob' })).toBeVisible();
        const outcomes: string[] = [];
        for (const tab of order === 'oldest' ? [page, other] : [other, page]) {
            const response = callback(tab);
            await tab.getByRole('link', { name: tab === page ? 'Continue as alice' : 'Continue as bob' }).click();
            outcomes.push(new URL((await response).headers().location!, baseURL).searchParams.get('connector-sign-in')!);
        }
        expect(outcomes).toEqual(['connected', 'connected']);
        await expect(page).toHaveURL(/connector-sign-in=connected/);
        await expect(input(page)).toBeVisible();
        await openConnectors(page);
        await expect(connector(page, first).getByText('Signed in as alice at Team Notes', { exact: true })).toBeVisible();
        await expect(connector(page, second).getByText('Signed in as bob at Team Notes', { exact: true })).toBeVisible();
    });
}

test('two interrupted chats keep independent offers through a callback', async ({ page, baseURL }) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    const name = 'Parallel Notes';
    await setupChat(page, baseURL!, name, '/mcp-parallel');
    await page.setViewportSize({ width: 1280, height: 900 });
    await send(page, 'First connector chat setup');
    await expect(messages(page).getByText('Finished the notes check.', { exact: true })).toBeVisible();
    const firstPath = new URL(page.url()).pathname;
    const firstTabId = await page.getByRole('tab', { selected: true }).getAttribute('id');
    await button(page, 'New chat').first().click();
    await enable(page, name);
    await send(page, 'Second connector chat setup');
    await expect(messages(page).getByText('Finished the notes check.', { exact: true })).toBeVisible();
    const secondPath = new URL(page.url()).pathname;
    const secondTabId = await page.getByRole('tab', { selected: true }).getAttribute('id');
    expect(secondPath).not.toBe(firstPath);
    async function selectTab(id: string | null, path: string, setupMessage: string) {
        await page.locator('[id="' + id + '"]').click();
        await expect(page).toHaveURL(url => url.pathname === path);
        await expect(messages(page).getByText(setupMessage, { exact: true })).toBeVisible();
    }
    const selectFirst = () => selectTab(firstTabId, firstPath, 'First connector chat setup');
    const selectSecond = () => selectTab(secondTabId, secondPath, 'Second connector chat setup');

    const initialCalls = await upstream();
    await upstream('expire-permanently');
    await selectFirst();
    await send(page, 'First interrupted chat');
    await expect(recover(page)).toBeVisible();
    const firstMessage = await interruptedMessage(page);
    await selectSecond();
    await send(page, 'Second interrupted chat');
    await expect(recover(page)).toBeVisible();
    const secondMessage = await interruptedMessage(page);

    await selectFirst();
    await expect(recover(page)).toBeVisible();
    await selectSecond();
    await recover(page).click();
    await finishSignIn(page);
    await expectSourceTitleExpanded(secondMessage, 'Friday decision');
    expect(new URL(page.url()).pathname).toBe(secondPath);

    await selectFirst();
    await expect(button(page, 'Resume read')).toBeVisible();
    await button(page, 'Leave read paused').click();
    await expect(paused(page)).toBeVisible();
    await expect(firstMessage.getByText('Friday decision', { exact: true })).toHaveCount(0);
    expect(await upstream()).toEqual([...initialCalls, 'alice:search_notes']);
});

test('an unavailable browser handoff keeps the interrupted read actionable', async ({ page, baseURL }) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    await setupChat(page, baseURL!, 'Storage Notes', '/mcp-storage');
    const initialCalls = await upstream();
    await page.evaluate(() => {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
            if (this === sessionStorage) throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
            return set.call(this, key, value);
        };
        window.addEventListener('release-test-storage', () => { Storage.prototype.setItem = set; }, { once: true });
    });
    await upstream('expire-permanently');
    await send(page, 'Find the notes with handoff storage offline');
    await expect(recover(page)).toBeVisible();
    const original = await interruptedMessage(page);
    const chat = new URL(page.url()).pathname;
    await recover(page).click();
    await expect(page.getByText('Browser storage could not save this read. Free up storage and try again.')).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(chat);
    expect(await upstream()).toEqual(initialCalls);
    await page.evaluate(() => window.dispatchEvent(new Event('release-test-storage')));
    await recover(page).click();
    await finishSignIn(page);
    await expectSourceTitleExpanded(original, 'Friday decision');
    expect(await upstream()).toEqual([...initialCalls, 'alice:search_notes']);
});
