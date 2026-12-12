import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { DEFAULT_CHAT_MODEL } from '../../shared/ai/chat-model';
import { checkCalendarMember, checkDisabledCalendarMember, openCalendarMember } from './fixtures/workspace-chat-home-member';
import { measureChatHomeComposer, submitWithPendingWidget } from './fixtures/workspace-chat-home-timing';

const pluginId = 'or3.workspace-calendar';

test.skip(!process.env.OR3_WORKSPACE_CHAT_HOME_CALENDAR_CANDIDATE,
    'Use the disposable SQLite and filesystem workspace cloud runner with --chat-home.');

test.use({
    viewport: { width: 1440, height: 920 },
    colorScheme: 'light',
    launchOptions: { args: ['--renderer-process-limit=2'] },
});

test('installed calendar widgets and pane keep independent dates and lose access on disable', async ({ page, browser }, info) => {
    test.setTimeout(150_000);
    const origin = new URL(info.project.use.baseURL!).origin;
    const adminHeaders = { origin, 'x-or3-admin-intent': 'admin' };
    const workspaceHeaders = { origin, 'x-or3-cloud-intent': 'mutation' };
    const api = page.request;
    const checked = async (response: Awaited<ReturnType<typeof api.get>>) => {
        const body = await response.text();
        expect(response.ok(), `${response.status()} ${body}`).toBe(true);
        return JSON.parse(body);
    };
    await checked(await api.post('/api/basic-auth/sign-in', { headers: { origin }, data: {
        email: 'workspace-e2e@example.test', password: 'DisposableWorkspaceE2e!123',
    } }));
    await checked(await api.post('/api/admin/auth/login', { headers: adminHeaders, data: {
        username: 'workspace-e2e-admin', password: 'DisposableAdminE2e!123',
    } }));
    const session = await checked(await api.get('/api/auth/session'));
    const workspaceId = session.session.workspace.id as string;
    const candidateDirectory = process.env.OR3_WORKSPACE_CHAT_HOME_CALENDAR_CANDIDATE!;
    const packagePath = `/api/admin/plugins/packages/${pluginId}`;
    const upload = async (name: string, mimeType = 'application/zip') => ({
        name, mimeType, buffer: await readFile(join(candidateDirectory, name)),
    });
    const parts = {
        workspaceId,
        package: await upload('package.zip'),
        source: await upload('source.zip'),
        receipt: await upload('receipt.json', 'application/json'),
    };
    const admit = async (approval?: { requestedGrants: string[]; packageDigest: string; authoritySha256: string }) =>
        checked(await api.post('/api/admin/plugins/development/admit', { headers: adminHeaders, multipart: {
            ...parts,
            ...(approval ? {
                approvedGrants: JSON.stringify(approval.requestedGrants),
                expectedPackageDigest: approval.packageDigest,
                expectedAuthoritySha256: approval.authoritySha256,
            } : {}),
        } }));
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
    await page.goto('/chat');
    const composer = page.getByRole('textbox', { name: 'Message input', exact: true });
    await expect(composer).toBeVisible({ timeout: 45_000 });
    const baseline = await measureChatHomeComposer(composer);
    const review = await admit();
    if (review.stage === 'pointer' && review.codes?.includes('already-installed')) {
        // Watch iterations reuse only the same previously verified package.
        await checked(await api.post('/api/admin/plugins/workspace-enable', { headers: adminHeaders, data: {
            workspaceId, pluginId, enabled: true,
        } }));
    } else {
        expect(review, JSON.stringify(review)).toMatchObject({ ok: false, stage: 'grants' });
        expect(review.requestedGrants).toContain('ui.pane.register');
        const installed = await admit(review);
        expect(installed, JSON.stringify(installed)).toMatchObject({ ok: true, packageDigest: review.packageDigest });
        const canary = async () => checked(await api.post(`${packagePath}/canary`, { headers: adminHeaders, data: { workspaceId } }));
        const candidate = await canary();
        if (!candidate.ok) {
            expect(candidate.clientCanary?.status).toBe('awaiting-client');
            const proof = await page.evaluate(async (ticket) => {
                const source = '/_nuxt/composables/plugins/portable-canary.ts';
                const module = await import(/* @vite-ignore */ source);
                return module.reportCandidateClientCanary(ticket);
            }, candidate.clientCanary.ticket);
            expect(proof.status, JSON.stringify(proof)).toBe('passed');
            expect((await canary()).ok).toBe(true);
        }
        await checked(await api.post(`${packagePath}/promote`, { headers: adminHeaders, data: {
            workspaceId, candidateDigest: review.packageDigest,
        } }));
    }

    const current = await checked(await api.get(`/api/workspaces/home?workspaceId=${encodeURIComponent(workspaceId)}`));
    const tile = (id: string, display: 'month' | 'agenda') => ({
        id: `cell-${id}`, span: 1, blocks: [
            { id, kind: 'widget', pluginId, widgetId: 'calendar', settings: { display } },
        ],
    });
    await checked(await api.post('/api/workspaces/home', { headers: workspaceHeaders, data: {
        workspaceId, revision: current.revision,
        layout: { version: 1, rows: [
            { id: 'title', columns: 1, cells: [
                { id: 'title-cell', span: 1, blocks: [{ id: 'heading', kind: 'heading', text: 'Team calendar' }] },
            ] },
            { id: 'calendars', columns: 2, cells: [tile('month-calendar', 'month'), tile('agenda-calendar', 'agenda')] },
        ] },
    } }));

    // First send loads lazy chat modules and can trigger a Vite reload in every
    // open tab. Finish that check before starting the session-only pane edits.
    await page.goto('about:blank');
    const timingContext = await browser.newContext({
        baseURL: origin, viewport: page.viewportSize()!, colorScheme: 'light',
        storageState: { cookies: await page.context().cookies(), origins: [] },
    });
    try {
        const timingPage = await timingContext.newPage();
        const catalog = [{
            id: DEFAULT_CHAT_MODEL, canonical_slug: DEFAULT_CHAT_MODEL, name: 'Test chat model', context_length: 100_000,
            top_provider: { context_length: 100_000, max_completion_tokens: 4096 },
            architecture: { input_modalities: ['text'], output_modalities: ['text'] },
            supported_parameters: ['tools'], pricing: { prompt: '0', completion: '0' },
        }];
        await timingPage.route('**/api/openrouter/models', route => route.fulfill({ json: catalog }));
        await timingPage.route('https://openrouter.ai/api/v1/models**', route => route.fulfill({ json: { data: catalog } }));
        await timingPage.goto('/chat', { waitUntil: 'domcontentloaded' });
        await submitWithPendingWidget({
            page: timingPage, info, pluginId, baseline,
            composer: timingPage.getByRole('textbox', { name: 'Message input', exact: true }),
        });
    } finally {
        await timingContext.close();
    }

    // Hold the real response while the composer first becomes interactive.
    let releaseManifest!: () => void;
    const manifestGate = new Promise<void>(resolve => { releaseManifest = resolve; });
    await page.route('**/api/plugins/runtime-manifest', async route => {
        await manifestGate;
        await route.continue();
    });
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.addStyleTag({ content: '[id^="nuxt-devtools"], nuxt-devtools-frame { display: none !important; }' });
    await expect(composer).toBeVisible();
    await composer.focus();
    await expect(composer).toBeFocused();
    const composerPosition = (await composer.boundingBox())!.y;
    releaseManifest();
    const home = page.getByRole('region', { name: 'Workspace start screen' });
    const widgets = home.getByRole('region', { name: 'Calendar', exact: true });
    const previous = (widget: ReturnType<typeof widgets.first>) => widget.getByRole('button', { name: 'Previous month' });
    const next = (widget: ReturnType<typeof widgets.first>) => widget.getByRole('button', { name: 'Next month' });
    const month = (widget: ReturnType<typeof widgets.first>) => widget.getByRole('heading').filter({ hasText: /^(?:[A-Za-z]+) \d{4}$/ });
    const first = widgets.nth(0);
    const second = widgets.nth(1);
    await expect(widgets).toHaveCount(2);
    await expect(previous(first)).toBeVisible({ timeout: 20_000 });
    await expect(previous(second)).toBeVisible();
    await expect(composer).toBeFocused();
    expect(Math.abs((await composer.boundingBox())!.y - composerPosition)).toBeLessThan(2);
    const initialMonth = await month(first).innerText();
    await next(first).click();
    await expect(month(first)).not.toHaveText(initialMonth);
    await expect(month(second)).toHaveText(initialMonth);
    await previous(second).click();
    await expect(month(second)).not.toHaveText(await month(first).innerText());
    await second.getByRole('button', { name: /^Team planning/ }).click();
    const day = second.getByRole('heading', { level: 3 }).filter({ hasText: /, / });
    // The agenda already lists the meeting before the async selection arrives.
    await expect(day).toHaveText(/ 8$/);
    const selectedDate = await day.innerText();

    const photo = async (name: string) => {
        const path = info.outputPath(`${name}.png`);
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach(name, { path, contentType: 'image/png' });
    };
    await photo('09-live-calendar-widgets');
    // The picker with an installed app widget, for design review.
    await page.getByRole('button', { name: 'Customize start screen', exact: true }).click();
    const homeEditor = page.getByRole('region', { name: 'Customize start screen', exact: true });
    await homeEditor.getByRole('button', { name: 'Add row', exact: true }).click();
    await homeEditor.getByRole('button', { name: '1 column', exact: true }).click();
    await homeEditor.getByRole('button', { name: 'Add widget to row 3, column group 1', exact: true }).click();
    const appPicker = page.getByRole('dialog', { name: 'Add widget', exact: true });
    await expect(appPicker.getByRole('option', { name: /^Calendar/ })).toBeVisible();
    await photo('10-widget-picker-apps');
    await page.keyboard.press('Escape');
    await homeEditor.getByRole('button', { name: 'Undo layout change', exact: true }).click();
    await expect(homeEditor.getByText('Matches published version')).toBeVisible();
    await expect(homeEditor.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
    await homeEditor.getByRole('button', { name: 'Close editor', exact: true }).click();
    await expect(day).toHaveText(selectedDate);
    await second.getByRole('button', { name: 'Open calendar', exact: true }).click();
    const pane = page.getByTestId('portable-plugin-view');
    await expect(pane.getByRole('heading', { name: selectedDate, exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'New chat', exact: true }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Open in split', exact: true }).click();
    await expect(widgets).toHaveCount(2);
    await expect(pane.getByRole('heading', { name: selectedDate, exact: true })).toBeVisible();
    const paneDraft = pane.getByRole('textbox', { name: 'Event title for this session' });
    const pendingTitle = 'Unsubmitted private meeting';
    await paneDraft.fill(pendingTitle);
    const firstSplitMonth = await month(first).innerText();
    const secondSplitMonth = await month(second).innerText();
    await next(first).click();
    await expect(month(first)).not.toHaveText(firstSplitMonth);
    await expect(month(second)).toHaveText(secondSplitMonth);
    await expect(pane.getByRole('heading', { name: selectedDate, exact: true })).toBeVisible();
    await expect(paneDraft).toHaveValue(pendingTitle);
    await photo('10-calendar-and-pane');

    const privateEvent = 'Owner private calendar entry';
    await paneDraft.fill(privateEvent);
    await pane.getByRole('button', { name: 'Add to selected day', exact: true }).click();
    await expect(pane.getByText(privateEvent, { exact: true })).toBeVisible();
    const member = await openCalendarMember({ browser, owner: page, origin, workspaceId });
    try {
        await checkCalendarMember(member, info, privateEvent);
        await member.goto('about:blank');
        await checked(await api.post('/api/admin/plugins/workspace-enable', { headers: adminHeaders, data: {
            workspaceId, pluginId, enabled: false,
        } }));
        await checkDisabledCalendarMember(member);
    } finally {
        await member.context().close();
    }
    // The existing coordinator refreshes when a user returns from Admin.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(home.getByText('This app is no longer available.', { exact: true })).toHaveCount(2);
    await expect(widgets).toHaveCount(0);
    await expect(pane.getByText('Team planning', { exact: true })).toHaveCount(0);
    await photo('11-calendar-access-removed');
    await home.getByRole('button', { name: 'Replace unavailable widget', exact: true }).first().press('Enter');
    const replace = page.getByRole('dialog', { name: 'Add widget', exact: true });
    await expect(replace.getByRole('option', { name: /^Heading/ })).toBeVisible();
    await expect(replace.getByRole('option', { name: /^Calendar/ })).toHaveCount(0);
    await replace.getByRole('option', { name: /^Heading/ }).click({ timeout: 5000 });
    const editor = page.getByRole('region', { name: 'Customize start screen', exact: true });
    await expect(editor.getByRole('textbox', { name: 'Heading', exact: true })).toBeVisible();
    await editor.getByRole('button', { name: 'Undo layout change', exact: true }).click();
    await editor.getByRole('button', { name: 'Close editor' }).click();
    await expect(home.getByRole('button', { name: 'Replace unavailable widget', exact: true }).first()).toBeFocused();
    await home.getByRole('button', { name: 'Remove unavailable widget', exact: true }).first().press('Enter');
    await expect(editor.getByText('Widget removed from your draft. Publish to share the change.')).toBeVisible();
    const published = await checked(await api.get(`/api/workspaces/home?workspaceId=${encodeURIComponent(workspaceId)}`));
    expect(published.layout.rows[1].cells.flatMap((cell: { blocks: unknown[] }) => cell.blocks)).toHaveLength(2);
});
