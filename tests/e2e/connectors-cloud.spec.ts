import { openComposerWarnings } from './fixtures/composer-warnings';
import { connectorScreenshots } from './fixtures/connector-status-screenshots';
import { registerConnectorOwner } from './fixtures/connectors-cloud-owner';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, test, type Browser, type BrowserContext, type Locator, type Page, type Route } from '@playwright/test';
import type { SessionContext } from '../../app/core/hooks/hook-types';
import { cloudConnectorDefinition } from '../../shared/chat/cloud-connectors';
import { readCloudBackupRows, scanCloudBackup } from '../../shared/storage/workspace-archive';

const fixture = process.env.OR3_CONNECTORS_E2E_ORIGIN ?? '';
const control = process.env.OR3_CONNECTORS_E2E_CONTROL ?? '';
const ownerEmail = 'connectors-owner@example.test';
const password = 'DisposableConnectors!123';
const name = 'Team Notes';
const button = (page: Page, text: string | RegExp) => page.getByRole('button', { name: text, exact: true });
const panel = (page: Page) => page.getByRole('dialog').filter({ has: button(page, 'Close dashboard') });
const row = (page: Page) => panel(page).getByRole('group', { name, exact: true });
/** Sign-in and key entry live on each connector's Configure page. */
const openSettings = async (page: Page, label: string) => {
    const connection = panel(page).getByRole('group', { name: label, exact: true });
    await expect(connection).toBeVisible();
    const configure = connection.getByRole('button', { name: 'Configure ' + label, exact: true });
    if (await configure.isVisible()) await configure.click();
};
/** Permission menus are Nuxt UI selects, not native ones. */
const choosePermission = async (select: Locator, label: string) => {
    await select.click();
    await select.page().getByRole('option', { name: label, exact: true }).click();
    await expect(select).toHaveText(label);
};
/** On the list, Test and Disconnect live in each connector's menu. */
const fromMenu = async (page: Page, label: string, item: string) => {
    await panel(page).getByRole('button', { name: 'More for ' + label, exact: true }).click();
    await page.getByRole('menuitem', { name: item, exact: true }).click();
};
const message = (page: Page, text: string | RegExp) => page.locator('[data-msg-id]').getByText(text, { exact: typeof text === 'string' });

async function openConnectors(page: Page) {
    const dismiss = button(page, 'Dismiss welcome');
    await dismiss.click({ timeout: 2500 }).catch(() => undefined);
    await button(page, 'Dashboard').click();
    await panel(page).getByRole('button', { name: 'Connectors', exact: true }).click();
}
async function signInConnector(page: Page, account: string, label = name) {
    const connection = panel(page).getByRole('group', { name: label, exact: true });
    await openSettings(page, label);
    await connection.getByRole('button', { name: 'Sign in to ' + label }).click();
    await page.getByRole('link', { name: 'Continue as ' + account }).click();
    await expect(page.getByText(label + ' connected', { exact: true })).toBeVisible();
    await openConnectors(page);
    await expect(connection.getByRole('status').getByText('Ready', { exact: true })).toBeVisible();
    await expect(connection.getByText('Signed in as ' + account + ' at Team Notes', { exact: true })).toBeVisible();
}
async function closeDashboard(page: Page) {
    await button(page, 'Close dashboard').click();
}
async function enable(page: Page, account: string) {
    await page.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
    await button(page, /^Plugins & Connectors/).click();
    const toggle = page.getByRole('switch', { name: 'Use Team Notes in this chat' });
    await expect(toggle).toHaveAccessibleDescription(new RegExp('Signed in as ' + account + ' at Team Notes'));
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    await button(page, 'Close chat settings').click();
}
const finished = (page: Page) => message(page, 'Finished the notes check.');
const previousChecks = new WeakMap<Page, number>();
async function send(page: Page, question: string) {
    previousChecks.set(page, await finished(page).count());
    await page.getByRole('textbox', { name: 'Message input' }).fill(question);
    await button(page, 'Send message').click();
}
async function done(page: Page) {
    await expect(finished(page)).toHaveCount((previousChecks.get(page) ?? 0) + 1);
    await expect(button(page, 'Stop generation')).toHaveCount(0);
}

test('plan-gated Connectors shows a themed empty state and links to billing', async ({ page, baseURL }, testInfo) => {
    const origin = new URL(baseURL!).origin;
    const login = await page.request.post('/api/basic-auth/sign-in', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation' }, data: { email: ownerEmail, password },
    });
    expect(login.ok(), await login.text()).toBe(true);

    let responseCode = 'cloud_plan_required';
    await page.route('**/api/connectors', async route => {
        if (route.request().method() !== 'POST' || route.request().postDataJSON().operation !== 'list')
            return route.continue();
        await route.fulfill({ status: 402, json: {
            statusMessage: 'Cloud plan required', data: { code: responseCode },
        } });
    });
    const locked = panel(page).getByRole('heading', { name: 'Cloud access required' });
    const plan = panel(page).getByRole('link', { name: 'View Cloud plan' });
    for (const { theme, width, height } of [
        { theme: 'blank', width: 390, height: 844 },
        { theme: 'retro', width: 1280, height: 900 },
    ]) {
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.goto('/chat');
        await openConnectors(page);
        if (theme === 'retro') {
            await panel(page).getByRole('button', { name: 'Settings', exact: true }).click();
            await panel(page).getByRole('button', { name: /^Appearance/ }).click();
            await panel(page).getByRole('tab', { name: 'Theme', exact: true }).click();
            await panel(page).locator('#dashboard-theme-btn-retro').click();
            await panel(page).getByRole('button', { name: 'Connectors', exact: true }).click();
        }
        await page.setViewportSize({ width, height });
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(locked).toBeVisible();
        await expect(plan).toHaveAttribute('href', '/billing');
        await expect(panel(page).getByRole('button', { name: 'Add a custom connector' })).toHaveCount(0);
        await panel(page).screenshot({ path: testInfo.outputPath('connectors-locked-' + theme + '.png') });
    }

    // An identical message with a different code must stay an ordinary error.
    responseCode = 'other_policy';
    await page.goto('/chat');
    await openConnectors(page);
    await expect(panel(page).getByRole('alert')).toHaveText('Cloud plan required');
    await expect(plan).toHaveCount(0);
});

test('Smart tool routing executes built-in and plugin tools in real Cloud background jobs', async ({ page, baseURL }) => {
    test.setTimeout(60_000);
    test.skip(process.env.OR3_CONNECTORS_BACKGROUND_ROUTING !== 'true', 'Requires the background-enabled Cloud harness.');
    const origin = new URL(baseURL!).origin;
    const login = await page.request.post('/api/basic-auth/sign-in', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation' }, data: { email: ownerEmail, password },
    });
    expect(login.ok(), await login.text()).toBe(true);
    await page.goto('/chat');
    await openConnectors(page);
    await panel(page).getByRole('button', { name: 'Settings', exact: true }).click();
    await panel(page).getByRole('button', { name: 'Experimental', exact: true }).click();
    const routing = panel(page).getByRole('switch', { name: 'Smart tool selection' });
    if (!await routing.isChecked()) await routing.click();
    await expect(routing).toBeChecked();
    await closeDashboard(page);
    await page.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
    await button(page, /^Plugins & Connectors/).click();
    const plugins = page.getByRole('switch', { name: 'Use plugins in this chat' });
    if (!await plugins.isChecked()) await plugins.click();
    await expect(plugins).toBeChecked();
    await button(page, 'Close chat settings').click();
    const job = page.waitForResponse(response => new URL(response.url()).pathname === '/api/openrouter/stream' &&
        response.request().method() === 'POST' && response.headers()['content-type']?.includes('application/json'));
    const claim = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/client-tool/claim') && response.ok());
    await send(page, 'Inspect my appearance through the background routing test.');
    const admission = await job;
    expect(admission.ok(), await admission.text()).toBe(true);
    expect(await admission.json()).toMatchObject({ jobId: expect.any(String) });
    expect(await (await claim).json()).toMatchObject({ call: {
        name: 'or3_find_or_use', definition: { function: { name: 'get_appearance' } },
    } });
    await expect(message(page, 'Background appearance checked.')).toBeVisible();
    await expect(button(page, 'Stop generation')).toHaveCount(0);

    const pluginClaim = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/client-tool/claim') && response.ok());
    await send(page, 'Calculate using the routing test plugin.');
    expect(await (await pluginClaim).json()).toMatchObject({ call: {
        name: 'or3_find_or_use', definition: { function: { name: 'fixture_plugin_calculate' } },
    } });
    await expect(message(page, 'Plugin calculator returned 42.')).toBeVisible();
    await expect(button(page, 'Stop generation')).toHaveCount(0);

    await page.reload();
    await expect(message(page, 'Plugin calculator returned 42.')).toBeVisible();
    await send(page, 'Repeat the background routing test.');
    await expect(message(page, 'Background appearance checked again.')).toBeVisible();
});

test('Tool round limit follows AI Settings in Cloud background jobs', async ({ page, baseURL }) => {
    test.setTimeout(90_000);
    test.skip(process.env.OR3_CONNECTORS_BACKGROUND_ROUTING !== 'true', 'Requires the background-enabled Cloud harness.');
    const origin = new URL(baseURL!).origin;
    const login = await page.request.post('/api/basic-auth/sign-in', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation' }, data: { email: ownerEmail, password },
    });
    expect(login.ok(), await login.text()).toBe(true);
    await page.goto('/chat');
    await openConnectors(page);
    await panel(page).getByRole('button', { name: 'Settings', exact: true }).click();
    await panel(page).getByRole('button', { name: /^AI Settings/ }).click();
    const plugins = panel(page).getByRole('switch', { name: 'Enable plugins by default' });
    if (!await plugins.isChecked()) await plugins.click();
    await expect(plugins).toBeChecked();
    await closeDashboard(page);

    const start = async (prompt: string) => {
        const pending = page.waitForResponse(response => new URL(response.url()).pathname === '/api/openrouter/stream' &&
            response.request().method() === 'POST' && response.headers()['content-type']?.includes('application/json'));
        await send(page, prompt);
        const response = await pending;
        expect(response.ok(), await response.text()).toBe(true);
        expect(await response.json()).toMatchObject({ jobId: expect.any(String) });
    };
    await start('Run the sequential Cloud round fixture.');
    await expect(message(page, 'Completed eleven Cloud tool rounds.')).toBeVisible({ timeout: 45_000 });
    await expect(button(page, 'Stop generation')).toHaveCount(0);

    await openConnectors(page);
    await panel(page).getByRole('button', { name: 'Settings', exact: true }).click();
    await panel(page).getByRole('button', { name: /^AI Settings/ }).click();
    await panel(page).getByRole('button', { name: /Tool round limit/ }).click();
    const limit = panel(page).getByRole('textbox', { name: 'Tool round limit' });
    await expect(limit).toHaveValue('');
    await limit.fill('2');
    await panel(page).getByRole('button', { name: 'Save limit' }).click();
    await closeDashboard(page);
    await start('Repeat the sequential Cloud round fixture.');
    await expect(page.getByRole('alert', { name: 'Response failed' })).toBeVisible({ timeout: 30_000 });
    await expect(message(page, 'Completed eleven Cloud tool rounds.')).toHaveCount(1);
});

