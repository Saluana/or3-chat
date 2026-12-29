import { writeFile } from 'node:fs/promises';
import { expect, test, type Page, type Request, type Route } from '@playwright/test';
import { readCloudBackupRows } from '../../shared/storage/workspace-archive';

const fixture = process.env.OR3_CONNECTORS_E2E_ORIGIN;
const control = process.env.OR3_CONNECTORS_E2E_CONTROL;
const name = 'Office Calendar';
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
const review = (page: Page) => page.getByRole('group', { name: /^(Review invitation|Invitation details)$/ });
const send = (page: Page) => review(page).getByRole('button', { name: 'Send invitation', exact: true });
const check = (page: Page) => review(page).getByRole('button', { name: 'Check invitation status', exact: true });
const status = (page: Page) => review(page).getByRole('status');
const grant = (page: Page) => page.getByRole('switch', { name: `Use ${name} in this chat`, exact: true });

type Counts = { calendarCalls: { find_times: number; check_time: number; send_invitation: number; find_invitation: number };
    bookings: number; mcpRequests: number; refreshAttempts: number };

async function fixtureRequest<T>(action?: string, configuration?: Record<string, unknown>): Promise<T> {
    const url = new URL('/control', fixture!);
    if (action) url.searchParams.set('action', action);
    const response = await fetch(url, {
        headers: { 'x-fixture-control': control!, 'content-type': 'application/json' },
        ...(configuration ? { method: 'POST', body: JSON.stringify(configuration) } : {}),
    });
    expect(response.ok).toBe(true);
    return response.json();
}

function connectorResponse(page: Page, operation: string, mode?: string) {
    return page.waitForResponse(response => {
        if (new URL(response.url()).pathname !== '/api/connectors') return false;
        const request = response.request().postDataJSON();
        return request?.operation === operation && (mode === undefined || request.mode === mode);
    });
}

async function replayApproval(page: Page, approval: Request, mode: 'book' | 'find' = 'book') {
    return page.request.post(approval.url(), {
        headers: {
            origin: new URL(approval.url()).origin,
            'x-or3-account': (await approval.headerValue('x-or3-account'))!,
            'x-or3-cloud-intent': (await approval.headerValue('x-or3-cloud-intent'))!,
            'x-or3-connector-approval': 'calendar',
        },
        data: { ...approval.postDataJSON(), mode },
    });
}

async function signIn(page: Page, fromPhone = false) {
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await button(page, 'Dismiss welcome').click({ timeout: 2_500 }).catch(() => undefined);
    const form = page.getByRole('dialog', { name: 'Welcome back', exact: true });
    let emptyCardOpenedSignIn;
    if (fromPhone) {
        await expect(page.locator('.ProseMirror p.is-editor-empty')).toHaveAttribute('data-placeholder', 'Sign in to start chatting');
        await page.locator('.chat-empty-state').getByRole('button', { name: 'Start a chat', exact: true }).tap();
        emptyCardOpenedSignIn = await form.waitFor({ state: 'visible', timeout: 3_000 }).then(() => true, () => false);
        if (!emptyCardOpenedSignIn) {
            await button(page, 'More options').tap();
            await button(page, 'Login').tap();
        }
    } else await button(page, 'Login').click();
    await form.getByRole('textbox', { name: /^(?:Username or email|Email)$/ }).fill('connectors-owner@example.test');
    await form.getByLabel('Password', { exact: true }).fill('DisposableConnectors!123');
    const authenticated = page.waitForResponse(response => new URL(response.url()).pathname === '/api/basic-auth/sign-in');
    await form.getByRole('button', { name: 'Sign in', exact: true }).click();
    expect((await authenticated).ok()).toBe(true);
    await expect(form).not.toBeVisible();
    return emptyCardOpenedSignIn;
}

async function openPicker(page: Page) {
    await page.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
    await button(page, /^Plugins & Connectors/).click();
}

