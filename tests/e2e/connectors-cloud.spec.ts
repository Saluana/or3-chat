import { connectorScreenshots } from './fixtures/connector-status-screenshots';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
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
    await connection.getByRole('button', { name: 'Sign in to ' + label }).click();
    await page.getByRole('link', { name: 'Continue as ' + account }).click();
    await expect(page).toHaveURL(/connector-sign-in=connected/);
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
        return (await response.json()).connectors[0];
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
        await panel(page).getByRole('button', { name: 'Sign-in settings' }).click();
        await panel(page).getByLabel('Sign-in client ID').fill('fixture-client');
        await panel(page).getByLabel('I trust this service', { exact: true }).check();
        await panel(page).getByRole('button', { name: 'Add Team Notes', exact: true }).click();
        await signInConnector(page, 'owner');
        expect(await operation('calendar-hint', { readOnly: 'true' })).toBe(true);
        await fromMenu(page, name, 'Test');
        await expect(row(page).getByText('Not used yet', { exact: true })).toBeVisible();
        await row(page).getByRole('button', { name: 'Configure Team Notes' }).click();
        // The first successful check turns on every read.
        await expect(row(page).getByRole('switch', { name: 'Search notes' })).toBeChecked();
        await expect(row(page).getByRole('switch', { name: 'Read private notes' })).toBeChecked();
        await expect(row(page).getByRole('switch', { name: /Send invitations/ })).toHaveCount(0);
        expect(await operation('calendar-hint', { readOnly: 'false' })).toBe(true);
        await row(page).getByRole('button', { name: 'Test Team Notes' }).click();
        await row(page).getByRole('switch', { name: /Send invitations/ }).click();
        await expect(row(page).getByRole('switch', { name: /Send invitations/ })).toBeChecked();
        // Reads start on; the owner turns Find times off to prove proposals respect it.
        const findTimes = row(page).getByRole('switch', { name: 'Find times', exact: true });
        if (await findTimes.isChecked()) await findTimes.click();
        await expect(findTimes).not.toBeChecked();

        const alice = await member('alice');
        const bob = await member('bob');
        await openConnectors(alice);
        await openConnectors(bob);
        await expect(panel(bob).getByRole('button', { name: /Add a custom connector/ })).toHaveCount(0);
        await row(alice).getByRole('button', { name: 'Sign in to Team Notes' }).click();
        const initialRevision = (await status(page)).revision;
        expect((await connector(page.context(), { operation: 'test', id: (await status(page)).id })).ok()).toBe(true);
        expect((await status(page)).revision).toBe(initialRevision);
        await alice.getByRole('link', { name: 'Continue as alice' }).click();
        await expect(alice).toHaveURL(/connector-sign-in=connected/);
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
        const request = { operation: 'call', id: aliceRow.id, threadId: aliceThread, toolName: privateNotes.toolName, args: {} };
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
        await findTimes.click();
        await expect(findTimes).toBeChecked();
        expect(await operation('calendar-definition', { changed: 'true' })).toBe(true);
        await refuseCalendar('with a changed Find times definition');
        expect(await operation('calendar-definition', { changed: 'false' })).toBe(true);
        expect(await operation('calendar-hint', { readOnly: 'true' })).toBe(true);
        await refuseCalendar('with the mislabelled action');
        expect(await operation('calendar-hint', { readOnly: 'false' })).toBe(true);
        const settledChecks = await finished(alice).count();
        await alice.reload();
        await expect(finished(alice)).toHaveCount(settledChecks);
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
        await operation('expire-permanently');
        const expired = await connector(alice.context(), request);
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
        expect((await connector(alice.context(), request)).status()).toBe(403);
        expect((await alice.request.post('/api/openrouter/stream', { headers: mutation, data: {
            model: '~openai/gpt-luna-latest', _threadId: aliceThread, messages: [{ role: 'user', content: 'Search the notes' }],
            tools: [cloudConnectorDefinition(search)],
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
        await expect(row(bob)).toHaveCount(0);
        expect(await operation('inspect', { ...vaultScope, user: bobSession.user.id })).toBe('deleted');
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
    await button(page, /^Model catalog/).click();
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
    const notice = page.locator('#chat-input-main [role="status"]').filter({ hasText: 'can’t use plugins' });
    const offer = button(page, 'Use Direct fixture in this chat');
    await expect(notice).toContainText('can’t read these images');
    await expect(offer).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.soft.poll(() => statusRequests, { intervals: [150] }).toBe(beforeImpossible);

    await removeImage.click();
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
        await tab.getByLabel('Key for ' + label, { exact: true }).fill('fixture-pasted-key-cloud-2026');
        await button(tab, 'Save key for ' + label).click();
        await check(tab, label, 'Ready');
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
                await panel(page).getByRole('button', { name: 'Sign-in settings' }).click();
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