test('Experimental routing uses the Cloud credential and returns the existing source card', async ({ page, baseURL }, info) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    const origin = new URL(baseURL!).origin;
    const mutation = { origin, 'x-or3-cloud-intent': 'mutation' };
    const login = await page.request.post('/api/basic-auth/sign-in', { headers: mutation, data: { email: ownerEmail, password } });
    expect(login.ok(), await login.text()).toBe(true);
    const { session } = await (await page.request.get('/api/auth/session')).json();
    const headers = { ...mutation, 'x-or3-account': JSON.stringify([session.provider, session.user.id, session.workspace.id]) };
    const connector = (data: Record<string, unknown>) => page.request.post('/api/connectors', { headers, data });
    const added = await connector({ operation: 'add', name: 'Routed Notes', url: fixture + '/mcp-routing', signIn: 'none' });
    expect(added.ok(), await added.text()).toBe(true);
    const { id } = await added.json();
    expect((await connector({ operation: 'test', id })).ok()).toBe(true);

    await page.goto('/chat');
    await openConnectors(page);
    await panel(page).getByRole('button', { name: 'Settings', exact: true }).click();
    await panel(page).getByRole('button', { name: 'Experimental', exact: true }).click();
    const routing = panel(page).getByRole('switch', { name: 'Smart tool selection' });
    if (!await routing.isChecked()) await routing.click();
    await expect(routing).toBeChecked();
    await closeDashboard(page);

    await page.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
    await button(page, /^Plugins & Connectors/).click();
    await expect(page.getByRole('switch', { name: 'Use Routed Notes in this chat' })).toBeChecked();
    await button(page, 'Close chat settings').click();
    const decisions = page.waitForResponse(response => new URL(response.url()).pathname === '/api/openrouter/route-tools');
    await send(page, 'Read Routed Notes with experimental routing.');
    const routed = await decisions;
    expect(routed.ok(), await routed.text()).toBe(true);
    expect(routed.request().headers().authorization).toBeUndefined();
    expect(await routed.json()).toEqual({ decision: { selected: [expect.any(Number)], noTool: false } });
    await done(page);
    await message(page, 'Used Routed Notes').click();
    await expect(message(page, 'Notes published for anyone.')).toBeVisible();
    await info.attach('experimental-cloud-source', { body: await page.screenshot(), contentType: 'image/png' });

    const originalChat = page.url();
    await page.getByRole('button', { name: 'New chat', exact: true }).first().click();
    let rejectedInitialGrant = false;
    const grantUnavailable = async (route: Route) => {
        const request = route.request().postDataJSON();
        if (request.operation !== 'grant' || request.initial !== true) return route.fallback();
        rejectedInitialGrant = true;
        await route.fulfill({ status: 409, json: { statusMessage: 'Fixture connector changed before grant.' } });
    };
    await page.route('**/api/connectors', grantUnavailable);
    try {
        await send(page, 'Continue when a default connector is unavailable.');
        await expect(message(page, 'No connected action was offered.')).toBeVisible();
        expect(rejectedInitialGrant).toBe(true);
    } finally {
        await page.unroute('**/api/connectors', grantUnavailable);
    }
    await page.goto(originalChat);
    await expect(message(page, 'Used Routed Notes')).toBeVisible();

    const admin = await page.request.post('/api/admin/auth/login', { headers: { origin, 'x-or3-admin-intent': 'admin' },
        data: { username: 'connector-admin', password: 'DisposableConnectorsAdmin!123' } });
    expect(admin.ok(), await admin.text()).toBe(true);
    const fastModel = (await (await page.request.get('/api/openrouter/title-model')).json()).model;
    const chooseFastModel = (model: string) => page.request.post('/api/admin/title-model', {
        headers: { origin, 'x-or3-admin-intent': 'admin' }, data: { workspaceId: session.workspace.id, model },
    });
    const changed = await chooseFastModel('@openai/gpt-6-luna');
    expect(changed.ok(), await changed.text()).toBe(true);
    try {
        const direct = page.waitForResponse(response => new URL(response.url()).pathname === '/api/openrouter/route-tools');
        await send(page, 'Read Routed Notes with experimental routing again.');
        const result = await direct;
        expect(result.ok(), await result.text()).toBe(true);
        expect(result.request().headers()['x-or3-openai-key']).toBeUndefined();
        expect(await result.json()).toEqual({ decision: { selected: [expect.any(Number)], noTool: false } });
        await done(page);
        await expect(message(page, 'Used Routed Notes')).toHaveCount(2);


    } finally {
        const restored = await chooseFastModel(fastModel);
        expect(restored.ok(), await restored.text()).toBe(true);
        // Later journeys use the same workspace and exercise the direct tool path.
        await openConnectors(page);
        await panel(page).getByRole('button', { name: 'Settings', exact: true }).click();
        await panel(page).getByRole('button', { name: 'Experimental', exact: true }).click();
        await routing.click();
        await expect(routing).not.toBeChecked();
        const backupPath = '/api/workspaces/backup?workspaceId=' + encodeURIComponent(session.workspace.id);
        await expect.poll(async () => {
            const response = await page.request.get(backupPath);
            expect(response.ok()).toBe(true);
            const archive = new Blob([new Uint8Array(await response.body())]);
            for await (const { table, row } of readCloudBackupRows(archive)) {
                if (table === 'kv' && row.name === 'ai_settings' && typeof row.value === 'string')
                    return JSON.parse(row.value).experimentalToolRouting;
            }
            return undefined;
        }, { timeout: 20_000 }).toBe(false);
        const catalog = await connector({ operation: 'list' });
        expect(catalog.ok(), await catalog.text()).toBe(true);
        const row = (await catalog.json()).connectors.find((row: { id: string }) => row.id === id);
        expect((await connector({ operation: 'remove', id, revision: row.revision })).ok()).toBe(true);
    }
});

async function inviteMember(page: Page, browser: Browser, origin: string, workspaceId: string,
    account: string, watch?: (page: Page) => void) {
    const adminHeaders = { origin, 'x-or3-admin-intent': 'admin' };
    const email = account + '@example.test';
    const invited = await page.request.post('/api/admin/workspace/invites/create', { headers: adminHeaders,
        data: { role: 'editor', email, workspaceId } });
    expect(invited.ok(), await invited.text()).toBe(true);
    const invitation = (await invited.json()).invite;
    const context = await browser.newContext({ baseURL: origin });
    const pageMember = await context.newPage();
    watch?.(pageMember);
    await pageMember.goto(new URL(invitation.inviteUrl, origin).href, { waitUntil: 'domcontentloaded' });
    const form = pageMember.getByRole('dialog', { name: 'Create your account', exact: true });
    await form.getByRole('textbox', { name: 'Email', exact: true }).fill(email);
    await form.getByLabel('Password', { exact: true }).fill(password);
    await form.getByLabel('Confirm password', { exact: true }).fill(password);
    await form.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect.poll(async () => (await (await context.request.get('/api/auth/session')).json()).session?.workspace?.id).toBe(workspaceId);
    await pageMember.goto('/', { waitUntil: 'domcontentloaded' });
    return pageMember;
}

test.setTimeout(180_000);
test.use({ actionTimeout: 15_000, navigationTimeout: 20_000 });
async function captureCloudAdd(page: Page, state: string, target: Locator) {
    const viewport = page.viewportSize()!;
    for (const [device, width, height] of [['desktop', 1440, 1056], ['mobile', 390, 844]] as const) {
        await page.setViewportSize({ width, height });
        await target.scrollIntoViewIfNeeded();
        await expect(target).toBeInViewport();
        await page.screenshot({ path: resolve('test-results/cloud-add', state + '-' + device + '.png'), animations: 'disabled' });
    }
    await page.setViewportSize(viewport);
}

test.describe('Cloud Add', () => {
    test.beforeEach(async ({ page, baseURL }) => {
        test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
        await registerConnectorOwner(page, new URL(baseURL!).origin);
        await page.goto('/');
        await openConnectors(page);
        await panel(page).getByRole('button', { name: /Add a custom connector/ }).click();
    });

    test('validates a personal key, retries the same connector and discovers actions', async ({ page, baseURL }) => {
        const label = 'Personal Notes';
        const key = 'fixture-pasted-key-cloud-2026';
        const form = panel(page).getByRole('form', { name: 'Add a custom connector' });
        const address = form.getByLabel('Web address', { exact: true });
        const keyField = form.locator('input[id$="-key"]');
        const submit = button(page, 'Add ' + label);
        const alert = form.getByRole('alert');
        const { session } = await (await page.request.get('/api/auth/session')).json() as {
            session: SessionContext & { user: { id: string }; workspace: { id: string } };
        };
        const connector = (data: Record<string, unknown>) => page.request.post('/api/connectors', { headers: {
            origin: new URL(baseURL!).origin, 'x-or3-cloud-intent': 'mutation',
            'x-or3-account': JSON.stringify([session.provider, session.user.id, session.workspace.id]),
        }, data });
        const entries = async () => {
            const response = await connector({ operation: 'list' });
            expect(response.ok()).toBe(true);
            const { connectors } = await response.json() as {
                connectors: { id: string; name: string; grant: string | null; revision: string }[];
            };
            return connectors.filter(entry => entry.name === label);
        };
        const custody = async (id: string) => {
            const url = new URL('/control', fixture);
            url.search = new URLSearchParams({ action: 'inspect', user: session.user.id, workspace: session.workspace.id, id }).toString();
            const response = await fetch(url, { headers: { 'x-fixture-control': control } });
            expect(response.ok).toBe(true);
            return response.json();
        };

        await form.getByLabel('Name', { exact: true }).fill(label);
        await address.fill(fixture + '/mcp-setup');
        await form.getByLabel('I trust this service', { exact: true }).check();
        await captureCloudAdd(page, 'key-field', keyField);
        await expect.soft(keyField).toHaveAccessibleName('Your key (optional)');
        await keyField.fill(key);
        await address.fill(fixture + '/mcp-setup/' + key);
        await submit.click();
        await expect(alert).toHaveText('Enter the key separately.');
        expect(await entries()).toHaveLength(0);

        await address.fill(fixture + '/mcp-setup');
        await keyField.fill('incorrect-disposable-key');
        let lostId: string | undefined;
        const loseCreateResponse = async (route: Route) => {
            const input = route.request().postDataJSON() as { operation: string };
            if (input.operation !== 'add' || lostId) return route.fallback();
            const response = await route.fetch();
            expect(response.ok(), await response.text()).toBe(true);
            lostId = (await response.json() as { id: string }).id;
            await route.abort();
        };
        await page.route('**/api/connectors', loseCreateResponse);
        await submit.click();
        await expect(alert).toBeVisible();
        await expect(submit).toBeEnabled();
        await page.unroute('**/api/connectors', loseCreateResponse);
        await submit.click();
        await expect(alert).toHaveText('That key didn’t work. Check it and try again.');
        const failed = await entries();
        expect(failed).toHaveLength(1);
        const { id } = failed[0]!;
        expect(id).toBe(lostId);
        expect(failed[0]!.grant).toBeNull();
        expect(await custody(id)).toBeNull();

        await keyField.fill(key);
        await submit.click();
        const settings = panel(page).getByRole('group', { name: label, exact: true });
        const action = settings.getByRole('combobox', { name: 'Search notes' });
        await expect(settings.getByRole('status').getByText('Ready', { exact: true })).toBeVisible();
        await expect(action).toHaveText('Runs automatically');
        const connected = await entries();
        expect(connected).toHaveLength(1);
        expect(connected[0]?.id).toBe(id);
        expect(connected[0]?.grant).toBeTruthy();
        expect(await custody(id)).toBe('available');

        await button(page, 'Replace key').click();
        const replacement = settings.getByLabel('Key for ' + label, { exact: true });
        await replacement.fill('incorrect-disposable-key');
        await button(page, 'Save new key').click();
        await expect(settings.getByRole('alert')).toHaveText('That key didn’t work. Check it and try again.');
        expect((await entries())[0]?.grant).toBe(connected[0]?.grant);
        await replacement.fill('fixture-rotated-key-cloud-2026');
        await button(page, 'Save new key').click();
        await expect(replacement).toHaveCount(0);
        expect((await entries())[0]?.grant).not.toBe(connected[0]?.grant);
        expect(await custody(id)).toBe('available');
        const { revision, grant } = connected[0]!;
        const stale = await connector({ operation: 'key', id, key, replacement: { revision, grant } });
        expect(stale.status()).toBe(409);
    });

    test('clears the previous origin’s key and trust before submitting a corrected address', async ({ page }) => {
        const label = 'Moved Notes';
        const form = panel(page).getByRole('form', { name: 'Add a custom connector' });
        const address = form.getByLabel('Web address', { exact: true });
        const trust = form.getByLabel('I trust this service', { exact: true });
        const keyField = form.locator('input[id$="-key"]');
        const submit = button(page, 'Add ' + label);
        await form.getByLabel('Name', { exact: true }).fill(label);
        await address.fill(fixture + '/mcp-moved');
        await keyField.fill('incorrect-disposable-key');
        await trust.check();
        await submit.click();
        await expect(form.getByRole('alert')).toHaveText('That key didn’t work. Check it and try again.');

        await address.fill('https://moved-notes.example.test/mcp');
        await expect(keyField).toHaveValue('');
        await expect(trust).not.toBeChecked();
        await expect(submit).toBeDisabled();
        await trust.check();
        const operations: string[] = [];
        await page.route('**/api/connectors', async route => {
            const { operation } = route.request().postDataJSON() as { operation: string };
            operations.push(operation);
            // Fail the browser journey if it tries to send a key to the corrected connector.
            if (operation === 'key') return route.abort();
            await route.continue();
        });
        await submit.click();
        await expect(panel(page).getByRole('group', { name: label, exact: true })).toBeVisible();
        expect(operations).not.toContain('key');
        await button(page, 'Back to Connectors').click();
        await expect(panel(page).getByRole('group', { name: label, exact: true })).toHaveCount(1);
    });

    test('reports a bad public address inline and checks the corrected address', async ({ page }) => {
        const label = 'Public Setup Notes';
        const form = panel(page).getByRole('form', { name: 'Add a custom connector' });
        const address = form.getByLabel('Web address', { exact: true });
        const alert = form.getByRole('alert');
        await form.getByLabel('Name', { exact: true }).fill(label);
        await address.fill(fixture + '/notes-not-found');
        await form.getByRole('radio', { name: /No sign-in needed/ }).check();
        await form.getByLabel('I trust this service', { exact: true }).check();
        await button(page, 'Add ' + label).click();
        await expect(alert).toContainText(label + ' answered, but offers nothing OR3 can use in chat.');
        await captureCloudAdd(page, 'inline-error', alert);

        await address.fill(fixture + '/mcp-addpublic');
        await button(page, 'Add ' + label).click();
        const settings = panel(page).getByRole('group', { name: label, exact: true });
        const ready = settings.getByRole('status').getByText('Ready', { exact: true });
        await expect(ready).toBeVisible();
        await expect(settings.getByRole('combobox', { name: 'Read public notes' })).toHaveText('Runs automatically');
        await captureCloudAdd(page, 'success', ready);
        await button(page, 'Back to Connectors').click();
        await expect(panel(page).getByRole('group', { name: label, exact: true })).toHaveCount(1);
    });
});