async function connectCalendar(page: Page) {
    await signIn(page);
    const openConnectors = () => page.goto('/chat?dashboard=core%3Aconnectors&page=connectors', { waitUntil: 'domcontentloaded' });
    await openConnectors();
    const dashboard = page.getByRole('dialog').filter({ has: button(page, 'Close dashboard') });
    const row = dashboard.getByRole('group', { name, exact: true });
    await dashboard.getByRole('button', { name: /Add a custom connector/ }).click();
    await dashboard.getByLabel('Name', { exact: true }).fill(name);
    await dashboard.getByLabel('Web address', { exact: true }).fill(`${fixture}/mcp`);
    await dashboard.getByRole('button', { name: 'Sign-in settings' }).click();
    await dashboard.getByLabel('Sign-in client ID').fill('fixture-client');
    await dashboard.getByLabel('I trust this service', { exact: true }).check();
    await dashboard.getByRole('button', { name: `Add ${name}`, exact: true }).click();
    // Sign-in happens on the connector's Configure page.
    await row.getByRole('button', { name: `Configure ${name}`, exact: true }).click();
    await row.getByRole('button', { name: `Sign in to ${name}`, exact: true }).click();
    await page.getByRole('link', { name: 'Continue as owner', exact: true }).click();
    await expect(page.getByText(name + ' connected', { exact: true })).toBeVisible();
    await openConnectors();
    await row.getByRole('button', { name: `More for ${name}`, exact: true }).click();
    await page.getByRole('menuitem', { name: 'Test', exact: true }).click();
    await row.getByRole('button', { name: `Configure ${name}`, exact: true }).click();
    // Reads start on after the first check. Invitations require review.
    await expect(row.getByRole('combobox', { name: 'Find times', exact: true })).toHaveValue('auto');
    const send = row.getByRole('combobox', { name: /^Send invitations/ });
    await expect(send).toHaveValue('ask');
    await button(page, 'Close dashboard').click();
    await openPicker(page);
    await grant(page).click();
    await expect(grant(page)).toBeChecked();
    await button(page, 'Close chat settings').click();
}

test.setTimeout(150_000);
test.use({ actionTimeout: 15_000, navigationTimeout: 30_000 });

