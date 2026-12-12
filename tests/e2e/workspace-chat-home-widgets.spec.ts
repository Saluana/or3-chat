import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

const pluginId = 'or3.workspace-calendar';

test.skip(process.env.OR3_WORKSPACE_CHAT_HOME_E2E !== 'true' || !process.env.OR3_WORKSPACE_CHAT_HOME_CALENDAR_CANDIDATE,
    'Use the disposable SQLite and filesystem workspace cloud runner with --chat-home.');
test.describe.configure({ timeout: 120_000 });
test.use({ viewport: { width: 1440, height: 920 }, colorScheme: 'light' });

test.beforeEach(async ({ page }, info) => {
    const origin = new URL(info.project.use.baseURL!).origin;
    const adminHeaders = { origin, 'x-or3-admin-intent': 'admin' };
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
    const { session } = await checked(await api.get('/api/auth/session'));
    const workspaceId = session.workspace.id as string;
    const candidateDirectory = process.env.OR3_WORKSPACE_CHAT_HOME_CALENDAR_CANDIDATE!;
    const upload = async (name: string, mimeType = 'application/zip') => ({
        name, mimeType, buffer: await readFile(join(candidateDirectory, name)),
    });
    const parts = {
        workspaceId,
        package: await upload('package.zip'),
        source: await upload('source.zip'),
        receipt: await upload('receipt.json', 'application/json'),
    };
    const admit = (approval?: { requestedGrants: string[]; packageDigest: string; authoritySha256: string }) =>
        api.post('/api/admin/plugins/development/admit', { headers: adminHeaders, multipart: {
            ...parts,
            ...(approval ? {
                approvedGrants: JSON.stringify(approval.requestedGrants),
                expectedPackageDigest: approval.packageDigest,
                expectedAuthoritySha256: approval.authoritySha256,
            } : {}),
        } }).then(checked);

    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
    await page.goto('/chat');
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
    const review = await admit();
    if (review.stage === 'pointer' && review.codes?.includes('already-installed')) {
        await checked(await api.post('/api/admin/plugins/workspace-enable', { headers: adminHeaders, data: {
            workspaceId, pluginId, enabled: true,
        } }));
    } else {
        expect(review).toMatchObject({ ok: false, stage: 'grants' });
        expect(await admit(review)).toMatchObject({ ok: true, packageDigest: review.packageDigest });
        const packagePath = `/api/admin/plugins/packages/${pluginId}`;
        const canary = () => api.post(`${packagePath}/canary`, { headers: adminHeaders, data: { workspaceId } }).then(checked);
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
    await checked(await api.post('/api/workspaces/home', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation' },
        data: { workspaceId, revision: current.revision, layout: { version: 1, rows: [
            { id: 'calendar-row', columns: 1, cells: [{ id: 'calendar-cell', span: 1, blocks: [
                { id: 'month-calendar', kind: 'widget', pluginId, widgetId: 'calendar', settings: { display: 'month' } },
            ] }] },
        ] } },
    }));
});