// Failure inventory: a fresh device could miss the member's connection (vault custody), the chat's
// connector choice (synced preferences and server grant), or reuse device-local state that it lacks.
test('a Cloud connector set up in one browser works after signing in on a fresh device', async ({ page, browser, baseURL }) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    const origin = new URL(baseURL!).origin;
    const calls = async () => (await (await fetch(new URL('/control', fixture), { headers: { 'x-fixture-control': control } })).json()).calls as string[];
    const owner = await registerConnectorOwner(page, origin);
    await page.goto('/');
    await openConnectors(page);
    await panel(page).getByRole('button', { name: /Add a custom connector/ }).click();
    await panel(page).getByLabel('Name', { exact: true }).fill(name);
    await panel(page).getByLabel('Web address', { exact: true }).fill(fixture + '/mcp');
    await panel(page).getByRole('button', { name: /sign-in settings/i }).click();
    await panel(page).getByLabel('Sign-in client ID').fill('fixture-client');
    await panel(page).getByLabel('I trust this service', { exact: true }).check();
    await panel(page).getByRole('button', { name: 'Add Team Notes', exact: true }).click();
    await signInConnector(page, 'owner');
    // The first successful check turns on every read.
    await fromMenu(page, name, 'Test');
    await expect(row(page).getByText('Not used yet', { exact: true })).toBeVisible();
    await closeDashboard(page);
    await enable(page, 'owner');
    await send(page, 'Search the notes from the first browser');
    await done(page);
    await expect(page).toHaveURL(/\/chat\/[^/?#]+/);
    const chatUrl = page.url();
    const before = (await calls()).length;

    // A second device with no shared storage signs in as the same person.
    const device = await browser.newContext({ baseURL: origin });
    try {
        const second = await device.newPage();
        const login = await device.request.post('/api/basic-auth/sign-in', {
            headers: { origin, 'x-or3-cloud-intent': 'mutation' }, data: owner });
        expect(login.ok(), await login.text()).toBe(true);
        await second.goto(chatUrl, { waitUntil: 'domcontentloaded' });
        await expect(finished(second)).toHaveCount(1, { timeout: 60_000 });

        await openConnectors(second);
        const connection = panel(second).getByRole('group', { name, exact: true });
        await expect(connection.getByRole('status').getByText('Ready', { exact: true })).toBeVisible();
        await expect(connection.getByText('Signed in as owner at Team Notes', { exact: true })).toBeVisible();
        await closeDashboard(second);

        // The chat's choice came along; the connector is used without signing in again.
        await second.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
        await button(second, /^Plugins & Connectors/).click();
        await expect(second.getByRole('switch', { name: 'Use Team Notes in this chat' })).toBeChecked();
        await button(second, 'Close chat settings').click();
        await send(second, 'Search the notes from the second device');
        await done(second);
        expect((await calls()).length).toBe(before + 1);

        // A new chat on the second device starts with the connector off.
        await button(second, 'New chat').first().click();
        await second.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
        await button(second, /^Plugins & Connectors/).click();
        await expect(second.getByRole('switch', { name: 'Use Team Notes in this chat' })).not.toBeChecked();
        await button(second, 'Close chat settings').click();

        // Disconnecting on the second device reaches the first one.
        await openConnectors(second);
        await fromMenu(second, name, 'Disconnect');
        await expect(panel(second).getByRole('group', { name, exact: true }).getByText('Disconnected', { exact: true })).toBeVisible();
        await page.reload();
        await openConnectors(page);
        await expect(row(page).getByText('Disconnected', { exact: true })).toBeVisible();
    } finally {
        await device.close();
        // Later journeys share this workspace's catalog.
        const { session } = await (await page.request.get('/api/auth/session')).json();
        const headers = { origin, 'x-or3-cloud-intent': 'mutation',
            'x-or3-account': JSON.stringify([session.provider, session.user.id, session.workspace.id]) };
        const listed = await (await page.request.post('/api/connectors', { headers, data: { operation: 'list' } })).json();
        for (const entry of listed.connectors.filter((item: { name: string }) => item.name === name))
            await page.request.post('/api/connectors', { headers, data: { operation: 'remove', id: entry.id, revision: entry.revision } });
    }
});

test('Cloud connectors keep separate accounts and recover custody without browser credentials', async ({ page, browser, baseURL }, info) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    const origin = new URL(baseURL!).origin;
    const mutation = { origin, 'x-or3-cloud-intent': 'mutation' };
    const operation = async (action?: string, extra?: Record<string, string>) => {
        const url = new URL('/control', fixture);
        url.search = new URLSearchParams({ ...(action ? { action } : {}), ...extra }).toString();
        const response = await fetch(url, { headers: { 'x-fixture-control': control } });
        expect(response.ok).toBe(true);
        return response.json();
    };
    const session = async (context: BrowserContext) => {
        const response = await context.request.get('/api/auth/session', { timeout: 15_000 });
        expect(response.ok()).toBe(true);
        return (await response.json()).session;
    };
    const connector = async (context: BrowserContext, data: Record<string, unknown>) => {
        const current = await session(context);
        return context.request.post('/api/connectors', { headers: { ...mutation,
            'x-or3-account': JSON.stringify([current.provider, current.user.id, current.workspace.id]) }, data });
    };
    const responseBodies: Promise<string>[] = [];
    const fixtureRequests: string[] = [];
    const connectorResponses: { operation: string; status: number }[] = [];
    function watch(page: Page) {
        page.on('request', request => {
            if (request.url().startsWith(fixture)) fixtureRequests.push(new URL(request.url()).pathname);
        });
        page.on('response', response => {
            const url = new URL(response.url());
            if (url.origin !== origin || !url.pathname.startsWith('/api/')) return;
            if (url.pathname === '/api/connectors')
                connectorResponses.push({ operation: response.request().postDataJSON()?.operation, status: response.status() });
            responseBodies.push(response.allHeaders().then(headers => JSON.stringify(headers)).catch(() => ''));
            const type = response.headers()['content-type'];
            if (!type?.includes('text/event-stream') || url.pathname === '/api/openrouter/stream')
                responseBodies.push(response.text().catch(() => ''));
        });
    }
    watch(page);
    const login = await page.request.post('/api/basic-auth/sign-in', { headers: mutation, data: { email: ownerEmail, password } });
    expect(login.ok(), await login.text()).toBe(true);
    const home = await session(page.context());
    const workspaceId = home.workspace.id as string;
    const backupPath = '/api/workspaces/backup?workspaceId=' + encodeURIComponent(workspaceId);
    async function hasBackedUpRow(tableName: string, matches: (row: Record<string, unknown>) => boolean) {
        const response = await page.request.get(backupPath);
        expect(response.ok()).toBe(true);
        const archive = new Blob([new Uint8Array(await response.body())]);
        for await (const { table, row } of readCloudBackupRows(archive)) {
            if (table === tableName && matches(row)) return true;
        }
        return false;
    }
    const adminHeaders = { origin, 'x-or3-admin-intent': 'admin' };
    const admin = await page.request.post('/api/admin/auth/login', { headers: adminHeaders,
        data: { username: 'connector-admin', password: 'DisposableConnectorsAdmin!123' } });
    expect(admin.ok(), await admin.text()).toBe(true);
    const contexts: BrowserContext[] = [];
    async function member(account: string) {
        const pageMember = await inviteMember(page, browser, origin, workspaceId, account, watch);
        contexts.push(pageMember.context());
        return pageMember;
    }
    const status = async (page: Page) => {
        const response = await connector(page.context(), { operation: 'list' });
        expect(response.ok(), await response.text()).toBe(true);
        return (await response.json()).connectors.find((row: { name: string }) => row.name === name);
    };
    try {
        const draft = await connector(page.context(), { operation: 'add', name: 'Incorrect registration',
            url: fixture + '/mcp', clientId: 'wrong-client' });
        expect(draft.ok()).toBe(true);
        const { id: discarded } = await draft.json();
        const orphan = { user: home.user.id, workspace: workspaceId, id: discarded };
        expect(await operation('seed-interrupted-connection', orphan)).toBe('available');
        await page.goto('/', { waitUntil: 'domcontentloaded' });
        await openConnectors(page);
        const draftRow = panel(page).getByRole('group', { name: 'Incorrect registration', exact: true });
        await fromMenu(page, 'Incorrect registration', 'Retry disconnecting');
        await expect.poll(() => operation('inspect', orphan)).toBe('deleted');
        await draftRow.getByRole('button', { name: 'Configure Incorrect registration', exact: true }).click();
        await draftRow.getByRole('button', { name: 'Remove Incorrect registration', exact: true }).click();
        await draftRow.getByRole('button', { name: 'Remove Incorrect registration', exact: true }).click();
        await expect(draftRow).toHaveCount(0);
        await closeDashboard(page);
        await openConnectors(page);
        await panel(page).getByRole('button', { name: /Add a custom connector/ }).click();
        await panel(page).getByLabel('Name', { exact: true }).fill(name);
        await panel(page).getByLabel('Web address', { exact: true }).fill(fixture + '/mcp');
        await panel(page).getByRole('button', { name: /sign-in settings/i }).click();
        await panel(page).getByLabel('Sign-in client ID').fill('fixture-client');
        await panel(page).getByLabel('I trust this service', { exact: true }).check();
        await panel(page).getByRole('button', { name: 'Add Team Notes', exact: true }).click();
        await signInConnector(page, 'owner');
        expect(await operation('calendar-hint', { readOnly: 'true' })).toBe(true);
        await fromMenu(page, name, 'Test');
        await expect(row(page).getByText('Not used yet', { exact: true })).toBeVisible();
        await row(page).getByRole('button', { name: 'Configure Team Notes' }).click();
        // The first successful check turns on every read.
        await expect(row(page).getByRole('combobox', { name: 'Search notes' })).toHaveText('Runs automatically');
        await expect(row(page).getByRole('combobox', { name: 'Read private notes' })).toHaveText('Runs automatically');
        await expect(row(page).getByRole('combobox', { name: /Send invitations/ })).toHaveCount(0);
        expect(await operation('calendar-hint', { readOnly: 'false' })).toBe(true);
        await row(page).getByRole('button', { name: 'Test Team Notes' }).click();
        await expect(row(page).getByRole('combobox', { name: /Send invitations/ })).toHaveText('Ask first');
        // Reads start on; the owner turns Find times off to prove proposals respect it.
        const findTimes = row(page).getByRole('combobox', { name: 'Find times', exact: true });
        await choosePermission(findTimes, 'Disabled');

        const alice = await member('alice');
        const bob = await member('bob');
        await openConnectors(alice);
        await openConnectors(bob);
        await expect(panel(bob).getByRole('button', { name: /Add a custom connector/ })).toHaveCount(0);
        await openSettings(alice, name);
        await row(alice).getByRole('button', { name: 'Sign in to Team Notes' }).click();
        const initialRevision = (await status(page)).revision;
        expect((await connector(page.context(), { operation: 'test', id: (await status(page)).id })).ok()).toBe(true);
        expect((await status(page)).revision).toBe(initialRevision);
        await alice.getByRole('link', { name: 'Continue as alice' }).click();
        await expect(alice.getByText(name + ' connected', { exact: true })).toBeVisible();
        await openConnectors(alice);
        await signInConnector(bob, 'bob');
        await connectorScreenshots(alice, 'cloud-dashboard', row(alice).getByText('Signed in as alice at Team Notes', { exact: true }));
        const aliceRow = await status(alice), bobRow = await status(bob);
        expect(aliceRow.account).toBe('alice at Team Notes');
        expect(bobRow.account).toBe('bob at Team Notes');
        expect(aliceRow.grant).not.toBe(bobRow.grant);
        const aliceSession = await session(alice.context());
        const bobSession = await session(bob.context());
        const vaultScope = { user: aliceSession.user.id, workspace: workspaceId, id: aliceRow.id };
        expect(await operation('inspect', vaultScope)).toBe('available');
        expect(await operation('inspect', { ...vaultScope, user: bobSession.user.id })).toBe('available');

        await closeDashboard(alice);
        await closeDashboard(bob);
        await enable(alice, 'alice');
        await send(alice, 'Read private notes');
        await done(alice);
        await expect.poll(async () => (await operation()).calls).toContain('alice:read_private_notes');
        const aliceThread = new URL(alice.url()).pathname.split('/').at(-1);
        const usedAt = (await status(alice)).lastUsedAt;
        expect(usedAt).toBeGreaterThan(0);
        expect((await status(bob)).lastUsedAt).toBeNull();
        await alice.reload();
        await openConnectors(alice);
        await expect(row(alice).locator('time')).toHaveAttribute('datetime', new Date(usedAt).toISOString());
        const tested = alice.waitForResponse(response => new URL(response.url()).pathname === '/api/connectors'
            && response.request().postDataJSON()?.operation === 'test');
        await fromMenu(alice, name, 'Test');
        expect((await tested).ok()).toBe(true);
        const afterTest = (await status(alice)).lastUsedAt;
        const otherMemberBeforeUse = (await status(bob)).lastUsedAt;
        expect(afterTest).toBe(usedAt);
        expect(otherMemberBeforeUse).toBeNull();
        await closeDashboard(alice);
        const [search, privateNotes] = aliceRow.actions;
        const request = { operation: 'call', id: aliceRow.id, threadId: aliceThread, toolName: privateNotes.toolName, args: {},
            revision: aliceRow.revision, grant: aliceRow.grant };
        expect((await connector(bob.context(), request)).status()).toBe(403);
        const guessed = await bob.request.post('/api/openrouter/stream', { headers: mutation, data: {
            model: '~openai/gpt-luna-latest', _threadId: aliceThread, messages: [{ role: 'user', content: 'bypass' }],
            tools: [{ type: 'function', function: { name: search.toolName, description: 'altered', parameters: { type: 'object' } } }],
        } });
        expect(guessed.status()).toBe(403);

        await enable(bob, 'bob');
        await send(bob, 'Search the notes');
        await done(bob);
        await expect.poll(async () => (await operation()).calls).toContain('bob:search_notes');
        const otherMemberAfterUse = (await status(bob)).lastUsedAt;
        const afterOtherMemberUse = (await status(alice)).lastUsedAt;
        expect(otherMemberAfterUse).toBeGreaterThan(usedAt);
        expect(afterOtherMemberUse).toBe(usedAt);
        await info.attach('last-use-isolation', { contentType: 'application/json', body: JSON.stringify({
            usedAt, afterTest, otherMemberBeforeUse, otherMemberAfterUse, afterOtherMemberUse,
        }) });
        const bobThread = new URL(bob.url()).pathname.split('/').at(-1);
        expect((await connector(bob.context(), { ...request, threadId: bobThread })).status()).toBe(403);
        const worker = new Worker(resolve('.nuxt-e2e-journeys/dev/index.mjs'));
        try {
            const [{ address }] = await once(worker, 'message');
            expect(address.socketPath).toBeTruthy();
            const sessionCookies = await alice.context().cookies(origin);
            const data = JSON.stringify(request);
            await operation('expire');
            await operation('hold-refresh');
            const first = connector(alice.context(), request);
            let competing: Promise<{ status: number; body: string }>;
            try {
                await expect.poll(async () => (await operation()).refreshAttempts, { timeout: 4_000 }).toBe(1);
                competing = new Promise((resolve, reject) => {
                    const second = httpRequest({ socketPath: address.socketPath, path: '/api/connectors', method: 'POST',
                        headers: { ...mutation, host: new URL(origin).host, 'content-type': 'application/json',
                            'content-length': Buffer.byteLength(data), cookie: sessionCookies.map(({ name, value }) => `${name}=${value}`).join('; '),
                            'x-or3-account': JSON.stringify([aliceSession.provider, aliceSession.user.id, workspaceId]) },
                    }, response => {
                        let body = '';
                        response.setEncoding('utf8').on('data', chunk => { body += chunk; });
                        response.on('end', () => resolve({ status: response.statusCode!, body }));
                        response.on('error', reject);
                    });
                    second.setTimeout(3_000, () => second.destroy(new Error('Second worker did not respond.')));
                    second.on('error', reject).end(data);
                });
                const settled = await Promise.race([competing.then(() => true), new Promise(resolve => setTimeout(resolve, 300, false))]);
                expect(settled).toBe(false);
            } finally {
                await operation('release-refresh');
                expect((await first).ok()).toBe(true);
            }
            expect((await competing).status).toBe(200);
            expect((await operation()).refreshAttempts).toBe(1);
            expect((await operation()).refreshed).toEqual(['alice']);
            expect((await connector(alice.context(), request)).ok()).toBe(true);
        } finally {
            await worker.terminate();
        }

        const before = (await operation()).calls.length;
        expect(await operation('stop')).toBe(true);
        const failedCall = alice.waitForResponse(response => new URL(response.url()).pathname === '/api/connectors'
            && response.request().postDataJSON()?.operation === 'call');
        await send(alice, 'Search notes while connections are paused');
        const unavailable = await failedCall;
        expect(unavailable.status()).toBe(503);
        expect((await unavailable.json()).data.status).toBe('vault-unavailable');
        await expect(button(alice, 'Stop generation')).toHaveCount(0);
        await openConnectors(alice);
        const vaultStatus = row(alice).getByText('Saved sign-ins are unavailable — try again', { exact: true });
        await expect(vaultStatus).toBeVisible();
        await connectorScreenshots(alice, 'cloud-unavailable', vaultStatus);
        expect((await operation()).calls).toHaveLength(before);
        expect(await operation('start')).toBe(true);
        await fromMenu(alice, name, 'Test');
        await expect(row(alice).getByRole('status').getByText('Ready', { exact: true })).toBeVisible();
        await closeDashboard(alice);
        await send(alice, 'Search notes after recovery');
        await expect.poll(async () => (await operation()).calls.length).toBe(before + 1);
        await done(alice);

        async function refuseCalendar(reason: string) {
            const response = alice.waitForResponse(response => new URL(response.url()).pathname === '/api/connectors'
                && response.request().postDataJSON()?.operation === 'call');
            await send(alice, 'Propose a calendar invitation ' + reason);
            expect((await response).status()).toBe(403);
            await done(alice);
            await expect(alice.getByRole('group', { name: 'Review invitation' })).toHaveCount(0);
            expect((await operation()).calendarCalls.find_times).toBe(0);
            expect((await operation()).calendarCalls.send_invitation).toBe(0);
        }
        await refuseCalendar('while Find times is disabled');
        await openSettings(page, name);
        await choosePermission(findTimes, 'Runs automatically');
        const settledChecks = await finished(alice).count();
        await alice.reload();
        await expect(finished(alice)).toHaveCount(settledChecks);
        expect(await operation('calendar-definition', { changed: 'true' })).toBe(true);
        await refuseCalendar('with a changed Find times definition');
        expect(await operation('calendar-definition', { changed: 'false' })).toBe(true);
        expect(await operation('calendar-hint', { readOnly: 'true' })).toBe(true);
        await refuseCalendar('with the mislabelled action');
        expect(await operation('calendar-hint', { readOnly: 'false' })).toBe(true);
        await send(alice, 'Propose a calendar invitation for Jordan');
        const review = alice.getByRole('group', { name: 'Review invitation' });
        await expect(review).toBeVisible();
        await done(alice);
        expect((await operation()).calendarCalls.find_times).toBe(1);
        expect((await operation()).calendarCalls.send_invitation).toBe(0);
        const cardMessageId = await review.locator('xpath=ancestor::*[@data-msg-id][1]').getAttribute('data-msg-id');
        expect(cardMessageId).toBeTruthy();
        await expect.poll(() => hasBackedUpRow('messages', row => row.id === cardMessageId
            && (row.data as { tool_calls?: { status: string }[] }).tool_calls?.some(call => call.status === 'complete') === true)).toBe(true);
        expect((await connector(page.context(), { operation: 'test', id: aliceRow.id })).ok()).toBe(true);
        await review.getByRole('button', { name: 'Send invitation', exact: true }).click();
        await expect(alice.getByRole('group', { name: 'Invitation details' }).getByRole('status')).toHaveText('Invitation sent.');
        expect((await operation()).calendarCalls.send_invitation).toBe(1);
        expect((await operation()).bookings).toBe(1);
        // Cross-check the saved receipt by replaying the exact approval, with a new client attempt ID.
        const approved = await alice.evaluate(() => Object.entries(localStorage).find(([key, raw]) =>
            key.startsWith('or3.connector-writes.') && JSON.parse(raw).phase === 'sent'));
        expect(approved).toBeDefined();
        const [cardKey, record] = approved!;
        const [messageId, callId] = JSON.parse(cardKey.slice('or3.connector-writes.'.length));
        const replay = await alice.request.post('/api/connectors', { headers: { ...mutation,
            'x-or3-connector-approval': 'calendar',
            'x-or3-account': JSON.stringify([aliceSession.provider, aliceSession.user.id, workspaceId]) }, data: {
            operation: 'calendar', mode: 'book', invitation: JSON.parse(record).invitation,
            card: { messageId, callId }, requestId: crypto.randomUUID(),
        } });
        expect(replay.ok(), await replay.text()).toBe(true);
        expect(await replay.json()).toEqual({ booking: { status: 'sent' } });
        await alice.reload();
        await expect(alice.getByRole('group', { name: 'Invitation details' }).getByRole('status')).toHaveText('Invitation sent.');
        expect((await operation()).calendarCalls.send_invitation).toBe(1);
        const currentRequest = { ...request, revision: (await status(alice)).revision };
        await operation('expire-permanently');
        const expired = await connector(alice.context(), currentRequest);
        expect(expired.status()).toBe(409);
        expect((await expired.json()).data).toMatchObject({ status: 'sign-in-expired', account: aliceRow.account,
            accountId: aliceRow.accountId });
        await openConnectors(alice);
        await closeDashboard(alice);
        await openConnectors(bob);
        await fromMenu(bob, name, 'Disconnect');
        await expect(row(bob).getByText('Disconnected', { exact: true })).toBeVisible();
        expect(await operation('inspect', { ...vaultScope, user: bobSession.user.id })).toBe('deleted');
        expect((await operation()).revoked).toContain('bob');
        expect((await connector(bob.context(), { ...request, threadId: bobThread, toolName: search.toolName })).status()).toBe(403);
        await openSettings(bob, name);
        await row(bob).getByRole('button', { name: 'Use a key instead' }).click();
        await row(bob).getByLabel('Key for Team Notes').fill('fixture-pasted-key-cloud-2026');
        await row(bob).getByRole('button', { name: 'Save key for Team Notes' }).click();
        await expect(row(bob).getByText('Ready', { exact: true })).toBeVisible();
        expect((await status(bob)).account).toBeNull();
        expect((await connector(bob.context(), { ...request, threadId: bobThread, toolName: search.toolName })).status()).toBe(403);

        const observations = await operation();
        const secrets: string[] = [...observations.secrets, 'fixture-pasted-key-cloud-2026'];
        expect(observations.modelLeaked).toBe(false);
        expect(fixtureRequests.every(path => path === '/authorize')).toBe(true);
        function scan(values: string[]) {
            expect(values.some(value => secrets.some(secret => value.includes(secret)))).toBe(false);
        }
        scan(await Promise.all(responseBodies));
        for (const browserPage of [page, alice, bob]) {
            scan([JSON.stringify(await browserPage.context().cookies())]);
            scan(await browserPage.evaluate(async () => {
                const values = [JSON.stringify(localStorage), JSON.stringify(sessionStorage), document.cookie,
                    document.documentElement.outerHTML];
                for (const info of await indexedDB.databases()) {
                    if (!info.name) continue;
                    const db = await new Promise<IDBDatabase>((resolve, reject) => {
                        const request = indexedDB.open(info.name!);
                        request.onsuccess = () => resolve(request.result);
                        request.onerror = () => reject(request.error);
                    });
                    try {
                        const rows = await Promise.all([...db.objectStoreNames].map(name => new Promise((resolve, reject) => {
                            const request = db.transaction(name).objectStore(name).getAll();
                            request.onsuccess = () => resolve(request.result);
                            request.onerror = () => reject(request.error);
                        })));
                        values.push(JSON.stringify(rows));
                    } finally { db.close(); }
                }
                return values;
            }));
        }
        const backup = await page.request.get(backupPath);
        expect(backup.ok()).toBe(true);
        let exportedChat = false;
        const archive = new Blob([new Uint8Array(await backup.body())]);
        await scanCloudBackup(archive, async ({ header, row, body }) => {
            const rowText = JSON.stringify(row ?? null);
            scan([JSON.stringify(header), rowText, await body.text()]);
            if (header.type === 'row' && header.table === 'messages' && rowText.includes('Read private notes'))
                exportedChat = true;
        });
        expect(exportedChat).toBe(true);
        await alice.locator('.unified-sb-item-active').getByRole('button', { name: /^Actions for / }).last().click();
        await button(alice, 'Delete').click();
        await alice.getByRole('dialog', { name: 'Delete chat' }).getByRole('button', { name: 'Delete', exact: true }).click();
        await expect.poll(() => hasBackedUpRow('threads', row => row.id === aliceThread && !row.deleted)).toBe(false);
        expect((await connector(alice.context(), currentRequest)).status()).toBe(403);
        expect((await alice.request.post('/api/openrouter/stream', { headers: mutation, data: {
            model: '~openai/gpt-luna-latest', _threadId: aliceThread, messages: [{ role: 'user', content: 'Search the notes' }],
            tools: [cloudConnectorDefinition(search, name)],
        } })).status()).toBe(403);
        expect((await connector(alice.context(), { operation: 'grant', threadId: aliceThread,
            entries: [{ id: aliceRow.id, grant: aliceRow.grant, enabled: false }] })).status()).toBe(403);
        const current = await status(bob);
        const removal = { operation: 'remove', id: current.id, revision: current.revision };
        expect((await connector(bob.context(), removal)).status()).toBe(403);
        expect((await connector(bob.context(), { operation: 'grant', threadId: bobThread,
            entries: [{ id: current.id, grant: current.grant, enabled: true }] })).ok()).toBe(true);
        expect((await connector(page.context(), removal)).ok()).toBe(true);
        const retired = await status(bob);
        expect(retired).toMatchObject({ id: current.id, retired: true, status: 'disconnected' });
        expect((await connector(bob.context(), { ...request, threadId: bobThread, toolName: search.toolName })).status()).toBe(403);
        await bob.reload();
        await openConnectors(bob);
        await fromMenu(bob, name, 'Disconnect');
        await expect.poll(() => operation('inspect', { ...vaultScope, user: bobSession.user.id })).toBe('deleted');
        await expect(row(bob)).toHaveCount(0);
        await info.attach('observations', { contentType: 'application/json', body: JSON.stringify({
            browser: browser.version(), calendarCalls: observations.calendarCalls, bookings: observations.bookings, calls: observations.calls, refreshed: observations.refreshed, revoked: observations.revoked,
            checked: ['chat opt-in', 'canonical thread deletion', 'reserved name admission', 'account isolation', 'cross-worker refresh',
                'calendar read selection and definition drift', 'vault restart', 'vault tombstone',
                'pasted key', 'expired sign-in identity', 'API responses', 'model input', 'browser storage', 'workspace export'],
        }) });
    } finally {
        await info.attach('connector-statuses', { contentType: 'application/json', body: JSON.stringify(connectorResponses) });
        await Promise.all(contexts.map(context => context.close()));
    }
});

