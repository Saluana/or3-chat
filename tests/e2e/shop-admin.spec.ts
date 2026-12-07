import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

/* Admin -> Shop, on the disposable site and signed marketplace from bun run test:e2e:shop:admin. */
const root = process.env.OR3_WORKSPACE_CLOUD_E2E_DIR ?? '';
if (dirname(resolve(root)) !== resolve(tmpdir()) || !/^or3-workspace-cloud-e2e-[a-zA-Z0-9]+$/.test(basename(root))) {
    throw new Error('Use bun run test:e2e:shop:admin with its disposable site.');
}
const LABELS = 'shop.project-labels';
const NOTES = 'shop.quick-notes';
const REPORT = 'shop.report-builder';
const CHARTS = 'shop.report-charts';
const COLORS = 'shop.color-cards';
const CALENDAR = 'shop.calendar-helper';
const THEMES = 'shop.theme-pack';

test.describe.configure({ mode: 'serial', timeout: 300_000 });

let page: Page;
let visitor: BrowserContext;
let origin = '';
let workspaceId = '';

async function admin<T = any>(path: string, data?: object, status?: number): Promise<T> {
    const response = data
        ? await page.request.post(path, { headers: { origin, 'x-or3-admin-intent': 'admin' }, data })
        : await page.request.get(path, { maxRetries: 1 });
    const body = await response.text();
    if (status) expect(response.status(), `${path} ${body}`).toBe(status);
    else expect(response.ok(), `${path} ${response.status()} ${body}`).toBe(true);
    return JSON.parse(body);
}
const saved = async (id: string) => (await admin('/api/admin/shop/offers')).plugins.find((entry: { pluginId: string }) => entry.pluginId === id);
const operations = async (id: string) => (await admin(`/api/admin/plugins/acquisitions?pluginId=${id}`)).operations;
const catalog = async () => (await visitor.request.get('/api/shop/catalog')).json();
const marketplace = (online: boolean) => page.request.post(`${process.env.OR3_MARKETPLACE_REGISTRY_ORIGIN}/test/online`, { data: String(online), ignoreHTTPSErrors: true });

const row = (id: string) => page.locator(`[data-shop-plugin="${id}"]`);
const dialog = () => page.getByRole('dialog');
const said = (text: string | RegExp) => expect(page.getByRole('status').filter({ hasText: text })).toBeVisible();
async function pick(control: Locator, option: string) {
    await control.click();
    await page.getByRole('option', { name: option, exact: true }).click();
}
async function openPage(path: string, heading: string) {
    await page.goto(path);
    await expect(page.locator('html')).toHaveAttribute('data-or3-booted', '');
    await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible({ timeout: 90_000 });
}
/** Search the marketplace and open the review for one plugin. */
async function choose(name: string) {
    await page.getByRole('button', { name: 'Add plugin' }).click();
    await dialog().getByRole('searchbox').fill(name);
    await dialog().getByRole('button', { name: `Choose ${name}` }).click();
    await expect(page.getByTestId('shop-add-review')).toBeVisible({ timeout: 30_000 });
}
const addToShop = () => dialog().getByRole('button', { name: 'Add to Shop' });
const proceed = () => dialog().getByRole('button', { name: 'Continue' });
async function addedAs(name: string) {
    await said(new RegExp(`${name} is in the Shop`));
    await expect(dialog()).toBeHidden();
}
const signIn = (context: BrowserContext, path: string, data: object) =>
    context.request.post(path, { headers: { origin, 'x-or3-cloud-intent': 'mutation' }, data });

test.beforeAll(async ({ browser }, info) => {
    origin = info.project.use.baseURL!;
    const context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 900 } });
    page = await context.newPage();
    const signedIn = await signIn(context, '/api/basic-auth/sign-in', { email: 'workspace-e2e@example.test', password: 'DisposableWorkspaceE2e!123' });
    expect(signedIn.ok(), await signedIn.text()).toBe(true);
    workspaceId = (await (await page.request.get('/api/auth/session')).json()).session.workspace.id;
    await admin('/api/admin/auth/login', { username: 'workspace-e2e-admin', password: 'DisposableAdminE2e!123' });
    visitor = await browser.newContext({ baseURL: origin });
    const registered = await signIn(visitor, '/api/basic-auth/register', { email: 'shop-visitor@example.test', password: 'DisposableShop!123', confirmPassword: 'DisposableShop!123' });
    expect(registered.ok(), await registered.text()).toBe(true);
    await visitor.request.get('/api/auth/session');
});
test.afterAll(async () => {
    await page?.context().close();
    await visitor?.close();
});