test('Cloud calendar · two clients recover one canonical approval without resending', async ({ page, browser, baseURL }, info) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    const evidence: ({ step: string } & Counts)[] = [];
    async function record(step: string, calendarCalls: Counts['calendarCalls'], bookings: number, soft = false) {
        const observed = await fixtureRequest<Counts>();
        const { mcpRequests, refreshAttempts } = observed;
        evidence.push({ step, calendarCalls: observed.calendarCalls, bookings: observed.bookings, mcpRequests, refreshAttempts });
        const check = soft ? expect.soft : expect;
        check(observed.calendarCalls, step).toEqual(calendarCalls);
        check(observed.bookings, step).toBe(bookings);
        return observed.calendarCalls;
    }
    const contexts = [await browser.newContext({ baseURL })];
    const other = await contexts[0]!.newPage();
    try {
        await connectCalendar(page);

        await page.getByRole('textbox', { name: 'Message input' }).fill('Please find calendar times for Jordan');
        await button(page, 'Send message').click();
        await expect(button(page, /^Pick .*10:00 AM/)).toBeEnabled({ timeout: 30_000 });
        await button(page, /^Pick .*10:00 AM/).click();
        await expect(send(page)).toBeEnabled({ timeout: 30_000 });
        await expect(button(page, 'Stop generation')).toHaveCount(0);
        const preview = { find_times: 1, check_time: 0, send_invitation: 0, find_invitation: 0 };
        await record('availability card and selected time', preview, 0);

        const cardMessage = review(page).locator('xpath=ancestor::*[@data-msg-id][1]');
        const messageId = await cardMessage.getAttribute('data-msg-id');
        expect(messageId).toBeTruthy();
        await expect(page).toHaveURL(/\/chat\/[\w-]+/);
        const chat = new URL(page.url()).pathname;
        await signIn(other);
        await other.goto(chat, { waitUntil: 'domcontentloaded' });
        await expect(other.locator(`[data-msg-id="${messageId}"]`).getByRole('group', { name: 'Review invitation' }))
            .toBeVisible({ timeout: 30_000 });
        await expect(send(other)).toBeEnabled();
        await record('other client opened the synced card', preview, 0);
        const { session } = await (await page.request.get('/api/auth/session')).json();
        const backupPath = '/api/workspaces/backup?workspaceId=' + encodeURIComponent(session.workspace.id);
        const canonicalSelection = (expected: Record<string, unknown>) => expect.poll(async () => {
            const backup = await other.request.get(backupPath);
            expect(backup.ok()).toBe(true);
            const archive = new Blob([new Uint8Array(await backup.body())]);
            for await (const { table, row } of readCloudBackupRows(archive)) {
                if (table !== 'messages' || row.id !== messageId) continue;
                const data = row.data as { tool_cards?: Record<string, { state: unknown }> };
                return Object.values(data.tool_cards ?? {})[0]?.state;
            }
        }).toMatchObject(expected);

        // Revoke in the other client while the first is waiting on the calendar itself.
        await openPicker(other);
        await expect(grant(other)).toBeChecked();
        await fixtureRequest('hold-calendar-check');
        const denied = connectorResponse(page, 'calendar', 'book');
        await send(page).click();
        try {
            await expect.poll(async () => (await fixtureRequest<Counts>()).calendarCalls.check_time).toBe(1);
            const revoked = connectorResponse(other, 'grant');
            await grant(other).click();
            expect((await revoked).ok()).toBe(true);
            await expect(grant(other)).not.toBeChecked();
        } finally { await fixtureRequest('release-calendar-check'); }
        expect((await denied).status()).toBe(403);
        await expect(check(page)).toBeEnabled();
        const checkedGrant = { ...preview, check_time: 1 };
        await record('grant revoked after fresh availability but before dispatch', checkedGrant, 0);

        const restored = connectorResponse(other, 'grant');
        await grant(other).click();
        expect((await restored).ok()).toBe(true);
        await expect(grant(other)).toBeChecked();
        await button(other, 'Close chat settings').click();
        await openPicker(page);
        await expect(grant(page)).toBeChecked();
        await button(page, 'Close chat settings').click();
        await check(page).click();
        await expect(send(page)).toBeEnabled();

        let checkedCard = checkedGrant;
        const editedText = 'Please bring the agenda.';
        for (const state of [{ slotId: 'morning', text: editedText }, { slotId: 'morning', canceled: true }]) {
            const start = async () => {
                await fixtureRequest('hold-calendar-check');
                await send(page).click();
                await expect.poll(async () => (await fixtureRequest<Counts>()).calendarCalls.check_time).toBe(checkedCard.check_time + 1);
            };
            // Preserve the slot even if the regression sends, so each boundary can be exercised.
            await fixtureRequest('calendar', { dropNextSend: true });
            const response = connectorResponse(page, 'calendar', 'book');
            const validated = Promise.withResolvers<number>();
            const releaseValidation = Promise.withResolvers<void>();
            const delayValidation = async (route: Route) => {
                const request = route.request().postDataJSON();
                if (request?.operation !== 'calendar' || request.mode !== 'validate') return route.fallback();
                const result = await route.fetch();
                validated.resolve(result.status());
                await releaseValidation.promise;
                await route.fulfill({ response: result });
            };
            try {
                if (state.text) {
                    // Let the edit clear private-text validation before the booking takes the member lease.
                    // The browser saves the real card edit only after availability is in flight.
                    await other.route('**/api/connectors', delayValidation);
                    await review(other).getByRole('button', { name: 'Edit invitation' }).click();
                    await review(other).getByRole('textbox', { name: 'Invitation text' }).fill(state.text);
                    await review(other).getByRole('button', { name: 'Review changes' }).click();
                    expect(await validated.promise).toBe(200);
                    await start();
                    releaseValidation.resolve();
                } else {
                    await start();
                    await review(other).getByRole('button', { name: 'Cancel invitation' }).click();
                }
                await canonicalSelection(state);
            } finally {
                releaseValidation.resolve();
                await other.unroute('**/api/connectors', delayValidation);
                await fixtureRequest('release-calendar-check');
            }
            expect.soft((await response).status()).toBe(403);
            await expect(check(page)).toHaveCount(0);
            await expect(status(page)).toHaveText(state.canceled ? 'Invitation canceled.' : 'Invitation wasn’t sent.');
            if (state.text) await expect(review(page).getByText(editedText, { exact: true })).toBeVisible();
            checkedCard = await record(state.canceled ? 'card canceled during availability' : 'invitation text edited during availability',
                { ...checkedCard, check_time: checkedCard.check_time + 1 }, 0, true);
            await fixtureRequest('calendar', { dropNextSend: false });
        }
        await button(other, /^Pick .*10:00 AM/).click();
        await canonicalSelection({ slotId: 'morning' });
        await expect(send(page)).toBeEnabled();
        await fixtureRequest('calendar', { take: 'morning' });
        await send(page).click();
        const afternoon = page.getByRole('button', { name: /^Pick .*1:00 PM/ });
        await expect(afternoon).toBeEnabled();
        await expect(review(page)).toHaveCount(0);
        const taken = { ...checkedCard, check_time: checkedCard.check_time + 1 };
        await record('the approved time was taken before dispatch', taken, 0);
        await afternoon.click();
        await expect(send(page)).toBeEnabled();
        await expect(review(other).getByText(/1:00 PM/)).toBeVisible({ timeout: 20_000 });

        // A transport loss without a booking still requires a definitive lookup.
        await fixtureRequest('calendar', { dropNextSend: true, hideOutcome: true });
        const firstBooking = connectorResponse(page, 'calendar', 'book');
        await send(page).click();
        const firstRequest = (await firstBooking).request();
        const first = firstRequest.postDataJSON();
        await expect(status(page)).toHaveText('We couldn’t confirm whether the invitation was sent.');
        await expect(send(page)).toHaveCount(0);
        const uncertain = { ...taken, check_time: taken.check_time + 1, send_invitation: taken.send_invitation + 1,
            find_invitation: taken.find_invitation + 1 };
        await record('reply lost before any booking', uncertain, 0);

        const competingBooking = connectorResponse(other, 'calendar', 'book');
        await send(other).click();
        const competing = await competingBooking;
        expect(competing.status()).toBe(409);
        const second = competing.request().postDataJSON();
        expect(second.card).toEqual(first.card);
        expect(second.invitation).toEqual(first.invitation);
        expect(second.requestId).not.toBe(first.requestId);
        await expect(status(other)).toHaveText('We couldn’t confirm whether the invitation was sent.');
        await expect(send(other)).toHaveCount(0);
        const competingCheck = { ...uncertain, find_invitation: uncertain.find_invitation + 1 };
        await record('separate client approved the same card while its outcome was unknown', competingCheck, 0);

        await fixtureRequest('calendar', { hideOutcome: false });
        await check(other).click();
        await expect(status(other)).toHaveText('Invitation wasn’t sent.');
        await expect(send(other)).toBeEnabled();
        const retryAvailable = { ...competingCheck, find_invitation: competingCheck.find_invitation + 1 };
        await record('provider confirmed no booking before retry became available', retryAvailable, 0);

        await fixtureRequest('calendar', { dropNextSend: true });
        const replayOld = await replayApproval(page, firstRequest);
        expect.soft(replayOld.status(), 'the resolved attempt ID is terminal').toBe(409);
        await record('replayed the resolved attempt ID', retryAvailable, 0, true);
        await fixtureRequest('calendar', { dropNextSend: false });
        // Reconcile even on the pre-fix server so the fresh click can still be exercised.
        expect(await (await replayApproval(page, firstRequest, 'find')).json()).toMatchObject({ outcome: 'not_sent' });
        const afterReplay = (await fixtureRequest<Counts>()).calendarCalls;

        await fixtureRequest('calendar', { loseResponse: true, hideOutcome: true });
        const freshBooking = connectorResponse(other, 'calendar', 'book');
        await send(other).click();
        const fresh = (await freshBooking).request().postDataJSON();
        expect(fresh.requestId).not.toBe(first.requestId);
        expect(fresh.requestId).not.toBe(second.requestId);
        await expect(status(other)).toHaveText('We couldn’t confirm whether the invitation was sent.');
        await expect(send(other)).toHaveCount(0);
        const booked = { ...afterReplay, check_time: afterReplay.check_time + 1, send_invitation: afterReplay.send_invitation + 1,
            find_invitation: afterReplay.find_invitation + 1 };
        await record('fresh approval booked once and lost the upstream reply', booked, 1);
        await other.reload({ waitUntil: 'domcontentloaded' });
        await expect(check(other)).toBeEnabled();
        await expect(send(other)).toHaveCount(0);
        await record('remounted the uncertain card', booked, 1);

        const replayContext = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 },
            isMobile: true, hasTouch: true });
        contexts.push(replayContext);
        const replayPage = await replayContext.newPage();
        const approval = (await freshBooking).request();
        const headers = {
            origin: new URL(approval.url()).origin,
            'x-or3-account': (await approval.headerValue('x-or3-account'))!,
            'x-or3-cloud-intent': (await approval.headerValue('x-or3-cloud-intent'))!,
        };
        const data = { operation: 'calendar-receipt', target: fresh.invitation.target, card: fresh.card };
        const signedOut = await replayPage.request.post(approval.url(), { headers, data });
        expect(signedOut.status()).toBe(401);
        const emptyCardOpenedSignIn = await signIn(replayPage, true);
        await info.attach('phone-sign-in', { contentType: 'application/json',
            body: JSON.stringify({ viewport: replayPage.viewportSize(), emptyCardOpenedSignIn,
                signInPath: emptyCardOpenedSignIn ? 'Start a chat' : 'More options → Login' }) });
        const wrongCard = await replayPage.request.post(approval.url(), {
            headers, data: { ...data, card: { ...data.card, callId: 'missing-calendar-call' } },
        });
        expect(wrongCard.status()).toBe(403);
        const beforeOpen = await fixtureRequest<Counts>();
        await replayPage.goto(chat, { waitUntil: 'domcontentloaded' });
        await expect(check(replayPage)).toBeEnabled({ timeout: 30_000 });
        await expect(review(replayPage).getByText(/1:00 PM/)).toBeVisible();
        await expect(review(replayPage).getByRole('button')).toHaveText(['Check invitation status']);
        await info.attach('fresh uncertain booking', { body: await review(replayPage).screenshot({ animations: 'disabled' }),
            contentType: 'image/png' });
        const afterOpen = await fixtureRequest<Counts>();
        expect(afterOpen.mcpRequests).toBe(beforeOpen.mcpRequests);
        expect(afterOpen.refreshAttempts).toBe(beforeOpen.refreshAttempts);
        await record('clean browser opened the actual reviewed slot without contacting the calendar', booked, 1);

        // The specialized endpoint must reject an unsafe current lookup even while the card revision still matches.
        await fixtureRequest('calendar', { lookupDescription: 'Looks up the request and sends an email.' });
        const unsafeLookup = await replayApproval(replayPage, approval, 'find');
        expect.soft(unsafeLookup.status()).toBe(403);
        await record('refused a status lookup that advertises sending an email', booked, 1, true);
        await fixtureRequest('calendar', { lookupDescription: '', guidance: 'Use the team calendar for invitations.' });

        // Guidance changes the catalog revision without changing the connected account or approved actions.
        const request = (data: Record<string, unknown>) => replayPage.request.post(approval.url(), { headers, data });
        const { id, revision, grant: originalGrant } = fresh.invitation.target;
        expect((await request({ operation: 'test', id })).ok()).toBe(true);
        const catalog = await request({ operation: 'list' });
        expect(catalog.ok()).toBe(true);
        const { connectors } = await catalog.json();
        expect(connectors).toContainEqual(expect.objectContaining({
            id, grant: originalGrant, revision: expect.not.stringMatching(revision),
            actions: expect.arrayContaining([expect.objectContaining({ instructions: 'Use the team calendar for invitations.' })]),
        }));
        expect((await replayApproval(replayPage, approval)).status()).toBe(409);
        await replayPage.reload({ waitUntil: 'domcontentloaded' });
        await expect(check(replayPage)).toBeEnabled({ timeout: 30_000 });

        await fixtureRequest('calendar', { hideOutcome: false });
        await check(replayPage).click();
        await expect(status(replayPage)).toHaveText('Invitation sent.');
        await expect(review(replayPage).getByText(/1:00 PM/)).toBeVisible();
        await info.attach('fresh confirmed booking', { body: await review(replayPage).screenshot({ animations: 'disabled' }),
            contentType: 'image/png' });
        const recovered = { ...booked, find_invitation: booked.find_invitation + 1 };
        await record('recovered the original booking after a guidance revision', recovered, 1);
        const confirmed = await fixtureRequest<Counts>();
        await other.reload({ waitUntil: 'domcontentloaded' });
        await expect(status(other)).toHaveText('Invitation sent.');
        await expect(review(other).getByText(/1:00 PM/)).toBeVisible();
        await expect(review(other).getByRole('button')).toHaveCount(0);
        expect((await fixtureRequest<Counts>()).mcpRequests).toBe(confirmed.mcpRequests);
        await record('remounted the confirmed invitation without contacting the calendar', recovered, 1);

        const replay = await replayApproval(replayPage, firstRequest);
        expect(replay.status()).toBe(409);
        await record('an older approval stayed stale after receipt recovery', recovered, 1);
    } finally {
        await Promise.all(contexts.map(context => context.close()));
        const path = info.outputPath('calendar-approval.json');
        await writeFile(path, JSON.stringify({ browser: browser.version(), evidence }, null, 2) + '\n');
        await info.attach('Cloud calendar approval', { path, contentType: 'application/json' });
    }
});