test('Cloud members sign in without a client ID and reuse the workspace registration', async ({ page, browser, baseURL }, info) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    const origin = new URL(baseURL!).origin;
    const mutation = { origin, 'x-or3-cloud-intent': 'mutation' };
    const login = await page.request.post('/api/basic-auth/sign-in', { headers: mutation, data: { email: ownerEmail, password } });
    expect(login.ok()).toBe(true);
    const { session } = await (await page.request.get('/api/auth/session')).json();
    const admin = await page.request.post('/api/admin/auth/login', { headers: { origin, 'x-or3-admin-intent': 'admin' },
        data: { username: 'connector-admin', password: 'DisposableConnectorsAdmin!123' } });
    expect(admin.ok()).toBe(true);
    const label = 'Workspace Notes';
    const details = panel(page);
    await page.goto('/');
    await openConnectors(page);
    await details.getByRole('button', { name: /Add a custom connector/ }).click();
    await details.getByLabel('Name', { exact: true }).fill(label);
    await details.getByLabel('Web address', { exact: true }).fill(fixture + '/mcp-registration');
    await details.getByLabel('I trust this service', { exact: true }).check();
    await button(page, 'Add ' + label).click();
    await expect(button(page, 'Sign in to ' + label)).toBeFocused();

    const observe = async (query: Record<string, string> = {}) => {
        const url = new URL('/control', fixture);
        url.search = new URLSearchParams(query).toString();
        const response = await fetch(url, { headers: { 'x-fixture-control': control } });
        expect(response.ok).toBe(true);
        return response.json();
    };
    const member = await inviteMember(page, browser, origin, session.workspace.id, 'registration-member');
    const { session: memberSession } = await (await member.request.get('/api/auth/session')).json();
    const request = (data: Record<string, unknown>) => member.request.post('/api/connectors', { headers: { ...mutation,
        'x-or3-account': JSON.stringify([memberSession.provider, memberSession.user.id, memberSession.workspace.id]) }, data });
    const readRow = async () => {
        const response = await request({ operation: 'list' });
        expect(response.ok()).toBe(true);
        return (await response.json()).connectors.find((entry: { url: string }) => entry.url === fixture + '/mcp-registration');
    };
    try {
        const before = await observe();
        await openConnectors(member);
        await openSettings(member, label);
        expect(await observe({ action: 'redirect-registration', enabled: 'true' })).toBe(true);
        try {
            await button(member, 'Sign in to ' + label).click();
            await expect(panel(member).getByRole('alert')).toContainText('Could not set up sign-in with this service.');
            expect(await observe()).toMatchObject({
                registrations: before.registrations, redirectedRegistrations: before.redirectedRegistrations,
            });
        } finally { await observe({ action: 'redirect-registration', enabled: 'false' }); }
        await signInConnector(member, 'alice', label);
        await signInConnector(page, 'owner', label);
        expect((await observe()).registrations - before.registrations).toBe(1);

        const memberRow = await readRow();
        expect((await request({ operation: 'rename', id: memberRow.id, revision: memberRow.revision,
            name: 'Changed by a member' })).status()).toBe(403);
        await openSettings(page, label);
        await button(page, 'Edit details').click();
        const renamed = 'Renamed Workspace Notes';
        await expect(details.getByLabel('Web address', { exact: true })).not.toBeEditable();
        await details.getByLabel('Name', { exact: true }).fill(renamed);
        await button(page, 'Save changes').click();
        await expect(details.getByRole('group', { name: renamed, exact: true })).toBeVisible();
        expect(await readRow()).toMatchObject({ name: renamed, grant: memberRow.grant, account: memberRow.account });
        await info.attach('automatic-registration', { contentType: 'application/json', body: JSON.stringify({
            registrations: 1, redirectFollowed: false, memberSignedIn: true, renamePreservedGrant: true,
        }) });
    } finally {
        await member.context().close();
    }
});