test('Shop admin adds plugins from the marketplace', async ({}, info) => {
    const shot = (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled' });

    // The old Shop tab address opens the new page, and Shop has its own place in the menu.
    await page.goto('/admin/plugins?scope=shop');
    await expect(page).toHaveURL(/\/admin\/shop\/plugins$/, { timeout: 90_000 });
    await expect(page.locator('html')).toHaveAttribute('data-or3-booted', '');
    await expect(page.getByRole('link', { name: 'Shop', exact: true }).first()).toBeVisible();
    await expect(page.getByText('No plugins yet')).toBeVisible({ timeout: 90_000 });

    // M11: an outage is explained and nothing changes.
    expect((await marketplace(false)).ok()).toBe(true);
    await page.getByRole('button', { name: 'Add plugin' }).click();
    await expect(dialog().getByRole('alert')).toContainText('could not be reached');
    expect((await marketplace(true)).ok()).toBe(true);
    await dialog().getByRole('button', { name: 'Try again' }).click();
    await expect(dialog().getByRole('button', { name: 'Choose Color Cards' })).toBeVisible();
    await shot('search');
    await page.keyboard.press('Escape');
    await expect(dialog()).toBeHidden();

    // A must-be-free plugin: one short review, with the packaged license folded away.
    await choose('Color Cards');
    await expect(dialog().getByRole('button', { name: 'In plan' })).toBeDisabled();
    await expect(dialog()).toContainText('The license only lets you offer this plugin for free.');
    await expect(dialog()).toContainText('Add tools the assistant can use in chat.');
    await expect(dialog()).toContainText('The developer lists none.');
    await expect(dialog()).toContainText('This approves, installs and lists Color Cards.');
    await expect(dialog().getByRole('region', { name: 'License text' })).toBeHidden();
    await shot('review-free');
    await dialog().getByText('License ·').click();
    await expect(dialog().getByRole('region', { name: 'License text' })).toContainText('OR3 Free to Users License 1.0 (test copy).');
    // M2: a double press starts one installation.
    await addToShop().dblclick();
    await expect(dialog().getByRole('status')).toBeVisible();
    await shot('installing');
    await addedAs('Color Cards');
    expect((await saved(COLORS)).offer).toMatchObject({ listed: true, revision: 1, terms: { kind: 'free' } });
    expect(await operations(COLORS)).toHaveLength(1);
    // M8: installed for the site, and off in the workspace that checked it.
    expect((await admin(`/api/admin/plugins-page?workspaceId=${workspaceId}`)).enabledPlugins).not.toContain(COLORS);

    // Outside costs, and a custom license that needs a decision before charging.
    await choose('Calendar Helper');
    await expect(dialog()).toContainText('Needs a Service B account, from $5 a month.');
    await dialog().getByRole('button', { name: 'In plan' }).click();
    await expect(dialog().getByRole('region', { name: 'License text' })).toContainText('Site owners may charge for access');
    await expect(addToShop()).toBeDisabled();
    await dialog().getByRole('checkbox', { name: /it lets this site charge/ }).click();
    await shot('review-plan-license');
    await addToShop().click();
    await addedAs('Calendar Helper');
    expect((await saved(CALENDAR)).offer).toMatchObject({ listed: true, terms: { kind: 'plan' } });

    // M5: a missing required plugin stops the add before anything is approved.
    await choose('Report Charts');
    await expect(dialog().getByRole('alert')).toContainText('Add Report Builder first.');
    await expect(dialog()).toContainText('runs with the same access as the site itself');
    await expect(addToShop()).toBeDisabled();
    await shot('missing-dependency');
    expect(await saved(CHARTS)).toBeUndefined();
    await page.keyboard.press('Escape');
    await expect(dialog()).toBeHidden();

    // M1: the release on screen is no longer the one being served.
    await choose('Theme Pack');
    await page.route('**/api/admin/shop/marketplace/**', async (route) => {
        const answer = await route.fetch();
        await route.fulfill({ response: answer, json: { ...(await answer.json()), releaseId: 'rel_replaced' } });
    }, { times: 1 });
    await addToShop().click();
    await expect(dialog().getByRole('alert')).toContainText('changed since you opened it');
    expect(await saved(THEMES)).toBeUndefined();
    await page.keyboard.press('Escape');
    await expect(dialog()).toBeHidden();

    // M9: the listing was saved but its answer never arrived.
    await choose('Theme Pack');
    await page.route('**/api/admin/shop/offers', async (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        await route.fetch();
        await route.abort();
        await page.unroute('**/api/admin/shop/offers');
    });
    await addToShop().click();
    await expect(dialog().getByRole('alert')).toContainText('Not added to the Shop', { timeout: 60_000 });
    await proceed().click();
    await addedAs('Theme Pack');
    expect((await saved(THEMES)).offer).toMatchObject({ listed: true, revision: 1 });

    // An ordinary installation is owned by Plugins, even for the same version and workspace.
    const labelsReview = await admin(`/api/admin/shop/marketplace/${LABELS}`);
    await admin('/api/admin/plugins/site-catalog', {
        action: 'approve', pluginId: LABELS, version: labelsReview.version,
        expectedRevision: labelsReview.policyRevision, expectedReleaseId: labelsReview.releaseId,
        expectedPackageTreeSha256: labelsReview.packageTreeSha256, expectedAuthoritySha256: labelsReview.authoritySha256,
    });
    await admin(`/api/admin/plugins/packages/${LABELS}/grants`, {
        workspaceId, version: labelsReview.version, approvedGrants: labelsReview.permissions,
        expectedPackageDigest: labelsReview.packageTreeSha256, expectedAuthoritySha256: labelsReview.authoritySha256,
    });
    const { operation: ordinaryInstall } = await admin('/api/admin/plugins/acquisitions', {
        pluginId: LABELS, version: labelsReview.version, workspaceId,
    });
    await expect.poll(async () => (await operations(LABELS)).find(({ operationId }: { operationId: string }) =>
        operationId === ordinaryInstall.operationId)?.needsSetup, { timeout: 60_000 }).toBe(true);
    await choose('Project Labels');
    await addToShop().click();
    await expect(dialog().getByRole('alert')).toContainText('Finish or cancel');
    await expect(dialog().getByRole('button', { name: 'Stop' })).toBeHidden();
    expect((await saved(LABELS)).offer).toBeNull();
    await page.keyboard.press('Escape');
    await expect(dialog()).toBeHidden();
    await admin(`/api/admin/plugins/acquisitions/${ordinaryInstall.operationId}/cancel`, {});

    // M3, M4: an older release is chosen, its browser check fails, and it is never listed until the same install finishes.
    await choose('Quick Notes');
    await expect(dialog().getByRole('combobox', { name: 'Version' })).toContainText('1.1.0');
    await pick(dialog().getByRole('combobox', { name: 'Version' }), '1.0.0');
    await expect(dialog().getByRole('combobox', { name: 'Version' })).toContainText('1.0.0');
    await page.route(`**/api/admin/plugins/packages/${NOTES}/canary`, (route) => route.abort(), { times: 1 });
    await addToShop().click();
    await expect(dialog().getByRole('alert')).toContainText('Not added to the Shop', { timeout: 60_000 });
    await shot('install-interrupted');
    expect((await saved(NOTES)).offer).toBeNull();
    // Closing and coming back later continues the same installation.
    await dialog().getByRole('button', { name: 'Back' }).click();
    await page.keyboard.press('Escape');
    await expect(dialog()).toBeHidden();
    await page.reload();
    await row(NOTES).getByRole('button', { name: 'Finish adding' }).click();
    await pick(dialog().getByRole('combobox', { name: 'Version' }), '1.0.0');
    await expect(dialog().getByRole('combobox', { name: 'Version' })).toContainText('1.0.0');
    await addToShop().click();
    await addedAs('Quick Notes');
    expect(await operations(NOTES)).toHaveLength(1);
    expect((await saved(NOTES)).release.version).toBe('1.0.0');

    // M6: required settings pause it. The real setup page finishes them, then the same add continues.
    await choose('Project Labels');
    await addToShop().click();
    await expect(dialog().getByRole('alert')).toContainText('Project Labels needs setup first', { timeout: 60_000 });
    await shot('needs-setup');
    expect((await saved(LABELS)).offer).toBeNull();
    const [setup] = await Promise.all([page.context().waitForEvent('page'), dialog().getByRole('link', { name: 'Open setup' }).click()]);
    await setup.getByLabel('Workspace label').fill('Site catalog', { timeout: 90_000 });
    await setup.screenshot({ path: info.outputPath('setup-page.png') });
    await setup.getByRole('button', { name: /^Save/ }).first().click();
    await expect(async () => {
        const { operationId } = (await operations(LABELS)).find(({ installOnly }: { installOnly?: boolean }) => installOnly);
        const plan = await (await page.request.get(`/api/plugins/${LABELS}/setup-plan?operationId=${operationId}`)).json();
        expect(plan.settings.values.label).toBe('Site catalog');
    }).toPass({ timeout: 30_000 });
    await setup.close();
    await proceed().click();
    await addedAs('Project Labels');
    expect((await operations(LABELS)).filter(({ installOnly }: { installOnly?: boolean }) => installOnly)).toHaveLength(1);
});

test('Shop admin changes access and visibility from the list', async ({}, info) => {
    const shot = (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled' });
    const access = (name: string) => page.getByRole('combobox', { name: `Access for ${name}` });
    const visibility = (name: string) => page.getByRole('combobox', { name: `Visibility of ${name}` });
    const menu = async (name: string, item: string) => {
        await page.getByRole('button', { name: `More actions for ${name}` }).click();
        await page.getByRole('menuitem', { name: item }).click();
    };
    const impact = page.getByTestId('shop-offer-impact');

    // Q1: people already use Quick Notes, so moving it into the plan still shows who keeps it.
    let { preview } = await admin('/api/admin/plugins/rollouts', { pluginId: NOTES, selection: { kind: 'selected', workspaceIds: [workspaceId] }, enabled: true, includeFutureWorkspaces: false });
    for (const step of ['start', 'continue']) {
        await admin(`/api/admin/plugins/rollouts/${preview.id}/${step}`, { expectedRevision: preview.revision });
        preview = (await admin(`/api/admin/plugins/rollouts/${preview.id}`)).operation;
    }
    await pick(access('Quick Notes'), 'In plan');
    await expect(impact).toContainText('About 1 person will keep this plugin.');
    await expect(impact).toBeFocused();
    await shot('who-keeps-it');
    expect((await saved(NOTES)).offer.terms.kind).toBe('free');
    await page.keyboard.press('Escape');
    await expect(access('Quick Notes')).toContainText('Free');
    await pick(access('Quick Notes'), 'In plan');
    await dialog().getByRole('button', { name: 'Confirm and list' }).click();
    await said('1 person keeps it. New users need the plan.');
    await expect(access('Quick Notes')).toContainText('In plan');

    // Either license: charging needs a recorded choice that allows it.
    await pick(access('Theme Pack'), 'In plan');
    await dialog().getByRole('button', { name: 'See who keeps it' }).click();
    await expect(dialog().getByRole('alert')).toContainText('Choose which license you are relying on.');
    await expect(dialog().getByRole('radio', { name: 'LicenseRef-OR3-Free-To-Users-1.0' })).toBeDisabled();
    await dialog().getByRole('radio', { name: 'MIT' }).click();
    await shot('license-choice');
    await dialog().getByRole('button', { name: 'See who keeps it' }).click();
    await dialog().getByRole('button', { name: 'Confirm and list' }).click();
    await expect(dialog()).toBeHidden();
    expect((await saved(THEMES)).offer).toMatchObject({ terms: { kind: 'plan' }, selectedAlternative: 'MIT' });

    // Q4: a license that forbids charging cannot be chosen here or sent directly.
    await access('Color Cards').click();
    await expect(page.getByRole('option', { name: /In plan/ })).toHaveAttribute('data-disabled', '');
    await page.keyboard.press('Escape');
    const colors = await saved(COLORS);
    const review = {
        featured: false, licenseConfirmed: true, authoritySha256: colors.release.authoritySha256,
        licenseTextSha256: colors.release.license.textSha256, licenseExpression: colors.release.license.expression,
        releaseId: colors.release.releaseId, packageTreeSha256: colors.release.packageTreeSha256,
    };
    // The same authority and LICENSE bytes are insufficient for a fresh review.
    for (const change of [
        { releaseId: 'rel_different' },
        { packageTreeSha256: `sha256-${'0'.repeat(64)}` },
        { licenseExpression: 'MIT' },
    ]) {
        const refused = await admin('/api/admin/shop/offers', {
            action: 'list', pluginId: COLORS, expectedRevision: colors.offer.revision,
            terms: { kind: 'free' }, ...review, ...change,
        }, 409);
        expect(refused.data.code).toBe('release_changed');
        expect((await saved(COLORS)).offer.revision).toBe(colors.offer.revision);
    }
    await admin('/api/admin/shop/offers', { action: 'list', pluginId: COLORS, expectedRevision: colors.offer.revision, terms: { kind: 'plan' }, ...review }, 400);

    // Q2: hide, change the terms, and it stays hidden until it is shown again.
    await pick(visibility('Theme Pack'), 'Hidden');
    await said('Theme Pack is hidden.');
    expect((await catalog()).items.map((item: { pluginId: string }) => item.pluginId)).not.toContain(THEMES);
    await pick(access('Theme Pack'), 'Free');
    await said('Theme Pack is now free.');
    expect((await saved(THEMES)).offer).toMatchObject({ listed: false, terms: { kind: 'free' } });
    await pick(visibility('Theme Pack'), 'Shown');
    await said('Theme Pack is shown in the Shop.');

    // Q5: another tab saved first. The list explains it and shows what is saved.
    const { offer } = await saved(COLORS);
    await admin('/api/admin/shop/offers', { action: 'list', pluginId: COLORS, expectedRevision: offer.revision, terms: { kind: 'free' }, ...review });
    await pick(visibility('Color Cards'), 'Hidden');
    await expect(page.getByRole('alert')).toContainText('changed since you opened it');
    await expect(visibility('Color Cards')).toContainText('Shown');

    // Q6: Unlist and Withdraw approval are separate decisions.
    await page.getByRole('button', { name: 'More actions for Color Cards' }).click();
    await shot('row-menu');
    await page.keyboard.press('Escape');
    await menu('Color Cards', 'Unlist');
    await expect(dialog()).toContainText('People who already have it keep it, and can still turn it on in other workspaces');
    await dialog().getByRole('button', { name: 'Cancel' }).click();
    expect((await saved(COLORS)).offer.listed).toBe(true);
    await menu('Color Cards', 'Unlist');
    await dialog().getByRole('button', { name: 'Unlist' }).click();
    await said('Color Cards is no longer listed.');
    await expect(page.getByRole('heading', { name: 'Color Cards' })).toBeFocused();
    expect((await saved(COLORS)).offer).toMatchObject({ listed: false, approved: true });
    await menu('Color Cards', 'Withdraw approval');
    await expect(dialog()).toContainText('Nobody can turn it on in another workspace, including people who already have it');
    await dialog().getByRole('button', { name: 'Withdraw approval' }).click();
    await expect(row(COLORS)).toContainText('Approval withdrawn');
    const withdrawn = (await saved(COLORS)).offer;
    expect(withdrawn).toMatchObject({ listed: false, approved: false });

    // Q3: showing it again needs the review, also for a direct request.
    await admin('/api/admin/shop/offers', { action: 'show', pluginId: COLORS, expectedRevision: withdrawn.revision }, 409);
    await pick(visibility('Color Cards'), 'Shown');
    await expect(dialog().getByRole('region', { name: 'License text' })).toBeVisible();
    await dialog().getByRole('button', { name: 'Approve and list' }).click();
    await expect(dialog()).toBeHidden();
    expect((await saved(COLORS)).offer).toMatchObject({ listed: true, approved: true });

    // A free plugin that needs a locked one says so while adding it and afterwards.
    await choose('Report Builder');
    await dialog().getByRole('button', { name: 'In plan' }).click();
    await dialog().getByRole('radio', { name: 'GPL-3.0-only', exact: true }).click();
    await addToShop().click();
    await addedAs('Report Builder');
    await choose('Report Charts');
    await expect(dialog()).toContainText('People without the plan cannot use this plugin, because it requires Report Builder');
    await addToShop().click();
    await addedAs('Report Charts');
    await expect(row(CHARTS)).toContainText('because it requires Report Builder');

    await page.getByRole('searchbox', { name: 'Search plugins' }).fill('report');
    await expect(page.locator('[data-shop-plugin]')).toHaveCount(2);
    await page.getByRole('searchbox', { name: 'Search plugins' }).fill('');
});

test('Shop admin organizes categories, tags and the storefront', async ({}, info) => {
    const shot = (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled' });
    const save = page.getByRole('button', { name: 'Save changes' });

    // Categories: create, reorder with the keyboard, and place plugins.
    await openPage('/admin/shop/categories', 'Categories and tags');
    await page.getByRole('button', { name: 'Add category' }).click();
    await expect(page.getByLabel('Name', { exact: true })).toBeFocused();
    await page.keyboard.type('Food');
    const handle = page.getByRole('button', { name: 'Move Food', exact: true });
    await handle.focus();
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown');
    await expect(handle).toBeFocused();
    await expect(page.getByText('Food, position 2 of 13')).toBeAttached();
    await pick(page.getByRole('combobox', { name: 'Add a plugin to Food' }).or(page.getByRole('button', { name: 'Add a plugin to Food' })), 'Quick Notes');
    await expect(row(NOTES)).toContainText('Developer category');
    await expect(row(NOTES)).toContainText('Writing');
    await page.getByRole('button', { name: 'Tags', exact: true }).click();
    await page.getByRole('button', { name: 'Add tag' }).click();
    await page.keyboard.type('Cooking');
    await pick(page.getByRole('combobox', { name: 'Add a plugin to Cooking' }).or(page.getByRole('button', { name: 'Add a plugin to Cooking' })), 'Calendar Helper');
    await page.getByRole('button', { name: 'Categories', exact: true }).click();
    await page.locator('[data-group="writing"]').click();
    await page.getByLabel('Name', { exact: true }).fill('Words');
    await save.click();
    await said('Saved.');
    await page.locator('[data-group]').filter({ hasText: 'Food' }).click();
    await shot('categories');

    // S3, S5: a second administrator, and a save that would drop a category.
    const before = (await admin('/api/admin/shop/storefront')).taxonomy;
    await admin('/api/admin/shop/categories', { expectedRevision: before.revision, value: { ...before.value, categories: before.value.categories.slice(1) } }, 400);
    await admin('/api/admin/shop/categories', { expectedRevision: before.revision, value: before.value });
    await page.getByLabel('Name', { exact: true }).fill('Food and drink');
    await save.click();
    await expect(page.getByRole('alert')).toContainText('Someone else saved changes');
    await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Food and drink');
    // S11: leaving asks first.
    await page.getByRole('link', { name: 'Storefront' }).click();
    await dialog().getByRole('button', { name: 'Cancel' }).click();
    await expect(page).toHaveURL(/categories$/);
    await page.getByRole('link', { name: 'Storefront' }).click();
    await dialog().getByRole('button', { name: 'Discard changes' }).click();
    await expect(page.getByRole('heading', { name: 'Storefront', level: 1 })).toBeVisible();

    // Storefront: until it is saved, visitors keep the standard Shop.
    expect((await catalog()).storefront).toBeNull();
    await expect(page.getByText('People see the standard Shop until you save.')).toBeVisible();
    const previewed = page.getByRole('region', { name: 'Shop preview' });
    await page.locator('[data-banner="banner"]').getByRole('button', { name: / Banner(?: Hidden)?$/ }).click();
    await page.getByLabel('Headline').fill('Good tools for a busy week');
    await page.getByText('Sunrise', { exact: true }).click();
    await expect(page.getByRole('radio', { name: 'Sunrise' })).toBeChecked();
    await expect(previewed.getByRole('heading', { name: 'Good tools for a busy week' })).toBeVisible();
    await shot('banner');
    await page.locator('[data-banner="banner"]').getByRole('button', { name: / Banner(?: Hidden)?$/ }).click();

    await page.getByRole('button', { name: 'Add shelf' }).click();
    await expect(page.getByLabel('Title', { exact: true })).toBeFocused();
    await page.getByLabel('Title', { exact: true }).fill('Developer picks');
    await page.getByLabel('Subtitle').fill('Small tools we use every day');
    const addPlugin = page.getByRole('combobox', { name: 'Add a plugin to Developer picks' }).or(page.getByRole('button', { name: 'Add a plugin to Developer picks' }));
    for (const name of ['Quick Notes', 'Color Cards', 'Theme Pack']) await pick(addPlugin, name);
    await page.getByRole('switch', { name: 'Show this shelf' }).click();
    // Drag the last plugin to the top, then use the keyboard to move it down one place.
    const from = (await page.getByRole('button', { name: 'Move Theme Pack', exact: true }).boundingBox())!;
    const to = (await page.getByRole('button', { name: 'Move Quick Notes', exact: true }).boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + 4, { steps: 12 });
    await page.mouse.up();
    const picks = previewed.getByRole('region', { name: 'Developer picks' }).getByRole('listitem').getByRole('heading');
    await expect(picks).toHaveText(['Theme Pack', 'Quick Notes', 'Color Cards']);
    await page.getByRole('button', { name: 'Move Theme Pack', exact: true }).focus();
    await page.keyboard.press('ArrowDown');
    await expect(picks).toHaveText(['Quick Notes', 'Theme Pack', 'Color Cards']);
    await page.getByRole('button', { name: 'Move Developer picks', exact: true }).focus();
    await page.keyboard.press('Home');
    await shot('storefront');
    await page.getByRole('button', { name: 'Developer picks' }).last().click();

    // A shelf prepared for later stays hidden. An automatic one fills itself.
    for (const [title, kind, value] of [['Loved by foodies', 'Everything with a tag', 'Cooking'], ['In the kitchen', 'Everything in a category', 'Food']] as const) {
        await page.getByRole('button', { name: 'Add shelf' }).click();
        await page.getByLabel('Title', { exact: true }).fill(title);
        await pick(page.getByRole('combobox', { name: 'Plugins on this shelf' }), kind);
        await pick(page.getByRole('combobox', { name: kind.endsWith('tag') ? 'Tag' : 'Category', exact: true }), value);
        if (title === 'In the kitchen') await page.getByRole('switch', { name: 'Show this shelf' }).click();
    }
    await save.click();
    await said('Saved. People see this in the Shop now.');
    const titles = ['Developer picks', 'New arrivals', 'In the kitchen'];
    await expect(previewed.getByTestId('shop-shelf').getByRole('heading', { level: 3 })).toHaveText(['Developer picks', 'New arrivals', 'Loved by foodies', 'In the kitchen']);

    // S1, S2, S8: visitors get the same shelves, without hidden shelves or hidden plugins.
    await admin('/api/admin/shop/offers', { action: 'unlist', pluginId: THEMES, expectedRevision: (await saved(THEMES)).offer.revision });
    const shop = await catalog();
    const sections = shop.storefront.sections;
    expect(sections.find((section: { kind: string }) => section.kind === 'banner')).toMatchObject({ headline: 'Good tools for a busy week', artwork: 'sunrise' });
    const shelves = sections.filter((section: { kind: string }) => section.kind === 'shelf');
    expect(shelves.map((shelf: { title: string }) => shelf.title)).toEqual(titles);
    expect(shelves[0].items.map((item: { name: string }) => item.name)).toEqual(['Quick Notes', 'Color Cards']);
    expect(JSON.stringify(shop)).not.toContain('foodies');
    expect(JSON.stringify(shop)).not.toContain(THEMES);
    expect(shop.categories.slice(0, 1)).toEqual([{ id: expect.any(String), name: 'Food' }]);
    // Tags help people find a plugin.
    expect((await (await visitor.request.get('/api/shop/catalog?search=cooking')).json()).items.map((item: { pluginId: string }) => item.pluginId)).toEqual([CALENDAR]);
    await page.reload();
    await page.getByRole('button', { name: 'Developer picks' }).last().click();
    await expect(page.getByText('Not shown', { exact: true })).toBeVisible();

    // The public pane shows it too, and a shelf opens the plugin.
    const shopper = await visitor.newPage();
    for (const [colorScheme, width] of [['light', 1440], ['dark', 1440], ['light', 360], ['dark', 360]] as const) {
        await shopper.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        await shopper.setViewportSize({ width, height: 900 });
        await shopper.goto('/chat?dashboard=shop');
        await expect(shopper.getByTestId('shop-storefront')).toBeVisible({ timeout: 90_000 });
        await shopper.screenshot({ path: info.outputPath(`public-${colorScheme}-${width}.png`) });
    }
    await shopper.setViewportSize({ width: 1440, height: 900 });
    await expect(shopper.getByTestId('shop-shelf').getByRole('heading', { level: 3 })).toHaveText(titles);
    await shopper.getByRole('region', { name: 'Developer picks' }).getByRole('button', { name: 'Color Cards' }).click();
    await expect(shopper.getByRole('button', { name: 'Get free: Color Cards' })).toBeVisible();
    await shopper.close();
});

test('Shop admin previews, reorders and discards mixed storefront sections', async ({}, info) => {
    await openPage('/admin/shop', 'Storefront');
    const preview = page.getByRole('region', { name: 'Shop preview' });
    const visibleTitles = () => preview.locator('[data-testid="shop-storefront"] > section').evaluateAll(
        (sections) => sections.map((section) => section.getAttribute('aria-label')),
    );
    const original = await admin('/api/admin/shop/storefront');
    await expect(preview.getByTestId('shop-storefront')).toBeVisible();
    const initial = await visibleTitles();
    const form = page.locator('form').filter({ has: page.getByRole('button', { name: 'Add banner' }) });
    const discard = form.getByRole('button', { name: 'Discard changes', exact: true });
    const save = form.getByRole('button', { name: 'Save changes', exact: true });
    const heading = 'Inside the studio';
    const addedBanner = () => preview.getByRole('region', { name: heading, exact: true });
    await form.getByRole('button', { name: 'Add banner' }).click();
    await form.getByLabel('Headline').fill(heading);
    await expect(addedBanner()).toContainText('Hidden from the Shop');
    await form.getByRole('switch', { name: 'Show this banner' }).click();
    await form.getByRole('button', { name: 'Reorder ' + heading, exact: true }).click();
    await page.getByRole('menuitem', { name: 'Move up', exact: true }).click();
    await expect(addedBanner()).toHaveClass(/preview-highlight/);
    const mixed = [...initial];
    mixed.splice(Math.max(initial.length - 1, 0), 0, heading);
    expect(await visibleTitles()).toEqual(mixed);
    await form.getByRole('button', { name: 'Add shelf' }).click();
    await form.getByLabel('Title', { exact: true }).fill('Work in progress');
    const empty = preview.getByRole('region', { name: 'Work in progress' });
    await expect(empty).toContainText('No listed plugins match');
    await expect(empty).toContainText('Hidden from the Shop');
    await discard.click();
    await dialog().getByRole('button', { name: 'Cancel' }).click();
    await expect(empty).toBeVisible();
    await save.click();
    await said('Saved. People see this in the Shop now.');
    await page.reload();
    await expect(addedBanner()).toBeVisible();
    await expect.poll(visibleTitles).toEqual([...mixed, 'Work in progress']);
    const front = (await catalog()).storefront.sections;
    expect(front.filter((section: { kind: string }) => section.kind === 'banner')).toHaveLength(
        (await admin('/api/admin/shop/storefront')).storefront.value.sections.filter((section: { kind: string; visible: boolean }) => section.kind === 'banner' && section.visible).length,
    );
    expect(front).toContainEqual(expect.objectContaining({ kind: 'banner', headline: heading }));
    expect(front).not.toContainEqual(expect.objectContaining({ title: 'Work in progress' }));
    await page.screenshot({ path: info.outputPath('ordered-banners-and-shelves.png'), fullPage: true });
    const visitorPage = await visitor.newPage();
    await visitorPage.goto('/chat?dashboard=shop');
    const storefront = visitorPage.getByTestId('shop-storefront');
    await expect(storefront.getByRole('region', { name: heading })).toBeVisible({ timeout: 90_000 });
    const publicOrder = await storefront.locator(':scope > section').evaluateAll((sections) => sections.map((section) => section.getAttribute('aria-label')));
    expect(publicOrder).toEqual(front.map((section: { kind: string; headline?: string; title?: string }) => section.kind === 'banner' ? section.headline : section.title));
    await expect(storefront.getByRole('region', { name: 'Work in progress' })).toHaveCount(0);
    await visitorPage.close();
    const handles = form.locator('[data-sort-handle]');
    await handles.first().scrollIntoViewIfNeeded();
    const first = (await handles.nth(0).boundingBox())!;
    const secondRow = (await handles.nth(1).locator('xpath=ancestor::li[1]').boundingBox())!;
    await page.mouse.move(first.x + first.width / 2, first.y + first.height / 2);
    await page.mouse.down();
    await page.mouse.move(first.x + first.width / 2, secondRow.y + secondRow.height - 3, { steps: 8 });
    await expect(form.locator('[data-sort-drop]')).toBeVisible();
    const lifted = form.locator('[data-sort-lifted]');
    await expect(lifted).toBeVisible();
    expect(await lifted.evaluate((el) => getComputedStyle(el).transform)).not.toBe('none');
    const marker = (await form.locator('[data-sort-drop]').boundingBox())!;
    const rowBoxes = await form.locator('[data-sort-lifted]').locator('..').locator(':scope > li').evaluateAll(
        (rows) => rows.map((row) => { const { top, bottom } = row.getBoundingClientRect(); return { top, bottom }; }),
    );
    expect(rowBoxes.some(({ top, bottom }) => top < marker.y && marker.y < bottom)).toBe(false);
    await page.screenshot({ path: info.outputPath('section-drag-position.png') });
    await page.mouse.up();
    const reordered = [...mixed, 'Work in progress'];
    [reordered[0], reordered[1]] = [reordered[1]!, reordered[0]!];
    await expect.poll(visibleTitles).toEqual(reordered);
    const grip = form.getByRole('button', { name: 'Move ' + reordered[0], exact: true });
    await grip.press('End');
    await expect(grip).toBeFocused();
    await expect.poll(visibleTitles).toEqual([...reordered.slice(1), reordered[0]]);
    await discard.click();
    await dialog().getByRole('button', { name: 'Discard changes', exact: true }).click();
    await expect.poll(visibleTitles).toEqual([...mixed, 'Work in progress']);
    await expect(discard).toBeHidden();
    await form.getByRole('button', { name: 'Add banner' }).click();
    await page.getByRole('link', { name: 'Categories and tags', exact: true }).click();
    await dialog().getByRole('button', { name: 'Discard changes' }).click();
    await expect(page).toHaveURL(/shop\/categories$/);
    await page.getByRole('link', { name: 'Storefront' }).click();
    await expect(addedBanner()).toBeVisible();
    await expect.poll(visibleTitles).toEqual([...mixed, 'Work in progress']);
    if (original.storefront.value) {
        const saved = await admin('/api/admin/shop/storefront');
        await admin('/api/admin/shop/storefront', { expectedRevision: saved.storefront.revision, value: original.storefront.value });
    }
});

test('Shop admin uploads, replaces and removes custom banner images', async ({}, info) => {
    await openPage('/admin/shop', 'Storefront');
    const first = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGMQMxABIgYIBQAJ7gFpdSeh5gAAAABJRU5ErkJggg==';
    const second = await readFile(join(root, 'public/lock-page/desktop-sky.webp'));
    const headline = 'Studio artwork';
    const form = page.locator('form').filter({ has: page.getByRole('button', { name: 'Add banner' }) });
    const banner = page.getByRole('region', { name: 'Shop preview' }).getByRole('region', { name: headline });
    const input = form.locator('input[type=file]');
    const upload = (png: string) => input.setInputFiles({ name: 'studio.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    const replaceWithSky = () => input.setInputFiles({ name: 'sky.webp', mimeType: 'image/webp', buffer: second });
    const save = async () => {
        await form.getByRole('button', { name: 'Save changes' }).click();
        await said('Saved. People see this in the Shop now.');
    };
    const discard = async () => {
        await form.getByRole('button', { name: 'Discard changes' }).click();
        await dialog().getByRole('button', { name: 'Discard changes' }).click();
        await said('Changes discarded.');
    };
    const original = await admin('/api/admin/shop/storefront');
    const settings = async () => (await admin('/api/admin/shop/storefront')).storefront;
    const stored = async () => (await settings()).value.sections.find((s: { headline?: string }) => s.headline === headline);
    await form.getByRole('button', { name: 'Add banner' }).click();
    await form.getByLabel('Headline').fill(headline);
    await upload(first);
    await expect(banner.locator('img')).toHaveAttribute('src', 'data:image/png;base64,' + first);
    await save();
    const saved = await stored();
    expect(saved.image).toMatch(/^[a-f0-9]{64}$/);
    const publicPath = '/api/shop/banner-images/' + saved.image;
    await expect(banner.locator('img')).toHaveAttribute('src', /\/api\/admin\/shop\/banner-images\//);
    expect((await visitor.request.get(publicPath)).ok()).toBe(false);
    expect((await visitor.request.get('/api/admin/shop/banner-images/' + saved.image)).ok()).toBe(false);
    await page.reload();
    await expect(banner.locator('img')).toBeVisible();
    await form.locator(`[data-banner="${saved.id}"]`).getByRole('button', { name: / Banner(?: Hidden)?$/ }).click();
    await form.getByRole('switch', { name: 'Show this banner' }).click();
    await save();
    const visible = await visitor.request.get(publicPath);
    expect(visible.status()).toBe(200);
    expect(visible.headers()['content-type']).toContain('image/png');
    expect(await visible.body()).toEqual(Buffer.from(first, 'base64'));
    await input.setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not an image') });
    await expect(form.getByRole('alert')).toBeVisible();
    await expect(banner.locator('img')).toHaveAttribute('src', new RegExp(saved.image + '$'));
    await replaceWithSky();
    await expect(banner.locator('img')).toHaveAttribute('src', 'data:image/webp;base64,' + second.toString('base64'));
    await discard();
    await expect(banner.locator('img')).toHaveAttribute('src', new RegExp(saved.image + '$'));
    await replaceWithSky();
    await save();
    const replaced = await stored();
    expect(replaced.image).not.toEqual(saved.image);
    expect((await visitor.request.get(publicPath)).ok()).toBe(false);
    const shopper = await visitor.newPage();
    await shopper.goto('/chat?dashboard=shop');
    const published = shopper.getByTestId('shop-storefront').getByRole('region', { name: headline });
    await expect(published.locator('img')).toHaveAttribute('src', '/api/shop/banner-images/' + replaced.image, { timeout: 90_000 });
    await expect.poll(() => published.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await shopper.setViewportSize({ width: 360, height: 800 });
    await shopper.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await published.screenshot({ path: info.outputPath('published-custom-banner-360.png') });
    await shopper.close();
    await form.locator('input[type=file]').locator('..').scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('custom-banner-editor.png') });
    await form.getByRole('button', { name: 'Remove image', exact: true }).click();
    await expect(banner.locator('img')).toHaveCount(0);
    await discard();
    await expect(banner.locator('img')).toHaveAttribute('src', new RegExp(replaced.image + '$'));
    await form.getByRole('button', { name: 'Remove image', exact: true }).click();
    await save();
    expect((await stored()).image).toBeUndefined();
    expect((await visitor.request.get('/api/shop/banner-images/' + replaced.image)).ok()).toBe(false);
    const current = await settings();
    const invalid = { ...replaced, image: 'data:image/png;base64,' + Buffer.from('broken image').toString('base64') };
    await admin('/api/admin/shop/storefront', { expectedRevision: current.revision, value: { sections: [invalid] } }, 400);
    expect((await settings()).revision).toBe(current.revision);
    if (original.storefront.value) {
        await admin('/api/admin/shop/storefront', { expectedRevision: current.revision, value: original.storefront.value });
    }
});

test('Shop admin publishes banner destinations, full shelves and shareable listings', async ({ browser }, info) => {
    const original = (await admin('/api/admin/shop/storefront')).storefront;
    let available = (await catalog()).items as { pluginId: string; name: string }[];
    // A fifth real listing makes the overflow link appear.
    for (const candidate of [{ id: CHARTS, name: 'Report Charts' }, { id: THEMES, name: 'Theme Pack' }]) {
        if (available.length >= 5) break;
        if (available.some(({ pluginId }) => pluginId === candidate.id)) continue;
        await openPage('/admin/shop/plugins', 'Plugins');
        await choose(candidate.name);
        if (candidate.id === THEMES) await dialog().getByRole('radio', { name: 'MIT', exact: true }).click();
        await addToShop().click();
        await addedAs(candidate.name);
        available = (await catalog()).items;
    }
    expect(available.length).toBeGreaterThan(4);
    const items = available.slice(0, 5).reverse();
    const target = items[4]!;
    const shelf = { kind: 'shelf', id: 'explore-studio', title: 'Explore the studio', subtitle: '', visible: true, source: { kind: 'manual', pluginIds: items.map((item) => item.pluginId) } };
    const short = { ...shelf, id: 'small-studio', title: 'Small studio', source: { kind: 'manual', pluginIds: [target.pluginId] } };
    const banner = { kind: 'banner', id: 'studio-highlight', visible: true, headline: 'Studio spotlight', artwork: 'shapes' };
    const pluginBanner = { ...banner, destination: { kind: 'plugin', pluginId: target.pluginId } };
    const webBanner = { ...banner, id: 'guide', headline: 'Read the guide', destination: { kind: 'url', url: 'https://example.org/guide' } };
    // Preserve the layout and assets already saved in this site.
    const kept = original.value?.sections ?? [];
    await admin('/api/admin/shop/storefront', { expectedRevision: original.revision, value: { sections: [{ ...webBanner, destination: { kind: 'url', url: 'javascript:alert(1)' } }] } }, 400);
    await admin('/api/admin/shop/storefront', { expectedRevision: original.revision, value: { sections: [...kept, shelf, short, banner, { ...banner, id: webBanner.id, headline: webBanner.headline }] } });
    await openPage('/admin/shop', 'Storefront');
    const editBanner = async (id: string) => {
        const editor = page.locator(`[data-banner="${id}"]`);
        await editor.getByRole('button', { name: / Banner(?: Hidden)?$/ }).click();
        return editor;
    };
    const spotlight = await editBanner(banner.id);
    await pick(spotlight.getByLabel('Banner link'), 'Plugin');
    await pick(spotlight.getByLabel('Plugin', { exact: true }), target.name);
    const guide = await editBanner(webBanner.id);
    await pick(guide.getByLabel('Banner link'), 'Custom URL');
    await guide.getByLabel('URL', { exact: true }).fill(webBanner.destination.url);
    await page.getByRole('button', { name: 'Save changes' }).click();
    await said('Saved. People see this in the Shop now.');
    const savedLayout = (await admin('/api/admin/shop/storefront')).storefront;

    const shopper = await visitor.newPage();
    const pluginPath = '/shop/' + encodeURIComponent(target.pluginId);
    const shelfPath = '/shop/shelves/' + shelf.id;
    await shopper.goto('/chat?dashboard=shop');
    const home = shopper.getByTestId('shop-storefront');
    const section = home.getByRole('region', { name: shelf.title, exact: true });
    await expect(section.getByRole('listitem')).toHaveCount(4, { timeout: 90_000 });
    await expect(section.getByRole('heading', { level: 4 })).toHaveText(items.slice(0, 4).map(({ name }) => name));
    await expect(home.getByRole('region', { name: short.title }).getByRole('link', { name: /See all/i })).toHaveCount(0);
    await expect(home.getByRole('link', { name: /read the guide/i })).toHaveAttribute('href', webBanner.destination.url);
    await expect(home.getByRole('link', { name: pluginBanner.headline, exact: true })).toHaveAttribute('href', pluginPath);
    await section.getByRole('link', { name: /See all/i }).click();
    await expect(shopper).toHaveURL(origin + shelfPath);
    await shopper.reload();
    await expect(shopper.getByRole('heading', { name: shelf.title, exact: true })).toBeVisible();
    const cards = shopper.locator('main').getByRole('link').filter({ hasText: target.name });
    await expect(cards.first()).toHaveAttribute('href', pluginPath);
    await shopper.screenshot({ path: info.outputPath('full-shelf.png') });
    await cards.first().click();
    await expect(shopper).toHaveURL(origin + pluginPath);
    await expect(shopper.getByRole('heading', { name: target.name, exact: true })).toBeVisible();
    await visitor.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await shopper.getByRole('button', { name: /Copy link/i }).click();
    expect(await shopper.evaluate(() => navigator.clipboard.readText())).toBe(origin + pluginPath);
    // The document never scrolls, so the shared page has to do it on a phone.
    const desktop = shopper.viewportSize();
    await shopper.setViewportSize({ width: 360, height: 560 });
    const listing = shopper.getByRole('main', { name: 'Shop listing' });
    await listing.hover();
    await shopper.mouse.wheel(0, 10_000);
    await expect(listing.getByText('Version', { exact: true })).toBeInViewport();
    expect(await listing.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await shopper.screenshot({ path: info.outputPath('shared-plugin-phone.png') });
    if (desktop) await shopper.setViewportSize(desktop);
    const guest = await browser.newContext({ baseURL: origin });
    const received = await guest.newPage();
    await received.goto(pluginPath);
    await expect.poll(() => new URL(received.url()).searchParams.get('next')).toBe(pluginPath);
    const login = await signIn(guest, '/api/basic-auth/sign-in', { email: 'workspace-e2e@example.test', password: 'DisposableWorkspaceE2e!123' });
    expect(login.ok()).toBe(true);
    await received.reload();
    await expect(received).toHaveURL(origin + pluginPath);
    await expect(received.getByRole('heading', { name: target.name, exact: true })).toBeVisible();
    await guest.close();

    const hidden = { sections: [...kept, { ...shelf, visible: false }, { ...pluginBanner, destination: { kind: 'plugin', pluginId: 'not-offered' } }] };
    const last = await admin('/api/admin/shop/storefront', { expectedRevision: savedLayout.revision, value: hidden });
    expect((await visitor.request.get('/api/shop/shelves/' + shelf.id)).status()).toBe(404);
    expect((await catalog()).storefront.sections.find((s: { id: string }) => s.id === banner.id)).not.toHaveProperty('destination');
    expect((await visitor.request.get('/api/shop/plugins/not-offered?listing=1')).status()).toBe(404);
    await admin('/api/admin/shop/storefront', { expectedRevision: last.revision, value: original.value ?? { sections: [] } });
    await shopper.close();
});

test('Shop admin settings are protected and survive damage', async ({}, info) => {
    // S4: a signed-in person who is not a site administrator.
    const headers = { origin, 'x-or3-admin-intent': 'admin' };
    const { storefront, taxonomy } = await admin('/api/admin/shop/storefront');
    for (const path of ['/api/admin/shop/storefront', '/api/admin/shop/offers', `/api/admin/shop/marketplace/${COLORS}`]) {
        expect([401, 403]).toContain((await visitor.request.get(path, { headers })).status());
    }
    for (const [path, data] of [
        ['/api/admin/shop/storefront', { expectedRevision: storefront.revision, value: storefront.value }],
        ['/api/admin/shop/categories', { expectedRevision: taxonomy.revision, value: taxonomy.value }],
        ['/api/admin/shop/offers', { action: 'unlist', pluginId: COLORS, expectedRevision: 1 }],
    ] as const) expect([401, 403]).toContain((await visitor.request.post(path, { headers, data })).status());

    // S5: an unknown tag. S3: a stale revision.
    const shelf = { kind: 'shelf', id: 'x', title: 'X', subtitle: '', visible: true, source: { kind: 'tag', id: 'missing' } };
    await admin('/api/admin/shop/storefront', { expectedRevision: storefront.revision, value: { sections: [shelf] } }, 400);
    await admin('/api/admin/shop/storefront', { expectedRevision: 0, value: storefront.value }, 409);

    // S6: a damaged file leaves the standard Shop open, and is reported instead of replaced.
    const file = join(root, 'admin/shop/storefront.json');
    const good = await readFile(file, 'utf8');
    await writeFile(file, '{');
    const open = await catalog();
    expect(open.storefront).toBeNull();
    expect(open.items.length).toBeGreaterThan(0);
    await admin('/api/admin/shop/storefront', { expectedRevision: storefront.revision, value: storefront.value }, 409);
    await page.goto('/admin/shop');
    await expect(page.getByRole('alert')).toContainText('damaged', { timeout: 90_000 });
    expect(await readFile(file, 'utf8')).toBe('{');
    await writeFile(file, good);
    expect((await catalog()).storefront).not.toBeNull();

    for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        for (const width of [1440, 360]) {
            await page.setViewportSize({ width, height: 900 });
            for (const [path, heading, ready] of [
                ['/admin/shop', 'Storefront', page.getByRole('region', { name: 'Shop preview' })],
                ['/admin/shop/plugins', 'Plugins', row(COLORS)],
                ['/admin/shop/categories', 'Categories and tags', row(NOTES)],
            ] as const) {
                await openPage(path, heading);
                if (path.endsWith('categories')) await page.locator('[data-group]').filter({ hasText: 'Food' }).click();
                await expect(ready).toBeVisible({ timeout: 60_000 });
                expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), path).toBeLessThanOrEqual(0);
                await page.screenshot({ path: info.outputPath(`${heading.toLowerCase().replaceAll(' ', '-')}-${colorScheme}-${width}.png`), fullPage: true });
            }
            await page.goto('/admin/shop/plugins');
            await page.getByRole('button', { name: 'More actions for Color Cards' }).click();
            await page.getByRole('menuitem', { name: 'Edit listing' }).click();
            await expect(dialog().getByRole('region', { name: 'License text' })).toBeVisible();
            await page.screenshot({ path: info.outputPath(`edit-listing-${colorScheme}-${width}.png`) });
            await page.keyboard.press('Escape');
            await expect(dialog()).toBeHidden();
        }
    }

    // S10: with the Shop closed, visitors are refused and the editor still works.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/admin/features');
    await page.getByRole('switch', { name: 'Shop', exact: true }).click();
    const written = page.waitForResponse((response) => response.url().endsWith('/api/admin/system/config/write') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Save changes' }).click();
    expect((await written).ok()).toBe(true);
    expect((await visitor.request.get('/api/shop/catalog')).status()).toBe(404);
    await openPage('/admin/shop', 'Storefront');
    await expect(page.getByText('The Shop is closed, so nobody sees this yet.')).toBeVisible();
    await page.locator('[data-banner="banner"]').getByRole('button', { name: / Banner(?: Hidden)?$/ }).click();
    await page.getByLabel('Headline').fill('Opening soon');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await said('Saved. People see this when the Shop opens.');
    expect((await visitor.request.get('/api/shop/catalog')).status()).toBe(404);
});
