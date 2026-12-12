import { expect, test, type APIResponse, type BrowserContext, type Page } from '@playwright/test';
import { cp } from 'node:fs/promises';
import { verifyPackageTree } from '../../packages/plugin-sdk/src/package-tree';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { ProReleasePage } from '../../shared/pro/releases';

// bun run test:e2e:pro. One disposable compiled deployment, one Marketplace site,
// and fresh browser storage on re-pair. No account or receipt fixture on Chat.
test.skip(process.env.OR3_PRO_E2E !== 'true', 'Requires the disposable Pro registry.');
test.describe.configure({ timeout: 300_000, retries: 0 });
const plugin = 'or3.field-notes';
const release = (version: string) => 'rel_' + plugin + '_' + version;
const first = release('1.0.0');
const upgrade = release('1.1.0');
const later = release('2.0.0');

async function checked(response: APIResponse) {
    expect(response.ok(), response.url() + ' returned ' + response.status()).toBe(true);
    return response.json();
}

test('Pro owner restores a private release after lapse and members run it without Marketplace', async ({ browser, baseURL, request }, info) => {
    const root = process.env.OR3_WORKSPACE_CLOUD_E2E_DIR ?? '';
    const registry = process.env.OR3_MARKETPLACE_REGISTRY_ORIGIN ?? '';
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !/^or3-workspace-cloud-e2e-[a-zA-Z0-9]+$/.test(basename(root)) ||
        !/^https:\/\/127\.0\.0\.1:\d+$/.test(registry) || !baseURL || !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseURL))
        throw new Error('Use bun run test:e2e:pro with the compiled disposable site.');
    const origin = baseURL;
    const headers = { origin, 'x-or3-admin-intent': 'admin' };
    const control = async (action: string, data: string) => checked(await request.post(registry + '/test/' + action,
        { data, ignoreHTTPSErrors: true, maxRedirects: 0 }));
    const counts = async () => checked(await request.get(registry + '/test/counts', { ignoreHTTPSErrors: true }));
    const contexts: BrowserContext[] = [];
    const browserRegistryCalls: string[] = [];
    async function person(owner: boolean) {
        const context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 900 } });
        contexts.push(context);
        context.on('request', req => {
            if (new URL(req.url()).origin === registry) browserRegistryCalls.push(req.method());
        });
        const password = 'DisposableShop!123';
        const page = await context.newPage();
        await checked(await page.request.post('/api/basic-auth/' + (owner ? 'sign-in' : 'register'), {
            headers: { origin, 'x-or3-cloud-intent': 'mutation' },
            data: owner ? { email: 'workspace-e2e@example.test', password: 'DisposableWorkspaceE2e!123' }
                : { email: 'field-' + crypto.randomUUID() + '@example.test', password, confirmPassword: password },
        }));
        const { session } = await checked(await page.request.get('/api/auth/session'));
        expect(session.workspace.id).toBeTruthy();
        if (owner) await checked(await page.request.post('/api/admin/auth/login', {
            headers, data: { username: 'workspace-e2e-admin', password: 'DisposableAdminE2e!123' },
        }));
        return page;
    }
    async function pair(page: Page) {
        await page.goto('/admin/shop/pro');
        await expect(page.locator('html')).toHaveAttribute('data-or3-booted', '', { timeout: 90_000 });
        await page.getByPlaceholder('For example, Team Chat').fill('Field team');
        await page.getByRole('button', { name: 'Start pairing' }).click();
        const code = page.locator('code').filter({ hasText: /^[A-Z2-9]{4}-[A-Z2-9]{4}$/ });
        await expect(code).toBeVisible();
        await expect(page.getByRole('button', { name: 'Included versions' })).toHaveCount(0);
        await control('approve', (await code.innerText()).trim());
        await expect(page.getByText(/Updates and priority support ended/)).toBeVisible({ timeout: 30_000 });
    }
    async function disconnect(page: Page) {
        const { revision } = await checked(await page.request.get('/api/admin/pro'));
        expect(await checked(await page.request.post('/api/admin/pro/disconnect', { headers, data: { revision } })))
            .toMatchObject({ state: 'disconnected', link: null, revokePending: false });
        await page.context().close();
    }
    const row = (page: Page, id: string) => page.locator('[data-pro-release="' + id + '"]');
    const offers = async (page: Page) => (await checked(await page.request.get('/api/admin/shop/offers'))).plugins;
    async function review(page: Page, version = '1.0.0') {
        const id = release(version);
        const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/admin/shop/marketplace/' + plugin);
        await row(page, id).getByRole('button').click();
        const body = await (await response).json();
        expect(body).toMatchObject({ pluginId: plugin, version, releaseId: id, versions: [version],
            access: { kind: 'site-pro', releaseId: id }, permissions: ['tools.register.client'] });
        const panel = page.getByTestId('shop-add-review');
        await expect(panel).toContainText('Field Notes');
        await expect(panel).toContainText(version);
        await expect(page.getByRole('dialog').getByRole('button', { name: 'Add to Shop' })).toBeDisabled();
        return body;
    }
    async function approve(page: Page, id: string) {
        const dialog = page.getByRole('dialog');
        await dialog.getByRole('checkbox', { name: /I approve this version for this site/ }).click();
        await dialog.getByRole('button', { name: 'Add to Shop' }).click();
        await expect(dialog).toBeHidden({ timeout: 90_000 });
        await expect(row(page, id)).toContainText('Installed');
    }
    async function runTool(page: Page, text: string, add: boolean) {
        await page.goto('/chat?dashboard=shop&plugin=' + plugin);
        const pane = page.getByTestId('shop-pane');
        const button = (action: string) => pane.getByRole('button', { name: action + ': Field Notes', exact: true });
        const sales = /OR3 Pro|\$149|\$49|renewal|buy now|sign in to Marketplace|upgrade to use/i;
        await expect(button(add ? 'Get' : 'Open')).toBeVisible({ timeout: 90_000 });
        await expect(pane).not.toContainText(sales);
        // Even a client explicitly requesting media must stay on this site.
        expect(await checked(await page.request.get('/api/shop/plugins/' + plugin + '?media=1')))
            .toMatchObject({ plugin: { name: 'Field Notes', summary: 'Record a field observation.' },
                detailsAvailable: true, screenshots: [] });
        if (add) await button('Get').click();
        await expect(button('Open')).toBeVisible({ timeout: 60_000 });
        await expect(pane).not.toContainText(sales);
        await button('Open').click();
        const view = page.getByTestId('portable-plugin-view');
        await expect(view.getByLabel('Your text')).toBeVisible({ timeout: 60_000 });
        await view.getByLabel('Your text').fill(text);
        await view.getByRole('button', { name: 'Save text' }).click();
        await expect(view).toContainText('Saved: ' + text);
        await expect(view).not.toContainText(sales);
    }
    try {
        const owner = await person(true);
        const member = await person(false);
        const before = await counts();
        for (const action of ['', '/releases', '/acquisitions', '/connect', '/acquire', '/disconnect']) {
            const path = '/api/admin/pro' + action;
            const response = ['/connect', '/acquire', '/disconnect'].includes(action)
                ? await member.request.post(path, { headers, data: {} }) : await member.request.get(path);
            expect([401, 403], path).toContain(response.status());
        }
        expect(await counts()).toEqual(before);
        await pair(owner);
        const page: ProReleasePage = await checked(await owner.request.get('/api/admin/pro/releases'));
        expect(page.status.purchase).toMatchObject({ state: 'owned', support: 'ended' });
        expect(page.releases.map(item => [item.releaseId, item.acquisitionId])).toEqual([[upgrade, null], [first, null]]);
        const selector = { siteId: page.status.siteId, linkRevision: page.linkRevision };
        const excluded = await owner.request.post('/api/admin/pro/acquire', { headers, data: { ...selector, releaseId: later } });
        expect(excluded.status()).toBe(403);
        expect(await excluded.json()).toMatchObject({ error: { code: 'pro-release-outside-window' } });
        expect((await checked(await owner.request.get('/api/admin/pro/acquisitions'))).acquisitions).toEqual([]);
        await owner.getByRole('button', { name: 'Included versions' }).click();
        const original = await review(owner);
        await expect(row(owner, later)).toHaveCount(0);
        expect(await offers(owner)).toEqual([]);
        expect(await counts()).toMatchObject({ claims: 1, artifacts: 1 });
        await owner.keyboard.press('Escape');
        await expect(owner.getByRole('dialog')).toBeHidden();
        await disconnect(owner);

        // Rediscover the receipt through the new link. No test-supplied acquisition ID.
        const restored = await person(true);
        await pair(restored);
        const stale = await restored.request.post('/api/admin/pro/acquire', { headers, data: { ...selector, releaseId: first } });
        expect(stale.status()).toBe(409);
        await restored.getByRole('button', { name: 'Previously saved' }).click();
        const saved = await review(restored);
        expect(saved.access.acquisitionId).toBe(original.access.acquisitionId);
        expect(saved.access.linkRevision).not.toBe(original.access.linkRevision);
        expect(saved.packageTreeSha256).toBe(original.packageTreeSha256);
        expect(await counts()).toMatchObject({ claims: 1, artifacts: 2 });
        await restored.screenshot({ path: info.outputPath('restored-review.png') });
        const dialog = restored.getByRole('dialog');
        await approve(restored, first);
        const installed = await offers(restored);
        expect(installed).toMatchObject([{ pluginId: plugin, problem: null, offer: { listed: true, terms: { kind: 'free' } },
            release: { releaseId: first, version: '1.0.0', packageTreeSha256: original.packageTreeSha256 } }]);
        expect((await counts()).claims).toBe(1);

        // A package-only recovery drill. Verify a detached copy against the signed
        // review. Site credentials and workspace databases stay outside this copy.
        const digest = original.packageTreeSha256;
        expect(digest).toMatch(/^sha256-[0-9a-f]{64}$/);
        const backup = join(root, 'package-backup');
        await cp(join(root, 'extensions', '.store', plugin, digest), backup, { recursive: true });
        expect((await verifyPackageTree(backup, { expectedDigest: digest })).digest).toBe(digest);
        const online = await counts();
        await runTool(member, 'First observation', true);
        expect(await counts()).toEqual(online);

        // Another never-claimed eligible version can be saved. Bad bytes cannot displace the installed one.
        await control('corrupt', 'true');
        await restored.getByRole('button', { name: 'Included versions' }).click();
        await row(restored, upgrade).getByRole('button').click();
        await expect(dialog.getByRole('alert')).toBeVisible({ timeout: 30_000 });
        expect(await counts()).toMatchObject({ claims: 2, artifacts: online.artifacts + 1 });
        expect(await offers(restored)).toEqual(installed);
        await restored.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
        await control('corrupt', 'false');
        await control('online', 'false');
        expect(await checked(await restored.request.get('/api/admin/pro'))).toMatchObject({ state: 'offline', link: { siteId: selector.siteId } });
        expect(await offers(restored)).toEqual(installed);
        await control('online', 'true');

        // Retry from saved history, then deliberately select the previous signed
        // package again. Both decisions require their own explicit approval.
        await restored.getByRole('button', { name: 'Previously saved' }).click();
        const update = await review(restored, '1.1.0');
        expect(update.installedVersion).toBe('1.0.0');
        await approve(restored, upgrade);
        expect(await offers(restored)).toMatchObject([{ problem: null, release: { releaseId: upgrade, packageTreeSha256: update.packageTreeSha256 } }]);
        const rollback = await review(restored);
        expect(rollback.installedVersion).toBe('1.1.0');
        expect(rollback.packageTreeSha256).toBe(digest);
        await approve(restored, first);
        expect(await offers(restored)).toMatchObject([{ problem: null, offer: { listed: true }, release: { releaseId: first, packageTreeSha256: digest } }]);
        expect((await counts()).claims).toBe(2);
        await disconnect(restored);
        await control('online', 'false');
        const offline = await counts();
        await runTool(member, 'Existing workspace', false);
        const newcomer = await person(false);
        await runTool(newcomer, 'New workspace', true);
        await newcomer.screenshot({ path: info.outputPath('member-without-marketplace.png') });
        expect(await counts()).toEqual(offline);
        expect(browserRegistryCalls).toEqual([]);
        await info.attach('registry-counts', { body: JSON.stringify({ online, offline }), contentType: 'application/json' });
    } finally {
        for (const context of contexts) await context.close();
    }
});