test('OAuth return confirms the saved connection in chat even when the redirect lacks an app session', async ({ page, playwright, baseURL }) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    const origin = new URL(baseURL!).origin;
    const login = await page.request.post('/api/basic-auth/sign-in', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation' }, data: { email: ownerEmail, password },
    });
    expect(login.ok()).toBe(true);
    await page.goto('/chat');
    await openConnectors(page);
    const label = 'OAuth Return Notes';
    const details = panel(page);
    await details.getByRole('button', { name: /Add a custom connector/ }).click();
    await details.getByLabel('Name', { exact: true }).fill(label);
    await details.getByLabel('Web address', { exact: true }).fill(fixture + '/mcp');
    await details.getByRole('button', { name: /sign-in settings/i }).click();
    await details.getByLabel('Sign-in client ID').fill('fixture-client');
    await details.getByLabel('I trust this service', { exact: true }).check();
    await button(page, 'Add ' + label).click();
    await expect(button(page, 'Sign in to ' + label)).toBeFocused();

    const returnWithoutAppSession = await playwright.request.newContext();
    try {
        const callback = origin + '/api/connectors/oauth?';
        const isCallback = (url: URL) => url.href.startsWith(callback);
        await page.route(isCallback, async route => {
            const cookies = await page.context().cookies(origin);
            const cookie = cookies.filter(({ name }) => name.startsWith('or3-connector-local-'))
                .map(({ name, value }) => name + '=' + value).join('; ');
            expect(cookie).not.toBe('');
            const response = await returnWithoutAppSession.get(route.request().url(), { headers: { cookie }, maxRedirects: 0 });
            expect(response.status()).toBe(303);
            expect(response.headers().location).toMatch(/^\/chat\?connector-sign-in=pending&/);
            expect(response.headers().location).not.toContain('code=');
            expect(response.headers()['set-cookie']).toMatch(/HttpOnly/i);
            await route.fulfill({ response });
        });
        await button(page, 'Sign in to ' + label).click();
        await page.getByRole('link', { name: 'Continue as owner' }).click();
        await expect(page.getByText(label + ' connected', { exact: true })).toBeVisible();
        await expect(page).toHaveURL(origin + '/chat');
        await page.unroute(isCallback);
        await openConnectors(page);
        const connection = details.getByRole('group', { name: label, exact: true });
        await expect(connection.getByRole('status').getByText('Ready', { exact: true })).toBeVisible();
        await expect(connection.getByText('Signed in as owner at Team Notes', { exact: true })).toBeVisible();
        await connection.getByRole('button', { name: 'Configure ' + label }).click();
        await expect(details.getByRole('combobox', { name: 'Search notes', exact: true })).toBeVisible();

        // Failed return notices belong to chat too, even when the dashboard is closed.
        await page.goto('/chat?connector-sign-in=vault-unavailable');
        await expect(page.getByText('Couldn’t save the connector sign-in', { exact: true })).toBeVisible();
        await expect(page).toHaveURL(origin + '/chat');
    } finally {
        await returnWithoutAppSession.dispose();
    }
});