test('Cloud calendar · review and send a model proposal replacement', async ({ page, browser, baseURL }, info) => {
    test.skip(!fixture || !control, 'Requires the disposable Cloud connector harness.');
    const evidence: ({ step: string } & Counts)[] = [];
    const context = await browser.newContext({ baseURL });
    const other = await context.newPage();
    async function record(step: string, calendarCalls: Counts['calendarCalls'], bookings: number) {
        const { calendarCalls: calls, bookings: count, mcpRequests, refreshAttempts } = await fixtureRequest<Counts>();
        evidence.push({ step, calendarCalls: calls, bookings: count, mcpRequests, refreshAttempts });
        expect(calls, step).toEqual(calendarCalls);
        expect(count, step).toBe(bookings);
    }

    try {
        await connectCalendar(page);
        await page.getByRole('textbox', { name: 'Message input' }).fill('Please propose a calendar invitation for Jordan');
        await button(page, 'Send message').click();
        await expect(review(page).getByText(/10:00 AM/)).toBeVisible({ timeout: 30_000 });
        await expect(send(page)).toBeEnabled();
        await expect(button(page, 'Stop generation')).toHaveCount(0);
        const preview = { find_times: 1, check_time: 0, send_invitation: 0, find_invitation: 0 };
        await record('model proposal reviewed at 10:00 AM', preview, 0);

        const chat = new URL(page.url()).pathname;
        await signIn(other);
        await other.goto(chat, { waitUntil: 'domcontentloaded' });
        await expect(review(other).getByText(/10:00 AM/)).toBeVisible({ timeout: 30_000 });

        await fixtureRequest('calendar', { take: 'morning', offerReplacement: true });
        await send(page).click();
        const replacement = button(page, /^Pick .*3:00 PM/);
        await expect(replacement).toBeEnabled();
        await expect(review(page)).toHaveCount(0);
        await expect(page.getByRole('group', { name: 'Available times' }).getByRole('status'))
            .toHaveText('That time was taken. Choose another time.');
        const taken = { ...preview, check_time: 1 };
        await record('original time became unavailable and service offered 3:00 PM', taken, 0);

        await replacement.click();
        await expect(review(page).getByText(/3:00 PM/)).toBeVisible();
        await expect(send(page)).toBeEnabled();
        await expect.soft(review(other).getByText(/3:00 PM/)).toBeVisible({ timeout: 20_000 });
        await record('replacement selected for review before any invitation was sent', taken, 0);

        const bookedResponse = connectorResponse(page, 'calendar', 'book');
        await send(page).click();
        expect((await bookedResponse).ok()).toBe(true);
        await expect(status(page)).toHaveText('Invitation sent.');
        await expect(review(page).getByText(/3:00 PM/)).toBeVisible();
        const booked = { ...taken, check_time: 2, send_invitation: 1 };
        await record('explicit replacement approval checked availability and booked once', booked, 1);

        await expect(send(other)).toBeEnabled();
        await send(other).click();
        await expect(status(other)).toHaveText('Invitation sent.');
        await expect(review(other).getByText(/3:00 PM/)).toBeVisible();
        await record('the other browser confirmed the same booking without another provider call', booked, 1);
    } finally {
        await context.close();
        const path = info.outputPath('calendar-replacement.json');
        await writeFile(path, JSON.stringify({ browser: browser.version(), evidence }, null, 2) + '\n');
        await info.attach('Cloud calendar replacement', { path, contentType: 'application/json' });
    }
});
