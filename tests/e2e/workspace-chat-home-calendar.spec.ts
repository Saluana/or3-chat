import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

const pluginId = 'or3.workspace-calendar';

test.skip(process.env.OR3_WORKSPACE_CHAT_HOME_E2E !== 'true', 'Use the disposable workspace cloud runner with --chat-home.');

test.use({ viewport: { width: 1440, height: 920 }, colorScheme: 'light' });

test('installed calendar widgets and pane keep independent dates and lose access on disable', async ({ page }, info) => {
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
    const archive = await readFile(process.env.OR3_WORKSPACE_CHAT_HOME_CALENDAR_ARCHIVE!);
    const packagePath = `/api/admin/plugins/packages/${pluginId}`;
    const installed = await checked(await api.post('/api/admin/extensions/install', { headers: adminHeaders, multipart: {
        expectedKind: 'plugin', workspaceId,
        file: { name: 'workspace-calendar.zip', mimeType: 'application/zip', buffer: archive },
    } }));
    expect(installed).toMatchObject({ kind: 'v2-candidate', status: 'candidate-stored' });

    const review = await checked(await api.get(`${packagePath}/review?workspaceId=${encodeURIComponent(workspaceId)}`));
    await checked(await api.post(`${packagePath}/grants`, { headers: adminHeaders, data: {
        workspaceId, expectedPackageDigest: review.packageDigest, expectedAuthoritySha256: review.authoritySha256,
        approvedGrants: review.requestedGrants,
    } }));
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
    await page.goto('/chat');
    const composer = page.getByRole('textbox', { name: 'Message input', exact: true });
    await expect(composer).toBeVisible({ timeout: 45_000 });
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

    // Hold the real response while the composer first becomes interactive.
    // The route still resolves to the server's verified package selection.
    let releaseManifest!: () => void;
    const manifestGate = new Promise<void>(resolve => { releaseManifest = resolve; });
    await page.route('**/api/plugins/runtime-manifest', async route => {
        await manifestGate;
        await route.continue();
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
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
    await expect(previous(first)).toBeVisible();
    await expect(previous(second)).toBeVisible();
    await expect(composer).toBeFocused();
    expect(Math.abs((await composer.boundingBox())!.y - composerPosition)).toBeLessThan(2);
    const initialMonth = await month(first).innerText();
    await next(first).click();
    await expect(month(first)).not.toHaveText(initialMonth);
    await expect(month(second)).toHaveText(initialMonth);
    await previous(second).click();
    await expect(month(second)).not.toHaveText(await month(first).innerText());
    await second.getByRole('button', { name: /· Team planning$/ }).click();
    const selectedDate = await second.getByRole('heading', { level: 3 }).innerText();
    await expect(second.getByText('Team planning', { exact: true })).toBeVisible();

    const photo = async (name: string) => {
        const path = info.outputPath(`${name}.png`);
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach(name, { path, contentType: 'image/png' });
    };
    await photo('09-live-calendar-widgets');
    await second.getByRole('button', { name: 'Open calendar', exact: true }).click();
    const pane = page.getByTestId('portable-plugin-view');
    await expect(pane.getByRole('heading', { name: selectedDate, exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'Workspace Calendar', exact: true }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Open in split', exact: true }).click();
    await expect(widgets).toHaveCount(2);
    await expect(pane.getByRole('heading', { name: selectedDate, exact: true })).toBeVisible();
    const secondSplitMonth = await month(second).innerText();
    await next(first).click();
    await expect(month(first)).not.toHaveText(secondSplitMonth);
    await expect(month(second)).toHaveText(secondSplitMonth);
    await expect(pane.getByRole('heading', { name: selectedDate, exact: true })).toBeVisible();
    await photo('10-calendar-and-pane');

    await checked(await api.post('/api/admin/plugins/workspace-enable', { headers: adminHeaders, data: {
        workspaceId, pluginId, enabled: false,
    } }));
    // The existing coordinator refreshes when a user returns from Admin.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(home.getByText('Widget unavailable', { exact: true })).toHaveCount(2);
    await expect(widgets).toHaveCount(0);
    await expect(pane.getByText('Team planning', { exact: true })).toHaveCount(0);
    await photo('11-calendar-access-removed');
});
