import { uploadWorkspaceFiles } from './fixtures/workspace-upload';
import { test, expect, type Page } from '@playwright/test';
import { isAbsolute, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { defaultProjectSettings, PROJECT_POST_TYPES } from '../../shared/projects/workspace';
import type { WorkspaceHomeLayout } from '../../shared/workspace-chat-home/schema';

const adminCredentials = {
    username: process.env.OR3_ADMIN_E2E_USERNAME ?? '',
    password: process.env.OR3_ADMIN_E2E_PASSWORD ?? '',
};

function isTempDataDirectory(candidate: string): boolean {
    if (!isAbsolute(candidate)) return false;

    const resolved = resolve(candidate);
    const tempRoots = [
        resolve(tmpdir()),
        '/tmp',
        '/private/tmp',
        '/var/folders',
        '/private/var/folders',
    ];
    return tempRoots.some(
        (root) =>
            resolved.startsWith(`${root}${sep}or3-admin-auth-e2e-`)
    );
}

/** Saves the same state at desktop and phone size for visual review of the template screens. */
async function captureTemplateScreens(target: Page, name: string, arrange?: () => Promise<void>) {
    // The disposable profile links tests/ from the checkout, so this lands in the checkout's output/.
    const directory = resolve(await realpath('tests'), '../output/template-ux-redesign', process.env.OR3_SYNC_PROVIDER ?? 'local', process.env.NUXT_PUBLIC_STORAGE_PROVIDER ?? 'local');
    await mkdir(directory, { recursive: true });
    const size = target.viewportSize()!;
    for (const [device, viewport] of [
        ['desktop', { width: 1280, height: 800 }],
        ['mobile', { width: 390, height: 844 }],
    ] as const) {
        await target.setViewportSize(viewport);
        // The development build's devtools button is not part of the product.
        await target.addStyleTag({ content: '[id^="nuxt-devtools"], nuxt-devtools-frame { display: none !important; }' });
        await target.waitForTimeout(400);
        await arrange?.();
        await target.screenshot({ path: resolve(directory, `${device}-${name}.png`), animations: 'disabled' });
    }
    await target.setViewportSize(size);
    await target.waitForTimeout(200);
}

/** Colour fields keep the wheel and hex box behind "Custom". */
async function customHex(page: Page, name: string) {
    const toggle = page.getByRole('button', { name: 'Custom', exact: true }).last();
    await expect(toggle).toBeVisible();
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    return page.getByRole('textbox', { name: name + ' hex' });
}

const configuredAdminDataDir = process.env.OR3_ADMIN_DATA_DIR ?? '';
const isolatedAdminHarnessReady =
    process.env.OR3_ADMIN_AUTH_E2E_HARNESS === 'true' &&
    isTempDataDirectory(configuredAdminDataDir) &&
    resolve(configuredAdminDataDir) !== resolve(process.cwd(), '.data') &&
    Boolean(adminCredentials.username && adminCredentials.password);

test.describe('OR3 Cloud Auth Integration', () => {
    test('Base app exposes auth session endpoint and login UI', async ({ page }) => {
        const response = await page.request.get('/api/auth/session');
        expect(response.ok()).toBeTruthy();

        const payload = await response.json();
        expect(payload).toEqual({
            session: null,
            appAccessAllowed: false,
        });

        const cacheControl = response.headers()['cache-control'];
        expect(cacheControl).toContain('no-store');

        await page.goto('/');
        await page.waitForLoadState('networkidle');

        if (isolatedAdminHarnessReady) {
            const refresh = await page.request.post('/api/basic-auth/refresh?silent=1', {
                headers: { origin: new URL(page.url()).origin },
            });
            expect(refresh.status()).toBe(200);
            expect(await refresh.json()).toEqual({ ok: false });
        }

        await expect(
            page.getByRole('button', { name: /sign in|login/i })
        ).toBeVisible();
    });

    test('Admin routes redirect unauthenticated users to login', async ({ page }) => {
        await page.goto('/admin');
        await page.waitForLoadState('networkidle');

        expect(page.url()).toContain('/admin/login');
        await expect(page.getByRole('heading', { name: /admin login/i })).toBeVisible();
    });

    test('Admin login establishes a session', async ({ page }) => {
        test.skip(
            !isolatedAdminHarnessReady,
            'Requires OR3_ADMIN_AUTH_E2E_HARNESS=true, credentials, and an absolute temporary OR3_ADMIN_DATA_DIR'
        );

        const sessionProbe = await page.request.get('/api/admin/auth/session');
        // The disposable harness provisions an admin. A missing route is a regression.
        expect(sessionProbe.status()).toBe(401);

        await page.goto('/admin/login');
        const origin = new URL(page.url()).origin;

        const loginResponse = await page.request.post('/api/admin/auth/login', {
            data: {
                username: adminCredentials.username,
                password: adminCredentials.password,
            },
            headers: {
                origin,
                'x-or3-admin-intent': 'admin',
            },
        });

        if (!loginResponse.ok()) {
            const text = await loginResponse.text();
            throw new Error(`Admin login failed: ${loginResponse.status()} ${text}`);
        }

        expect(await loginResponse.json()).toMatchObject({
            success: true,
            username: adminCredentials.username,
        });
        expect(loginResponse.headers()['set-cookie']).toBeTruthy();

        await page.goto('/admin/workspaces');

        const sessionResponse = await page.request.get('/api/admin/auth/session');
        expect(sessionResponse.ok()).toBeTruthy();

        expect(await sessionResponse.json()).toMatchObject({
            authenticated: true,
            kind: 'super_admin',
            workspace: null,
        });
    });
});

// This profile intentionally has no personal credential vault. Use the
// workspace controls, not the OpenRouter onboarding dialog, as readiness.
if (process.env.OR3_WORKSPACE_CLOUD_E2E === 'true') {
    test('workspace cloud profile protects start screen publishing and artwork', async ({ browser, request }, info) => {
        const origin = new URL(info.project.use.baseURL!).origin;
        const headers = { origin, 'x-or3-cloud-intent': 'mutation' };
        const adminHeaders = { ...headers, 'x-or3-admin-intent': 'admin' };
        const contexts = await Promise.all(Array.from({ length: 4 }, () => browser.newContext({ baseURL: origin })));
        const [owner, editor, viewer, admin] = contexts.map(context => context.request);
        const homePath = '/api/workspaces/home';
        const workspaceSession = async (client: typeof request) => (await client.get('/api/auth/session')).json();
        const register = async (client: typeof request) => {
            const password = 'DisposableWorkspaceHome!123';
            const response = await client.post('/api/basic-auth/register', {
                headers,
                data: { email: `home-${randomUUID()}@example.test`, password, confirmPassword: password },
            });
            expect(response.ok(), await response.text()).toBe(true);
            return (await workspaceSession(client)).session;
        };
        try {
            const ownerSession = await register(owner!);
            const workspaceId = ownerSession.workspace.id;
            const editorSession = await register(editor!);
            const viewerSession = await register(viewer!);
            const adminLogin = await admin!.post('/api/admin/auth/login', { headers: adminHeaders, data: {
                username: process.env.OR3_ADMIN_USERNAME,
                password: process.env.OR3_ADMIN_PASSWORD,
            } });
            expect(adminLogin.ok(), await adminLogin.text()).toBe(true);

            const assetId = randomUUID();
            const mediaPath = `/api/workspaces/home-media/${assetId}`;
            const image = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
            const layout = { version: 1, rows: [], backdrop: { light: { assetId } } } satisfies WorkspaceHomeLayout;
            const save = (client: typeof request, revision: number, nextLayout: WorkspaceHomeLayout | null, uploads?: { id: string; data: string }[]) =>
                client.post(homePath, { headers, data: { workspaceId, revision, layout: nextLayout, uploads } });

            expect((await workspaceSession(owner!)).workspaceHome).toMatchObject({ revision: 0, layout: null, canEdit: true });
            expect((await save(owner!, 0, layout)).status()).toBe(400);
            expect((await save(owner!, 0, layout, [{ id: assetId, data: 'data:image/gif;base64,SGVsbG8=' }])).status()).toBe(400);
            expect((await owner!.get(mediaPath)).status()).toBe(404);
            const published = await save(owner!, 0, layout, [{ id: assetId, data: `data:image/gif;base64,${image}` }]);
            expect(published.ok(), await published.text()).toBe(true);
            expect(await published.json()).toMatchObject({ revision: 1, layout });
            const anonymousArt = await request.get(mediaPath);
            expect(anonymousArt.status()).toBe(401);
            expect(anonymousArt.headers()['cache-control']).toContain('no-store');
            const outsideArt = await viewer!.get(mediaPath);
            expect(outsideArt.status()).toBe(404);
            // Nitro may render a generic no-cache 404 instead of the route's no-store response.
            expect(outsideArt.headers()['cache-control']).toMatch(/\bno-(?:cache|store)\b/);
            expect(outsideArt.headers()['content-type']).not.toMatch(/^image\//);
            expect((await viewer!.get(homePath, { params: { workspaceId } })).status()).toBe(409);

            for (const [client, session, role] of [[editor!, editorSession, 'editor'], [viewer!, viewerSession, 'viewer']] as const) {
                const enrolled = await admin!.post('/api/admin/workspace/members/upsert', {
                    headers: adminHeaders,
                    data: { workspaceId, emailOrProviderId: session.providerUserId, provider: 'basic-auth', role },
                });
                expect(enrolled.ok(), await enrolled.text()).toBe(true);
                const switched = await client.post('/api/workspaces/active', { headers, data: { id: workspaceId } });
                expect(switched.ok(), await switched.text()).toBe(true);
                expect(await workspaceSession(client)).toMatchObject({
                    session: { role, workspace: { id: workspaceId } },
                    workspaceHome: { revision: 1, layout, canEdit: false },
                });
                const art = await client.get(mediaPath);
                expect(art.headers()['content-type']).toBe('image/gif');
                // Hash-addressed artwork can be cached by the authenticated client only.
                expect(art.headers()['cache-control']).toBe('private, max-age=3600, immutable');
                const vary = art.headers().vary?.toLowerCase().split(/,\s*/);
                expect(vary).toEqual(expect.arrayContaining(['cookie', 'authorization']));
                expect(await art.body()).toEqual(Buffer.from(image, 'base64'));
                expect((await save(client, 1, null)).status()).toBe(403);
            }

            const competing = await Promise.all([
                save(owner!, 1, { ...layout, backdrop: { ...layout.backdrop, opacity: 0.4 } }),
                save(owner!, 1, { ...layout, backdrop: { ...layout.backdrop, opacity: 0.8 } }),
            ]);
            expect(competing.map(response => response.status()).sort()).toEqual([200, 409]);
            const reset = await save(owner!, 2, null);
            expect(reset.ok(), await reset.text()).toBe(true);
            expect(await reset.json()).toMatchObject({ revision: 3, layout: null });
            expect((await save(owner!, 2, layout)).status()).toBe(409);
            expect((await viewer!.get(mediaPath)).status()).toBe(404);
            expect((await workspaceSession(editor!)).workspaceHome).toMatchObject({ revision: 3, layout: null });
            await info.attach('workspace-home-revisions.json', {
                contentType: 'application/json',
                body: JSON.stringify({ published: 1, concurrentStatuses: [200, 409], reset: 3, memberRoles: ['editor', 'viewer'] }),
            });
        } finally {
            await Promise.all(contexts.map(context => context.close()));
        }
    });

    test('workspace cloud profile applies the site default template to new workspaces', async ({ page, browser }, info) => {
        test.setTimeout(120_000);
        const origin = new URL(info.project.use.baseURL!).origin;
        const headers = { origin, 'x-or3-cloud-intent': 'mutation' };
        const adminHeaders = { ...headers, 'x-or3-admin-intent': 'admin' };
        const endpoint = '/api/admin/workspace-template-default';
        const register = async (client: typeof page.request) => {
            const password = 'DisposableDefault!123';
            const result = await client.post('/api/basic-auth/register', {
                headers, data: { email: 'default-' + randomUUID() + '@example.test', password, confirmPassword: password },
            });
            expect(result.ok(), await result.text()).toBe(true);
            return (await (await client.get('/api/auth/session')).json()).session;
        };
        const source = await register(page.request);
        const appearance = { base: 'carbon', light: {}, dark: {} };
        const models = { defaultModel: 'anthropic/claude', pinned: ['anthropic/claude'] };
        const published = await page.request.post('/api/workspace-templates/publish', {
            headers, data: {
                workspaceId: source.workspace.id, slug: 'new-team', revision: null,
                page: { title: 'Team starter', headline: 'Welcome', cover: null, byline: '', intro: '', sections: [] },
                setup: { appearance, models, plugins: [], connectors: [], tools: [],
                    prompts: [{ id: 'example', title: 'Getting started', text: 'Offer three ideas.' }] },
            },
        });
        expect(published.ok(), await published.text()).toBe(true);
        const { slug, revision } = await published.json();
        expect((await page.request.post(endpoint, { headers: adminHeaders, data: { expected: null, next: { slug, revision } } })).ok()).toBe(false);
        const login = await page.request.post('/api/admin/auth/login', { headers: adminHeaders, data: {
            username: process.env.OR3_ADMIN_USERNAME, password: process.env.OR3_ADMIN_PASSWORD,
        } });
        expect(login.ok(), await login.text()).toBe(true);
        await page.goto('/admin/workspaces');
        const panel = page.getByRole('region', { name: 'Default workspace template' });
        await panel.getByRole('button', { name: 'Choose template' }).click();
        const templateLink = panel.getByLabel('Published template link');
        await templateLink.fill('https://unrelated.example.test/s/' + slug);
        await panel.getByRole('button', { name: 'Review template' }).click();
        await expect(panel).toContainText('Enter a published template link from this site.');
        const publicLink = 'https://workspace.example.test/s/' + slug;
        await templateLink.fill(publicLink);
        await panel.getByRole('button', { name: 'Review template' }).click();
        await expect(panel).toContainText('Getting started');
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(panel.getByRole('button', { name: 'Set as default' })).toBeVisible();
        expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await info.attach('review-default-mobile', { body: await panel.screenshot(), contentType: 'image/png' });
        const recipient = await browser.newContext({ baseURL: origin });
        const client = recipient.request;
        try {
            await panel.getByRole('button', { name: 'Set as default' }).click();
            await page.setViewportSize({ width: 1280, height: 800 });
            await expect(panel.getByRole('button', { name: 'Clear default' })).toBeVisible();
            await page.reload();
            await expect(panel.getByRole('link', { name: 'Team starter' })).toBeVisible();
            await expect(panel.getByRole('link', { name: 'Team starter' })).toHaveAttribute('href', publicLink);
            await info.attach('workspace-default', { body: await panel.screenshot(), contentType: 'image/png' });
            const pending = '/api/workspace-templates/pending';
            expect((await page.request.get(pending)).status()).toBe(204);
            const viaLink = await browser.newContext({ baseURL: origin });
            try {
                const intent = await viaLink.request.post('/api/workspace-templates/public/' + slug + '/start', {
                    headers, data: { signup: true },
                });
                expect(intent.ok()).toBe(true);
                const linked = await register(viaLink.request);
                expect(await (await viaLink.request.get(pending)).json()).toMatchObject({
                    target: linked.workspace.id, siteDefault: false, slug,
                });
            } finally { await viaLink.close(); }
            const user = await register(client);
            const first = user.workspace.id;
            const firstSetup = await (await client.get(pending)).json();
            expect(firstSetup).toMatchObject({ account: user.user.id, target: first, slug, siteDefault: true });
            // Hold one tab's pending check until another tab has finished setup.
            // Its initial settings read must be refreshed even when pending returns 204.
            const early = await recipient.newPage();
            let releasePending!: () => void;
            const delayed = new Promise<void>(resolve => { releasePending = resolve; });
            await early.route('**/api/workspace-templates/pending', async route => {
                await delayed;
                await route.continue();
            });
            const initial = early.waitForResponse(r => r.url().endsWith('/api/workspace-templates/defaults'));
            await early.goto('/chat');
            expect((await (await initial).json()).appearance).toBeNull();
            const observedModels: string[] = [];
            early.on('response', async response => {
                if (response.url().includes('/api/workspaces/models') && response.ok()) {
                    const policy = await response.json().catch(() => null);
                    if (policy?.defaultModel) observedModels.push(policy.defaultModel);
                }
            });
            const chat = await recipient.newPage();
            await chat.goto('/chat');
            const defaults = async () => (await client.get('/api/workspace-templates/defaults')).json();
            await expect.poll(defaults, { timeout: 30_000 }).toEqual({ workspace: first, appearance });
            await expect.poll(async () => (await client.get(pending)).status()).toBe(204);
            expect(await (await client.get('/api/workspaces/models')).json()).toMatchObject(models);
            const checked = early.waitForResponse(r => r.url().endsWith(pending));
            releasePending();
            expect((await checked).status()).toBe(204);
            await expect(chat.locator('html')).toHaveAttribute('data-theme', appearance.base);
            await expect(early.locator('html')).toHaveAttribute('data-theme', appearance.base);
            await expect.poll(() => observedModels).toContain(models.defaultModel);
            await info.attach('default-in-second-tab', { body: await early.screenshot(), contentType: 'image/png' });
            await early.close();
            await chat.close();
            const create = async (name: string, restore = false) => {
                const created = await client.post('/api/workspaces', { headers, data: {
                    name, description: 'My description', ...(restore ? { restore: true } : {}),
                } });
                expect(created.ok(), await created.text()).toBe(true);
                return (await created.json()).id;
            };
            const restored = await create('Restored', true);
            const manual = await create('My team');
            const admin = await page.request.post('/api/admin/workspaces', { headers: adminHeaders,
                data: { name: 'Admin team', ownerUserId: source.user.id } });
            expect(admin.ok(), await admin.text()).toBe(true);
            const managed = (await admin.json()).workspaceId;
            const transfer = await page.request.post('/api/admin/workspace/members/upsert', {
                headers: adminHeaders,
                data: { workspaceId: managed, emailOrProviderId: user.providerUserId, provider: 'basic-auth', role: 'owner' },
            });
            expect(transfer.ok(), await transfer.text()).toBe(true);
            const removed = await page.request.post('/api/admin/workspace/members/remove', {
                headers: adminHeaders, data: { workspaceId: managed, userId: source.user.id },
            });
            expect(removed.ok(), await removed.text()).toBe(true);
            await panel.getByRole('button', { name: 'Clear default' }).click();
            await expect(panel.getByRole('button', { name: 'Choose template' })).toBeVisible();
            const activate = async (id: string) => {
                const active = await client.post('/api/workspaces/active', { headers, data: { id } });
                expect(active.ok(), await active.text()).toBe(true);
            };
            await activate(restored);
            expect((await client.get(pending)).status()).toBe(204);
            for (const id of [manual, managed]) {
                await activate(id);
                const task = await (await client.get(pending)).json();
                expect(task).toMatchObject({ target: id, slug, siteDefault: true, contentApplied: true });
                expect(await defaults()).toEqual({ workspace: id, appearance });
                expect(await (await client.get('/api/workspaces/models')).json()).toMatchObject(models);
                const data = { account: user.user.id, requestId: task.id, slug, action: 'create', defaultWorkspaceId: id };
                if (id === manual) {
                    await activate(restored);
                    expect((await client.post('/api/workspace-templates/use', { headers, data })).status()).toBe(403);
                    await activate(id);
                }
                const result = await client.post('/api/workspace-templates/use', { headers, data });
                expect(result.ok(), await result.text()).toBe(true);
                const duplicate = await client.post('/api/workspace-templates/use', { headers, data });
                expect(await duplicate.json()).toMatchObject({ target: id });
                expect(await defaults()).toEqual({ workspace: id, appearance });
                expect((await client.get(pending)).status()).toBe(204);
            }
            const workspaces = (await (await client.get('/api/workspaces')).json()).workspaces;
            expect(workspaces).toEqual(expect.arrayContaining([
                expect.objectContaining({ id: manual, name: 'My team', description: 'My description' }),
                expect.objectContaining({ id: managed, name: 'Admin team' }),
            ]));
            await activate(await create('Standard'));
            expect((await client.get(pending)).status()).toBe(204);
            expect((await defaults()).appearance).toBeNull();
            const editor = await (await page.request.get('/api/workspace-templates/editor')).json();
            expect(editor.stats).toMatchObject({ created: 0, signups: 0 });
        } finally {
            await recipient.close();
            await page.request.post(endpoint, { headers: adminHeaders, data: { expected: revision, next: null } });
        }
    });

    test('workspace cloud profile curates models and copies them through a template', async ({ page }, info) => {
        test.setTimeout(90_000);
        const origin = new URL(info.project.use.baseURL!).origin;
        const headers = { origin, 'x-or3-cloud-intent': 'mutation' };
        const login = await page.request.post('/api/basic-auth/register', { headers, data: {
            email: `models-${randomUUID()}@example.test`, password: 'WorkspaceModelTest123!', confirmPassword: 'WorkspaceModelTest123!',
        } });
        expect(login.ok(), await login.text()).toBe(true);
        const owner = (await (await page.request.get('/api/auth/session')).json()).session;
        // A public /api/v1/models snapshot can also drive the visual proof without live network calls.
        const snapshot = process.env.OR3_MODEL_PICKER_CATALOG;
        const catalog: { id: string; name: string; architecture?: { output_modalities?: string[] } }[] = snapshot
            ? JSON.parse(await readFile(snapshot, 'utf8')).data.map((m: { id: string; name: string; architecture?: { output_modalities?: string[] } }) =>
                ({ id: m.id, name: m.name, architecture: { output_modalities: m.architecture?.output_modalities } }))
            : [
            { id: 'anthropic/claude', name: 'Anthropic: Claude' },
            { id: 'google/gemini', name: 'Google: Gemini' },
            { id: 'google/another', name: 'Google: Another' },
            { id: 'moonshotai/kimi', name: 'MoonshotAI: Kimi' },
        ];
        await page.route('**/api/openrouter/models', route => route.fulfill({ json: catalog }));
        await page.goto('/chat');
        await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
        await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
        await page.locator('#dashboard-sidebar, #dashboard-plugin-grid').getByRole('button', { name: 'Workspaces', exact: true }).click();
        await page.getByRole('button', { name: /^Available models/ }).click();
        const save = page.getByRole('button', { name: 'Save changes' });
        await expect(save).toBeDisabled();
        const suffix = snapshot ? '-openrouter' : '';
        const summary = page.getByRole('status', { name: 'Selection summary' });
        await expect(summary).toContainText(/[1-9]\d* models/);
        if (snapshot) await captureTemplateScreens(page, 'workspace-models-full' + suffix);
        await page.getByRole('button', { name: 'Choose models', exact: true }).click();
        const search = page.getByRole('searchbox', { name: 'Search companies or models' });
        const companies = page.getByRole('list', { name: 'Companies and models' });
        const companyRows = companies.getByRole('button', { name: /^Models by / });
        if (snapshot) {
            await expect(companyRows).toHaveCount(8);
            const showAll = companies.getByRole('button', { name: /^Show all (\d+) companies$/ });
            const total = Number((await showAll.innerText()).match(/\d+/)![0]);
            await showAll.click();
            await expect(companyRows).toHaveCount(total);
            await expect(companies.getByRole('button', { name: 'Models by Cognitive Computations' })).toBeVisible();
            await expect(companies.getByRole('button', { name: 'Models by ByteDance Seed' })).toBeVisible();
            await companies.getByRole('button', { name: 'Show fewer companies' }).click();
        }
        await search.fill('xyz-no-model');
        await expect(page.getByText('No models match “xyz-no-model”.')).toBeVisible();
        await page.getByRole('button', { name: 'Clear search' }).click();
        await page.getByRole('checkbox', { name: 'All Anthropic models' }).check();
        const google = catalog.find(row => row.id.startsWith('google/gemini') && !row.id.includes(':'))!;
        const modelName = google.name.replace(/^Google: /, '');
        const kimi = catalog.find(row => row.id.startsWith('moonshotai/kimi'))!;
        const kimiName = kimi.name.replace(/^MoonshotAI: /, '');
        await search.fill('kimi');
        await expect(companies.getByRole('button', { name: 'Models by Moonshot AI' })).toHaveAttribute('aria-expanded', 'true');
        await expect(companies.locator('mark').filter({ hasText: /^kimi$/i }).first()).toBeVisible();
        await page.getByRole('checkbox', { name: kimiName, exact: true }).check();
        if (snapshot) await captureTemplateScreens(page, 'workspace-models-search' + suffix, async () => {
            await page.locator('#dashboard-page-content').evaluate(el => el.scrollTo(0, 0));
            await expect(search).toBeInViewport();
        });
        await search.fill(modelName);
        await page.getByRole('checkbox', { name: modelName, exact: true }).check();
        await expect(page.getByRole('checkbox', { name: 'All Google models' })).toHaveJSProperty('indeterminate', true);
        const editName = page.getByRole('button', { name: 'Edit nickname for ' + modelName, exact: true });
        const modelRow = page.getByRole('checkbox', { name: modelName, exact: true }).locator('..');
        const height = await modelRow.evaluate(el => el.getBoundingClientRect().height);
        await editName.getByText(modelName, { exact: true }).click();
        const nickname = page.getByRole('textbox', { name: 'Nickname for ' + modelName, exact: true });
        await expect(nickname).toBeFocused();
        await expect(nickname).toHaveAttribute('placeholder', modelName);
        expect(await modelRow.evaluate(el => el.getBoundingClientRect().height)).toBe(height);
        await nickname.fill('Smart');
        await nickname.press('Enter');
        await expect(editName).toBeFocused();
        await expect(editName).toContainText('Smart · ' + modelName);
        await editName.click();
        await nickname.fill('Temporary');
        await nickname.press('Escape');
        await expect(editName).toBeFocused();
        await expect(editName).toContainText('Smart · ' + modelName);
        await editName.click();
        await nickname.clear();
        await search.click();
        await expect(editName).toHaveText(modelName);
        await editName.click();
        await nickname.fill('Smart');
        await search.click();
        await expect(editName).toContainText('Smart · ' + modelName);
        await expect(page.getByRole('button', { name: 'Discard', exact: true })).toBeVisible();
        await expect(summary).toContainText('All Anthropic');
        await expect(summary).toContainText(modelName);
        await captureTemplateScreens(page, 'workspace-models-partial' + suffix, async () => {
            await expect(save).toBeInViewport();
        });
        await page.getByRole('button', { name: 'Clear search' }).click();
        await search.blur();
        await expect(companyRows.nth(0)).toHaveAccessibleName('Models by Anthropic');
        await expect(companyRows.nth(1)).toHaveAccessibleName('Models by Google');
        await expect(companyRows.nth(2)).toHaveAccessibleName('Models by Moonshot AI');
        expect(await companies.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
        await captureTemplateScreens(page, 'workspace-models-browse' + suffix, async () => {
            await page.locator('#dashboard-page-content').evaluate(el => el.scrollTo(0, 0));
            const title = await page.getByRole('heading', { name: 'Available models' }).boundingBox();
            const field = await search.locator('..').boundingBox();
            expect(Math.abs(title!.x - field!.x)).toBeLessThan(2);
            await expect(save).toBeInViewport();
            const saveBox = await save.boundingBox();
            expect(Math.abs(field!.x + field!.width - saveBox!.x - saveBox!.width)).toBeLessThan(2);
        });
        if (snapshot) await captureTemplateScreens(page, 'workspace-models-settings' + suffix, async () => {
            await page.locator('#dashboard-page-content').evaluate(el => el.scrollTo(0, el.scrollHeight));
            await expect(page.locator('#dashboard-page-header')).toHaveClass(/is-scrolled/);
            const searchStyle = await search.locator('..').evaluate(el => ({ height: el.getBoundingClientRect().height, border: getComputedStyle(el).borderColor }));
            const fieldStyle = await page.getByRole('button', { name: 'Pinned models' }).evaluate(el => ({ height: el.getBoundingClientRect().height, border: getComputedStyle(el).borderColor }));
            expect(fieldStyle.border).toBe(searchStyle.border);
            expect(Math.abs(fieldStyle.height - searchStyle.height)).toBeLessThan(2);
            await expect(save).toBeInViewport();
        });
        await save.click();
        await expect(save).toBeDisabled();
        await page.getByRole('button', { name: 'Full catalog' }).click();
        await page.getByRole('button', { name: 'Discard', exact: true }).click();
        await expect(save).toBeDisabled();
        await expect(companies.getByRole('checkbox', { name: 'All Google models' })).toHaveJSProperty('indeterminate', true);
        const expected = { makers: ['anthropic'], platforms: [], models: [kimi.id, google.id] };
        await expect.poll(async () => (await (await page.request.get('/api/workspaces/models')).json()).selection).toEqual(expected);
        await page.getByRole('button', { name: 'Back to Workspaces', exact: true }).click();
        await page.getByRole('button', { name: /Share as template/ }).click();
        await page.getByRole('region', { name: 'What’s included' }).getByRole('button', { name: /^Available models/ }).click();
        await expect(page.getByRole('checkbox', { name: 'All Anthropic models' })).toBeChecked();
        await page.getByRole('switch', { name: 'Include whole OpenAI service' }).click();
        await page.getByRole('button', { name: 'Done', exact: true }).click();
        await page.getByRole('button', { name: 'Edit page', exact: true }).click();
        const editor = page.getByRole('dialog', { name: 'Edit page' });
        await editor.getByRole('textbox', { name: 'Headline' }).fill('A smaller model menu');
        await editor.getByRole('button', { name: 'Close editor' }).click();
        await expect(editor).toBeHidden();
        await page.getByRole('button', { name: 'Publish', exact: true }).click();
        const published = page.waitForResponse(response => response.url().endsWith('/api/workspace-templates/publish'));
        await page.getByRole('dialog').getByRole('button', { name: 'Publish', exact: true }).click();
        const response = await published;
        expect(response.ok(), await response.text()).toBe(true);
        const { slug } = await response.json();
        const copy = await page.request.post('/api/workspace-templates/use', { headers, data: {
            account: owner.user.id, slug, action: 'create', requestId: randomUUID(),
        } });
        expect(copy.ok(), await copy.text()).toBe(true);
        const { target } = await copy.json();
        expect((await page.request.post('/api/workspaces/active', { headers, data: { id: target } })).ok()).toBe(true);
        expect((await (await page.request.get('/api/workspaces/models')).json()).selection)
            .toEqual({ ...expected, platforms: ['openai'] });
        expect((await (await page.request.get('/api/workspaces/models')).json()).nicknames).toEqual({ [google.id]: 'Smart' });
        const blocked = await page.request.post('/api/openrouter/stream', { headers, data: {
            model: 'google/another', messages: [{ role: 'user', content: 'Hello' }],
        } });
        expect(blocked.status(), await blocked.text()).toBe(403);
        expect(await blocked.text()).toContain('not available in this workspace');
        expect((await page.request.post('/api/workspaces/models', { headers, data: {
            workspaceId: owner.workspace.id, models: { pinned: [], defaultModel: null },
        } })).status()).toBe(409);
        expect((await page.request.post('/api/workspaces/models', { headers, data: {
            workspaceId: target, models: { pinned: [], defaultModel: null },
        } })).ok()).toBe(true);
        expect((await (await page.request.get('/api/workspaces/models')).json()).selection).toBeUndefined();
        expect((await page.request.post('/api/workspaces/active', { headers, data: { id: owner.workspace.id } })).ok()).toBe(true);
        expect((await (await page.request.get('/api/workspaces/models')).json()).selection).toEqual(expected);
    });

    test('workspace cloud profile publishes and uses a workspace template', async ({
        page,
        browser,
    }, info) => {
        test.setTimeout(180_000);
        await page.setViewportSize({width:1536,height:1024});
        await page.emulateMedia({ colorScheme: 'light' });
        const origin = new URL(info.project.use.baseURL!).origin;
        const headers = { origin, 'x-or3-cloud-intent': 'mutation' };
        const profile = process.env.OR3_WORKSPACE_CLOUD_E2E_DIR!;
        expect(isAbsolute(profile) && profile.includes('/or3-workspace-cloud-e2e-')).toBe(true);
        const pluginId = 'sample.legacy-v1';
        await cp(
            resolve('tests/plugin-runtime/v2-conformance/legacy-v1'),
            resolve(profile, 'extensions/plugins', pluginId),
            { recursive: true },
        );
        const login = await page.request.post('/api/basic-auth/sign-in', {
            headers,
            data: {
                email: process.env.OR3_BASIC_AUTH_BOOTSTRAP_EMAIL,
                password: process.env.OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD,
            },
        });
        expect(login.ok(), await login.text()).toBe(true);
        const owner = (await (await page.request.get('/api/auth/session')).json()).session;
        const admin = await browser.newContext({ baseURL: origin });
        const member = await browser.newContext({ baseURL: origin });
        const adminHeaders = { ...headers, 'x-or3-admin-intent': 'admin' };
        try {
            expect(
                (
                    await admin.request.post('/api/admin/auth/login', {
                        headers: adminHeaders,
                        data: {
                            username: process.env.OR3_ADMIN_USERNAME,
                            password: process.env.OR3_ADMIN_PASSWORD,
                        },
                    })
                ).ok(),
            ).toBe(true);
            await expect
                .poll(
                    async () =>
                        (
                            await admin.request.post('/api/admin/plugins/workspace-enable', {
                                headers: adminHeaders,
                                data: { workspaceId: owner.workspace.id, pluginId, enabled: true },
                            })
                        ).status(),
                    { timeout: 20_000 },
                )
                .toBe(200);
            const credentials = {
                email: `template-editor-${randomUUID()}@example.test`,
                password: 'DisposableTemplateEditor!123',
            };
            const registration = await member.request.post('/api/basic-auth/register', {
                headers, data: { ...credentials, confirmPassword: credentials.password },
            });
            expect(registration.ok(), await registration.text()).toBe(true);
            const { session: memberSession } = await (await member.request.get('/api/auth/session')).json();
            const enrolled = await admin.request.post('/api/admin/workspace/members/upsert', {
                headers: adminHeaders, data: {
                    workspaceId: owner.workspace.id, emailOrProviderId: memberSession.providerUserId,
                    provider: 'basic-auth', role: 'editor',
                },
            });
            expect(enrolled.ok(), await enrolled.text()).toBe(true);
            const memberChat = await member.newPage();
            await memberChat.addLocatorHandler(memberChat.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
            const openTools = async () => {
                await memberChat.goto('/chat');
                await memberChat.getByRole('button', { name: 'Settings', exact: true }).click();
                await memberChat.getByRole('button', { name: 'Plugins & Connectors', exact: true }).click();
                await expect(memberChat.getByText('Use plugins in this chat', { exact: true })).toBeVisible();
            };
            await openTools();
            await expect(memberChat.getByRole('button', { name: /Workspace templates/ })).toBeVisible();
            const switched = await member.request.post('/api/workspaces/active', { headers, data: { id: owner.workspace.id } });
            expect(switched.ok(), await switched.text()).toBe(true);
            expect((await (await member.request.get('/api/auth/session')).json()).session)
                .toMatchObject({ role: 'editor', workspace: { id: owner.workspace.id } });
            expect((await member.request.post('/api/workspaces/models', { headers, data: {
                workspaceId: owner.workspace.id, models: { pinned: [], defaultModel: null },
            } })).status()).toBe(403);
            await openTools();
            await expect(memberChat.getByRole('button', { name: /Workspace templates/ })).toHaveCount(0);
        } finally {
            await member.close();
            await admin.close();
        }
        await page.goto('/chat');
        // The sidebar's plugin library and the template picker share one browsing frame.
        await page.getByRole('button', { name: 'Plugins', exact: true }).first().click();
        const library = page.getByRole('region', { name: 'Plugins', exact: true });
        await expect(library.getByRole('textbox', { name: 'Search all plugins' })).toBeVisible();
        await expect(library.getByRole('list', { name: 'All plugins' })).toBeVisible();
        await library.getByRole('textbox', { name: 'Search all plugins' }).fill('zz-no-plugin');
        await expect(library.getByRole('list', { name: 'Search results' })).toBeVisible();
        await library.getByRole('textbox', { name: 'Search all plugins' }).fill('');
        await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
        await page
            .locator('#dashboard-sidebar, #dashboard-plugin-grid')
            .getByRole('button', { name: 'Workspaces', exact: true })
            .click();
        await page.getByRole('button', { name: /Share as template/ }).click();
        await page.getByRole('button', { name: /^Workspace theme/ }).click();
        await expect(page.getByText('What should I pack?')).toBeVisible();
        const previewSidebar = page.getByRole('group', { name: 'Sample items' });
        await page.getByRole('tab', { name: 'Dark', exact: true }).click();
        await expect(previewSidebar).toHaveCSS('background-color', 'rgb(33, 33, 33)');
        await page.getByRole('tab', { name: 'Light', exact: true }).click();
        await expect(previewSidebar).toHaveCSS('background-color', 'rgb(255, 255, 255)');
        const themes = page.getByRole('group', { name: 'Theme', exact: true });
        const preview = page.getByRole('region', { name: 'Appearance preview' });
        await expect(page.locator('.template-picker footer')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        for (const [label, base] of [['Carbon', 'carbon'], ['Liquid Glass', 'liquid-glass'], ['Material', 'material']] as const) {
            await themes.getByRole('button', { name: label, exact: true }).click();
            const frame = preview.locator(`[data-preview-theme="${base}"]`);
            await expect(frame).toBeVisible();
            if (base === 'liquid-glass') await expect(frame).toHaveCSS('background-image', /radial-gradient/);
            if (base === 'carbon') await expect(frame.locator('.preview-composer')).toHaveCSS('border-top-width', '0px');
            if (base === 'material') await expect(frame.locator('.preview-tab')).toHaveCSS('border-radius', '999px');
        }
        await themes.getByRole('button', { name: /Current workspace/ }).click();
        await expect(previewSidebar).toHaveCSS('background-color', 'rgb(255, 255, 255)');
        await info.attach('template-appearance-picker', {
            body: await page.screenshot({animations:'disabled'}),
            contentType: 'image/png',
        });
        await page.getByRole('button', { name: 'Done', exact: true }).click();
        // Plugins and their tools are picked in one list; tools nobody owns are grouped as built-in.
        await page.getByRole('button', { name: /^Plugins & tools/ }).click();
        const toolSearch = page.getByRole('textbox', { name: 'Search plugins and tools' });
        await toolSearch.fill('missing tool');
        await expect(page.getByText('No matching plugins or tools.')).toBeVisible();
        await toolSearch.fill('');
        const plugin = page.getByRole('switch', { name: /Legacy V1 Sample/ });
        await expect(plugin).toBeChecked();
        const filters = page.getByRole('navigation', { name: 'Plugin and tool categories' });
        await filters.getByRole('button', { name: 'Built-in', exact: true }).click();
        await expect(plugin).toHaveCount(0);
        await filters.getByRole('button', { name: 'All', exact: true }).click();
        await expect(plugin).toBeChecked();
        const builtIn = page.getByRole('button', { name: 'Tools in Built-in tools', exact: true });
        await expect(builtIn).toHaveAttribute('aria-expanded', 'false');
        await builtIn.click();
        await expect(page.getByRole('list', { name: 'Built-in tools contents' }).getByRole('checkbox').first()).toBeVisible();
        await captureTemplateScreens(page, 'b-plugins-tools-picker', async () => {
            await expect(page.getByRole('button', { name: 'Done', exact: true })).toBeInViewport();
        });
        await page.getByRole('button', { name: 'Done', exact: true }).click();
        // One screen: the page preview beside what's included, the public link and the publishing action.
        await expect(page.getByRole('region', { name: 'Template preview', exact: true })).toBeVisible();
        const linkField = page.getByLabel('Public link slug');
        const { suffix } = await (await page.request.get('/api/workspace-templates/editor')).json();
        expect(suffix).toMatch(/^-[a-f0-9]{8}$/);
        const linkRegion = page.getByRole('region', { name: 'Public link', exact: true });
        await expect(linkRegion.getByText(suffix, { exact: true })).toBeVisible();
        const editor = page.getByRole('dialog', { name: 'Edit page' });
        // Both entry points must mount the named dialog without losing the dashboard or the draft.
        await page.locator('.template-preview-stage').click();
        await expect(editor.getByRole('textbox', { name: 'Page title' })).toBeVisible();
        await editor.getByRole('button', { name: 'Close editor' }).click();
        await expect(editor).toBeHidden();
        await page.getByRole('button', { name: 'Edit page' }).click();
        await editor.getByRole('textbox', { name: 'Page title' }).fill('Surfaces and crews');
        await editor.getByRole('button', { name: 'Close editor' }).click();
        await expect(linkField).toHaveValue('surfaces-and-crews');
        await page.getByRole('button', { name: 'Back to Workspaces', exact: true }).click();
        await page.getByRole('button', { name: /Share as template/ }).click();
        const publisherHeader = page.locator('#dashboard-page-header');
        await expect(publisherHeader.getByText('Unpublished changes restored')).toBeVisible();
        await expect(publisherHeader.getByRole('button', { name: 'Discard', exact: true })).toBeVisible();
        await expect(linkField).toHaveValue('surfaces-and-crews');
        await captureTemplateScreens(page, 'd-restored-draft');
        await linkField.fill('!!!');
        const issues = page.getByRole('group', { name: 'Publishing issues' });
        await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
        await page.getByRole('button', { name: '2 things to fix' }).click();
        await expect(issues.getByRole('button', { name: /Enter a link/ })).toBeVisible();
        await captureTemplateScreens(page, 'd-things-to-fix');
        await issues.getByRole('button', { name: 'Add a headline', exact: true }).click();
        const pitch = editor.getByRole('textbox', { name: 'Headline' });
        await expect(pitch).toBeFocused();
        expect((await (await page.request.get('/api/workspace-templates/editor')).json()).previous).toBeNull();
        await page.keyboard.type('Quote the job. Plan the visit.');
        await editor.getByRole('button', { name: 'Close editor' }).click();
        await page.getByRole('button', { name: 'Enter a link with at least one letter or number.' }).click();
        await expect(linkField).toBeFocused();
        await linkField.fill('Landscaping!!!');
        await expect(linkField).toHaveValue('landscaping-');
        await expect(linkRegion.getByText(suffix.slice(1), { exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeEnabled();
        await page.getByRole('button', { name: 'Edit page' }).click();
        await pitch.click();
        // Text is edited in place; Escape finishes the field without closing the editor.
        await page.keyboard.press('Escape');
        await expect(editor).toBeVisible();
        await editor.getByRole('textbox', { name: 'Page title' }).fill('Cedar & Stone');
        await pitch.click();
        await page.keyboard.press('ControlOrMeta+a');
        await page.keyboard.type('Quote faster. Plan every visit.');
        await page.keyboard.press('Escape');
        const imageFile = resolve('public/lock-page/desktop-sky.webp');
        const badge = editor.getByRole('button', { name: 'Change workspace icon' });
        await badge.click();
        await page.getByRole('button', { name: 'Palette', exact: true }).click();
        await badge.click();
        await page.getByRole('button', { name: 'Reset to initial' }).click();
        await expect(badge).toContainText('C');
        await badge.click();
        await page.getByLabel('Upload icon image', { exact: true }).setInputFiles(imageFile);
        await expect(badge.locator('img')).toBeVisible();
        await expect(page.getByRole('dialog', { name: 'Change workspace icon' })).toBeHidden();
        await editor.getByRole('button', { name: /^Change icon for/ }).first().click();
        await page.getByRole('dialog', { name: /^Change icon for/ }).getByRole('button', { name: 'Leaf', exact: true }).click();
        await editor.getByRole('button', { name: 'Header settings' }).click();
        await page.getByRole('button', { name: 'Header colour' }).click();
        const heroHex = await customHex(page, 'Header background');
        await heroHex.fill('#7049A8');
        await expect(editor.locator('.hero-cover')).toHaveCSS('background-color', 'rgb(112, 73, 168)');
        await heroHex.press('Escape');
        await page.keyboard.press('Escape');
        const coverChooser = page.waitForEvent('filechooser');
        await editor.getByRole('button', { name: 'Add header image' }).click();
        await (await coverChooser).setFiles(imageFile);
        await expect(editor.getByRole('button', { name: 'Remove header image' })).toBeVisible();
        await editor.getByRole('button', { name: 'Image position' }).click();
        await expect(page.getByText('Drag or click to choose what stays visible.')).toBeVisible();
        await page.keyboard.press('Escape');
        await editor.getByRole('button', { name: 'Add highlight' }).click();
        await page.getByRole('menuitem', { name: 'Write your own' }).click();
        const featureTitles = editor.getByRole('textbox', { name: 'Feature title' });
        await featureTitles.last().fill('Spend less time quoting');
        // A focused grip moves its item with the arrow keys and keeps focus.
        const highlightGrips = editor.getByRole('button', { name: 'Drag to reorder highlight' });
        const highlights = await highlightGrips.count();
        await highlightGrips.last().focus();
        await page.keyboard.press('ArrowUp');
        await expect(featureTitles.nth(highlights - 2)).toHaveText('Spend less time quoting');
        await expect(highlightGrips.nth(highlights - 2)).toBeFocused();
        await page.keyboard.press('ArrowDown');
        await expect(featureTitles.last()).toHaveText('Spend less time quoting');
        await editor.getByRole('button', { name: 'Add a section', exact: true }).click();
        await page.getByRole('menuitem', { name: /^FAQ/ }).click();
        await expect(editor.getByRole('textbox', { name: 'Section heading' }).last()).toBeFocused();
        await editor.getByRole('textbox', { name: 'Question' }).fill('Do I need to install anything?');
        await editor.getByRole('textbox', { name: 'Answer' }).fill('No. It runs in your browser.');
        // A new section takes focus, so typing fills its heading straight away.
        await editor.getByRole('button', { name: 'Add a section', exact: true }).click();
        await page.getByRole('menuitem', { name: /^Text/ }).click();
        await expect(editor.getByRole('textbox', { name: 'Section heading' }).last()).toBeFocused();
        await page.keyboard.type('Built for small crews');
        await editor.getByRole('textbox', { name: 'Section text' }).last().fill('Quotes, visits and invoices in one place.');
        await editor.getByRole('button', { name: 'Drag to reorder Text section' }).last().focus();
        await page.keyboard.press('ArrowUp');
        await expect(editor.getByRole('button', { name: 'Drag to reorder Text section' }).last()).toBeFocused();
        await editor.getByRole('button', { name: 'Add a section', exact: true }).click();
        await page.getByRole('menuitem', { name: /^Testimonials/ }).click();
        await expect(editor.getByRole('textbox', { name: 'Section heading' }).last()).toBeFocused();
        await editor.getByRole('textbox', { name: 'Testimonial' }).fill('We quote twice as fast now.');
        await editor.getByRole('textbox', { name: 'Name' }).fill('Sam Rivera');
        await editor.getByRole('button', { name: 'Testimonials section background' }).click();
        const background = page.getByRole('combobox', { name: 'Background style' });
        await background.click();
        await page.getByRole('option', { name: 'Tinted' }).click();
        await background.click();
        await page.getByRole('option', { name: 'Custom' }).click();
        const sectionHex = await customHex(page, 'Section background');
        await sectionHex.fill('');
        await sectionHex.pressSequentially('#40372C');
        await page.keyboard.press('Tab');
        await page.keyboard.press('Escape');
        await editor.getByRole('button', { name: 'Page colours' }).click();
        const targetColor = page.getByRole('combobox', { name: 'Element colour' });
        for (const [label, hex] of [
            ['Page background', '#EEF2EA'], ['Card background', '#1C342D'],
            ['Headings', '#255742'], ['Primary buttons', '#EBC65E'],
        ] as const) {
            await targetColor.click();
            await page.getByRole('option', { name: label, exact: true }).click();
            await (await customHex(page, label)).fill(hex);
        }
        // "Theme default" clears the override; the theme's colours come first among the swatches.
        await page.getByRole('button', { name: 'Theme default' }).click();
        await expect(page.getByRole('button', { name: 'Theme default' })).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByRole('textbox', { name: 'Primary buttons hex' })).toHaveValue('');
        await expect(page.getByRole('button', { name: 'Theme main colour' })).toBeVisible();
        await page.getByRole('button', { name: 'White', exact: true }).click();
        await expect(page.getByRole('button', { name: 'White', exact: true })).toHaveAttribute('aria-pressed', 'true');
        await page.getByRole('textbox', { name: 'Primary buttons hex' }).fill('#EBC65E');
        await page.keyboard.press('Tab');
        await expect(page.getByText(/Only changes this page\. New workspaces use the Blank theme\./)).toBeVisible();
        // Dark headings on the dark card background: a one-line warning with its fix.
        await expect(page.getByRole('status').filter({ hasText: 'Low contrast' })
            .getByRole('button', { name: 'Fix contrast' })).toBeVisible();
        await captureTemplateScreens(page, 'c-page-colours');
        await page.keyboard.press('Escape');
        await expect(editor.locator('[data-edit-section]').last()).toHaveClass(/template-band/);
        await editor.getByRole('button', { name: 'Call to action section background' }).click();
        const panelHex = await customHex(page, 'Section background');
        await panelHex.fill('#12344A');
        await panelHex.press('Escape');
        await editor.getByRole('button', { name: 'Features layout' }).click();
        await page.getByRole('menuitemcheckbox', { name: 'Compact list' }).click();
        await expect(page.getByRole('menu')).toBeHidden();
        await editor.getByRole('button', { name: 'How it works layout' }).click();
        await page.getByRole('menuitemcheckbox', { name: 'Vertical timeline' }).click();
        await expect(page.getByRole('menu')).toBeHidden();
        await editor.getByRole('button', { name: 'Testimonials layout' }).click();
        await page.getByRole('menuitemcheckbox', { name: 'Single quote' }).click();
        await expect(page.getByRole('menu')).toBeHidden();
        await editor.getByRole('button', { name: 'Add testimonial' }).click();
        await editor.getByRole('textbox', { name: 'Testimonial', exact: true }).fill('The entire crew uses it.');
        await editor.getByRole('textbox', { name: 'Name', exact: true }).fill('Jamie');
        await editor.getByRole('button', { name: 'Previous item' }).click();
        await expect(editor.getByRole('textbox', { name: 'Testimonial', exact: true })).toHaveText('We quote twice as fast now.');
        await editor.getByRole('button', { name: 'Duplicate Testimonials section' }).click();
        await expect(editor.getByRole('textbox', { name: 'Testimonial', exact: true })).toHaveCount(2);
        await editor.getByRole('button', { name: 'Remove Testimonials section' }).last().click();
        await editor.getByRole('button', { name: 'Add a section', exact: true }).click();
        await page.getByRole('menuitem', { name: /^Image and text/ }).click();
        const media = editor.locator('[data-edit-section]').last();
        const mediaUpload = page.waitForEvent('filechooser');
        await media.getByRole('button', { name: 'Add image or GIF' }).click();
        await (await mediaUpload).setFiles(imageFile);
        await media.getByRole('textbox', { name: 'Image description' }).fill('A clear blue sky');
        await media.getByRole('textbox', { name: 'Section heading' }).fill('Take a look');
        const paragraph = media.getByRole('textbox', { name: 'Section text' });
        await paragraph.fill('Read the guide');
        await paragraph.press('ControlOrMeta+a');
        await media.getByRole('button', { name: 'Bold', exact: true }).click();
        await media.getByRole('button', { name: 'Edit link' }).click();
        await media.getByRole('textbox', { name: 'Link URL' }).fill('https://example.com/guide');
        await media.getByRole('button', { name: 'Apply', exact: true }).click();
        await media.getByRole('button', { name: 'Image and text layout' }).click();
        await page.getByRole('menuitemcheckbox', { name: 'Image right' }).click();
        await expect(page.getByRole('menu')).toBeHidden();
        await editor.getByRole('button', { name: 'Header settings' }).click();
        await page.getByRole('combobox', { name: 'Second button' }).click();
        await page.getByRole('option', { name: 'Take a look' }).click();
        await page.keyboard.press('Escape');
        // The sign-up button text is edited in place; page-wide undo and redo cover it.
        await page.waitForTimeout(600);
        const action = editor.getByRole('textbox', { name: 'Button text' }).first();
        await action.click();
        await page.keyboard.press('ControlOrMeta+a');
        await page.keyboard.type('Get the landscaping workspace');
        await page.keyboard.press('Escape');
        await page.waitForTimeout(600);
        await editor.getByRole('button', { name: 'Undo' }).click();
        await expect(action).toHaveText('Use this workspace');
        await expect(editor.getByText('We quote twice as fast now.')).toBeVisible();
        await editor.getByRole('button', { name: 'Redo' }).click();
        await expect(action).toHaveText('Get the landscaping workspace');
        // Fit shows the whole page inside the editor without scrolling.
        const zoomMenu = editor.getByRole('button', { name: /^Zoom, \d+%$/ });
        await zoomMenu.click();
        await page.getByRole('menuitemcheckbox', { name: 'Fit whole page' }).click();
        await expect.poll(async () => (await editor.locator('article').boundingBox())!.height)
            .toBeLessThanOrEqual(page.viewportSize()!.height);
        const heroStyle = editor.getByRole('combobox', { name: 'Header style' });
        await heroStyle.click();
        await page.getByRole('option', { name: /^Simple/ }).click();
        const layoutHeight = () => editor.locator('article').evaluate((el) => (el as HTMLElement).offsetHeight);
        const compactHeight = await layoutHeight();
        await heroStyle.click();
        await page.getByRole('option', { name: /^Full image/ }).click();
        await expect.poll(layoutHeight).toBeGreaterThan(compactHeight);
        // Zooming leaves fit mode; the menu stays open so it can be repeated.
        await zoomMenu.click();
        await page.getByRole('menuitem', { name: 'Zoom in' }).click();
        await expect(page.getByRole('menuitemcheckbox', { name: 'Fit whole page' })).toHaveAttribute('aria-checked', 'false');
        await page.keyboard.press('Escape');
        await info.attach('template-visual-editor', { body: await page.screenshot(), contentType: 'image/png' });
        // On a phone the bar wraps to two rows and keeps every control on screen.
        const desktopSize = page.viewportSize()!;
        await page.setViewportSize({ width: 375, height: 812 });
        const bar = editor.locator('[data-slot="header"]');
        await expect.poll(() => bar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        for (const name of ['Close editor', 'Undo', 'Page colours', 'Page style', 'Desktop', 'Mobile'])
            await expect(editor.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
        await expect(editor.getByRole('button', { name: /^Publish|^Update/ })).toBeInViewport({ ratio: 1 });
        await expect(heroStyle).toBeInViewport({ ratio: 1 });
        await info.attach('template-visual-editor-phone', { body: await page.screenshot(), contentType: 'image/png' });
        await page.setViewportSize(desktopSize);
        await editor.getByRole('tab', { name: 'Preview' }).click();
        await expect(editor.locator('[contenteditable]')).toHaveCount(0);
        await expect(editor.getByText('Built for small crews')).toBeVisible();
        await editor.getByRole('button', { name: 'Publish', exact: true }).click();
        // The first publish shows the page full size before it goes live.
        const firstPublish = page.getByRole('dialog', { name: 'This is what people will see' });
        await expect(firstPublish.getByRole('heading', { name: 'Cedar & Stone' })).toBeVisible();
        expect((await (await page.request.get('/api/workspace-templates/editor')).json()).previous).toBeNull();
        await captureTemplateScreens(page, 'e-first-publish-preview');
        await firstPublish.getByRole('button', { name: 'Edit page' }).click();
        await expect(firstPublish).toBeHidden();
        await editor.getByRole('button', { name: 'Publish', exact: true }).click();
        await firstPublish.getByRole('button', { name: 'Publish', exact: true }).click();
        const shareDialog = page.getByRole('dialog', { name: 'Template published' });
        await expect(shareDialog).toBeVisible();
        const published = (await (await page.request.get('/api/workspace-templates/editor')).json()).previous;
        expect(published.slug).toBe('landscaping' + suffix);
        await page.setViewportSize({ width: 375, height: 812 });
        for (const [name, host] of Object.entries({
            Facebook: 'www.facebook.com', X: 'x.com', Pinterest: 'www.pinterest.com', LinkedIn: 'www.linkedin.com',
        })) {
            const link = shareDialog.getByRole('link', { name, exact: true });
            await expect(link).toBeInViewport({ ratio: 1 });
            expect(new URL((await link.getAttribute('href'))!).hostname).toBe(host);
        }
        await info.attach('template-share-phone', { body: await page.screenshot(), contentType: 'image/png' });
        await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
        await shareDialog.getByRole('button', { name: 'Copy link', exact: true }).click();
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(
            new URL('/s/' + published.slug, origin).href,
        );
        await page.keyboard.press('Escape');
        await expect(shareDialog).toBeHidden();
        await page.setViewportSize(desktopSize);
        await expect(editor.getByRole('button', { name: 'Update page', exact: true })).toBeVisible();
        const unpublish = editor.getByRole('button', { name: 'Unpublish', exact: true });
        const confirmation = page.getByRole('dialog', { name: 'Unpublish template?' });
        await unpublish.click();
        await confirmation.getByRole('button', { name: 'Cancel' }).click();
        const publicUrl = '/api/workspace-templates/public/' + published.slug;
        expect((await page.request.get(publicUrl)).ok()).toBe(true);
        await editor.getByRole('button', { name: 'Close editor' }).click();
        await expect(linkField).toBeDisabled();
        await page.getByRole('button', { name: 'Link options' }).click();
        await page.getByRole('menuitem', { name: 'Change link…' }).click();
        const changeLink = page.getByRole('dialog', { name: 'Change link?' });
        await changeLink.getByRole('button', { name: 'Change link', exact: true }).click();
        await expect(changeLink).toBeHidden();
        await expect(linkField).toBeEnabled();
        expect((await page.request.get(publicUrl)).status()).toBe(404);
        const staleUpdate = await page.request.post('/api/workspace-templates/publish', {
            headers,
            data: { ...published, workspaceId: owner.workspace.id },
        });
        expect(staleUpdate.status()).toBe(409);
        await linkField.fill('Cedar crews');
        await page.getByRole('button', { name: 'Publish', exact: true }).click();
        await expect(shareDialog).toBeVisible();
        expect((await page.request.get('/api/workspace-templates/public/cedar-crews' + suffix)).ok()).toBe(true);
        const oldLink = await browser.newPage({ baseURL: origin });
        try {
            await oldLink.goto('/s/' + published.slug);
            await expect(oldLink.getByRole('heading', { name: 'This template isn’t available' })).toBeVisible();
        } finally {
            await oldLink.close();
        }
        await page.keyboard.press('Escape');
        await expect(shareDialog).toBeHidden();
        await expect(page.getByRole('region', { name: 'Public link', exact: true })
            .getByRole('button', { name: 'Copy link' })).toBeVisible();
        await info.attach('template-publisher', { body: await page.screenshot(), contentType: 'image/png' });
        const sourceEditor = await (await page.request.get('/api/workspace-templates/editor')).json();
        const cover = sourceEditor.previous.page.cover;
        expect(cover).toMatch(/^data:image\/webp;base64,/);
        const savedPage = sourceEditor.previous.page;
        expect(savedPage.layout).toBe('spotlight');
        expect(savedPage.headline).toBe('Quote faster. Plan every visit.');
        expect(savedPage.sections.map((s: { type: string }) => s.type)).toEqual([
            'features', 'steps', 'text', 'cta', 'text', 'faq', 'quotes', 'media',
        ]);
        expect(savedPage.action).toBe('Get the landscaping workspace');
        expect(savedPage.sections[6]).toMatchObject({
            background: 'tint',
            items: [
                { quote: 'We quote twice as fast now.', name: 'Sam Rivera', role: '' },
                { quote: 'The entire crew uses it.', name: 'Jamie', role: '' },
            ],
        });
        expect(savedPage.sections[4]).toMatchObject({
            heading: 'Built for small crews',
            body: 'Quotes, visits and invoices in one place.',
        });
        const savedFeatures = savedPage.sections[0].items;
        const customHighlight = savedFeatures.at(-1);
        expect(customHighlight).toMatchObject({ title: 'Spend less time quoting', description: '' });
        expect(customHighlight.key).toMatch(/^custom\//);
        const live = await browser.newPage({ baseURL: origin });
        try {
            await live.goto('/s/' + sourceEditor.previous.slug);
            await expect(live.locator('article')).toHaveCSS('background-color', 'rgb(238, 242, 234)');
            const quoteCard = live.locator('figure').filter({ hasText: 'Sam Rivera' });
            await expect(quoteCard).toHaveCSS('background-color', 'rgb(28, 52, 45)');
            await expect(live.locator('section').filter({ has: quoteCard })).toHaveCSS('background-color', 'rgb(64, 55, 44)');
            const closingPanel = live.getByRole('heading', { name: 'Ready to get started?' }).locator('..');
            await expect(closingPanel).toHaveCSS('background-color', 'rgb(18, 52, 74)');
            await expect(closingPanel).toHaveCSS('color', 'rgb(255, 255, 255)');
            await expect(live.locator('article h1')).toHaveCSS('color', 'rgb(37, 87, 66)');
            const signupButton = live.getByRole('button', { name: 'Get the landscaping workspace' }).first();
            await expect(signupButton).toHaveCSS('background-color', 'rgb(235, 198, 94)');
            await expect(signupButton).toHaveCSS('color', 'rgb(0, 0, 0)');
            await live.getByRole('link', { name: 'See an example' }).click();
            const target = live.locator('section').filter({ has: live.getByRole('heading', { name: 'Take a look' }) });
            await expect(target).toBeFocused();
            await expect(target.getByRole('img', { name: 'A clear blue sky' })).toBeVisible();
            await expect(target.getByRole('link', { name: 'Read the guide' })).toHaveAttribute('href', 'https://example.com/guide');
            await expect(target.getByRole('link')).toHaveCSS('font-weight', '700');
            await expect(live.getByText('Spend less time quoting')).toBeVisible();
            // The app shell locks body scrolling; the landing page must still scroll.
            await live.mouse.move(200, 200);
            await live.mouse.wheel(0, 1500);
            await expect.poll(() => live.locator('main').evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
            await live.getByText('Do I need to install anything?').click();
            await expect(live.getByText('No. It runs in your browser.')).toBeVisible();
            await expect(live.getByText('We quote twice as fast now.')).toBeVisible();
            await live.getByRole('button', { name: 'Next item' }).click();
            await expect(live.getByText('The entire crew uses it.')).toBeVisible();
            await expect(live.getByText('We quote twice as fast now.')).toBeHidden();
            // Shared links preview with the cover, served at a real URL.
            const ogImage = await live.locator('meta[property="og:image"]').getAttribute('content');
            expect(ogImage).toMatch(/\/api\/workspace-templates\/public\/[\w-]+\/cover\?v=[a-f0-9]{64}$/);
            const coverImage = await live.request.get(ogImage!);
            expect(coverImage.headers()['content-type']).toBe('image/webp');
            expect(coverImage.headers()['cache-control']).toBe('public, no-cache');
            const screenshot = target.getByRole('img', { name: 'A clear blue sky' });
            const screenshotUrl = await screenshot.getAttribute('src');
            expect(screenshotUrl).toMatch(/^\/api\/workspace-templates\/public\//);
            await expect.poll(() => screenshot.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
            await expect(live.locator('meta[property="og:title"]')).toHaveAttribute('content', 'Cedar & Stone');
            await live.locator('main').evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }));
            await captureTemplateScreens(live, 'f-visitor-page');
            await live.getByRole('button', { name: 'Get the landscaping workspace' }).first().click();
            await expect
                .poll(async () => (await (await page.request.get('/api/workspace-templates/editor')).json()).stats)
                .toMatchObject({ starts: 1 });
            const title = await live.getByRole('heading', { name: 'Cedar & Stone' }).boundingBox();
            const hero = await live.locator('article img').first().boundingBox();
            expect(title!.y + title!.height).toBeLessThanOrEqual(hero!.y + hero!.height);
            await info.attach('custom-highlight-spotlight', { body: await live.locator('article').screenshot(), contentType: 'image/png' });
        } finally {
            await live.close();
        }
        // Stats load with the editor; reopen it so the publisher screen shows this visit.
        await page.goto('/chat');
        await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
        await page
            .locator('#dashboard-sidebar, #dashboard-plugin-grid')
            .getByRole('button', { name: 'Workspaces', exact: true })
            .click();
        await page.getByRole('button', { name: /Share as template/ }).click();
        await expect(page.getByText(
            /^Live · \d+ visits · 1 click · 0 workspaces$/,
        )).toBeVisible();
        await page.getByRole('button', { name: 'Link options' }).click();
        await expect(page.getByRole('menuitem', { name: 'Change link…' })).toBeVisible();
        await expect(page.getByRole('menuitem', { name: 'Unpublish…' })).toBeVisible();
        await page.keyboard.press('Escape');
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        const updatePage = page.getByRole('button', { name: 'Update page', exact: true });
        await captureTemplateScreens(page, 'a-publisher', async () => {
            await page.getByRole('heading', { name: 'Share as template' }).evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
            // Wide dashboards place the preview beside the setup; phones stack it above.
            const preview = (await page.locator('.template-publisher .template-thumb').boundingBox())!;
            const setup = (await page.getByRole('heading', { name: 'What’s included' }).boundingBox())!;
            if (page.viewportSize()!.width >= 1024) expect(setup.x).toBeGreaterThan(preview.x + preview.width);
            else expect(setup.y).toBeGreaterThan(preview.y + preview.height);
            // The pinned action stays inside the window and clear of the content above it.
            await expect(updatePage).toBeInViewport({ ratio: 1 });
        });
        await captureTemplateScreens(page, 'a-publisher-end', async () => {
            if (page.viewportSize()!.width >= 1024) return;
            await page.getByRole('region', { name: 'Public link', exact: true })
                .evaluate((el) => el.scrollIntoView({ block: 'end', behavior: 'instant' }));
            const link = (await page.getByRole('button', { name: 'Share', exact: true }).boundingBox())!;
            const action = (await updatePage.boundingBox())!;
            expect(link.y + link.height).toBeLessThanOrEqual(action.y);
        });
        expect(savedPage.icon).toMatch(/^data:image\/webp;base64,/);
        expect(savedFeatures[0].icon).toBe('i-lucide-leaf');
        const invalidImage = await page.request.post('/api/workspace-templates/publish', {
            headers,
            data: { ...sourceEditor.previous, workspaceId: owner.workspace.id,
                page: { ...savedPage, icon: 'data:image/webp;base64,YWJj' } },
        });
        expect(invalidImage.status()).toBe(400);
        const invalidLink = await page.request.post('/api/workspace-templates/publish', {
            headers, data: { ...sourceEditor.previous, workspaceId: owner.workspace.id, page: {
                ...savedPage, intro: 'Read', introFormatting: [{ from: 0, to: 4, href: 'javascript:void(0)' }],
            } },
        });
        expect(invalidLink.status()).toBe(400);
        // Screenshots may be animated GIFs, but only real ones.
        const gallery = (image: string) => ({
            ...savedPage,
            secondary: undefined,
            sections: [{ id: 'shots', type: 'gallery', heading: '', items: [{ image, caption: '' }] }],
        });
        const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
        const fakeGif = await page.request.post('/api/workspace-templates/publish', {
            headers,
            data: { ...sourceEditor.previous, workspaceId: owner.workspace.id, page: gallery('data:image/gif;base64,YWJj') },
        });
        expect(fakeGif.status()).toBe(400);
        const realGif = await page.request.post('/api/workspace-templates/publish', {
            headers,
            data: { ...sourceEditor.previous, workspaceId: owner.workspace.id, page: gallery(gif) },
        });
        expect(realGif.status(), await realGif.text()).toBe(200);
        const examplePage = {
            ...gallery(gif), theme: 'dark', pageColor: undefined, font: 'editorial', heroAlign: 'center', heroHeight: 'tall', overlay: 45,
            sections: [{ id: 'example', type: 'chat', heading: 'Try a question', question: 'How long is a site visit?', answer: 'Allow about an hour.' }],
        };
        const example = await page.request.post('/api/workspace-templates/publish', {
            headers, data: { ...sourceEditor.previous, revision: (await realGif.json()).revision,
                workspaceId: owner.workspace.id, page: examplePage },
        });
        expect(example.status(), await example.text()).toBe(200);
        const phone = await browser.newPage({ baseURL: origin, viewport: { width: 390, height: 844 }, colorScheme: 'light' });
        try {
            await phone.goto('/s/' + sourceEditor.previous.slug);
            await expect(phone.getByText('Allow about an hour.')).toBeVisible();
            await expect(phone.getByText('How long is a site visit?')).toBeVisible();
            await expect(phone.locator('article')).toHaveCSS('color-scheme', 'dark');
            const surface = await phone.locator('article').evaluate((article) => {
                const ctx = document.createElement('canvas').getContext('2d')!;
                ctx.fillStyle = getComputedStyle(article).backgroundColor;
                ctx.fillRect(0, 0, 1, 1);
                return Array.from(ctx.getImageData(0, 0, 1, 1).data);
            });
            expect(Math.max(...surface.slice(0, 3))).toBeLessThan(96);
            expect(surface[3]).toBe(255);
            await expect(phone.locator('article h1')).toHaveCSS('text-align', 'center');
            await expect(phone.locator('article h1')).toHaveCSS('font-family', /Template Editorial/);
            await expect.poll(() => phone.evaluate(async () => {
                const faces = await document.fonts.load('600 24px "Template Editorial"');
                return faces.some(face => face.status === 'loaded');
            })).toBe(true);
            await info.attach('published-example-chat-mobile', { body: await phone.locator('article').screenshot(), contentType: 'image/png' });
        } finally { await phone.close(); }
        const connector = await page.request.post('/api/connectors', {
            headers: {
                ...headers,
                'x-or3-account': JSON.stringify([owner.provider, owner.user.id, owner.workspace.id]),
            },
            data: {
                operation: 'add',
                name: 'Microsoft Learn',
                url: 'https://learn.microsoft.com/api/mcp',
                signIn: 'none',
            },
        });
        expect(connector.ok(), await connector.text()).toBe(true);
        const service = await connector.json();
        const appearance = { base: 'blank', light: { primary: '#598251' }, dark: { primary: '#9bbe91' } };
        const publish = await page.request.post('/api/workspace-templates/publish', {
            headers,
            data: {
                workspaceId: owner.workspace.id,
                revision: (await example.json()).revision,
                slug: 'landscaping',
                setup: {
                    appearance,
                    plugins: [pluginId],
                    connectors: [service.id],
                    tools: [{ name: 'search_documents', included: false }],
                    prompts: [{ id: 'estimate', title: 'Estimate', text: 'Private setup instructions' }],
                },
                page: {
                    title: 'Cedar & Stone',
                    byline: 'Northline Landscapes',
                    headline: 'Quote the job. Plan the visit.',
                    intro: '',
                    cover,
                    icon: savedPage.icon,
                    sections: [
                        {
                            id: 'included',
                            type: 'features',
                            heading: 'What’s included',
                            items: [
                                {
                                    key: 'prompts/estimate',
                                    icon: savedFeatures[0].icon,
                                    title: 'Build an estimate',
                                    description: 'Price plants, labor and materials.',
                                },
                            ],
                        },
                    ],
                },
            },
        });
        expect(publish.ok(), await publish.text()).toBe(true);
        const { slug, revision } = await publish.json();
        // Existing publications follow operator-installed source plugin updates.
        const manifestPath = resolve(profile, 'extensions/plugins', pluginId, 'or3.manifest.json');
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { version: string; name: string };
        await writeFile(manifestPath, JSON.stringify({ ...manifest, version: '1.0.1', name: 'Updated Legacy Sample' }));
        await expect.poll(async () => {
            const editor = await (await page.request.get('/api/workspace-templates/editor')).json();
            return editor.plugins.find((plugin: { id: string }) => plugin.id === pluginId)?.label;
        }, { timeout: 25_000 }).toBe('Updated Legacy Sample');
        const guest = await browser.newContext({ baseURL: origin });
        try {
            const landing = await guest.newPage();
            await landing.setViewportSize({ width: 390, height: 844 });
            const publicPage = await guest.request.get('/api/workspace-templates/public/' + slug);
            expect(await publicPage.text()).not.toContain('Private setup instructions');
            await landing.route('**/s/' + slug, async route => {
                const response = await route.fetch();
                await route.fulfill({ response, headers: { ...response.headers(), 'referrer-policy': 'no-referrer' } });
            });
            await landing.goto('/s/' + slug);
            await expect(landing.getByRole('heading', { name: 'Cedar & Stone' })).toBeVisible();
            const iconUrl = (await publicPage.json()).icon as string;
            expect(iconUrl).toMatch(/\/media\/icon\?v=[a-f0-9]{64}$/);
            const icon = landing.locator(`article img[src="${iconUrl}"]`);
            await expect.poll(() => icon.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
            const image = await landing.request.get(iconUrl);
            const etag = image.headers().etag;
            expect(etag).toBeTruthy();
            expect(image.headers()['cache-control']).toBe('public, no-cache');
            expect((await landing.request.get(iconUrl, { headers: { 'if-none-match': etag! } })).status()).toBe(304);
            expect((await image.body()).toString('base64')).toBe(savedPage.icon.split(',')[1]);
            expect((await publicPage.json()).sections[0].items[0].icon).toBe('i-lucide-leaf');
            await expect(landing.getByRole('button', { name: 'Use this workspace' })).toBeEnabled();
            await info.attach('published-landing', {
                body: await landing.screenshot(),
                contentType: 'image/png',
            });
            await landing.getByRole('button', { name: 'Use this workspace' }).click();
            await expect(landing.getByPlaceholder('you@example.com')).toBeVisible({ timeout: 15_000 });
            await landing
                .getByPlaceholder('you@example.com')
                .fill('template-' + randomUUID() + '@example.test');
            await landing.getByRole('button', { name: 'Continue with email' }).click();
            const form = landing.getByRole('dialog');
            await form.getByLabel('Password', { exact: true }).fill('DisposableTemplate!123');
            await form.getByLabel('Confirm password', { exact: true }).fill('DisposableTemplate!123');
            const signupCreate = landing.waitForRequest(request =>
                request.url().endsWith('/api/workspace-templates/use') && request.postDataJSON()?.action === 'create',
            );
            await form.getByRole('button', { name: 'Create account', exact: true }).click();
            await expect(landing).toHaveURL(/\/chat$/, { timeout: 35_000 });
            await expect
                .poll(() =>
                    landing.evaluate(() =>
                        getComputedStyle(document.documentElement).getPropertyValue('--md-primary').trim(),
                    ),
                )
                .toBe('#598251');
            // Appearance is available before plugin setup finishes and records the signup.
            await expect.poll(async () => (await guest.request.get('/api/workspace-templates/pending')).status(),
                { timeout: 30_000 }).toBe(204);
            // A delayed repeat of the browser's original confirmation must reuse the first workspace.
            const signupReplay = await guest.request.post('/api/workspace-templates/use', {
                headers, data: (await signupCreate).postDataJSON(),
            });
            expect(signupReplay.ok(), await signupReplay.text()).toBe(true);
            const recipientWorkspaces = await (await guest.request.get('/api/workspaces')).json();
            expect(recipientWorkspaces.workspaces).toHaveLength(1);
            expect(await (await guest.request.get('/api/workspace-templates/defaults')).json()).toMatchObject(
                { appearance },
            );
            expect(await (await page.request.get('/api/workspace-templates/editor')).json()).toMatchObject({
                stats: { signups: 1 },
            });
            const first = recipientWorkspaces.workspaces[0];
            expect(first.name).toBe('Cedar & Stone');
            const snapshot = await guest.request.post('/api/sync/snapshot', {
                headers,
                data: {
                    scope: { workspaceId: first.id },
                    historyIncarnation: null,
                    historyIncarnationCapability: 'incarnation-v1',
                    unavailableRecordCapability: 'unavailable-v1',
                    workspaceItemCapability: 'v1',
                    fileKindCapability: 'v1',
                    pageSize: 100,
                },
            });
            expect(snapshot.ok(), await snapshot.text()).toBe(true);
            const { items } = await snapshot.json();
            expect(items).toContainEqual(
                expect.objectContaining({
                    payload: expect.objectContaining({ title: 'Estimate', post_type: 'prompt' }),
                }),
            );
            expect(items).toContainEqual(
                expect.objectContaining({
                    payload: expect.objectContaining({ name: 'template-tools', value: '["search_documents"]' }),
                }),
            );
            const ownEditor = await guest.request.get('/api/workspace-templates/editor');
            const recipientEditor = await ownEditor.json();
            expect(recipientEditor.plugins).toContainEqual(expect.objectContaining({ id: pluginId }));
            expect(recipientEditor.connectors).toContainEqual(
                expect.objectContaining({
                    label: 'Microsoft Learn',
                    id: expect.not.stringMatching(service.id),
                }),
            );
            await landing.setViewportSize(desktopSize);
            await landing.getByRole('button', { name: 'Dashboard', exact: true }).click();
            await landing.locator('#dashboard-sidebar, #dashboard-plugin-grid')
                .getByRole('button', { name: 'Workspaces', exact: true }).click();
            await landing.getByRole('button', { name: /Share as template/ }).click();
            await landing.getByRole('button', { name: /^Plugins & tools/ }).click();
            await landing.getByRole('textbox', { name: 'Search plugins and tools' }).fill('Find documents');
            const findDocuments = landing.getByRole('checkbox', { name: /Find documents/ });
            await expect(findDocuments).toBeVisible();
            await expect(findDocuments).not.toBeChecked();
            await landing.getByRole('button', { name: 'Done', exact: true }).click();
            await expect(landing.getByLabel('Public link slug')).toHaveValue('cedar-stone');
            await page.goto('about:blank');
            await page.context().clearCookies();
            await page.goto('/s/' + slug);
            await page.getByRole('button', { name: 'Sign in', exact: true }).click();
            const signIn = page
                .getByRole('dialog')
                .filter({ has: page.getByRole('heading', { name: 'Welcome back' }) });
            await signIn
                .getByLabel('Email', { exact: true })
                .fill(process.env.OR3_BASIC_AUTH_BOOTSTRAP_EMAIL!);
            await signIn
                .getByLabel('Password', { exact: true })
                .fill(process.env.OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD!);
            await signIn.getByRole('button', { name: 'Sign in', exact: true }).click();
            // The sign-in dialog has its own Cancel; wait for the workspace confirmation instead.
            await expect(signIn).toBeHidden();
            await expect(page.getByRole('heading', { name: 'Create a new workspace from Cedar & Stone?' })).toBeVisible();
            await page.getByRole('button', { name: 'Cancel', exact: true }).click();
            await expect(page.getByRole('button', { name: 'Use this workspace' })).toBeFocused();
            expect((await (await page.request.get('/api/auth/session')).json()).session.workspace.id).toBe(
                owner.workspace.id,
            );
            await page.getByRole('button', { name: 'Use this workspace' }).click();
            const beforeCopy = (await (await page.request.get('/api/workspaces')).json()).workspaces.length;
            await page.route('**/api/workspace-templates/use', async route => {
                await route.continue({ headers: { ...route.request().headers(), 'x-test-interrupt-template': '1' } });
            });
            await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
            await expect(page.getByText('Interrupted template setup', { exact: true })).toBeVisible();
            await page.goto('about:blank');
            await page.unroute('**/api/workspace-templates/use');
            const resumed = await page.context().newPage();
            let target: string, requestId: string;
            try {
                const applied = resumed.waitForResponse(response => response.url().endsWith('/api/workspace-templates/use')
                    && response.request().postDataJSON()?.action === 'create');
                await resumed.goto('/chat');
                const response = await applied;
                expect(response.ok(), await response.text()).toBe(true);
                ({target, requestId} = await response.json());
                await expect.poll(async () => (await (await resumed.request.get('/api/auth/session')).json()).session.workspace.id).toBe(target);
                expect((await resumed.request.get('/api/workspace-templates/pending')).status()).toBe(204);
                expect((await (await resumed.request.get('/api/workspaces')).json()).workspaces).toHaveLength(beforeCopy + 1);
            } finally { await resumed.close(); }
            await page.goto('/chat');
            await expect(page).toHaveURL(/\/chat$/, { timeout: 35_000 });
            expect(
                (await (await page.request.get('/api/auth/session')).json()).session.workspace.id,
            ).not.toBe(owner.workspace.id);
            await info.attach('template-first-open', {
                body: await page.screenshot(),
                contentType: 'image/png',
            });
            const replay = await page.request.post('/api/workspace-templates/use', {
                headers,
                data: { slug, requestId, account: owner.user.id, action: 'create' },
            });
            expect(await replay.json()).toMatchObject({ target, requestId });
            await page.goto('about:blank');
            await page.request.post('/api/workspaces/active', { headers, data: { id: owner.workspace.id } });
            // Deleting a half-made workspace must not block the template: setup starts over.
            const workspaceIds = async () => ((await (await page.request.get('/api/workspaces')).json())
                .workspaces as { id: string }[]).map(workspace => workspace.id);
            const known = await workspaceIds();
            const restart = { headers, data: { slug, requestId: randomUUID(), account: owner.user.id, action: 'create' } };
            const interrupted = await page.request.post('/api/workspace-templates/use', {
                ...restart, headers: { ...headers, 'x-test-interrupt-template': '1' },
            });
            expect(interrupted.status()).toBe(503);
            const [halfMade] = (await workspaceIds()).filter(id => !known.includes(id));
            expect(halfMade).toBeTruthy();
            const deleted = await page.request.delete('/api/workspaces/' + halfMade, { headers, data: {} });
            expect(deleted.ok(), await deleted.text()).toBe(true);
            const resumedAfterDeletion = await page.context().newPage();
            let fresh: { target: string; requestId: string };
            try {
                const applied = resumedAfterDeletion.waitForResponse(response => response.url().endsWith('/api/workspace-templates/use')
                    && response.request().postDataJSON()?.action === 'create');
                await resumedAfterDeletion.goto('/chat');
                const response = await applied;
                expect(response.ok(), await response.text()).toBe(true);
                fresh = await response.json();
                await expect.poll(async () => (await (await page.request.get('/api/auth/session')).json()).session.workspace.id)
                    .toBe(fresh.target);
            } finally { await resumedAfterDeletion.close(); }
            expect(fresh).toMatchObject({ requestId: restart.data.requestId });
            expect(fresh.target).not.toBe(halfMade);
            expect((await page.request.get('/api/workspace-templates/pending')).status()).toBe(204);
            const repeatedRecovery = await page.request.post('/api/workspace-templates/use', restart);
            expect(repeatedRecovery.ok(), await repeatedRecovery.text()).toBe(true);
            expect(await repeatedRecovery.json()).toMatchObject(fresh);
            expect((await workspaceIds()).filter(id => !known.includes(id))).toEqual([fresh.target]);
            expect((await page.request.delete('/api/workspaces/' + fresh.target, { headers, data: {} })).ok()).toBe(true);
            const managementHeaders = { ...headers, 'x-or3-admin-intent': 'admin' };
            const moderation = '/api/admin/workspaces/' + owner.workspace.id + '/template-sharing';
            expect(
                (
                    await guest.request.post(moderation, {
                        headers: managementHeaders,
                        data: { enabled: false },
                    })
                ).ok(),
            ).toBe(false);
            expect(
                (
                    await page.request.post('/api/admin/auth/login', {
                        headers: managementHeaders,
                        data: {
                            username: process.env.OR3_ADMIN_USERNAME,
                            password: process.env.OR3_ADMIN_PASSWORD,
                        },
                    })
                ).ok(),
            ).toBe(true);
            expect(
                (
                    await page.request.post(moderation, {
                        headers: managementHeaders,
                        data: { enabled: false },
                    })
                ).ok(),
            ).toBe(true);
            expect((await guest.request.get('/api/workspace-templates/public/' + slug)).status()).toBe(404);
            expect(
                (
                    await page.request.post(moderation, {
                        headers: managementHeaders,
                        data: { enabled: true },
                    })
                ).ok(),
            ).toBe(true);
            const removed = await page.request.post('/api/workspace-templates/unpublish', {
                headers: managementHeaders,
                data: { workspaceId: owner.workspace.id, revision },
            });
            expect(removed.ok()).toBe(true);
            expect((await guest.request.get('/api/workspace-templates/public/' + slug)).status()).toBe(404);
            expect((await guest.request.get(iconUrl, { headers: { 'if-none-match': etag! } })).status()).toBe(404);
            const original = await (await page.request.get('/api/workspace-templates/editor')).json();
            expect(original.official).toBe(true);
            expect(original.previous).toMatchObject({ slug, live: false, setup: { appearance } });
            expect((await guest.request.get('/api/workspace-templates/public/' + slug + '/cover')).status()).toBe(404);
            const official = await page.request.post('/api/workspace-templates/publish', {
                headers: managementHeaders,
                data: {
                    workspaceId: owner.workspace.id,
                    revision: original.previous.revision,
                    slug: 'landscaping',
                    setup: { appearance, plugins: [], tools: [], connectors: [], prompts: [] },
                    page: {
                        title: 'Landscaping',
                        headline: 'Plan a site visit',
                        cover: null,
                        byline: '',
                        intro: '',
                        sections: [],
                    },
                },
            });
            expect(await official.json()).toMatchObject({ slug: 'landscaping', revision: expect.any(String) });
            const source = '/api/admin/workspaces/' + encodeURIComponent(owner.workspace.id);
            expect((await guest.request.get('/api/workspace-templates/public/landscaping')).ok()).toBe(true);
            expect((await page.request.post(source + '/soft-delete', { headers: managementHeaders })).ok()).toBe(true);
            expect((await guest.request.get('/api/workspace-templates/public/landscaping')).status()).toBe(404);
            expect((await page.request.post(source + '/restore', { headers: managementHeaders })).ok()).toBe(true);
            expect((await guest.request.get('/api/workspace-templates/public/landscaping')).ok()).toBe(true);
            await info.attach('workspace-template-verification', {
                contentType: 'application/json',
                body: JSON.stringify({
                    communitySlug: slug,
                    changedLink: sourceEditor.previous.slug,
                    retiredLink: published.slug,
                    officialSlug: 'landscaping',
                    signupWorkspaceCount: recipientWorkspaces.workspaces.length,
                    repeatedConfirmationTarget: target,
                    signups: 1,
                    promptCopied: true,
                    connectorCopied: true,
                }),
            });
        } finally {
            await guest.close();
        }
    });

    test('workspace cloud profile explains rejected webhook destinations safely', async ({ page }, info) => {
        const origin = new URL(info.project.use.baseURL!).origin;
        const registered = await page.request.post('/api/basic-auth/register', {
            headers: { origin, 'x-or3-cloud-intent': 'mutation' },
            data: { email: `webhook-${randomUUID()}@example.test`, password: 'DisposableWebhook!123', confirmPassword: 'DisposableWebhook!123' },
        });
        expect(registered.ok()).toBe(true);
        await page.goto('/chat');
        await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
        await page.locator('#dashboard-sidebar, #dashboard-plugin-grid').getByRole('button', { name: 'Webhooks', exact: true }).click();
        await page.getByRole('dialog').getByRole('button', { name: 'Create webhook' }).click();
        const form = page.getByRole('dialog', { name: 'Create Webhook' });
        await form.getByRole('textbox', { name: 'Target URL' }).fill(`${origin}/disposable`);
        await form.getByRole('checkbox', { name: /document.created/ }).check();
        await form.getByRole('button', { name: 'Create Webhook' }).click();
        await expect(form.getByText('Webhook URLs cannot use private or local addresses.')).toBeVisible();
        await expect(form.getByText('Unable to save webhook', { exact: true })).toHaveCount(1);
        await page.route('**/api/webhooks', route => route.fulfill({
            status: 500, contentType: 'application/json',
            body: JSON.stringify({ statusCode: 500, statusMessage: 'PRIVATE SERVER DETAIL' }),
        }));
        await form.getByRole('button', { name: 'Create Webhook' }).click();
        await expect(form.getByText('Unable to save webhook', { exact: true })).toHaveCount(1);
        await expect(form.getByText('PRIVATE SERVER DETAIL')).toHaveCount(0);
    });

    test('workspace cloud profile prevents viewers from creating local documents', async ({ page, browser }, info) => {
        const origin = new URL(info.project.use.baseURL!).origin;
        const headers = { origin, 'x-or3-cloud-intent': 'mutation' };
        const login = await page.request.post('/api/basic-auth/sign-in', { headers, data: {
            email: process.env.OR3_BASIC_AUTH_BOOTSTRAP_EMAIL, password: process.env.OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD,
        } });
        expect(login.ok()).toBe(true);
        const created = await page.request.post('/api/workspaces', { headers, data: { name: 'Viewer creation check' } });
        expect(created.ok(), await created.text()).toBe(true);
        const workspaceId = (await created.json()).id;
        const member = await browser.newContext({ baseURL: origin });
        try {
            const email = `viewer-creation-${randomUUID()}@example.test`;
            const registered = await member.request.post('/api/basic-auth/register', { headers, data: {
                email, password: 'DisposableViewer!123', confirmPassword: 'DisposableViewer!123',
            } });
            expect(registered.ok(), await registered.text()).toBe(true);
            const memberSession = await (await member.request.get('/api/auth/session')).json();
            expect(memberSession.session.authenticated).toBe(true);
            const adminHeaders = { origin, 'x-or3-admin-intent': 'admin' };
            const adminLogin = await page.request.post('/api/admin/auth/login', { headers: adminHeaders, data: {
                username: process.env.OR3_ADMIN_USERNAME, password: process.env.OR3_ADMIN_PASSWORD,
            } });
            expect(adminLogin.ok()).toBe(true);
            // The dashboard workspace-admin path must call upsertExistingMember,
            // not the instance-admin provisioning path.
            const owner = (await (await page.request.get('/api/auth/session')).json()).session;
            const grant = await page.request.post('/api/admin/admin-users/grant', {
                headers: adminHeaders, data: { userId: owner.user.id },
            });
            expect(grant.ok(), await grant.text()).toBe(true);
            expect((await page.request.post('/api/admin/auth/logout', { headers: adminHeaders })).ok()).toBe(true);
            const ownerSwitch = await page.request.post('/api/workspaces/active', { headers, data: { id: workspaceId } });
            expect(ownerSwitch.ok(), await ownerSwitch.text()).toBe(true);
            expect(await (await page.request.get('/api/admin/auth/session')).json()).toMatchObject({
                authenticated: true, kind: 'workspace_admin', workspace: { id: workspaceId },
            });
            const admitted = await page.request.post('/api/admin/workspace/members/upsert', { headers: adminHeaders, data: {
                workspaceId, provider: 'basic-auth', emailOrProviderId: memberSession.session.providerUserId, role: 'viewer',
            } });
            expect(admitted.ok(), await admitted.text()).toBe(true);
            const switched = await member.request.post('/api/workspaces/active', { headers, data: { id: workspaceId } });
            expect(switched.ok(), await switched.text()).toBe(true);
            const viewer = await member.newPage();
            await viewer.goto('/chat');
            await expect(viewer.getByText('This workspace is view-only.', { exact: true })).toBeVisible();
            await expect(viewer.getByRole('button', { name: 'Create a document', exact: true })).toHaveCount(0);
            await viewer.getByRole('button', { name: 'New', exact: true }).click();
            await expect(viewer.getByText('New document', { exact: true })).toHaveCount(0);
            await expect(viewer.getByText('New project', { exact: true })).toHaveCount(0);
            await viewer.keyboard.press('Escape');
            await viewer.getByRole('button', { name: 'Documents', exact: true }).click();
            await expect(viewer.getByRole('button', { name: 'New document', exact: true })).toHaveCount(0);
            await expect(viewer.getByRole('button', { name: 'Create a document', exact: true })).toHaveCount(0);
            await viewer.getByRole('button', { name: 'Open command palette' }).click();
            await viewer.locator('[data-test="command-palette-input"]').fill('New document');
            await expect(viewer.getByRole('option', { name: 'New chat Start a new chat thread' })).toBeVisible();
            await expect(viewer.getByRole('option', { name: 'New document Create a new document' })).toHaveCount(0);
            await expect(viewer.getByRole('option', { name: 'New project Create a new project' })).toHaveCount(0);
            await expect(viewer).toHaveURL(/\/chat$/);
        } finally { await member.close(); }
    });

    for (const flow of ['sign-in', 'registration'] as const) {
        test(`workspace cloud profile reports and retries ${flow} session failures`, async ({ page }, info) => {
            test.setTimeout(90_000);
            await page.setViewportSize({ width: 1600, height: 1000 });
            await page.goto('/');
            const welcome = page.getByRole('button', { name: 'Dismiss welcome', exact: true });
            if (await welcome.isVisible()) await welcome.click();
            await page.getByRole('button', { name: 'Login', exact: true }).click();
            if (flow === 'registration') {
                await page.getByRole('button', { name: 'Create account', exact: true }).click();
            }
            const dialog = page.getByRole('dialog').filter({
                has: page.getByRole('heading', {
                    name: flow === 'registration' ? 'Create your account' : 'Welcome back', exact: true,
                }),
            });
            const email = flow === 'registration'
                ? `session-recovery-${randomUUID()}@example.test`
                : process.env.OR3_BASIC_AUTH_BOOTSTRAP_EMAIL!;
            const password = flow === 'registration'
                ? 'DisposableSessionRecovery!123'
                : process.env.OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD!;
            await dialog.getByLabel('Email', { exact: true }).fill(email);
            await dialog.getByLabel('Password', { exact: true }).fill(password);
            if (flow === 'registration') {
                await dialog.getByLabel('Confirm password', { exact: true }).fill(password);
            }
            // Credentials succeed, but canonical workspace hydration is unavailable.
            // Exercise the real provider UI and host event without replacing either.
            await page.route('**/api/auth/session', route => route.fulfill({
                status: 503,
                contentType: 'application/json',
                body: JSON.stringify({ statusCode: 503, statusMessage: 'Auth backend unavailable' }),
            }));
            const credentialsAccepted = page.waitForResponse(response =>
                response.url().endsWith(`/api/basic-auth/${flow === 'registration' ? 'register' : 'sign-in'}`)
                && response.request().method() === 'POST');
            await dialog.getByRole('button', {
                name: flow === 'registration' ? 'Create account' : 'Sign in', exact: true,
            }).click();
            expect((await credentialsAccepted).ok()).toBe(true);
            const failure = page.getByText('Unable to load your account', { exact: true });
            await expect(failure).toBeVisible({ timeout: 10_000 });
            const unavailableRetry = page.waitForResponse(response => response.url().endsWith('/api/auth/session'));
            await page.getByRole('button', { name: 'Retry', exact: true }).click();
            expect((await unavailableRetry).status()).toBe(503);
            await expect(failure).toBeVisible();
            await info.attach('session-unavailable', { body: await page.screenshot(), contentType: 'image/png' });

            await page.unroute('**/api/auth/session');
            await page.getByRole('button', { name: 'Retry', exact: true }).click();
            await expect(page.getByRole('button', { name: 'Account menu', exact: true })).toBeVisible({ timeout: 30_000 });
            await expect(failure).toBeHidden();
            const recovered = await page.request.get('/api/auth/session');
            expect(recovered.ok()).toBe(true);
            const payload = await recovered.json();
            expect(payload.appAccessAllowed).toBe(true);
            expect(payload.session.authenticated).toBe(true);
            expect(payload.session.user.email).toBe(email);
            expect(payload.session.workspace.id).toBeTruthy();
            await info.attach('session-recovered', { body: await page.screenshot(), contentType: 'image/png' });
            await info.attach('session-recovery-receipt', {
                body: JSON.stringify({ flow, credentialsAccepted: true, outageStatus: 503,
                    appAccessAllowed: payload.appAccessAllowed, workspaceId: payload.session.workspace.id }),
                contentType: 'application/json',
            });
        });
    }

    test('workspace cloud profile distinguishes queued local files from synced originals', async ({ page }, info) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: 1600, height: 1000 });
        const origin = new URL(info.project.use.baseURL!).origin;
        const login = await page.request.post('/api/basic-auth/sign-in', {
            headers: { origin, 'x-or3-cloud-intent': 'mutation' },
            data: { email: process.env.OR3_BASIC_AUTH_BOOTSTRAP_EMAIL, password: process.env.OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD },
        });
        expect(login.ok(), await login.text()).toBe(true);
        const created = await page.request.post('/api/workspaces', {
            headers: { origin, 'x-or3-cloud-intent': 'mutation' },
            data: { name: `Queued files ${randomUUID()}` },
        });
        expect(created.ok(), await created.text()).toBe(true);
        const workspaceId = (await created.json()).id;
        const active = await page.request.post('/api/workspaces/active', {
            headers: { origin, 'x-or3-cloud-intent': 'mutation' }, data: { id: workspaceId },
        });
        expect(active.ok(), await active.text()).toBe(true);
        await page.goto('/');
        await page.getByRole('button', { name: 'Files', exact: true }).click();
        await expect(page.getByRole('region', { name: 'Workspace Files', exact: true })).toBeVisible();
        // Warm production intake and preview chunks before cutting the network.
        // Development assets are lazy-loaded, independently of storage/sync I/O.
        const warmName = 'warm-' + randomUUID() + '.txt';
        await uploadWorkspaceFiles(page.getByRole('region', { name: 'Workspace Files', exact: true }), { name: warmName, mimeType: 'text/plain', buffer: Buffer.from('Warm original') });
        await page.getByRole('button', { name: 'Open ' + warmName, exact: true }).click();
        const warmPreview = page.getByRole('complementary', { name: 'File preview', exact: true });
        await expect(warmPreview).toContainText('Synced', { timeout: 60_000 });
        await warmPreview.getByRole('button', { name: 'Close', exact: true }).click();
        // Finish closing the warm-up and wait for file intake to accept another file.
        await expect(warmPreview).toBeHidden();
        await expect(page.getByRole('button', { name: 'Upload to Files', exact: true })).toBeEnabled();
        const name = 'queued-' + randomUUID() + '.txt';
        const bytes = Buffer.from('Queued original ' + randomUUID());
        await page.context().setOffline(true);
        try {
            await uploadWorkspaceFiles(page.getByRole('region', { name: 'Workspace Files', exact: true }), { name, mimeType: 'text/plain', buffer: bytes });
            await page.getByRole('button', { name: 'Open ' + name, exact: true }).click();
            const preview = page.getByRole('complementary', { name: 'File preview', exact: true });
            await expect(preview).toContainText('Saved locally · Waiting to sync');
            await info.attach('queued-original', { body: await page.screenshot(), contentType: 'image/png' });
        } finally { await page.context().setOffline(false); }
        // Reconnect may close the transient preview when the workspace refreshes.
        // Wait for the browser's original to be readable from remote storage,
        // not for the old inspector to stay mounted or for a local text preview.
        const hash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
        await expect(async () => {
            const response = await page.request.post('/api/storage/presign-download', {
                headers: { origin, 'x-or3-cloud-intent': 'mutation' },
                data: { workspace_id: workspaceId, hash, file_kind_capability: 'v1' },
            });
            expect(response.status(), 'remote original is registered after reconnect').toBe(200);
            const { url } = await response.json();
            const original = await page.request.get(url);
            expect(original.ok(), 'storage provider serves the original').toBe(true);
            expect(await original.body()).toEqual(bytes);
        }).toPass({ timeout: 60_000, intervals: [500, 1_000, 2_000, 5_000] });

        const syncedPreview = page.getByRole('complementary', { name: 'File preview', exact: true });
        if (!await syncedPreview.isVisible()) {
            await page.getByRole('button', { name: 'Open ' + name, exact: true }).click();
        }
        await expect(syncedPreview).toContainText('Synced');
        await info.attach('synced-original', { body: await page.screenshot(), contentType: 'image/png' });
    });

    test('workspace cloud profile preserves catalog text and original bytes through authenticated sync', async ({ page, browser }, info) => {
        test.setTimeout(180_000);
        const directory = process.env.OR3_WORKSPACE_CLOUD_E2E_DIR ?? '';
        expect(isAbsolute(directory) && directory.includes('/or3-workspace-cloud-e2e-')).toBe(true);
        const origin = new URL(info.project.use.baseURL!).origin;
        const headers = { origin, 'x-or3-cloud-intent': 'mutation' };
        const signIn = async (request: typeof page.request) => {
            const response = await request.post('/api/basic-auth/sign-in', { headers,
                data: { email: process.env.OR3_BASIC_AUTH_BOOTSTRAP_EMAIL, password: process.env.OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD } });
            expect(response.ok(), await response.text()).toBe(true);
            const session = await request.get('/api/auth/session');
            const payload = await session.json();
            expect(payload.appAccessAllowed).toBe(true);
            expect(payload.session.role).toBe('owner');
            return payload.session as { workspace: { id: string }; user: { id: string } };
        };
        const session = await signIn(page.request);
        const workspaceId = session.workspace.id;
        const historyCapabilities = { historyIncarnationCapability: 'incarnation-v1', unavailableRecordCapability: 'unavailable-v1' };
        const discoverHistory = async (request: typeof page.request, target: string) => {
            const response = await request.post('/api/sync/snapshot', { headers, data: {
                ...historyCapabilities, historyIncarnation: null, scope: { workspaceId: target },
                pageSize: 1, fileKindCapability: 'v1', workspaceItemCapability: 'v1',
            } });
            expect(response.ok(), await response.text()).toBe(true);
            const { historyIncarnation } = await response.json();
            expect(historyIncarnation).toMatch(/^[\x00-\x7f]{1,128}$/);
            return { ...historyCapabilities, historyIncarnation };
        };
        const syncHistory = await discoverHistory(page.request, workspaceId);
        const bytes = Buffer.from('Saffron authenticated cloud catalog evidence.');
        const hash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
        const presignResponse = await page.request.post('/api/storage/presign-upload', { headers,
            data: { workspace_id: workspaceId, hash, mime_type: 'text/plain', size_bytes: bytes.length, file_kind_capability: 'v1' } });
        expect(presignResponse.ok(), await presignResponse.text()).toBe(true);
        const presign = await presignResponse.json();
        const uploaded = await page.request.fetch(presign.url, { method: presign.method || 'POST', data: bytes, headers: presign.headers ?? { 'content-type': 'text/plain' } });
        const uploadBody = await uploaded.text();
        expect(uploaded.ok(), uploadBody).toBe(true);
        const uploadReceipt = uploadBody ? JSON.parse(uploadBody) : {};
        const storageId = presign.storageId ?? uploadReceipt.storageId;
        expect(typeof storageId).toBe('string');
        const storageProvider = process.env.NUXT_PUBLIC_STORAGE_PROVIDER;
        expect(['fs', 'convex', 's3']).toContain(storageProvider);
        const committed = await page.request.post('/api/storage/commit', { headers, data: {
            workspace_id: workspaceId, hash, storage_id: storageId, intent_id: presign.intentId,
            storage_provider_id: storageProvider, mime_type: 'text/plain', size_bytes: bytes.length,
            name: 'cloud-proof.txt', kind: 'file', file_kind_capability: 'v1',
        } });
        expect(committed.ok(), await committed.text()).toBe(true);
        if (storageProvider === 'convex') {
            // Convex storage emits a server-authored file change at commit,
            // before the browser's metadata push. It must be a complete record.
            const committedPull = await page.request.post('/api/sync/pull', { headers,
                data: { ...syncHistory, scope: { workspaceId }, cursor: 0, limit: 100, fileKindCapability: 'v1', workspaceItemCapability: 'v1' } });
            expect(committedPull.ok(), await committedPull.text()).toBe(true);
            const committedChanges = (await committedPull.json()).changes as Array<{ tableName: string; pk: string; payload?: Record<string, unknown> }>;
            const uploadedFile = committedChanges.find(change => change.tableName === 'file_meta' && change.pk === hash);
            expect(uploadedFile?.payload).toEqual(expect.objectContaining({ hash, created_at: expect.any(Number), updated_at: expect.any(Number), deleted: false }));
        }
        const postId = 'workspace-cloud-proof';
        const metadata = { version: 1, trashed_at: null, text: { coverage: 'full', indexed_bytes: bytes.length } };
        const catalog = { id: postId, title: 'Authenticated cloud proof', post_type: 'or3:file', content: bytes.toString(),
            file_hashes: JSON.stringify([hash]), meta: JSON.stringify({ plugin_key: 'retain', 'or3.workspace-item': metadata }),
            created_at: 1, updated_at: 1, clock: 1, deleted: false };
        const op = (tableName: string, pk: string, payload: unknown, clock = 1) => ({ id: randomUUID(), tableName, pk, payload,
            operation: 'put', stamp: { deviceId: 'cloud-proof-device', opId: randomUUID(), hlc: `${Date.now()}:0:cloud-proof`, clock },
            createdAt: Date.now(), attempts: 0, status: 'pending' });
        const projectId = 'persistent-cloud-project';
        const projectRecord = (id: string, type: string, content: unknown, refs: string[] = []) => ({id,title:projectId,post_type:type,
            content:JSON.stringify(content),meta:JSON.stringify([{key:'or3.workspace-item',value:{version:1,projectRecord:true}}]),file_hashes:JSON.stringify(refs),clock:1,created_at:1,updated_at:1,deleted:false});
        const projectRecords = [
            projectRecord(`project-settings-${projectId}`,PROJECT_POST_TYPES.settings,{...defaultProjectSettings(),instructions:'Saffron cloud instructions',brief:'Saffron brief',tools:{github:{mode:'ask',resources:['owner/repo']}}}),
            projectRecord('persistent-cloud-memory',PROJECT_POST_TYPES.memory,{version:1,text:'Saffron explicit decision',kind:'decision'}),
            projectRecord('persistent-cloud-source',PROJECT_POST_TYPES.source,{version:1,item_id:postId,kind:'file',title:'Cloud knowledge',mode:'always',current_revision_id:'r2',
                revisions:[{id:'r1',original_hash:hash,text_hash:hash,status:'ready',coverage:'full',created_at:1,locations:[]},{id:'r2',original_hash:hash,text_hash:hash,status:'ready',coverage:'full',created_at:2,locations:[]}]},[hash]),
        ];
        const push = await page.request.post('/api/sync/push', { headers, data: { ...syncHistory, scope: { workspaceId }, fileKindCapability: 'v1', workspaceItemCapability: 'v1', ops: [
            op('file_meta', hash, { hash, name: 'cloud-proof.txt', mime_type: 'text/plain', kind: 'file', size_bytes: bytes.length,
                ref_count: 1, storage_id: storageId, storage_provider_id: storageProvider, deleted: false, created_at: 1, updated_at: 1, clock: 1 }),
            op('posts', postId, catalog),
            op('projects',projectId,{id:projectId,name:'Persistent cloud project',data:[{kind:'file',id:postId}],clock:1,created_at:1,updated_at:1,deleted:false}),
            ...projectRecords.map(row => op('posts',row.id,row)),
        ] } });
        expect(push.ok(), await push.text()).toBe(true);
        expect((await push.json()).results.every((result: { success: boolean }) => result.success)).toBe(true);
        // The device loses the first response, then retries the exact operation.
        // A canonical replay must not allocate a second version or duplicate row.
        const retryOp = op('posts', 'cloud-replay-proof', { ...catalog, id: 'cloud-replay-proof', title: 'Replay proof' });
        const retryBody = { ...syncHistory, scope: { workspaceId }, fileKindCapability: 'v1', workspaceItemCapability: 'v1', ops: [retryOp] };
        const firstDelivery = await page.request.post('/api/sync/push', { headers, data: retryBody });
        expect(firstDelivery.ok()).toBe(true);
        const firstReceipt = await firstDelivery.json();
        expect(firstReceipt.historyIncarnation).toBe(syncHistory.historyIncarnation);
        const replay = await page.request.post('/api/sync/push', { headers, data: retryBody });
        expect(replay.ok()).toBe(true);
        const replayReceipt = await replay.json();
        expect(replayReceipt.historyIncarnation).toBe(syncHistory.historyIncarnation);
        expect(replayReceipt.serverVersion).toBe(firstReceipt.serverVersion);
        expect(replayReceipt.results).toEqual([expect.objectContaining({
            opId: retryOp.stamp.opId, success: true,
            serverVersion: firstReceipt.results[0].serverVersion,
        })]);
        const oldReader = await page.request.post('/api/sync/pull', { headers,
            data: { scope: { workspaceId }, cursor: 0, limit: 100, fileKindCapability: 'v1' } });
        expect(oldReader.status()).toBe(426);
        expect((await oldReader.json()).data).toMatchObject({ code: 'OR3_SYNC_UPDATE_REQUIRED', requiredCapability: 'incarnation-v1' });
        const oldWriter = await page.request.post('/api/sync/push', { headers, data: { scope: { workspaceId },
            ops: [op('posts', postId, { ...catalog, post_type: 'doc', meta: '' }, 2)] } });
        expect(oldWriter.status()).toBe(426);
        expect((await oldWriter.json()).data).toMatchObject({ code: 'OR3_SYNC_UPDATE_REQUIRED', requiredCapability: 'incarnation-v1' });
        const workspaceUnawareReader = await page.request.post('/api/sync/pull', { headers,
            data: { ...syncHistory, scope: { workspaceId }, cursor: 0, limit: 100, fileKindCapability: 'v1' } });
        expect(workspaceUnawareReader.status()).toBe(426);
        expect((await workspaceUnawareReader.json()).data.code).toBe('OR3_WORKSPACE_ITEM_UPDATE_REQUIRED');
        const workspaceUnawareWriter = await page.request.post('/api/sync/push', { headers,
            data: { ...syncHistory, scope: { workspaceId }, ops: [op('posts', postId, { ...catalog, clock: 2 }, 2)] } });
        expect(workspaceUnawareWriter.status()).toBe(426);
        expect((await workspaceUnawareWriter.json()).data.code).toBe('OR3_WORKSPACE_ITEM_UPDATE_REQUIRED');
        const second = await browser.newContext({ baseURL: origin });
        try {
            await signIn(second.request);
            const snapshot = await second.request.post('/api/sync/snapshot', { headers,
                data: { ...syncHistory, scope: { workspaceId }, pageSize: 100, fileKindCapability: 'v1', workspaceItemCapability: 'v1' } });
            expect(snapshot.ok(), await snapshot.text()).toBe(true);
            const snapshotReceipt = await snapshot.json();
            expect(snapshotReceipt.historyIncarnation).toBe(syncHistory.historyIncarnation);
            const snapshotItems = snapshotReceipt.items;
            expect(snapshotItems).toContainEqual(expect.objectContaining({ kind: 'row', pk: postId, payload: expect.objectContaining(catalog) }));
            expect(snapshotItems.filter((item: { pk: string }) => item.pk === 'cloud-replay-proof')).toHaveLength(1);
            for (const record of projectRecords) expect(snapshotItems).toContainEqual(expect.objectContaining({pk:record.id,payload:expect.objectContaining(record)}));
            await info.attach('project-provider-roundtrip',{contentType:'application/json',body:JSON.stringify({projectId,hash,projectRecords:projectRecords.map(row=>({id:row.id,content:row.content,file_hashes:row.file_hashes})),assertions:['second authenticated device preserved settings, brief, tool allowlist, decisions and all source revisions']})});
            const download = await second.request.post('/api/storage/presign-download', { headers,
                data: { workspace_id: workspaceId, hash, storage_id: storageId, file_kind_capability: 'v1' } });
            expect(download.ok(), await download.text()).toBe(true);
            const original = await second.request.get((await download.json()).url);
            expect(original.ok()).toBe(true);
            expect(await original.body()).toEqual(bytes);
            const newDevice = await second.newPage();
            const moduleFailures: string[] = [];
            newDevice.on('requestfailed', request => moduleFailures.push(`${request.url()} ${request.failure()?.errorText}`));
            // Exercise the actual sync plugin and palette, not a test importer.
            await newDevice.goto('/');
            await expect(newDevice.getByRole('button', { name: 'Open command palette' }).first()).toBeVisible({ timeout: 45_000 });
            await info.attach('cloud-browser-module-loads', { body: JSON.stringify(moduleFailures), contentType: 'application/json' });
            const openPalette = async () => {
                await expect(async () => {
                    // Onboarding is optional after workspace state hydrates.
                    const welcome = newDevice.getByRole('button', { name: 'Dismiss welcome', exact: true });
                    if (await welcome.isVisible()) await welcome.click();
                    await newDevice.getByRole('button', { name: 'Open command palette' }).first().click();
                    await expect(newDevice.locator('[data-test="command-palette-input"]')).toBeVisible({ timeout: 1_000 });
                }).toPass({ timeout: 30_000 });
            };
            await openPalette();
            await newDevice.locator('[data-test="command-palette-input"]').fill('Saffron');
            await expect(newDevice.getByText('Authenticated cloud proof', { exact: true })).toBeVisible({ timeout: 30_000 });
            await newDevice.keyboard.press('Escape');
            await newDevice.reload();
            await openPalette();
            await newDevice.locator('[data-test="command-palette-input"]').fill('Saffron');
            await expect(newDevice.getByText('Authenticated cloud proof', { exact: true })).toBeVisible({ timeout: 30_000 });
            await info.attach('new-device-cloud-search', { body: await newDevice.screenshot(), contentType: 'image/png' });
            await info.attach('cloud-original-bytes', { body: bytes, contentType: 'text/plain' });
            await info.attach('cloud-canonical-snapshot', { body: JSON.stringify(await snapshot.json()), contentType: 'application/json' });
            const created = await second.request.post('/api/workspaces', { headers, data: { name: 'Isolated switch target' } });
            expect(created.ok(), await created.text()).toBe(true);
            const targetId = (await created.json()).id;
            const switched = await second.request.post('/api/workspaces/active', { headers, data: { id: targetId } });
            expect(switched.ok()).toBe(true);
            const staleScope = await second.request.post('/api/sync/snapshot', { headers,
                data: { ...syncHistory, scope: { workspaceId }, pageSize: 100, fileKindCapability: 'v1', workspaceItemCapability: 'v1' } });
            expect(staleScope.status()).toBe(403);
            const targetHistory = await discoverHistory(second.request, targetId);
            const targetSnapshot = await second.request.post('/api/sync/snapshot', { headers,
                data: { ...targetHistory, scope: { workspaceId: targetId }, pageSize: 100, fileKindCapability: 'v1', workspaceItemCapability: 'v1' } });
            expect(targetSnapshot.ok()).toBe(true);
            expect(await targetSnapshot.text()).not.toContain('Saffron');
            expect((await second.request.post('/api/workspaces/active', { headers, data: { id: workspaceId } })).ok()).toBe(true);

            const member = await browser.newContext({ baseURL: origin });
            try {
                const registered = await member.request.post('/api/basic-auth/register', { headers, data: {
                    email: 'member@example.test', password: 'DisposableMember!123', confirmPassword: 'DisposableMember!123',
                } });
                expect(registered.ok(), await registered.text()).toBe(true);
                const memberResponse = await member.request.get('/api/auth/session');
                expect(memberResponse.status()).toBe(200);
                const memberSession = await memberResponse.json();
                const adminHeaders = { origin, 'x-or3-admin-intent': 'admin' };
                const adminLogin = await page.request.post('/api/admin/auth/login', { headers: adminHeaders, data: {
                    username: 'workspace-e2e-admin', password: 'DisposableAdminE2e!123',
                } });
                expect(adminLogin.ok(), await adminLogin.text()).toBe(true);
                const admitted = await page.request.post('/api/admin/workspace/members/upsert', { headers: adminHeaders, data: {
                    workspaceId, provider: 'basic-auth', emailOrProviderId: memberSession.session.providerUserId, role: 'viewer',
                } });
                expect(admitted.ok(), await admitted.text()).toBe(true);
                const viewerPage = await member.newPage();
                await viewerPage.setViewportSize({ width: 1440, height: 1000 });
                await viewerPage.goto('/chat');
                const viewerFilesButton = viewerPage.getByRole('complementary', { name: 'Navigation' })
                    .getByRole('button', { name: 'Files', exact: true });
                await expect(viewerFilesButton).toBeVisible({ timeout: 45_000 });
                expect((await member.request.post('/api/workspaces/active', { headers, data: { id: workspaceId } })).ok()).toBe(true);
                await viewerPage.reload();
                await expect(viewerFilesButton).toBeVisible({ timeout: 45_000 });
                await viewerFilesButton.click();
                const viewerFiles = viewerPage.getByRole('region', { name: 'Workspace Files' });
                const rowAction = viewerFiles.getByRole('button', { name: 'More actions for Authenticated cloud proof', exact: true });
                await expect(rowAction).toBeVisible({ timeout: 45_000 });
                await expect(viewerFiles.getByLabel('Upload files', { exact: true })).toBeDisabled();
                await expect(viewerFiles.getByRole('complementary', { name: 'File preview' })).toHaveCount(0);
                await rowAction.click();
                const downloadPromise = viewerPage.waitForEvent('download');
                await viewerPage.getByRole('menuitem', { name: 'Download original', exact: true }).click();
                const saved = await downloadPromise;
                expect(await readFile((await saved.path())!)).toEqual(bytes);
                await expect(viewerFiles.getByRole('complementary', { name: 'File preview' })).toHaveCount(0);
                const view = await member.request.post('/api/sync/snapshot', { headers,
                    data: { ...syncHistory, scope: { workspaceId }, pageSize: 100, fileKindCapability: 'v1', workspaceItemCapability: 'v1' } });
                expect(view.ok(), await view.text()).toBe(true);
                expect(await view.text()).toContain('Saffron');
                const denied = await member.request.post('/api/sync/push', { headers, data: retryBody });
                expect(denied.status()).toBe(403);
                const revoked = await page.request.post('/api/admin/workspace/members/remove', { headers: adminHeaders,
                    data: { workspaceId, userId: memberSession.session.user.id } });
                expect(revoked.ok(), await revoked.text()).toBe(true);
                const revokedRead = await member.request.post('/api/sync/snapshot', { headers,
                    data: { ...syncHistory, scope: { workspaceId }, pageSize: 100, fileKindCapability: 'v1', workspaceItemCapability: 'v1' } });
                expect(revokedRead.status()).toBe(403);
                const revokedDownload = await member.request.post('/api/storage/presign-download', { headers,
                    data: { workspace_id: workspaceId, hash, storage_id: storageId, file_kind_capability: 'v1' } });
                expect(revokedDownload.status()).toBe(403);
            } finally { await member.close(); }
        } finally { await second.close(); }
    });
}

test('Invite email lifecycle', async ({ page }) => {
    test.skip(!isolatedAdminHarnessReady || process.env.OR3_E2E_INVITE_EMAIL !== '1');
    test.setTimeout(120000);
    const origin = new URL((await page.request.get('/api/admin/auth/session')).url()).origin;
    const headers = { origin, 'x-or3-admin-intent': 'admin' };
    const url = '/api/admin/plugins/invite-email';
    expect((await page.request.get(url)).ok()).toBe(false);
    expect((await page.request.post('/api/admin/auth/login', { headers, data: adminCredentials })).ok()).toBe(true);
    for (const bad of [{ origin }, { ...headers, origin: 'https://untrusted.example' }]) {
        expect((await page.request.post(url, { headers: bad, data: { action: 'disable', expectedRevision: 0 } })).status()).toBe(403);
    }
    expect((await page.request.post(url, { headers, data: { action: 'install', zipBase64: 'a'.repeat(17000) } })).status()).toBe(413);
    await page.goto('/admin/plugins');
    const card = page.getByRole('region', { name: 'Invite email' });
    page.on('dialog', dialog => dialog.accept());
    const { zipSync, strToU8 } = await import('fflate');
    const manifest = { kind: 'invite_email', schema: 1, id: 'or3.cloudflare-invites',
        version: '1.0.0', workspace: 'join-workspace', signup: 'create-account', appearance: 'teal' };
    await card.locator('input[type=file]').setInputFiles({ name: 'invites.zip', mimeType: 'application/zip',
        buffer: Buffer.from(zipSync({ 'or3.manifest.json': strToU8(JSON.stringify(manifest)) })) });
    await card.getByLabel('Cloudflare account ID').fill('a'.repeat(32));
    await card.getByLabel('Sender address').fill('invites@example.test');
    const token = card.getByLabel('Email Sending Write token');
    await token.fill('only-for-e2e');
    const save = card.getByText('Save sender');
    for (const [status, message] of [[400, 'Check the admin ZIP'], [409, 'Settings changed'],
        [413, 'too large'], [429, 'Too many requests'], [503, 'storage is unavailable']] as const) {
        await page.route('**' + url, route => route.fulfill({ status, json: {} }), { times: 1 });
        await save.focus();
        await save.press('Enter');
        await expect(card.getByRole('alert')).toContainText(message);
        await expect(save).toBeFocused();
        await expect(token).toHaveValue('only-for-e2e');
    }
    await save.click();
    await expect(token).toHaveValue('');
    await expect(save).toBeFocused();
    await page.route('**' + url, route => route.fulfill({ status: 422, json: { statusMessage: 'Configure invite signing first.' } }), { times: 1 });
    await card.getByText('Enable email').click();
    await expect(card.getByRole('alert')).toContainText('Configure invite signing first.');
    await card.getByText('Enable email').click();
    await expect(card.getByText('Disable email')).toBeVisible();
    const active = await page.request.get(url);
    expect(active.headers()['cache-control']).toContain('no-store');
    expect(await active.text()).not.toContain('only-for-e2e');
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain('only-for-e2e');
    expect((await page.request.post(url, { headers, data: { action: 'disable', expectedRevision: 0 } })).status()).toBe(409);
    const create = async () => {
        const response = await page.request.post('/api/admin/signup-invites/create', { headers, data: { email: 'recipient@example.test' } });
        expect(response.ok()).toBe(true);
    };
    await create();
    const receipt = () => readFile(resolve(configuredAdminDataDir, 'mail-test'), 'utf8');
    expect(await receipt()).toBe('sent\n');
    await card.getByText('Disable email').click();
    await expect(card.getByText('Enable email')).toBeVisible();
    await create();
    expect(await receipt()).toBe('sent\n');
    await card.getByText('Uninstall', { exact: true }).click();
    await expect(card.getByText('Not installed')).toBeVisible();
    await expect(card.getByRole('heading')).toBeFocused();
    for (const [data, label] of [
        [{ storageConfigured: false }, 'Configure the OR3 secrets service'],
        [{ storageConfigured: true, corrupt: true }, 'Invalid'],
        [{ storageConfigured: true, enabled: true, version: '1.0.0', blocked: 'Safe mode' }, 'Enabled (blocked)'],
    ] as const) {
        await page.route('**' + url, route => route.fulfill({ json: data }), { times: 1 });
        await page.reload();
        await expect(card.getByText(label)).toBeVisible();
        await expect(card.getByRole('alert')).toHaveCount(0);
    }
});
