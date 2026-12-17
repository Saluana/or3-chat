import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { registerAccount } from './fixtures/workspace-chat-home-account';

const pluginId = 'or3.workspace-calendar';
const customize = 'Customize start screen';
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message input', exact: true });

async function openFreshWorkspace(page: Page, info: TestInfo) {
    const origin = new URL(info.project.use.baseURL!).origin;
    await registerAccount(page.request, origin);
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
    return origin;
}

async function installCalendar(page: Page, origin: string, workspaceId: string, directory: string) {
    const headers = { origin, 'x-or3-admin-intent': 'admin' };
    const api = page.request;
    const login = await api.post('/api/admin/auth/login', { headers, data: {
        username: 'workspace-e2e-admin', password: 'DisposableAdminE2e!123',
    } });
    expect(login.ok(), await login.text()).toBe(true);

    const upload = async (name: string, mimeType: string) => ({
        name, mimeType, buffer: await readFile(join(directory, name)),
    });
    const parts = {
        workspaceId,
        package: await upload('package.zip', 'application/zip'),
        source: await upload('source.zip', 'application/zip'),
        receipt: await upload('receipt.json', 'application/json'),
    };
    const admit = (approval?: { requestedGrants: string[]; packageDigest: string; authoritySha256: string }) =>
        api.post('/api/admin/plugins/development/admit', { headers, multipart: {
            ...parts,
            ...(approval ? {
                approvedGrants: JSON.stringify(approval.requestedGrants),
                expectedPackageDigest: approval.packageDigest,
                expectedAuthoritySha256: approval.authoritySha256,
            } : {}),
        } });

    const packagePath = `/api/admin/plugins/packages/${pluginId}`;
    const review = await (await admit()).json();
    if (review.stage === 'pointer' && review.codes?.includes('already-installed')) {
        const grants = await api.post(`${packagePath}/grants`, { headers, data: {
            workspaceId, target: 'current',
            approvedGrants: review.requestedGrants,
            expectedPackageDigest: review.packageDigest,
            expectedAuthoritySha256: review.authoritySha256,
        } });
        expect(grants.ok(), await grants.text()).toBe(true);
        const enabled = await api.post('/api/admin/plugins/workspace-enable', { headers, data: { workspaceId, pluginId, enabled: true } });
        expect(enabled.ok(), await enabled.text()).toBe(true);
        return;
    }

    expect(review).toMatchObject({ ok: false, stage: 'grants' });
    expect(await (await admit(review)).json()).toMatchObject({ ok: true, packageDigest: review.packageDigest });
    const canary = async () => (await api.post(`${packagePath}/canary`, { headers, data: { workspaceId } })).json();
    const candidate = await canary();
    if (!candidate.ok) {
        expect(candidate.clientCanary?.status).toBe('awaiting-client');
        const proof = await page.evaluate(async (ticket) => {
            const source = '/_nuxt/composables/plugins/portable-canary.ts';
            const module = await import(/* @vite-ignore */ source);
            return module.reportCandidateClientCanary(ticket);
        }, candidate.clientCanary.ticket);
        expect(proof.status).toBe('passed');
        expect((await canary()).ok).toBe(true);
    }

    const promoted = await api.post(`${packagePath}/promote`, { headers, data: {
        workspaceId, candidateDigest: review.packageDigest,
    } });
    expect(promoted.ok(), await promoted.text()).toBe(true);
}

test.describe('workspace home render', () => {
    test.skip(process.env.OR3_WORKSPACE_CHAT_HOME_E2E !== 'true', 'Use the disposable workspace cloud runner with --chat-home.');
    test.describe.configure({ timeout: 120_000 });

    test('keeps the theme start screen usable when workspace readiness stalls', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.route('**/api/auth/session', route => route.fulfill({
            status: 429, headers: { 'retry-after': '60' }, json: { message: 'Too many requests' },
        }));
        const failedSession = page.waitForResponse(response =>
            new URL(response.url()).pathname === '/api/auth/session' && response.status() === 429);
        await page.goto('/chat', { waitUntil: 'domcontentloaded' });
        await failedSession;
        await expect(composer(page)).toBeVisible({ timeout: 60_000 });
        await page.evaluate(async () => {
            const source = '/_nuxt/db/client.ts';
            const { setActiveWorkspaceDb } = await import(/* @vite-ignore */ source);
            setActiveWorkspaceDb(null);
        });

        await expect(page.getByRole('button', { name: customize, exact: true })).toHaveCount(0);
        await expect(page.locator('.chat-empty-state').getByRole('button', { name: 'Start a chat', exact: true })).toBeVisible();
        await composer(page).fill('A draft while the workspace is unavailable');
        await expect(composer(page)).toHaveText('A draft while the workspace is unavailable');
    });

    test('keeps the calendar widget in a loading state until its manifest arrives', async ({ page }, info) => {
        const directory = process.env.OR3_WORKSPACE_CHAT_HOME_CALENDAR_CANDIDATE;
        test.skip(!directory, 'The workspace cloud runner builds the calendar candidate.');
        const origin = await openFreshWorkspace(page, info);
        const { session: { workspace: { id: workspaceId } } } = await (await page.request.get('/api/auth/session')).json();
        await page.goto('/chat', { waitUntil: 'domcontentloaded' });
        await expect(composer(page)).toBeVisible({ timeout: 60_000 });
        await installCalendar(page, origin, workspaceId, directory!);

        const current = await page.request.get(`/api/workspaces/home?workspaceId=${encodeURIComponent(workspaceId)}`);
        expect(current.ok(), await current.text()).toBe(true);
        const { revision } = await current.json();
        const published = await page.request.post('/api/workspaces/home', {
            headers: { origin, 'x-or3-cloud-intent': 'mutation' },
            data: {
                workspaceId, revision,
                layout: { version: 1, rows: [{
                    id: 'calendar-row', columns: 1, cells: [{
                        id: 'calendar-cell', span: 1, blocks: [{
                            id: 'calendar-widget', kind: 'widget', pluginId, widgetId: 'calendar',
                        }],
                    }],
                }] },
            },
        });
        expect(published.ok(), await published.text()).toBe(true);

        let releaseManifest!: () => void;
        const manifestGate = new Promise<void>(resolve => { releaseManifest = resolve; });
        await page.route(url => url.pathname === '/api/plugins/runtime-manifest', async route => {
            await manifestGate;
            await route.continue();
        });
        try {
            const manifestRequest = page.waitForRequest(request => new URL(request.url()).pathname === '/api/plugins/runtime-manifest');
            await page.reload({ waitUntil: 'domcontentloaded' });
            await manifestRequest;
            await expect(page.getByRole('button', { name: customize, exact: true })).toBeVisible();
            const home = page.getByRole('region', { name: 'Workspace start screen', exact: true });
            await expect(home.getByText('This app is no longer available.', { exact: true })).toHaveCount(0);
            await expect(home.getByRole('status').getByText('Loading widget…', { exact: true })).toBeVisible();
        } finally {
            releaseManifest();
        }

        const calendar = page.getByRole('region', { name: 'Calendar', exact: true });
        await expect(calendar.getByRole('button', { name: 'Previous month' })).toBeVisible({ timeout: 20_000 });
    });
});
