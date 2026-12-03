import { test, expect } from '@playwright/test';
import { isAbsolute, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { cp, readFile } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { defaultProjectSettings, PROJECT_POST_TYPES } from '../../shared/projects/workspace';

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
        if (sessionProbe.status() === 404) {
            test.skip(true, 'Admin is disabled in this environment');
        }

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

        expect(loginResponse.headers()['set-cookie']).toBeTruthy();

        await page.goto('/admin/workspaces');

        const sessionResponse = await page.request.get('/api/admin/auth/session');
        expect(sessionResponse.ok()).toBeTruthy();

        const sessionPayload = await sessionResponse.json();
        expect(sessionPayload.authenticated).toBe(true);
        expect(['super_admin', 'workspace_admin']).toContain(sessionPayload.kind);
    });
});

// This profile intentionally has no personal credential vault. Use the
// workspace controls, not the OpenRouter onboarding dialog, as readiness.
if (process.env.OR3_WORKSPACE_CLOUD_E2E === 'true') {
    test('workspace cloud profile publishes and uses a workspace template', async ({
        page,
        browser,
    }, info) => {
        test.setTimeout(120_000);
        await page.setViewportSize({width:1536,height:1024});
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
        } finally {
            await admin.close();
        }
        await page.goto('/chat');
        await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
        await page
            .locator('#dashboard-sidebar, #dashboard-plugin-grid')
            .getByRole('button', { name: 'Workspaces', exact: true })
            .click();
        await page.getByRole('button', { name: /Share as template/ }).click();
        await page.getByRole('button', { name: /^Appearance/ }).click();
        await expect(page.getByText('What should I pack?')).toBeVisible();
        await page.getByRole('combobox', { name: 'Preview color mode' }).click();
        await page.getByRole('option', { name: 'Dark', exact: true }).click();
        await expect(page.locator('.dark > .palette-preview')).toBeVisible();
        await page.getByRole('combobox', { name: 'Preview color mode' }).click();
        await page.getByRole('option', { name: 'Light', exact: true }).click();
        await expect(page.getByRole('listbox')).toHaveCount(0);
        await info.attach('template-appearance-picker', {
            body: await page.screenshot({animations:'disabled'}),
            contentType: 'image/png',
        });
        await page.getByRole('button', { name: 'Done', exact: true }).click();
        await page.getByRole('button', { name: /^Tools/ }).click();
        await page.getByRole('combobox', { name: 'Sort items' }).click();
        await page.getByRole('option', { name: 'Selected first' }).click();
        await page.getByRole('textbox', { name: 'Search tools' }).fill('missing tool');
        await expect(page.getByText('No matching items.')).toBeVisible();
        await page.getByRole('button', { name: 'Done', exact: true }).click();
        await page.getByRole('button', { name: 'Continue to publishing' }).click();
        await expect(page.getByRole('heading', { name: 'Publish template' })).toBeVisible();
        await page.getByLabel('Title', { exact: true }).fill('Cedar & Stone');
        await page.getByLabel('Headline', { exact: true }).fill('Quote the job. Plan the visit.');
        for (const field of await page.getByLabel('Feature description', { exact: true }).all())
            await field.fill('Plan the next job.');
        await page.locator('input[type=file]').setInputFiles(resolve('public/lock-page/desktop-sky.webp'));
        await expect(page.getByRole('button', { name: 'Remove cover' })).toBeVisible();
        await page.getByLabel('Public link slug').fill('landscaping');
        await page.getByRole('button', { name: 'Publish', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Copy link' })).toBeVisible();
        await info.attach('template-publisher', { body: await page.screenshot(), contentType: 'image/png' });
        const sourceEditor = await (await page.request.get('/api/workspace-templates/editor')).json();
        const cover = sourceEditor.previous.page.cover;
        expect(cover).toMatch(/^data:image\/webp;base64,/);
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
                slug: 'landscaping',
                setup: {
                    appearance,
                    plugins: [pluginId],
                    connectors: [service.id],
                    tools: [{ name: 'estimate', included: false }],
                    prompts: [{ id: 'estimate', title: 'Estimate', text: 'Private setup instructions' }],
                },
                page: {
                    title: 'Cedar & Stone',
                    byline: 'Northline Landscapes',
                    headline: 'Quote the job. Plan the visit.',
                    intro: '',
                    cover,
                    features: [
                        {
                            key: 'prompts/estimate',
                            title: 'Build an estimate',
                            description: 'Price plants, labor and materials.',
                        },
                    ],
                },
            },
        });
        expect(publish.ok(), await publish.text()).toBe(true);
        const { slug } = await publish.json();
        const guest = await browser.newContext({ baseURL: origin });
        try {
            const landing = await guest.newPage();
            await landing.setViewportSize({ width: 390, height: 844 });
            const publicPage = await guest.request.get('/api/workspace-templates/public/' + slug);
            expect(await publicPage.text()).not.toContain('Private setup instructions');
            await landing.goto('/s/' + slug);
            await expect(landing.getByRole('heading', { name: 'Cedar & Stone' })).toBeVisible();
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
            await form.getByRole('button', { name: 'Create account', exact: true }).click();
            await expect(landing).toHaveURL(/\/chat$/, { timeout: 35_000 });
            await expect
                .poll(() =>
                    landing.evaluate(() =>
                        getComputedStyle(document.documentElement).getPropertyValue('--md-primary').trim(),
                    ),
                )
                .toBe('#598251');
            const recipientWorkspaces = await (await guest.request.get('/api/workspaces')).json();
            expect(recipientWorkspaces.workspaces).toHaveLength(1);
            expect(await (await guest.request.get('/api/workspace-templates/defaults')).json()).toMatchObject(
                { appearance },
            );
            expect(await (await page.request.get('/api/workspace-templates/editor')).json()).toMatchObject({
                referrals: 1,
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
                    payload: expect.objectContaining({ name: 'template-tools', value: '["estimate"]' }),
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
            await page.getByRole('button', { name: 'Cancel', exact: true }).click();
            expect((await (await page.request.get('/api/auth/session')).json()).session.workspace.id).toBe(
                owner.workspace.id,
            );
            await page.getByRole('button', { name: 'Use this workspace' }).click();
            const creation = page.waitForResponse(
                (response) =>
                    response.url().endsWith('/api/workspace-templates/use') &&
                    response.request().postDataJSON()?.action === 'create',
            );
            await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
            const { target, requestId } = await (await creation).json();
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
                data: { workspaceId: owner.workspace.id },
            });
            expect(removed.ok()).toBe(true);
            expect((await guest.request.get('/api/workspace-templates/public/' + slug)).status()).toBe(404);
            const original = await (await page.request.get('/api/workspace-templates/editor')).json();
            expect(original.official).toBe(true);
            const official = await page.request.post('/api/workspace-templates/publish', {
                headers: managementHeaders,
                data: {
                    workspaceId: owner.workspace.id,
                    slug: 'landscaping',
                    setup: { appearance, plugins: [], tools: [], connectors: [], prompts: [] },
                    page: {
                        title: 'Landscaping',
                        headline: 'Plan a site visit',
                        cover: null,
                        byline: '',
                        intro: '',
                        features: [],
                    },
                },
            });
            expect(await official.json()).toEqual({ slug: 'landscaping' });
            await info.attach('workspace-template-verification', {
                contentType: 'application/json',
                body: JSON.stringify({
                    communitySlug: slug,
                    officialSlug: 'landscaping',
                    signupWorkspaceCount: recipientWorkspaces.workspaces.length,
                    repeatedConfirmationTarget: target,
                    referrals: 1,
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
        await page.getByLabel('Upload files', { exact: true }).setInputFiles({ name: warmName, mimeType: 'text/plain', buffer: Buffer.from('Warm original') });
        await page.getByRole('button', { name: 'Open ' + warmName, exact: true }).click();
        const warmPreview = page.getByRole('complementary', { name: 'File preview', exact: true });
        await expect(warmPreview).toContainText('Synced', { timeout: 60_000 });
        await warmPreview.getByRole('button', { name: 'Close', exact: true }).click();
        const name = 'queued-' + randomUUID() + '.txt';
        const bytes = Buffer.from('Queued original ' + randomUUID());
        await page.context().setOffline(true);
        try {
            await page.getByLabel('Upload files', { exact: true }).setInputFiles({ name, mimeType: 'text/plain', buffer: bytes });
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