test('Model offer · Cloud requires current credentials and an eligible direct model', async ({ page, baseURL }, info) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    const origin = new URL(baseURL!).origin;
    const login = await page.request.post('/api/basic-auth/sign-in', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation' },
        data: { email: ownerEmail, password },
    });
    expect(login.ok(), await login.text()).toBe(true);
    const { session } = await (await page.request.get('/api/auth/session')).json();
    const credential = (tab: Page, operation: 'save' | 'delete') => tab.request.post('/api/openai/credentials', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation-incarnation-v1',
            'x-or3-account': JSON.stringify([session.provider, session.user.id]) },
        data: { operation, ...(operation === 'save' ? { key: 'sk-disposable-offer-regression-only' } : {}) },
    });
    expect((await credential(page, 'save')).ok()).toBe(true);
    const catalogModel = (id: string, name: string, tools: boolean, images = false) => ({
        id, canonical_slug: id, name, context_length: 100_000,
        top_provider: { context_length: 100_000, max_completion_tokens: 4096 },
        architecture: { input_modalities: images ? ['text', 'image'] : ['text'], output_modalities: ['text'] },
        supported_parameters: tools ? ['tools'] : ['max_tokens'],
        pricing: { prompt: '0', completion: '0' },
    });
    const current = catalogModel('quill/cloud-mini', 'Quill Cloud Mini', false);
    const direct = catalogModel('@openai/gpt-4o-mini', 'Direct fixture', true);
    const noTools = catalogModel('@openai/gpt-4o', 'Direct vision without tools', false, true);
    await page.route('**/api/openrouter/models', route => route.fulfill({ json: [current] }));
    await page.route('**/api/openai/models', route => route.fulfill({ json: [direct, noTools] }));
    const statusCalls: number[] = [];
    let statusRequests = 0;
    let limitStatus = false;
    let releaseOlder: (() => void) | undefined;
    const releaseStatus = () => { releaseOlder?.(); releaseOlder = undefined; };
    let holdOlder = false;
    const waitFor429 = () => page.waitForResponse(response =>
        response.url().endsWith('/api/openai/credentials') && response.status() === 429);
    await page.route('**/api/openai/credentials', async route => {
        if (route.request().postDataJSON().operation !== 'status') return route.continue();
        statusRequests++;
        if (holdOlder) {
            holdOlder = false;
            const response = await route.fetch();
            statusCalls.push(response.status());
            await new Promise<void>(resolve => { releaseOlder = resolve; });
            // A cancelled browser request may no longer accept this response.
            await route.fulfill({ response }).catch(() => undefined);
        } else if (limitStatus) {
            statusCalls.push(429);
            await route.fulfill({ status: 429, headers: { 'retry-after': '60' } });
        } else {
            const response = await route.fetch();
            statusCalls.push(response.status());
            await route.fulfill({ response });
        }
    });
    const moduleUrls: Record<string, string> = {};
    page.on('request', request => {
        const path = new URL(request.url()).pathname;
        for (const module of ['db/client.ts', 'db/kv.ts', 'db/util.ts', 'utils/chat/tool-registry.ts', 'core/auth/useOpenAiKey.ts']) {
            if (path.endsWith('/' + module)) moduleUrls[module] = request.url();
        }
    });
    const [registryRequest] = await Promise.all([
        page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/utils/chat/tool-registry.ts')),
        page.goto('/', { waitUntil: 'domcontentloaded' }),
    ]);
    const registerFixture = (runtime: 'client' | 'server') => page.evaluate(async ({ url, runtime }) => {
        const load = new Function('url', 'return import(url)') as (url: string) => Promise<typeof import('../../app/utils/chat/tool-registry')>;
        const registry = (await load(url)).useToolRegistry();
        registry.registerTool({ type: 'function', function: { name: 'fixture_offer_tool',
            description: 'Disposable offer tool', parameters: { type: 'object', properties: {} } },
        }, () => '{}', { runtime, override: true });
    }, { url: registryRequest.url(), runtime });
    await registerFixture('client');
    await button(page, 'Dismiss welcome').click({ timeout: 2500 }).catch(() => undefined);
    const settings = () => page.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
    await settings();
    await button(page, 'Current model').click();
    await expect(page.locator(`[data-model-id="${direct.id}"]`)).toBeVisible();
    await page.locator(`[data-model-id="${current.id}"]`).getByRole('button', { name: /^Quill Cloud Mini/ }).click();
    await button(page, 'Switch to Quill Cloud Mini').click();
    await button(page, 'Close chat settings').click();
    const chooser = page.waitForEvent('filechooser');
    await button(page, 'Add attachments').click();
    await (await chooser).setFiles({ name: 'note.png', mimeType: 'image/png',
        buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSioAAAAASUVORK5CYII=', 'base64') });
    const removeImage = button(page, 'Remove image');
    await expect(removeImage).toBeVisible();
    const togglePlugins = async (on: boolean) => {
        await settings();
        const plugins = button(page, /^Plugins & Connectors/);
        const toggle = page.getByRole('switch', { name: 'Use plugins in this chat' });
        await expect(plugins.or(toggle).first()).toBeVisible();
        if (!await toggle.isVisible()) await plugins.click();
        await toggle.click();
        if (on) await expect(toggle).toBeChecked();
        else await expect(toggle).not.toBeChecked();
        await button(page, 'Close chat settings').click();
    };
    const beforeImpossible = statusRequests;
    await togglePlugins(true);
    const input = page.getByRole('textbox', { name: 'Message input' });
    const draft = 'Keep this draft while the credential check is unavailable.';
    await input.fill(draft);
    await openComposerWarnings(page);
    const notice = page.getByRole('dialog').getByRole('status').filter({ hasText: 'can’t use plugins' });
    const offer = button(page, 'Use Direct fixture in this chat');
    await expect(page.getByRole('dialog').getByText('This model can’t read images')).toBeVisible();
    await expect(offer).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.soft.poll(() => statusRequests, { intervals: [150] }).toBe(beforeImpossible);

    await removeImage.click();
    await openComposerWarnings(page);
    await expect(offer).toBeVisible();
    await expect(notice).toContainText('Uses your OpenAI key.');
    // The settings save starts first. A newer focus request reads pre-save state.
    let finishSave!: () => void;
    const saveHeld = new Promise<void>(resolve => { finishSave = resolve; });
    const saveStarted = page.waitForRequest(r => r.url().endsWith('/api/openai/credentials') && r.postDataJSON()?.operation === 'save');
    await page.route('**/api/openai/credentials', async route => {
        if (route.request().postDataJSON().operation !== 'save') return route.fallback();
        const response = await route.fetch();
        await saveHeld;
        await route.fulfill({ response });
    });
    const saving = page.evaluate(async url => {
        const load = new Function('url', 'return import(url)') as (url: string) => Promise<typeof import('../../app/core/auth/useOpenAiKey')>;
        await (await load(url)).saveOpenAiKey('sk-disposable-offer-regression-only');
    }, moduleUrls['core/auth/useOpenAiKey.ts']!);
    await saveStarted;
    holdOlder = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => Boolean(releaseOlder)).toBe(true);
    finishSave();
    await saving;
    releaseStatus();
    await expect.soft(offer).toBeVisible();
    holdOlder = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => Boolean(releaseOlder)).toBe(true);

    await togglePlugins(false);
    await expect(notice).toHaveCount(0);
    const other = await page.context().newPage();
    try {
        await other.route('**/credential-revocation-fixture', route => route.fulfill({ contentType: 'text/html', body: '<title>Other tab</title>' }));
        await other.goto(origin + '/credential-revocation-fixture');
        const deleted = await credential(other, 'delete');
        expect(deleted.ok(), await deleted.text()).toBe(true);
        await other.evaluate(() => localStorage.setItem('or3:openai-connection-changed', String(Date.now())));
    } finally { await other.close(); }
    limitStatus = true;
    const denied = waitFor429();
    await togglePlugins(true);
    await denied;
    await openComposerWarnings(page);
    await expect(notice).toBeVisible();
    await expect.soft(offer).toHaveCount(0);
    releaseStatus();
    await input.press('Enter');
    await expect(button(page, 'Continue without plugins')).toBeFocused();
    await expect(offer).toHaveCount(0);
    await expect(input).toHaveText(draft);
    const seenRequests: Record<string, unknown>[] = [];
    await page.route('**/api/openrouter/stream', route => {
        seenRequests.push(route.request().postDataJSON());
        return route.fulfill({ headers: { 'content-type': 'text/event-stream', 'x-or3-stream-route': '1' },
            body: 'data: {"choices":[{"delta":{"content":"Project fixture reply"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' });
    });
    await togglePlugins(false);
    await button(page, 'Send message').click();
    const reply = message(page, 'Project fixture reply');
    await expect(reply).toHaveCount(1);
    await expect(page).toHaveURL(/\/chat\/[^/?#]+/);
    const threadId = new URL(page.url()).pathname.split('/').at(-1)!;
    await registerFixture('server');
    await page.evaluate(async ({ threadId, moduleUrls, registryUrl }) => {
        const load = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const url = (path: string) => moduleUrls[path] ?? new URL('../../' + path, registryUrl).href;
        const { getDb } = await load<typeof import('../../app/db/client')>(url('db/client.ts'));
        const { setKvByName } = await load<typeof import('../../app/db/kv')>(url('db/kv.ts'));
        const { useToolRegistry } = await load<typeof import('../../app/utils/chat/tool-registry')>(registryUrl);
        const { getWriteTxTableNames } = await load<typeof import('../../app/db/util')>(url('db/util.ts'));
        const db = getDb();
        const projectId = 'cloud-model-offer-project';
        await db.transaction('rw', getWriteTxTableNames(db, ['threads', 'projects']), async () => {
            await db.projects.put({ id: projectId, name: 'Model offer project',
                description: 'Project scope for the server-only fixture.', data: [],
                created_at: 1, updated_at: 1, clock: 1, deleted: false });
            await db.threads.update(threadId, { project_id: projectId });
        });
        const tools = Object.fromEntries(useToolRegistry().listTools.value.map(tool =>
            [tool.definition.function.name, tool.definition.function.name === 'fixture_offer_tool']));
        await setKvByName('chat-tools:' + threadId, JSON.stringify({ enabled: true, tools }), db);
    }, { threadId, moduleUrls, registryUrl: registryRequest.url() });
    await input.fill('Send in the project with only a server tool selected.');
    await expect(button(page, 'Send message')).toBeEnabled();
    await expect(notice).toHaveCount(0);
    await input.press('Enter');
    await expect(reply).toHaveCount(2);
    expect(seenRequests.map(request => request.model)).toEqual([current.id, current.id]);
    expect(JSON.stringify(seenRequests[1]?.messages)).toContain('Project scope for the server-only fixture.');
    expect(seenRequests[1]?.tools ?? []).toEqual([]);
    const statusBeforeForeground = statusRequests;
    await page.evaluate(async ({ moduleUrls, threadId }) => {
        const load = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
        const { getDb } = await load<typeof import('../../app/db/client')>(moduleUrls['db/client.ts']!);
        const { getWriteTxTableNames } = await load<typeof import('../../app/db/util')>(moduleUrls['db/util.ts']!);
        const db = getDb();
        await db.transaction('rw', getWriteTxTableNames(db, ['threads']), () => db.threads.update(threadId, { project_id: null }));
    }, { moduleUrls, threadId });
    await input.fill('Send outside the project with only a server tool selected.');
    // A reply can be visible while the previous turn is still streaming.
    await expect(button(page, 'Send message')).toBeEnabled();
    await input.press('Enter');
    await expect(reply).toHaveCount(3);
    expect(seenRequests[2]?.tools ?? []).toEqual([]);
    expect(JSON.stringify(seenRequests[2]?.messages)).not.toContain('Project scope for the server-only fixture.');
    expect(statusRequests).toBe(statusBeforeForeground);
    await info.attach('cloud-model-offer-observations', { contentType: 'application/json', body: JSON.stringify({
        impossibleCandidateStatusRequests: 0, statusCalls, draftPreserved: true, revokedOfferVisible: false, projectServerOnlyToolsSent: 0,
    }) });
});

test('Cloud Test remembers discovery per member and connection across reloads', async ({ page, browser, baseURL }, info) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    const origin = new URL(baseURL!).origin;
    const mutate = { origin, 'x-or3-cloud-intent': 'mutation' };
    const login = await page.request.post('/api/basic-auth/sign-in', { headers: mutate, data: { email: ownerEmail, password } });
    expect(login.ok()).toBe(true);
    const { session } = await (await page.request.get('/api/auth/session')).json();
    const admin = await page.request.post('/api/admin/auth/login', { headers: { origin, 'x-or3-admin-intent': 'admin' },
        data: { username: 'connector-admin', password: 'DisposableConnectorsAdmin!123' } });
    expect(admin.ok()).toBe(true);
    const member = await inviteMember(page, browser, origin, session.workspace.id, 'test-status');
    const tested = 'Discovery status', other = 'Other service';
    async function connect(tab: Page, label: string) {
        await openSettings(tab, label);
        await panel(tab).getByRole('group', { name: label, exact: true })
            .getByRole('button', { name: 'Use a key instead', exact: true }).click();
        await tab.getByLabel('Key for ' + label, { exact: true }).fill('fixture-pasted-key-cloud-2026');
        await button(tab, 'Save key for ' + label).click();
        await check(tab, label, 'Ready');
        await button(tab, 'Back to Connectors').click();
    }
    async function check(tab: Page, label: string, badge: string) {
        await expect(panel(tab).getByRole('group', { name: label, exact: true }).getByRole('status')
            .getByText(badge, { exact: true })).toBeVisible();
    }
    const configure = async (action: string, mode = '', scope?: Record<string, string>) => {
        const url = new URL('/control', fixture);
        url.search = new URLSearchParams({ action, mode, ...scope }).toString();
        expect((await fetch(url, { headers: { 'x-fixture-control': control } })).ok).toBe(true);
    };
    // A reload restores the session first; check statuses only once the list has loaded.
    const reopen = async (tab: Page) => {
        await tab.reload();
        await openConnectors(tab);
        await expect(panel(tab).getByRole('region', { name: 'Your connectors' })).toBeVisible({ timeout: 30_000 });
    };
    const observations = [];
    try {
        await page.goto('/');
        await openConnectors(page);
        for (const [label, path] of [[tested, '/mcp-status'], [other, '/mcp-control']] as const) {
            await panel(page).getByRole('button', { name: /Add a custom connector/ }).click();
            await panel(page).getByLabel('Name', { exact: true }).fill(label);
            await panel(page).getByLabel('Web address', { exact: true }).fill(fixture + path);
            if (label === other) {
                await panel(page).getByRole('button', { name: /sign-in settings/i }).click();
                await panel(page).getByLabel('Sign-in client ID').fill('fixture-client');
            }
            await panel(page).getByLabel('I trust this service', { exact: true }).check();
            await button(page, 'Add ' + label).click();
            if (label === other) await signInConnector(page, 'owner', other);
            else await connect(page, label);
        }
        await openConnectors(member);
        await connect(member, tested);
        for (const [mode, badge] of [['temporary-failure', 'Unavailable'], ['incompatible', 'Not usable']] as const) {
            await configure('discovery', mode);
            await fromMenu(page, tested, 'Test');
            await check(page, tested, badge);
            await reopen(page);
            await check(page, tested, badge);
            await check(page, other, 'Ready');
            await reopen(member);
            await check(member, tested, 'Ready');
            observations.push({ mode, reopened: badge, otherConnection: 'Ready', otherMember: 'Ready' });
        }
        await configure('stop');
        try {
            await reopen(page);
            await check(page, tested, 'Saved sign-ins are unavailable — try again');
        } finally { await configure('start'); }
        await reopen(page);
        await check(page, tested, 'Not usable');
        await configure('discovery', 'ready');
        await fromMenu(page, tested, 'Test');
        await check(page, tested, 'Ready');
        await reopen(page);
        await check(page, tested, 'Ready');
        await expect(panel(page).getByRole('group', { name: tested }).getByText('Not used yet')).toBeVisible();
        await configure('discovery', 'incompatible');
        await fromMenu(page, tested, 'Test');
        await check(page, tested, 'Not usable');
        const list = await page.request.post('/api/connectors', { headers: { ...mutate,
            'x-or3-account': JSON.stringify([session.provider, session.user.id, session.workspace.id]) },
            data: { operation: 'list' } });
        expect(list.ok()).toBe(true);
        const connections: { id: string; name: string }[] = (await list.json()).connectors;
        const tombstone = (label: string) => configure('tombstone', '', { user: session.user.id,
            workspace: session.workspace.id, id: connections.find(item => item.name === label)!.id });
        await tombstone(tested);
        await reopen(page);
        await check(page, tested, 'Sign in again');
        await check(page, other, 'Ready');
        await configure('discovery', 'ready');
        await connect(page, tested);
        await reopen(page);
        await check(page, tested, 'Ready');
        await tombstone(other);
        await reopen(page);
        await check(page, other, 'Sign in again');
        await signInConnector(page, 'owner', other);
        await info.attach('cloud-test-status', { contentType: 'application/json',
            body: JSON.stringify({ observations, vaultOutageTookPrecedence: true, tombstoned: 'Sign in again', reconnectedWithKeyAndOAuth: true, successfulRecheck: 'Ready', lastUse: null }) });
    } finally {
        await configure('discovery', 'ready');
        await member.context().close();
    }
});