test('calendar widget recovers when its render arrives after mount', async ({ page }) => {
    await page.addInitScript(() => {
        if (window !== window.top) return;
        const release = 'test:release-calendar-render';
        window.addEventListener('message', function holdRender(event) {
            const message = event.data;
            if (message?.or3Portable !== 'rpc' || message.data?.name !== 'ui.render' || !message.data.payload?.viewId) return;
            event.stopImmediatePropagation();
            window.removeEventListener('message', holdRender);
            window.addEventListener(release, () => window.dispatchEvent(new MessageEvent('message', {
                data: message, source: event.source, origin: event.origin,
            })), { once: true });
        });
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    const calendar = page.getByRole('region', { name: 'Calendar', exact: true });
    const error = calendar.getByText('The plugin did not render this widget.', { exact: true });
    await expect(error).toBeVisible({ timeout: 45_000 });
    await page.evaluate(() => window.dispatchEvent(new Event('test:release-calendar-render')));
    await expect(calendar.getByRole('button', { name: 'Next month' })).toBeEnabled();
    await expect(error).toHaveCount(0);
});

test('calendar widget keeps its month without remounting after another plugin source changes', async ({ page }) => {
    await page.addInitScript(() => {
        if (window !== window.top) return;
        window.addEventListener('message', event => {
            const message = event.data;
            if (message?.or3Portable !== 'rpc' || message.data?.name !== 'ui.render' || !message.data.payload?.viewId) return;
            const counts = document.documentElement.dataset;
            counts.widgetRenders = String(Number(counts.widgetRenders ?? 0) + 1);
        });
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    const calendar = page.getByRole('region', { name: 'Calendar', exact: true });
    const month = calendar.getByRole('heading').filter({ hasText: /^[A-Za-z]+ \d{4}$/ });
    // The static preview has a sample month but no navigation controls.
    await expect(calendar.getByRole('button', { name: 'Next month' })).toBeEnabled({ timeout: 45_000 });
    const initialMonth = await month.innerText();
    await calendar.getByRole('button', { name: 'Next month' }).click();
    const nextMonth = new Date(`${initialMonth} 1`);
    nextMonth.setMonth(nextMonth.getMonth() + 2);
    await expect(month).not.toHaveText(initialMonth);
    const documentElement = page.locator('html');
    await expect(documentElement).toHaveAttribute('data-widget-renders', '2');

    await page.evaluate(async id => {
        const path = '/_nuxt/composables/plugins/portable-client-runtime.ts';
        const { getPortableClientSource, setPortableClientSource } = await import(/* @vite-ignore */ path);
        const source = getPortableClientSource(id)!;
        setPortableClientSource({ ...source, descriptor: { ...source.descriptor, id: 'test.unrelated-plugin', chatHomeWidgets: [] } });
    }, pluginId);
    await calendar.getByRole('button', { name: 'Next month' }).click();
    await expect(month).toHaveText(nextMonth.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }));
    await expect(documentElement).toHaveAttribute('data-widget-renders', '3');
});

test('calendar event dots are absent from ordinary grid buttons', async ({ page }, info) => {
    await page.addInitScript(() => {
        if (window !== window.top) return;
        let appendGrid = false;
        window.addEventListener('test:append-plain-grid', () => { appendGrid = true; });
        window.addEventListener('message', event => {
            const message = event.data;
            if (!appendGrid || message?.or3Portable !== 'rpc' || message.data?.name !== 'ui.render' || !message.data.payload?.viewId) return;
            appendGrid = false;
            message.data.payload.nodes.push({ type: 'stack', direction: 'row', gridColumns: 2, children: [
                { type: 'button', id: 'ordinary-secondary', label: 'Plain grid action', action: 'plain', variant: 'secondary' },
                { type: 'button', id: 'ordinary-neutral', label: 'Neutral grid action', action: 'plain-neutral' },
            ] });
        });
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    const calendar = page.getByRole('region', { name: 'Calendar', exact: true });
    await expect(calendar.getByRole('button', { name: 'Next month' })).toBeVisible({ timeout: 45_000 });
    const month = calendar.getByRole('heading', { level: 2 });
    const initialMonth = await month.innerText();
    await calendar.getByRole('button', { name: 'Next month' }).click();
    await expect(month).not.toHaveText(initialMonth);
    const eventDay = calendar.getByRole('button', { name: '8', exact: true });
    await expect.poll(() => eventDay.evaluate(button => getComputedStyle(button, '::after').content)).toBe('""');
    const path = info.outputPath('calendar-grid.png');
    await calendar.screenshot({ path, animations: 'disabled' });
    await info.attach('calendar-grid', { path, contentType: 'image/png' });
    await page.evaluate(() => window.dispatchEvent(new Event('test:append-plain-grid')));
    await calendar.getByRole('button', { name: 'Today', exact: true }).click();
    const ordinary = calendar.getByRole('button', { name: 'Plain grid action' });
    await expect(ordinary).toBeVisible();
    expect(await ordinary.evaluate(button => getComputedStyle(button, '::after').content)).toBe('none');
    await expect(calendar.getByRole('button', { name: 'Neutral grid action' }))
        .not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});
