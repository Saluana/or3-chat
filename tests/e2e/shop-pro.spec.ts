import { expect, test, type APIResponse, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { verifyPackageTree } from '../../packages/plugin-sdk/src/package-tree';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { ProReleasePage } from '../../shared/pro/releases';

// bun run test:e2e:pro. Two disposable compiled processes, one Marketplace site,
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

const rebuild = process.env.OR3_PRO_REBUILD === 'true';
const memberEmail = 'field-observer@example.test';
const writingDesk = process.env.OR3_WRITING_DESK === 'true';
const journey = writingDesk ? 'Writing desk with separately approved local official packages' : rebuild ? 'Pro restores a stopped snapshot on a fresh offline host' : 'Pro owner restores a private release after lapse and members run it without Marketplace';
test(journey, async ({ browser, baseURL, request }, info) => {
    const root = process.env.OR3_WORKSPACE_CLOUD_E2E_DIR ?? '';
    const registry = process.env.OR3_MARKETPLACE_REGISTRY_ORIGIN ?? '';
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !/^or3-workspace-cloud-e2e-[a-zA-Z0-9]+$/.test(basename(root)) ||
        !/^https:\/\/127\.0\.0\.1:\d+$/.test(registry) || !baseURL || !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseURL))
        throw new Error('Use bun run test:e2e:pro with the compiled disposable site.');
    const origin = baseURL;
    const headers = { origin, 'x-or3-admin-intent': 'admin' };
    const control = async (action: string, data: string) => checked(await request.post(registry + '/test/' + action,
        { data, ignoreHTTPSErrors: true, maxRedirects: 0 }));
    const counts = async () => checked(await request.get(registry + '/test/counts', { ignoreHTTPSErrors: true, maxRedirects: 0 }));
    const contexts: BrowserContext[] = [];
    const browserRegistryCalls: string[] = [];
    async function tabTo(page: Page, target: Locator) {
        await expect(target).toBeVisible();
        for (let i = 0; i < 80; i++) {
            if (await target.evaluate(el => el === document.activeElement)) return;
            await page.keyboard.press('Tab');
        }
        await expect(target).toBeFocused();
    }
    async function activate(page: Page, target: Locator) {
        await tabTo(page, target);
        await page.keyboard.press('Enter');
    }
    async function capture(page: Page, target: Locator, name: string) {
        const initial = page.viewportSize()!;
        for (const width of [360, 1440]) {
            await page.setViewportSize({ width, height: width === 360 ? 800 : 900 });
            await target.scrollIntoViewIfNeeded();
            await expect.poll(() => target.evaluate(el => {
                const rect = el.getBoundingClientRect();
                return rect.left >= -1 && rect.right <= innerWidth + 1 &&
                    el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1;
            })).toBe(true);
            await page.screenshot({ path: info.outputPath(name + '-' + width + '.png'), animations: 'disabled' });
        }
        await page.setViewportSize(initial);
    }
    async function person(owner: boolean, email = memberEmail) {
        const context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 900 } });
        contexts.push(context);
        if (writingDesk) await context.route('**/*', route =>
            new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        context.on('request', req => {
            const url = new URL(req.url());
            if (url.origin === registry || (!owner && url.origin === origin && url.pathname.startsWith('/api/admin/pro')))
                browserRegistryCalls.push(req.method());
        });
        const password = 'DisposableShop!123';
        const page = await context.newPage();
        await checked(await page.request.post('/api/basic-auth/' + (owner || rebuild ? 'sign-in' : 'register'), {
            headers: { origin, 'x-or3-cloud-intent': 'mutation' },
            data: owner ? { email: 'workspace-e2e@example.test', password: 'DisposableWorkspaceE2e!123' }
                : { email, password, ...(rebuild ? {} : { confirmPassword: password }) },
        }));
        const { session } = await checked(await page.request.get('/api/auth/session'));
        expect(session.workspace.id).toBeTruthy();
        if (owner) await checked(await page.request.post('/api/admin/auth/login', {
            headers, data: { username: 'workspace-e2e-admin', password: 'DisposableAdminE2e!123' },
        }));
        return page;
    }
    async function pair(page: Page) {
        await page.setViewportSize({ width: 360, height: 800 });
        await page.goto('/admin/shop/pro');
        await expect(page.locator('html')).toHaveAttribute('data-or3-booted', '', { timeout: 90_000 });
        await tabTo(page, page.getByPlaceholder('For example, Team Chat'));
        await page.keyboard.type('Field team');
        await activate(page, page.getByRole('button', { name: 'Start pairing' }));
        const code = page.locator('code').filter({ hasText: /^[A-Z2-9]{4}-[A-Z2-9]{4}$/ });
        await expect(code).toBeVisible();
        await expect(page.getByRole('button', { name: 'Included versions' })).toHaveCount(0);
        await tabTo(page, page.getByRole('button', { name: 'Cancel pairing' }));
        await control('approve', (await code.innerText()).trim());
        await expect(page.getByText(/Updates and priority support ended/)).toBeVisible({ timeout: 30_000 });
        await expect(page.locator('#pro-title')).toBeFocused();
        await expect(page.getByText(/Updates and priority support ended/).locator('time')).toHaveAttribute('datetime', /Z$/);
        await tabTo(page, page.getByRole('link', { name: /Review renewal/ }));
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
        await activate(page, row(page, id).getByRole('button'));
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
        const consent = dialog.getByRole('checkbox', { name: /I approve this version for this site/ });
        await tabTo(page, consent);
        await page.keyboard.press('Space');
        await expect(consent).toBeChecked();
        await activate(page, dialog.getByRole('button', { name: 'Add to Shop' }));
        await expect(dialog).toBeHidden({ timeout: 90_000 });
        await expect(row(page, id)).toContainText('Installed');
    }
    async function runTool(page: Page, text: string, add: boolean, launches = 1) {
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
        const view = page.getByTestId('portable-plugin-view');
        const input = view.getByLabel('Your text');
        const active = page.locator('[data-tab-id]').filter({ has: page.locator('[role="tab"][aria-selected="true"]') });
        // A previous online session may have left a restorable tab. Never count its activation.
        const toolTab = page.getByRole('tab', { name: /Field Notes/ });
        if (await toolTab.count()) {
            await page.locator('[data-tab-id]').filter({ has: toolTab }).locator('[data-tab-close]').click();
            await expect(toolTab).toHaveCount(0);
        }
        const ids = new Set<string>();
        for (let i = 0; i < launches; i++) {
            if (i) {
                await active.locator('[data-tab-close]').click();
                await expect(toolTab).toHaveCount(0);
            }
            await expect(view).toHaveCount(0);
            await expect(button('Open')).toBeVisible();
            await button('Open').click();
            await expect(input).toBeVisible({ timeout: 60_000 });
            await expect(active).toContainText('Field Notes');
            const id = await active.getAttribute('data-tab-id');
            expect(id).toBeTruthy();
            ids.add(id!);
            const value = i ? text + ' ' + (i + 1) : text;
            await input.fill(value);
            await view.getByRole('button', { name: 'Save text' }).click();
            await expect(view).toContainText('Saved: ' + value);
            await expect(input).toHaveValue(value);
            await expect(view).not.toContainText(sales);
            await expect(page.getByTestId('portable-plugin-paused')).toHaveCount(0);
        }
        expect(ids.size).toBe(launches);
        return ids.size;
    }
    async function denyAdmin(member: Page) {
        for (const action of ['', '/releases', '/acquisitions', '/guidance', '/compatibility?chatVersion=0.4.0', '/connect', '/acquire', '/disconnect']) {
            const path = '/api/admin/pro' + action;
            const response = ['/connect', '/acquire', '/disconnect'].includes(action)
                ? await member.request.post(path, { headers, data: {} }) : await member.request.get(path);
            expect([401, 403], path).toContain(response.status());
        }
    }
    try {
        if (writingDesk) {
            const { listWritingDesk, useWritingDesk } = await import('./fixtures/writing-desk');
            const owner = await person(true);
            await pair(owner);
            await listWritingDesk(owner, info, approve, offers);
            expect(await counts()).toMatchObject({ claims: 2 });
            await owner.context().close();
            await control('online', 'false');
            const offline = await counts();
            const member = await person(false);
            await denyAdmin(member);
            await useWritingDesk(member, info);
            expect(await counts()).toEqual(offline);
            expect(browserRegistryCalls).toEqual([]);
            return;
        }
        const inventory = join(root, 'inventory.json');
        if (rebuild) {
            const snapshot = JSON.parse(await readFile(inventory, 'utf8'));
            expect(origin).not.toBe(snapshot.origin);
            expect(await counts()).toEqual(snapshot.offline);
            const admin = await person(true);
            expect(await offers(admin)).toMatchObject([{ problem: null, offer: { listed: true },
                release: { releaseId: first, packageTreeSha256: snapshot.digest } }]);
            const existing = await person(false);
            await denyAdmin(existing);
            const { session } = await checked(await existing.request.get('/api/auth/session'));
            expect(session.workspace.id).toBe(snapshot.workspace);
            await runTool(existing, 'Restored workspace', false);
            expect(await counts()).toEqual(snapshot.offline);
            expect(browserRegistryCalls).toEqual([]);
            await existing.screenshot({ path: info.outputPath('restored-member.png') });
            return;
        }
        const owner = await person(true);
        const member = await person(false);
        const before = await counts();
        await denyAdmin(member);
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
        expect(Date.parse(page.status.purchase.state === 'owned' ? page.status.purchase.includedBefore : ''))
            .toBeLessThan(Date.now() - 2 * 365 * 86400000);
        const included = owner.getByRole('button', { name: 'Included versions' });
        await expect(included).not.toHaveAttribute('aria-disabled', 'true');
        await activate(owner, included);
        await expect(included).not.toHaveAttribute('aria-disabled', 'true');
        await expect(row(owner, first)).toBeVisible();
        await expect(included).toBeFocused();
        const outside = owner.locator('details').filter({ has: owner.locator('summary', { hasText: 'Versions outside your window' }) });
        await activate(owner, outside.locator('summary'));
        await expect(outside.getByRole('heading', { name: /2\.0\.0/ })).toBeVisible();
        await expect(outside).toContainText('This update falls outside your window');
        await expect(outside.getByRole('button')).toHaveCount(0);
        await capture(owner, outside, 'excluded');
        await capture(owner, row(owner, first), 'eligible');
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
        const history = restored.getByRole('button', { name: 'Previously saved' });
        await expect(history).not.toHaveAttribute('aria-disabled', 'true');
        await activate(restored, history);
        await expect(row(restored, first)).toContainText('Saved');
        await expect(history).toBeFocused();
        await capture(restored, row(restored, first), 'saved');
        const saved = await review(restored);
        expect(saved.access.acquisitionId).toBe(original.access.acquisitionId);
        expect(saved.access.linkRevision).not.toBe(original.access.linkRevision);
        expect(saved.packageTreeSha256).toBe(original.packageTreeSha256);
        expect(await counts()).toMatchObject({ claims: 1, artifacts: 2 });
        await restored.screenshot({ path: info.outputPath('restored-review.png') });
        const dialog = restored.getByRole('dialog');
        await capture(restored, dialog, 'approval');
        await approve(restored, first);
        const target = restored.getByLabel('Target Chat version');
        await tabTo(restored, target);
        await restored.keyboard.press('ControlOrMeta+a');
        await restored.keyboard.type('0.4.0');
        await activate(restored, restored.getByRole('button', { name: 'Check upgrade' }));
        const report = restored.locator('[data-pro-installed="' + first + '"]');
        await expect(report).toContainText('Chat 0.4.0 · Test failed');
        await activate(restored, report.locator('summary'));
        await expect(report.getByText(/Restore the previous Chat build/)).toBeVisible();
        await expect(report).toContainText('Restore the previous Chat build and matching snapshot.');
        await expect(report).toContainText('Pause the upgrade.');
        await capture(restored, restored.getByRole('region', { name: 'Chat upgrade check' }), 'upgrade');
        await restored.setViewportSize({ width: 1440, height: 900 });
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
        const keys = await checked(await request.get(registry + '/api/v1/catalog/trust/receipt-keys',
            { ignoreHTTPSErrors: true, maxRedirects: 0 }));
        await writeFile(join(root, 'receipt-keys.json'), JSON.stringify(keys), { flag: 'wx', mode: 0o600 });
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
        for (const review of [original, update]) {
            const id = review.access.acquisitionId;
            expect(id).toMatch(/^pa_[a-f0-9]{32}$/);
            const source = join(root, 'extensions', '.pro-evidence', id);
            const destination = join(root, 'exports', id);
            await mkdir(destination, { recursive: true, mode: 0o700 });
            expect((await readdir(source)).sort()).toEqual(['evidence.json', 'package.zip']);
            for (const file of ['evidence.json', 'package.zip']) {
                const bytes = await readFile(join(source, file));
                expect(/(?:pro_|pps_)[a-f0-9]{64}/.test(bytes.toString('latin1'))).toBe(false);
                await writeFile(join(destination, file), bytes, { mode: 0o600, flag: 'wx' });
            }
        }
        await disconnect(restored);
        await control('online', 'false');
        const offline = await counts();
        const newcomer = await person(false, 'field-' + crypto.randomUUID() + '@example.test');
        await denyAdmin(newcomer);
        const [existingOpens, newOpens] = await Promise.all([
            runTool(member, 'Existing workspace', false, 50),
            runTool(newcomer, 'New workspace', true, 50),
        ]);
        expect(existingOpens + newOpens).toBe(100);
        const { session } = await checked(await member.request.get('/api/auth/session'));
        await writeFile(inventory, JSON.stringify({ origin, workspace: session.workspace.id, offline, digest,
            siteId: selector.siteId, packages: [original, update].map(r => ({ acquisitionId: r.access.acquisitionId,
                releaseId: r.releaseId, packageTreeSha256: r.packageTreeSha256 })) }), { flag: 'wx', mode: 0o600 });
        await newcomer.screenshot({ path: info.outputPath('member-without-marketplace.png') });
        expect(await counts()).toEqual(offline);
        expect(browserRegistryCalls).toEqual([]);
        const evidence = info.outputPath('registry-counts.json');
        const after = await counts();
        expect(after).toEqual(offline);
        await writeFile(evidence, JSON.stringify({ online, offline, existingOpens, newOpens,
            after, browserRegistryCalls }, null, 2));
        await info.attach('registry-counts', { path: evidence, contentType: 'application/json' });
    } finally {
        for (const context of contexts) await context.close();
    }
});