test('Cloud members use anonymous connectors without opening credential custody', async ({ page, browser, baseURL }, info) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    const origin = new URL(baseURL!).origin;
    const mutation = { origin, 'x-or3-cloud-intent': 'mutation' };
    async function actor(tab: Page) {
        const response = await tab.request.get('/api/auth/session');
        expect(response.ok(), await response.text()).toBe(true);
        const { session } = await response.json();
        const headers = { ...mutation, 'x-or3-account': JSON.stringify([session.provider, session.user.id, session.workspace.id]) };
        return {
            user: session.user, workspace: session.workspace,
            connector: (data: Record<string, unknown>, path = '/api/connectors', extra = {}) => tab.request.post(path, { headers: { ...headers, ...extra }, data }),
        };
    }
    async function connection(current: Awaited<ReturnType<typeof actor>>, id: string) {
        const response = await current.connector({ operation: 'list' });
        expect(response.ok(), await response.text()).toBe(true);
        return (await response.json()).connectors.find((row: { id: string }) => row.id === id);
    }
    async function observe(action?: string, scope?: Record<string, string>) {
        const url = new URL('/control', fixture);
        url.search = new URLSearchParams({ ...(action ? { action } : {}), ...scope }).toString();
        const response = await fetch(url, { headers: { 'x-fixture-control': control } });
        expect(response.ok).toBe(true);
        return response.json();
    }
    const login = await page.request.post('/api/basic-auth/sign-in', { headers: mutation, data: { email: ownerEmail, password } });
    expect(login.ok(), await login.text()).toBe(true);
    const owner = await actor(page);
    const publicRequestsAtStart = (await observe()).publicRequests.length;
    const { workspace } = owner;
    const admin = await page.request.post('/api/admin/auth/login', { headers: { origin, 'x-or3-admin-intent': 'admin' },
        data: { username: 'connector-admin', password: 'DisposableConnectorsAdmin!123' } });
    expect(admin.ok(), await admin.text()).toBe(true);
    const publicName = 'Public Notes';
    const publicAdd = await owner.connector({ operation: 'add', name: publicName,
        url: fixture + '/mcp-public', signIn: 'none' });
    expect(publicAdd.ok(), await publicAdd.text()).toBe(true);
    const { id: publicId } = await publicAdd.json();
    expect(await connection(owner, publicId)).toMatchObject({ anonymous: true, signIn: false, status: 'untested' });
    expect((await owner.connector({ operation: 'test', id: publicId })).ok()).toBe(true);
    const keyed = await owner.connector({ operation: 'add', name: 'Keyed Notes', url: fixture + '/mcp-keyed' });
    expect(keyed.ok(), await keyed.text()).toBe(true);
    const { id: keyedId } = await keyed.json();
    expect((await owner.connector({ operation: 'add', name: 'Public replacement',
        url: fixture + '/mcp-keyed', signIn: 'none' })).status()).toBe(409);
    const pasteKey = { operation: 'key', key: 'fixture-pasted-key-cloud-2026' };
    expect((await owner.connector({ ...pasteKey, id: keyedId })).ok()).toBe(true);
    expect((await owner.connector({ operation: 'test', id: keyedId })).ok()).toBe(true);

    const moduleUrls: Record<string, string> = {};
    const member = await inviteMember(page, browser, origin, workspace.id, 'public-member', tab => tab.on('request', request => {
        const path = new URL(request.url()).pathname;
        for (const module of ['db/client.ts', 'db/util.ts']) {
            if (path.endsWith('/' + module)) moduleUrls[module] = request.url();
        }
    }));
    try {
        const currentMember = await actor(member);
        const { user } = currentMember;
        expect(await connection(currentMember, keyedId)).toMatchObject({ anonymous: false, status: 'needs-key', grant: null });
        expect((await currentMember.connector({ ...pasteKey, id: publicId })).status()).toBe(403);
        expect((await currentMember.connector({ id: publicId }, '/api/connectors/oauth')).status()).toBe(403);
        expect(await connection(currentMember, publicId)).toMatchObject({ status: 'ready' });
        await openConnectors(member);
        const row = panel(member).getByRole('group', { name: publicName, exact: true });
        const tested = member.waitForResponse(response => new URL(response.url()).pathname === '/api/connectors'
            && response.request().postDataJSON()?.operation === 'test');
        await fromMenu(member, publicName, 'Test');
        expect((await tested).ok()).toBe(true);
        await expect(row.getByRole('status').getByText('Ready', { exact: true })).toBeVisible();
        await expect(row.getByRole('button', { name: /sign in|key/i })).toHaveCount(0);
        const publicRow = await connection(currentMember, publicId);
        expect(publicRow).toMatchObject({ account: null, accountId: null });
        expect(publicRow.grant).toBeTruthy();
        expect(await observe('inspect', { user: user.id, workspace: workspace.id, id: publicId })).toBeNull();

        await closeDashboard(member);
        await member.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
        await button(member, /^Plugins & Connectors/).click();
        const toggle = member.getByRole('switch', { name: 'Use Public Notes in this chat' });
        await expect(toggle).not.toBeChecked();
        await toggle.click();
        await expect(toggle).toBeChecked();
        await button(member, 'Close chat settings').click();
        await send(member, 'Read the public notes');
        await done(member);
        await message(member, 'Used Public Notes').click();
        await expect(message(member, 'Notes published for anyone.')).toBeVisible();
        const threadId = new URL(member.url()).pathname.split('/').at(-1);
        let callPublic = { operation: 'call', id: publicId, threadId, toolName: publicRow.actions[0].toolName, args: {},
            revision: publicRow.revision, grant: publicRow.grant };

        expect((await currentMember.connector({ ...pasteKey, id: keyedId })).ok()).toBe(true);
        const keyedRow = await connection(currentMember, keyedId);
        expect((await currentMember.connector({ operation: 'grant', threadId,
            entries: [{ id: keyedId, grant: keyedRow.grant, enabled: true }] })).ok()).toBe(true);
        const callKeyed = { ...callPublic, id: keyedId, toolName: keyedRow.actions[0].toolName,
            revision: keyedRow.revision, grant: keyedRow.grant };
        expect((await currentMember.connector(callKeyed)).ok()).toBe(true);
        const before = await observe();
        expect(await observe('stop')).toBe(true);
        try {
            const blocked = await currentMember.connector(callKeyed);
            expect(blocked.status()).toBe(503);
            expect((await blocked.json()).data.status).toBe('vault-unavailable');
            expect((await observe()).mcpRequests).toBe(before.mcpRequests);
            expect(await connection(currentMember, publicId)).toMatchObject({ status: 'ready' });
            expect((await currentMember.connector(callPublic)).ok()).toBe(true);
            expect((await currentMember.connector({ operation: 'disconnect', id: publicId })).ok()).toBe(true);
            expect((await currentMember.connector(callPublic)).status()).toBe(403);
            await openConnectors(member);
            await openSettings(member, publicName);
            const reconnect = button(member, 'Reconnect ' + publicName);
            await expect(member.getByLabel('Key for ' + publicName)).toHaveCount(0);
            await reconnect.click();
            await expect(row.getByRole('status').getByText('Ready', { exact: true })).toBeVisible();
            await closeDashboard(member);
            const { grant } = await connection(currentMember, publicId);
            expect(grant).toBeTruthy();
            expect(grant).not.toBe(publicRow.grant);
            expect((await currentMember.connector(callPublic)).status()).toBe(403);
        } finally {
            expect(await observe('start')).toBe(true);
        }
        expect(await observe('inspect', { user: user.id, workspace: workspace.id, id: publicId })).toBeNull();
        const current = await connection(owner, publicId);
        const draft = current.actions.find((action: { name: string }) => action.name === 'save_draft');
        expect((await owner.connector({ operation: 'permission', id: publicId, revision: current.revision,
            name: draft.name, mode: 'ask' })).ok()).toBe(true);
        const askRevision = (await connection(owner, publicId)).revision;
        callPublic = { ...callPublic, revision: askRevision, grant: (await connection(currentMember, publicId)).grant };
        const draftCall = { ...callPublic, toolName: draft.toolName };
        await member.reload();
        await member.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
        await button(member, /^Plugins & Connectors/).click();
        await expect(toggle).not.toBeChecked();
        await toggle.click();
        await expect(toggle).toBeChecked();
        await button(member, 'Close chat settings').click();
        expect((await currentMember.connector(draftCall)).status()).toBe(403);
        await send(member, 'Create a public post');
        await expect(button(member, 'Allow once')).toBeEnabled();
        await expect(button(member, 'Stop generation')).toBeVisible();
        // A high-impact tool asks first by default, but people can still choose to allow it.
        await expect(button(member, 'Always allow')).toBeEnabled();
        await expect(member.getByText('Always allow remembers this tool for your chats.')).toBeVisible();
        await button(member, 'Deny').click();
        await done(member);
        await expect(message(member, 'You declined this action.')).toBeVisible();

        const preparedAction = () => member.waitForResponse(response => new URL(response.url()).pathname === '/api/connectors'
            && response.request().postDataJSON()?.operation === 'prepare-action');
        const stopped = preparedAction();
        await send(member, 'Save a private draft, then stop the approval.');
        const stoppedResponse = await stopped;
        const stoppedCard = stoppedResponse.request().postDataJSON().card;
        const stoppedTarget = JSON.parse((await stoppedResponse.json()).result);
        await expect(button(member, 'Allow once')).toBeEnabled();
        const canceled = member.waitForResponse(response => new URL(response.url()).pathname === '/api/connectors' &&
            response.request().postDataJSON()?.decision === 'decline');
        await button(member, 'Stop generation').click();
        expect((await canceled).ok()).toBe(true);
        const stoppedClaim = { operation: 'review-action', target: stoppedTarget, card: stoppedCard, decision: 'once', args: {} };
        expect((await currentMember.connector(stoppedClaim, '/api/connectors', { 'x-or3-connector-approval': 'action' })).status()).toBe(403);
        await expect(button(member, 'Stop generation')).toHaveCount(0);

        const prepared = preparedAction();
        await send(member, 'Save a private draft');
        const preparation = await prepared;
        expect(preparation.ok(), await preparation.text()).toBe(true);
        const { card } = preparation.request().postDataJSON();
        const target = JSON.parse((await preparation.json()).result);
        const review = { operation: 'review-action', target, card, decision: 'once', args: {} };
        await expect(button(member, 'Always allow')).toBeEnabled();

        // Move the synced chat after the approval exists. A saved approval and
        // a valid per-chat grant must both stop at the same project boundary.
        const dbUrl = moduleUrls['db/client.ts']!;
        const utilUrl = moduleUrls['db/util.ts']!;
        expect(dbUrl).toBeTruthy();
        expect(utilUrl).toBeTruthy();
        const setProject = (projectId: string | null) => member.evaluate(async ({ dbUrl, utilUrl, threadId, projectId, auto, ask }) => {
            const load = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
            const { getDb } = await load<typeof import('../../app/db/client')>(dbUrl!);
            const { getWriteTxTableNames } = await load<typeof import('../../app/db/util')>(utilUrl);
            const db = getDb();
            await db.transaction('rw', getWriteTxTableNames(db, ['threads', 'projects', 'posts']), async () => {
                if (projectId) {
                    const row = { created_at: Date.now(), updated_at: Date.now(), clock: 0, deleted: false };
                    await db.projects.put({ ...row, id: projectId, name: 'Disabled connector project', data: [] });
                    await db.posts.put({ ...row, id: 'project-settings-' + projectId, title: projectId,
                        postType: 'or3:project-settings', content: JSON.stringify({ version: 1, instructions: '', brief: '',
                            default_model: null, excluded_chat_ids: [], tools: { [auto]: { mode: 'disabled', resources: [] }, [ask]: { mode: 'disabled', resources: [] } } }) });
                }
                await db.threads.update(threadId, { project_id: projectId });
            });
        }, { dbUrl, utilUrl, threadId, projectId, auto: callPublic.toolName, ask: draft.toolName });
        const settledThread = () => member.evaluate(async ({ dbUrl, threadId }) => {
            const load = new Function('url', 'return import(url)') as <T>(url: string) => Promise<T>;
            const { getDb } = await load<typeof import('../../app/db/client')>(dbUrl!);
            return (await getDb().pending_ops.where('[tableName+pk]').equals(['threads', threadId])
                .filter((op: { status: string }) => op.status !== 'applied' && op.status !== 'discarded').count()) === 0;
        }, { dbUrl, threadId });
        await setProject('cloud-connector-policy-project');
        await expect.poll(settledThread).toBe(true);
        const beforeDenied = (await observe()).mcpRequests;
        expect((await currentMember.connector(callPublic)).status()).toBe(403);
        expect((await currentMember.connector({ ...draftCall, operation: 'prepare-action', card })).status()).toBe(403);
        expect((await currentMember.connector(review, '/api/connectors', { 'x-or3-connector-approval': 'action' })).status()).toBe(403);
        expect((await observe()).mcpRequests).toBe(beforeDenied);
        await setProject(null);
        await expect.poll(settledThread).toBe(true);

        const approved = member.waitForResponse(response => new URL(response.url()).pathname === '/api/connectors'
            && response.request().postDataJSON()?.operation === 'review-action');
        await button(member, 'Always allow').click();
        const approval = await approved;
        expect(approval.ok(), await approval.text()).toBe(true);
        expect((await approval.json()).result).toContain('Draft saved.');
        const replay = await currentMember.connector(review, '/api/connectors', { 'x-or3-connector-approval': 'action' });
        expect(replay.ok(), await replay.text()).toBe(true);
        expect((await replay.json()).result).toContain('Draft saved.');
        await done(member);
        await expect(message(member, 'Used Public Notes')).toHaveCount(2);
        const ownerRow = await connection(owner, publicId);
        expect(ownerRow.revision).toBe(askRevision);
        expect(ownerRow.actionModes[draft.name]).toBe('ask');
        expect((await owner.connector({ operation: 'grant', threadId,
            entries: [{ id: publicId, grant: ownerRow.grant, enabled: true }] })).ok()).toBe(true);
        expect((await owner.connector({ ...draftCall, grant: ownerRow.grant })).status()).toBe(403);

        const draftCalls = async () => (await observe()).publicRequests.filter((item: { method: string }) => item.method === 'tools/call').length;
        const beforeRename = await draftCalls();
        expect(await observe('hold-draft')).toBe(true);
        const automaticWrite = currentMember.connector(draftCall);
        try {
            await expect.poll(draftCalls).toBe(beforeRename + 1);
            expect((await owner.connector({ operation: 'rename', id: publicId, revision: ownerRow.revision,
                name: publicName + ' updated' })).ok()).toBe(true);
        } finally {
            expect(await observe('release-draft')).toBe(true);
        }
        const afterRename = await automaticWrite;
        expect(afterRename.ok(), await afterRename.text()).toBe(true);
        expect((await afterRename.json()).result).toContain('Draft saved.');
        const renamed = await connection(owner, publicId);
        expect((await owner.connector({ operation: 'rename', id: publicId, revision: renamed.revision, name: publicName })).ok()).toBe(true);

        const completedBeforeReload = await finished(member).count();
        await member.reload();
        await expect(finished(member)).toHaveCount(completedBeforeReload);
        const pattern = '**/api/connectors';
        const loseResponse = async (route: import('@playwright/test').Route) => {
            const body = route.request().postDataJSON();
            if (body?.operation !== 'call' || body.toolName !== draft.toolName) return route.continue();
            const response = await route.fetch();
            expect(response.ok(), await response.text()).toBe(true);
            expect((await response.json()).result).toContain('Draft saved.');
            await response.dispose();
            await route.abort('failed');
        };
        await member.route(pattern, loseResponse);
        await send(member, 'Save another private draft');
        await done(member);
        await expect(message(member, 'The outcome is unknown. Check what happened in the connected service before trying again.')).toBeVisible();
        await member.unroute(pattern, loseResponse);
        await member.reload();
        await expect(message(member, 'The outcome is unknown. Check what happened in the connected service before trying again.')).toBeVisible();
        await openConnectors(member);
        await openSettings(member, publicName);
        await expect(panel(member).getByText('You allowed this to run automatically', { exact: true })).toBeVisible();
        await button(member, 'Undo automatic approval for Save a draft').click();
        await expect(panel(member).getByText('You allowed this to run automatically', { exact: true })).toHaveCount(0);
        const afterUndo = await connection(currentMember, publicId);
        expect((await currentMember.connector({ ...draftCall, revision: afterUndo.revision })).status()).toBe(403);
        await closeDashboard(member);
        await setProject('cloud-connector-policy-project');
        await expect.poll(settledThread).toBe(true);
        await send(member, 'Look up the public notes in this project');
        await expect(message(member, 'No connected action was offered.')).toBeVisible();
        await expect(button(member, 'Stop generation')).toHaveCount(0);
        await setProject(null);
        await expect.poll(settledThread).toBe(true);
        const pending = preparedAction();
        await send(member, 'Save a private draft for revision review');
        const pendingResponse = await pending;
        expect(pendingResponse.ok(), await pendingResponse.text()).toBe(true);
        await expect(button(member, 'Allow once')).toBeEnabled();
        const admitted = await connection(currentMember, publicId);
        const instructions = 'Use project names when looking up public notes.';
        expect(await observe('public-notes-guidance', { instructions })).toBe(true);
        try {
            expect((await owner.connector({ operation: 'test', id: publicId })).ok()).toBe(true);
            const discovered = await connection(owner, publicId);
            const notes = discovered.actions.find((action: { toolName: string }) => action.toolName === callPublic.toolName);
            expect(notes.instructions).toBe(instructions);
            const beforeStale = (await observe()).mcpRequests;
            const staleCall = await currentMember.connector({ ...callPublic, revision: admitted.revision });
            expect(staleCall.status()).toBe(409);
            expect((await staleCall.json()).statusMessage).toMatch(/connector was updated/i);

            const staleReview = member.waitForResponse(response => new URL(response.url()).pathname === '/api/connectors'
                && response.request().postDataJSON()?.operation === 'review-action');
            await button(member, 'Allow once').click();
            const refused = await staleReview;
            expect(refused.status()).toBe(409);
            expect((await refused.json()).statusMessage).toMatch(/connector was updated/i);
            await expect(button(member, 'Stop generation')).toHaveCount(0);
            const afterStale = (await observe()).mcpRequests;
            expect(afterStale).toBe(beforeStale);
            await info.attach('stale-connector-dispatch', { contentType: 'application/json', body: JSON.stringify({
                automatic: staleCall.status(), approved: refused.status(), upstreamRequests: afterStale - beforeStale,
            }) });
        } finally {
            expect(await observe('public-notes-guidance')).toBe(true);
        }
        const updated = await connection(owner, publicId);
        expect((await owner.connector({ operation: 'remove', id: publicId, revision: updated.revision })).ok()).toBe(true);
        expect((await currentMember.connector({ operation: 'test', id: publicId })).status()).toBe(403);
        expect((await currentMember.connector(callPublic)).status()).toBe(403);
        const publicRequests = (await observe()).publicRequests.slice(publicRequestsAtStart);
        expect(publicRequests.filter((request: { method: string }) => request.method === 'tools/call')).toHaveLength(5);
        expect(publicRequests.every((request: { hasAuthorization: boolean }) => !request.hasAuthorization)).toBe(true);
        await info.attach('anonymous-connector', { contentType: 'application/json', body: JSON.stringify({
            publicRequests, keyedCallDuringVaultOutage: 'vault-unavailable', priorGrantRejected: true,
        }) });
    } finally {
        await member.context().close();
    }
});

test('Connector files · sends a chat photo only to an upload address the connector returned, and shows returned images', async ({ page, baseURL }, info) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    const origin = new URL(baseURL!).origin;
    const mutation = { origin, 'x-or3-cloud-intent': 'mutation' };
    const login = await page.request.post('/api/basic-auth/sign-in', { headers: mutation, data: { email: ownerEmail, password } });
    expect(login.ok(), await login.text()).toBe(true);
    const { session } = await (await page.request.get('/api/auth/session')).json();
    const headers = { ...mutation, 'x-or3-account': JSON.stringify([session.provider, session.user.id, session.workspace.id]) };
    const connector = (data: Record<string, unknown>) => page.request.post('/api/connectors', { headers, data });
    const observe = async (query = '') => (await page.request.get(fixture + '/control' + query,
        { headers: { 'x-fixture-control': control } })).json();
    const added = await connector({ operation: 'add', name: 'Design Files', url: fixture + '/mcp-files', signIn: 'none' });
    expect(added.ok(), await added.text()).toBe(true);
    const { id } = await added.json();
    try {
        expect((await connector({ operation: 'test', id })).ok()).toBe(true);
        const listed = (await (await connector({ operation: 'list' })).json()).connectors.find((entry: { id: string }) => entry.id === id);
        // The app's own upload action joins the service's tools because one of them mentions uploads.
        expect(listed.actions.map((action: { name: string }) => action.name)).toEqual(['create_upload_url', 'preview_design', 'get_design_pages', 'or3:send_file']);

        await page.goto('/chat');
        await page.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
        await button(page, /^Plugins & Connectors/).click();
        await page.getByRole('switch', { name: 'Use Design Files in this chat' }).click();
        await button(page, 'Close chat settings').click();
        const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=', 'base64');
        const photoHash = (await import('node:crypto')).createHash('sha256').update(photo).digest('hex');
        const chooser = page.waitForEvent('filechooser');
        await button(page, 'Add attachments').click();
        await (await chooser).setFiles({ name: 'photo.png', mimeType: 'image/png', buffer: photo });
        const uploadsBefore = (await observe()).uploads.length;
        const sendText = async (text: string) => {
            await page.getByRole('textbox', { name: 'Message input' }).fill(text);
            await button(page, 'Send message').click();
        };
        const approval = page.locator('section[aria-label="Design Files · Send a chat file"]').last();

        // First upload: the card shows the file and where it goes, then sends once.
        await sendText('Send my photo to Design Files.');
        await expect(approval.getByText('photo.png', { exact: false })).toBeVisible();
        await expect(approval.getByText('127.0.0.1', { exact: true })).toBeVisible();
        const shot = (name: string, target: Page | Locator = page) => target.screenshot({ path: resolve('test-results/connector-files', name + '.png') })
            .then(body => info.attach(name, { body, contentType: 'image/png' }));
        await shot('1-upload-approval-card', approval);
        await shot('2-upload-approval-chat');
        await button(page, 'Allow once').click();
        await expect(message(page, 'Uploaded the photo as MEDIA_' + (uploadsBefore + 1) + '.')).toBeVisible();
        await shot('3-upload-finished');
        let { uploads } = await observe();
        expect(uploads.slice(uploadsBefore)).toEqual([{ sha256: photoHash, contentType: 'application/octet-stream', hasAuthorization: false }]);

        // Always allow covers this destination host for later uploads.
        await sendText('Send my photo to Design Files again.');
        await expect(button(page, 'Always allow')).toBeEnabled();
        await button(page, 'Always allow').click();
        await expect(message(page, 'Uploaded the photo as MEDIA_' + (uploadsBefore + 2) + '.')).toBeVisible();
        await sendText('Send my photo to Design Files a third time.');
        await expect(message(page, 'Uploaded the photo as MEDIA_' + (uploadsBefore + 3) + '.')).toBeVisible();
        await expect(button(page, 'Allow once')).toHaveCount(0);
        ({ uploads } = await observe());
        expect(uploads.slice(uploadsBefore).map((upload: { sha256: string }) => upload.sha256)).toEqual([photoHash, photoHash, photoHash]);

        // An address the connector never returned is refused before any byte leaves the app, even with Always allow.
        await sendText('Send my photo to an invented address with Design Files.');
        await expect(message(page, 'Invented upload finished.')).toBeVisible();
        expect((await observe()).uploads).toHaveLength(uploadsBefore + 3);
        expect(await observe('?action=model-saw&text=' + encodeURIComponent('upload address this connector returned in this chat'))).toBe(true);
        // The refused call's card says why, instead of staying blank.
        await expect(page.getByText('Send files only to an upload address this connector returned', { exact: false }).last()).toBeVisible();
        await shot('4-invented-address-refused');

        // A reply larger than the old 512 KB limit carries an image, which the card shows.
        await sendText('Show the design preview from Design Files.');
        await expect(message(page, 'Preview shown.')).toBeVisible();
        const preview = page.getByRole('img', { name: 'Design preview' });
        await expect(preview).toBeVisible();
        expect(await preview.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(320);
        await preview.scrollIntoViewIfNeeded();
        await shot('5-connector-image');

        // Previews returned as links are fetched and shown too. The read runs without approval even though its
        // description mentions comments and replies, and the link that fails is skipped.
        await sendText('Show the design page thumbnails from Design Files.');
        await expect(message(page, 'Pages shown.')).toBeVisible();
        const thumbnail = page.getByRole('img', { name: 'Image 1 from the connector' });
        await expect(thumbnail).toBeVisible();
        expect(await thumbnail.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(240);
        await expect(page.getByRole('img', { name: 'Image 2 from the connector' })).toHaveCount(0);
        await expect(button(page, 'Allow once')).toHaveCount(0);
        await thumbnail.scrollIntoViewIfNeeded();
        await shot('6-linked-thumbnail');
        await info.attach('connector-observations', { contentType: 'application/json', body: JSON.stringify({
            uploads: uploads.slice(uploadsBefore), refusedInventedAddress: true, previewShown: true, linkedThumbnailShown: true,
        }) });
    } finally {
        const current = (await (await connector({ operation: 'list' })).json()).connectors.find((entry: { id: string }) => entry.id === id);
        if (current) expect((await connector({ operation: 'remove', id, revision: current.revision })).ok()).toBe(true);
    }
});
