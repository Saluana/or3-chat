import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

/*
 * The Shop, end to end: a signed local marketplace, the normal install path, real accounts,
 * billing records and browser. Case numbers refer to planning/or3-shop/failure-cases.md.
 */
const root = process.env.OR3_WORKSPACE_CLOUD_E2E_DIR ?? '';
if (dirname(resolve(root)) !== resolve(tmpdir()) || !/^or3-workspace-cloud-e2e-[a-zA-Z0-9]+$/.test(basename(root))) {
    throw new Error('Use bun run test:e2e:shop with its disposable site.');
}
const shopFile = (...parts: string[]) => join(root, 'admin', 'shop', ...parts);
const libraryFile = (userId: string) => shopFile('users', `${createHash('sha256').update(userId).digest('hex')}.json`);
const QUICK_NOTES = 'shop.quick-notes';
const REPORT = 'shop.report-builder';
const COLORS = 'shop.color-cards';
const CALENDAR = 'shop.calendar-helper';

test.describe.configure({ mode: 'serial', timeout: 240_000 });

interface Person { context: BrowserContext; api: APIRequestContext; id: string; email: string; workspaceId: string; homeWorkspaceId: string }
interface ShopItem { pluginId: string; action: string; offerRevision: number; inLibrary: boolean; owned: boolean; enabledHere: boolean; externalCostNote: string | null; planEndsAt: number | null }

let origin = '';
let adminPage: Page;
let owner: Person;
let billing: Database.Database;
let site: Database.Database | undefined;
const buyerIdentityPath = join(root, 'shop-buyer.sha256');
const buyerIdentity = ({ id, workspaceId }: Person) =>
    createHash('sha256').update(JSON.stringify([id, workspaceId])).digest('hex');
const people: Person[] = [];
const userHeaders = () => ({ origin, 'x-or3-cloud-intent': 'mutation' });
const adminHeaders = () => ({ origin, 'x-or3-admin-intent': 'admin' });

async function json<T = any>(response: { ok(): boolean; status(): number; text(): Promise<string>; url(): string }, status?: number): Promise<T> {
    const body = await response.text();
    if (status === undefined) expect(response.ok(), `${response.url()} ${response.status()} ${body}`).toBe(true);
    else expect(response.status(), `${response.url()} ${body}`).toBe(status);
    return JSON.parse(body);
}
// The dev server closes idle connections after five seconds, which can race a read that reuses one.
const admin = async <T = any>(path: string, data?: object, status?: number): Promise<T> =>
    json<T>(data ? await adminPage.request.post(path, { headers: adminHeaders(), data }) : await adminPage.request.get(path, { maxRetries: 1 }), status);

async function register(browser: Browser, name: string): Promise<Person> {
    const context = await browser.newContext({ baseURL: origin });
    const email = `shop-${name}@example.test`;
    const password = 'DisposableShop!123';
    const registered = await context.request.post('/api/basic-auth/register', { headers: userHeaders(), data: { email, password, confirmPassword: password } });
    expect(registered.ok(), await registered.text()).toBe(true);
    const { session } = await json(await context.request.get('/api/auth/session'));
    const person = { context, api: context.request, id: session.user.id, email, workspaceId: session.workspace.id, homeWorkspaceId: session.workspace.id };
    people.push(person);
    return person;
}
// Screen journeys restart the disposable host and browser after the signed installation phase.
async function existingPerson(name: string): Promise<Person> {
    const email = 'shop-' + name + '@example.test';
    const current = people.find(person => person.email === email);
    if (current) return current;
    const context = await owner.context.browser()!.newContext({ baseURL: origin });
    await json(await context.request.post('/api/basic-auth/sign-in', {
        headers: userHeaders(), data: { email, password: 'DisposableShop!123' },
    }));
    const { session } = await json(await context.request.get('/api/auth/session'));
    const person = { context, api: context.request, id: session.user.id, email,
        workspaceId: session.workspace.id, homeWorkspaceId: session.workspace.id };
    people.push(person);
    return person;
}
const addMember = (person: Person, workspaceId: string, role: 'owner' | 'editor' | 'viewer') =>
    admin('/api/admin/workspace/members/upsert', { emailOrProviderId: person.email, role, workspaceId });
async function switchTo(person: Person, workspaceId: string) {
    await json(await person.api.post('/api/workspaces/active', { headers: userHeaders(), data: { id: workspaceId } }));
    person.workspaceId = workspaceId;
}
function setPlan(userId: string, state: 'expired' | 'paid', until = Date.now() + 86_400_000) {
    const changed = state === 'paid'
        ? billing.prepare("UPDATE billing_accounts SET subscription_status = 'active', paid_until = ?, trial_ends_at = 0 WHERE user_id = ?").run(until, userId)
        : billing.prepare("UPDATE billing_accounts SET subscription_status = '', paid_until = 0, trial_ends_at = 1 WHERE user_id = ?").run(userId);
    expect(changed.changes).toBe(1);
}
async function startPlanRecord(person: Person) {
    await json(await person.api.get('/api/billing/status'));
}

const runtime = async (person: Person) => json(await person.api.get('/api/plugins/runtime-manifest'));
async function expectReady(person: Person, pluginId: string) {
    const entry = (await runtime(person)).runtime[pluginId];
    expect(entry?.descriptorStatus, `${person.email} ${JSON.stringify(entry)}`).toBe('ready');
}
const plugin = async (person: Person, id: string) => (await json<{ plugin: ShopItem }>(await person.api.get(`/api/shop/plugins/${id}`))).plugin;
const getPlugin = (person: Person, id: string, offerRevision: number, requestId = randomUUID(), workspaceId = person.workspaceId) =>
    person.api.post(`/api/shop/plugins/${id}/get`, { headers: userHeaders(), data: { workspaceId, offerRevision, requestId } });

async function adminOffer(id: string) {
    return (await admin('/api/admin/shop/offers')).plugins.find((entry: { pluginId: string }) => entry.pluginId === id);
}
async function reviewed(id: string) {
    const { release } = await adminOffer(id);
    return {
        authoritySha256: release.authoritySha256, licenseTextSha256: release.license.textSha256,
        licenseExpression: release.license.expression, releaseId: release.releaseId, packageTreeSha256: release.packageTreeSha256,
    };
}
async function changeOffer(id: string, change: Record<string, unknown>, status?: number) {
    const current = await adminOffer(id);
    const listing = change.action === 'list' || change.action === 'preview' ? { featured: false, licenseConfirmed: false, ...(await reviewed(id)) } : {};
    return admin('/api/admin/shop/offers', { pluginId: id, expectedRevision: current.offer?.revision ?? 0, ...listing, ...change }, status);
}

/** The same approve, download, consent, browser check and promotion steps an administrator uses. */
async function install(pluginId: string, version: string) {
    const release = await admin(`/api/admin/plugins/site-catalog/${pluginId}?version=${version}`);
    await admin('/api/admin/plugins/site-catalog', {
        pluginId, action: 'approve', version, expectedRevision: release.current?.revision ?? 0,
        expectedReleaseId: release.releaseId, expectedPackageTreeSha256: release.packageTreeSha256, expectedAuthoritySha256: release.authoritySha256,
    });
    await admin(`/api/admin/plugins/packages/${pluginId}/grants`, {
        approvedGrants: release.requestedGrants, expectedPackageDigest: release.packageTreeSha256, expectedAuthoritySha256: release.authoritySha256,
        version, workspaceId: owner.workspaceId,
    });
    const started = await admin('/api/admin/plugins/acquisitions', { pluginId, version, workspaceId: owner.workspaceId });
    const id = started.operation.operationId;
    for (let attempt = 0; attempt < 60; attempt++) {
        const { operation } = await admin(`/api/admin/plugins/acquisitions/${id}/status`);
        if (operation.status === 'completed') return;
        if (operation.failure?.code === 'setup-required' && pluginId === 'shop.project-labels') {
            const plan = await json(await owner.api.get(`/api/plugins/${pluginId}/setup-plan?operationId=${id}`));
            await json(await owner.api.post(`/api/plugins/${pluginId}/setup-values`, {
                headers: { ...userHeaders(), 'x-or3-plugin-intent': 'plugin' },
                data: { values: { label: 'Site catalog' }, operationId: id, expectedPackageDigest: plan.packageDigest, expectedRevision: plan.setupRevision },
            }));
            await admin(`/api/admin/plugins/acquisitions/${id}/retry`, {});
            continue;
        }
        if (operation.failure?.code === 'client-canary-pending') {
            const issued = await admin(`/api/admin/plugins/packages/${pluginId}/canary`, { workspaceId: owner.workspaceId });
            if (!issued.ok) {
                expect(issued.clientCanary, JSON.stringify(issued)).toBeTruthy();
                const outcome = await adminPage.evaluate(async (ticket) => {
                    const path = performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname)
                        .find((name) => name.endsWith('/plugins/portable-clients.client.ts'))!;
                    const { reportCandidateClientCanary } = await import(path.replace('/plugins/portable-clients.client.ts', '/composables/plugins/portable-canary.ts'));
                    return reportCandidateClientCanary(ticket);
                }, issued.clientCanary.ticket);
                expect(outcome.status, JSON.stringify(outcome)).toBe('passed');
            }
            await admin(`/api/admin/plugins/acquisitions/${id}/retry`, {});
            continue;
        }
        if (operation.status !== 'running' && operation.status !== 'pending') throw new Error(`${pluginId}: ${JSON.stringify(operation)}`);
        await new Promise((done) => setTimeout(done, 500));
    }
    throw new Error(`${pluginId} did not install`);
}

/** The administrator's ordinary multi-workspace rollout, without any Shop listing. */
async function turnOnFor(pluginId: string, workspaceIds: string[], includeFutureWorkspaces = false) {
    let { preview } = await admin('/api/admin/plugins/rollouts', {
        pluginId, selection: { kind: 'selected', workspaceIds }, enabled: true, includeFutureWorkspaces,
    });
    const { id } = preview;
    for (const step of ['start', 'continue']) {
        await admin(`/api/admin/plugins/rollouts/${id}/${step}`, { expectedRevision: preview.revision });
        preview = (await admin(`/api/admin/plugins/rollouts/${id}`)).operation;
    }
}

test.beforeAll(async ({ browser }, info) => {
    origin = info.project.use.baseURL!;
    if (process.env.OR3_BILLING_SQLITE_PATH) {
        billing = new Database(process.env.OR3_BILLING_SQLITE_PATH);
    }
    const context = await browser.newContext({ baseURL: origin });
    const signedIn = await context.request.post('/api/basic-auth/sign-in', { headers: userHeaders(), data: { email: 'workspace-e2e@example.test', password: 'DisposableWorkspaceE2e!123' } });
    expect(signedIn.ok(), await signedIn.text()).toBe(true);
    const { session } = await json(await context.request.get('/api/auth/session'));
    owner = { context, api: context.request, id: session.user.id, email: 'workspace-e2e@example.test', workspaceId: session.workspace.id, homeWorkspaceId: session.workspace.id };
    people.push(owner);
    adminPage = await context.newPage();
    await admin('/api/admin/auth/login', { username: 'workspace-e2e-admin', password: 'DisposableAdminE2e!123' });
});
test.afterAll(async () => {
    site?.close();
    billing?.close();
    for (const person of people) await person.context.close();
});

test('installs signed plugins and lists them under their licenses', async () => {
    await adminPage.goto('/chat');
    await expect(adminPage.getByRole('button', { name: 'Dashboard', exact: true })).toBeVisible({ timeout: 90_000 });
    for (const id of [QUICK_NOTES, REPORT, COLORS, CALENDAR]) await install(id, '1.0.0');

    // A1: installed plugins without an offer keep the existing rules.
    expect((await json(await owner.api.get('/api/shop/catalog'))).items).toEqual([]);

    // L7: the server refuses, whatever the page shows.
    const plan = { kind: 'plan' };
    const free = { kind: 'free' };
    expect((await changeOffer(COLORS, { action: 'list', terms: plan, licenseConfirmed: true }, 400)).data.code).toBe('must_be_free');
    expect((await changeOffer(CALENDAR, { action: 'list', terms: plan }, 400)).data.code).toBe('license_confirmation');
    await changeOffer(COLORS, { action: 'list', terms: free, featured: true });
    await changeOffer(CALENDAR, { action: 'list', terms: plan, licenseConfirmed: true });
    await changeOffer(QUICK_NOTES, { action: 'list', terms: free });
    const items: ShopItem[] = (await json(await owner.api.get('/api/shop/catalog'))).items;
    expect(items.map((item) => item.pluginId).sort()).toEqual([CALENDAR, COLORS, QUICK_NOTES].sort());
    expect(items.find((item) => item.pluginId === CALENDAR)!.externalCostNote).toContain('Service B');
});

test('leaving a listing during Get finishes setup and refreshes a cached My plugins tab', async ({ browser }, info) => {
    const buyer = await register(browser, 'navigate');
    const page = await buyer.context.newPage();
    const pane = page.getByTestId('shop-pane');
    await page.goto('/chat?dashboard=my-plugins');
    await expect(pane.getByTestId('shop-library-empty')).toBeVisible({ timeout: 90_000 });
    await page.getByRole('button', { name: 'Plugins', exact: true }).click();
    await page.getByTestId('sidebar-inner').getByRole('button', { name: 'Shop', exact: true }).click();
    await expect(page.getByRole('tab', { name: 'My plugins', exact: true })).toHaveCount(1);
    await pane.getByRole('searchbox').fill('Color Cards');
    await pane.getByRole('button', { name: 'Color Cards', exact: true }).click();

    let resume!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; });
    const claim = '**/api/shop/plugins/shop.color-cards/get';
    await page.route(claim, async route => {
        await held;
        await route.continue();
    }, { times: 1 });
    const requested = page.waitForRequest(claim);
    try {
        await pane.getByRole('button', { name: 'Get: Color Cards' }).click();
        await requested;
        await pane.getByRole('button', { name: 'Shop', exact: true }).click();
        await expect(pane.getByTestId('shop-plugin-page')).toHaveCount(0);
        await pane.getByTestId('shop-open-library').click();
        await expect(pane.getByTestId('shop-library-empty')).toBeVisible();
    } finally { resume(); }
    await expect.poll(async () => (await plugin(buyer, COLORS)).enabledHere, { timeout: 15_000 }).toBe(true);
    await expect(pane.getByRole('button', { name: 'Open: Color Cards' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'My plugins', exact: true })).toHaveCount(1);
    await page.screenshot({ path: info.outputPath('shop-return-after-get.png') });
    await page.close();
});

test('populated Shop serves all categories and counts retained claims', async ({}, info) => {
    // Seed the disposable host directly so setup time and admin write throttles stay out of the measurements.
    const buyer = await existingPerson('navigate');
    const offer = { pluginId: QUICK_NOTES, expectedRevision: (await adminOffer(QUICK_NOTES)).offer.revision,
        ...await reviewed(QUICK_NOTES), action: 'preview', terms: { kind: 'plan' }, featured: false, licenseConfirmed: false };
    const baseline = await admin('/api/admin/shop/offers', offer);
    const categories = (await admin('/api/admin/shop/storefront')).taxonomy.value.categories;
    while (categories.length < 60) categories.push({ id: 'group-' + categories.length, name: 'Group ' + categories.length });
    const plugins: Record<string, { categoryId: string; tagIds: string[] }> = {};
    const now = Date.now();
    const record = { schemaVersion: 1, revision: 1, updatedAt: now, updatedBy: 'benchmark' };
    const created: string[] = [];
    async function seed(path: string, value: object) {
        await writeFile(path, JSON.stringify(value), { flag: 'wx' });
        created.push(path);
    }
    await mkdir(shopFile('listings'), { recursive: true });
    await mkdir(shopFile('users'), { recursive: true });
    try {
        for (let i = 0; i < 500; i++) {
            const kind = i % 3 ? 'prompt' : 'connector';
            const id = kind + '.sample-' + i.toString(16).padStart(8, '0');
            plugins[id] = { categoryId: categories[i % categories.length].id, tagIds: [] };
            const content = {
                kind, name: 'Sample ' + i, summary: 'A sample for browsing and filtering.', publisherName: 'Sample',
                description: 'Description. '.repeat(100), icon: 'lucide:book-open', externalCostNote: null,
                ...(kind === 'prompt' ? { text: 'Write a report. '.repeat(500) }
                    : { connector: { url: 'https://example.com/mcp/' + i, signIn: 'none' } }),
            };
            await seed(shopFile('listings', id + '.json'), { ...record, id, listed: true, listedAt: now, requestId: randomUUID(), content });
            const userId = 'sample-' + i;
            await seed(libraryFile(userId), { schemaVersion: 1, revision: 1, userId, items: [{
                pluginId: QUICK_NOTES, addedAt: now, hidden: false,
                grants: [{ id: randomUUID(), kind: 'free', reference: null, startsAt: now, endsAt: null, revokedAt: null }],
            }] });
        }
        await seed(shopFile('categories.json'), { ...record, taxonomy: { categories, tags: [], plugins } });

        const timings: Record<string, number[]> = {};
        async function measure<T>(name: string, request: () => Promise<T>) {
            const start = performance.now();
            const result = await request();
            (timings[name] ??= []).push(Math.round((performance.now() - start) * 10) / 10);
            return result;
        }
        async function read(query = '') {
            return json(await owner.api.get('/api/shop/catalog' + query));
        }
        const first = await measure('coldCatalog', read);
        expect(first.total).toBe(503);
        expect(first.categoryPreviews).toHaveLength(60);
        for (let i = 0; i < 20; i++) {
            expect(await measure('warmCatalog', () => read())).toMatchObject({ total: 503 });
            expect(await measure('search', () => read('?search=Sample&page=2'))).toMatchObject({ total: 500, page: 2 });
            expect(await measure('library', async () => json(await buyer.api.get('/api/shop/library')))).toMatchObject({
                complete: true, items: [{ pluginId: COLORS, enabledHere: true }],
            });
        }
        for (let i = 0; i < 5; i++) {
            expect(await measure('paidPreview', () => admin('/api/admin/shop/offers', offer))).toMatchObject({ kept: baseline.kept + 500 });
        }
        await writeFile(info.outputPath('shop-scale.json'), JSON.stringify({
            listings: first.total, categories: first.categoryPreviews.length, syntheticLibraries: 500, existingOwners: baseline.kept,
            catalogBytes: Buffer.byteLength(JSON.stringify(first)), timingsMs: timings,
        }, null, 2));
    } finally {
        for (const path of created) await rm(path);
    }
});

/** Every address that could hand a plugin's code or powers to this person. */
async function addresses(person: Person, pluginId: string) {
    const manifest = await runtime(owner);
    const descriptor = manifest.runtime[pluginId].descriptor;
    const { packageDigest } = descriptor.artifact;
    return {
        file: (await person.api.get(`/api/plugins/packages/${pluginId}/${packageDigest}/client.mjs`)).status(),
        activation: (await person.api.post('/api/plugins/isolation/activation', { headers: { ...userHeaders(), 'x-or3-plugin-intent': 'plugin' }, data: { pluginId } })).status(),
    };
}

test('keeps everyone who could use a free plugin when it moves into the plan', async ({ browser }) => {
    const [member, quiet, viewer, late, after] = [
        await register(browser, 'member'), await register(browser, 'quiet'), await register(browser, 'viewer'),
        await register(browser, 'late'), await register(browser, 'after'),
    ];
    const shared = owner.workspaceId;
    for (const person of [member, quiet]) await addMember(person, shared, 'editor');
    await addMember(viewer, shared, 'viewer');
    // K5: a workspace rule already keeps viewers out, so they have nothing to keep.
    await admin('/api/admin/plugins/workspace-settings', { workspaceId: shared, pluginId: REPORT, settings: { access: { requiredWorkspaceRoles: ['owner', 'editor'] } } });
    // K3: the same person has the plugin in two workspaces.
    await turnOnFor(REPORT, [shared, member.workspaceId], true);
    await expectReady(owner, REPORT);
    const legacy = await publishTemplate('shop-unmanaged', { plugins: [REPORT] });
    const needs = await json(await owner.api.get(`/api/workspace-templates/public/${legacy.slug}/plugins`));
    expect(needs.items).toEqual([expect.objectContaining({ name: 'Report Builder', optional: false, terms: null })]);
    const unmanaged = await applyTemplate(owner, legacy.slug, needs.terms);
    expect(unmanaged.warnings).toEqual([]);
    await expectReady(owner, REPORT);
    expect(existsSync(libraryFile(owner.id))).toBe(false);
    const defaults = await admin('/api/admin/plugins/rollouts', {
        pluginId: REPORT, selection: { kind: 'new-only' }, enabled: false, includeFutureWorkspaces: true,
    });
    await admin(`/api/admin/plugins/rollouts/${defaults.preview.id}/start`, { expectedRevision: defaults.preview.revision });
    await switchTo(owner, shared);
    for (const person of [member, quiet, viewer, late, after]) await startPlanRecord(person);
    // K8: this member has never started a plan or trial.
    billing.prepare('DELETE FROM billing_accounts WHERE user_id = ?').run(quiet.id);
    billing.prepare('DELETE FROM billing_trial_decisions WHERE user_id = ?').run(quiet.id);

    const terms = { kind: 'plan' };
    expect((await changeOffer(REPORT, { action: 'preview', terms }, 400)).data.code).toBe('license_choice');
    expect((await changeOffer(REPORT, {
        action: 'preview', terms, selectedAlternative: 'LicenseRef-OR3-Free-To-Users-1.0',
    }, 400)).data.code).toBe('must_be_free');
    const selectedAlternative = 'GPL-3.0-only';
    const preview = await changeOffer(REPORT, { action: 'preview', terms, selectedAlternative });
    expect(preview.kept).toBe(3);
    expect(billing.prepare('SELECT COUNT(*) AS n FROM billing_accounts WHERE user_id = ?').get(quiet.id)).toEqual({ n: 0 });
    expect((await adminOffer(REPORT)).offer).toBeNull();

    // K6: an unreadable member list changes nothing.
    // Keep the fixture connection through the last write. Closing it here can
    // unlink the WAL if the dev server lost its file locks, losing later writes on restart.
    site = new Database(process.env.OR3_SQLITE_DB_PATH!, { fileMustExist: true });
    const review = await reviewed(REPORT);
    try {
        site.exec('ALTER TABLE workspace_members RENAME TO workspace_members_hidden');
        const refused = await adminPage.request.post('/api/admin/shop/offers', { headers: adminHeaders(), data: {
            action: 'list', pluginId: REPORT, expectedRevision: 0, terms, selectedAlternative, featured: false, licenseConfirmed: false, ...review,
        } });
        expect(refused.ok()).toBe(false);
    } finally {
        site.exec('ALTER TABLE workspace_members_hidden RENAME TO workspace_members');
    }
    expect((await adminOffer(REPORT)).offer).toBeNull();

    // K7: a list left behind by a stopped process has no effect, and the retry works.
    await mkdir(shopFile('kept'), { recursive: true });
    await writeFile(shopFile('kept', `${randomUUID()}.json`), '{"schemaVersion":1,"unfinished":');
    // K4: someone joins between the preview and the confirmation.
    await addMember(late, shared, 'editor');
    const listed = await changeOffer(REPORT, { action: 'list', terms, selectedAlternative });
    expect(listed.kept).toBe(4);
    expect(listed.offer.license).toMatchObject({ basis: 'open-source', selectedAlternative });
    const charts = 'shop.report-charts';
    await install(charts, '1.0.0');
    await turnOnFor(charts, [shared]);
    await changeOffer(charts, { action: 'list', terms });
    // K10: someone joins afterwards.
    await addMember(after, shared, 'editor');

    for (const person of [member, quiet, late, after, viewer]) {
        await switchTo(person, shared);
        await startPlanRecord(person);
        setPlan(person.id, 'expired');
    }
    // K1, K2: kept people use it without a plan, including one who never opened it.
    for (const person of [member, quiet, late]) {
        await expectReady(person, REPORT);
        expect(await addresses(person, REPORT), person.email).toEqual({ file: 200, activation: 200 });
        expect(await plugin(person, REPORT)).toMatchObject({ owned: true, action: 'open' });
    }
    // A3, A5, A11: no plan, no kept right, or a workspace rule. Every address refuses.
    for (const [person, reason] of [[after, 'plan-required'], [viewer, 'insufficient-role']] as const) {
        const entry = (await runtime(person)).runtime[REPORT];
        expect(entry.descriptorStatus, JSON.stringify(entry)).not.toBe('ready');
        expect(JSON.stringify(entry)).toContain(reason);
        expect(await addresses(person, REPORT)).toEqual({ file: 403, activation: 403 });
    }
    expect((await plugin(after, REPORT)).action).toBe('upgrade');
    const summary = '/api/plugins/' + charts + '/summary';
    expect(await json(await member.api.get(summary))).toEqual({ title: 'Report summary' });
    expect((await after.api.get(summary)).status()).toBe(403);
    await changeOffer(charts, { action: 'unlist' });
    // A4: the plan itself opens it, and says when that ends.
    setPlan(after.id, 'paid');
    await expectReady(after, REPORT);
    expect((await plugin(after, REPORT)).planEndsAt).toBeGreaterThan(Date.now());
    setPlan(after.id, 'expired');

    // K9: later edits and unlisting never drop what people kept.
    await changeOffer(REPORT, { action: 'unlist' });
    await expectReady(member, REPORT);
    expect(JSON.stringify((await runtime(after)).runtime[REPORT])).toContain('plan-required');
    // What they kept is theirs in another workspace too, even while it is unlisted.
    expect((await json(await late.api.get('/api/shop/library'))).items.map((item: ShopItem) => item.pluginId)).toEqual([REPORT, charts]);
    await switchTo(late, late.homeWorkspaceId);
    expect((await plugin(late, REPORT)).enabledHere).toBe(false);
    expect((await turnOn(late, REPORT)).setup).toBe('enabled');
    await expectReady(late, REPORT);
    await changeOffer(REPORT, { action: 'list', terms, selectedAlternative });
    await expectReady(quiet, REPORT);
});

const marketplace = (online: boolean) => adminPage.request.post(`${process.env.OR3_MARKETPLACE_REGISTRY_ORIGIN}/test/online`, { data: String(online), ignoreHTTPSErrors: true });
const turnOn = async (person: Person, id: string) =>
    json(await person.api.post(`/api/shop/plugins/${id}/enable`, { headers: userHeaders(), data: { workspaceId: person.workspaceId } }));

test('saves a claim once and only to the right person and workspace', async ({ browser }) => {
    // No plan and no trial: free plugins are still for everyone.
    const buyer = await register(browser, 'buyer');
    await writeFile(buyerIdentityPath, buyerIdentity(buyer));
    await startPlanRecord(buyer);
    setPlan(buyer.id, 'expired');
    const before = await plugin(buyer, COLORS);
    expect(before).toMatchObject({ action: 'get-free', inLibrary: false });

    // O2: the terms moved on since this page was opened.
    await changeOffer(COLORS, { action: 'list', terms: { kind: 'free' }, featured: true });
    expect((await json(await getPlugin(buyer, COLORS, before.offerRevision), 409)).data.code).toBe('terms_changed');
    expect(existsSync(libraryFile(buyer.id))).toBe(false);
    // O6: the page was showing a different workspace.
    const { offerRevision } = await plugin(buyer, COLORS);
    expect((await json(await getPlugin(buyer, COLORS, offerRevision, randomUUID(), owner.workspaceId), 409)).data.code).toBe('workspace_changed');

    // O1: two tabs at once.
    const requests = [randomUUID(), randomUUID()] as const;
    const [one, two] = await Promise.all([
        getPlugin(buyer, COLORS, offerRevision, requests[0]),
        getPlugin(buyer, COLORS, offerRevision, requests[1]),
    ]);
    expect([(await json(one)).plugin.inLibrary, (await json(two)).plugin.inLibrary]).toEqual([true, true]);
    const saved = JSON.parse(await readFile(libraryFile(buyer.id), 'utf8'));
    expect(saved.items).toHaveLength(1);
    expect(saved.items[0].grants).toHaveLength(1);
    expect((await turnOn(buyer, COLORS)).setup).toBe('enabled');
    expect((await runtime(buyer)).enabledPluginIds.filter((id: string) => id === COLORS)).toHaveLength(1);
    await expectReady(buyer, COLORS);

    // O3: both accepted requests can be replayed after the listing changes.
    await changeOffer(COLORS, { action: 'list', terms: { kind: 'free' } });
    for (const requestId of requests) {
        expect((await json(await getPlugin(buyer, COLORS, offerRevision, requestId))).plugin.inLibrary).toBe(true);
    }

    // O7, O8: hiding is personal and changes nothing else.
    await json(await buyer.api.post(`/api/shop/plugins/${COLORS}/hide`, { headers: userHeaders(), data: { workspaceId: buyer.workspaceId, hidden: true } }));
    expect(await json(await buyer.api.get('/api/shop/library'))).toMatchObject({
        items: [], hiddenItems: [{ pluginId: COLORS, enabledHere: true }],
    });
    expect(await plugin(buyer, COLORS)).toMatchObject({ owned: true, enabledHere: true, action: 'open' });
    await json(await buyer.api.post(`/api/shop/plugins/${COLORS}/hide`, { headers: userHeaders(), data: { workspaceId: buyer.workspaceId, hidden: false } }));
    expect((await json(await buyer.api.get('/api/shop/library'))).items).toHaveLength(1);

    // O10: using something a workspace already has does not make it yours.
    const guest = await register(browser, 'guest');
    await addMember(guest, buyer.workspaceId, 'editor');
    await switchTo(guest, buyer.workspaceId);
    expect(await plugin(guest, COLORS)).toMatchObject({ action: 'open', inLibrary: false, owned: false });

    // A member sees the owner requirement before saving, and never starts a rollout.
    const memberPage = await guest.context.newPage();
    let enabled = false;
    memberPage.on('request', request => {
        if (request.url().endsWith('/' + QUICK_NOTES + '/enable')) enabled = true;
    });
    await memberPage.goto('/chat?dashboard=shop&plugin=' + QUICK_NOTES);
    const message = memberPage.getByTestId('shop-action-message');
    await expect(message).toContainText('Only a workspace owner', { timeout: 90_000 });
    await memberPage.getByRole('button', { name: 'Get: Quick Notes' }).click();
    await expect(message).toContainText('Saved to My plugins. Only a workspace owner');
    expect(await plugin(guest, QUICK_NOTES)).toMatchObject({ action: 'ask-owner', inLibrary: true, enabledHere: false });
    expect(enabled).toBe(false);
    await memberPage.close();

    // O4: the claim survives a setup that could not finish.
    await marketplace(false);
    const { offerRevision: notes } = await plugin(buyer, QUICK_NOTES);
    expect(await json(await getPlugin(buyer, QUICK_NOTES, notes))).toMatchObject({ setup: 'retry', plugin: { inLibrary: true, owned: true, action: 'turn-on' } });
    expect((await json(await buyer.api.get('/api/shop/catalog'))).items.length).toBeGreaterThan(0);
    await marketplace(true);
    // O5: an administrator withdraws approval before the retry.
    await changeOffer(QUICK_NOTES, { action: 'withdraw' });
    expect(await turnOn(buyer, QUICK_NOTES)).toMatchObject({ setup: 'needs-approval', plugin: { owned: true, action: 'needs-approval' } });
    await changeOffer(QUICK_NOTES, { action: 'list', terms: { kind: 'free' } });
    expect((await turnOn(buyer, QUICK_NOTES)).setup).toBe('enabled');

    // A plan plugin joins the library without becoming a lasting right.
    expect((await plugin(buyer, CALENDAR)).action).toBe('upgrade');
    setPlan(buyer.id, 'paid');
    const { offerRevision: calendar } = await plugin(buyer, CALENDAR);
    expect(await json(await getPlugin(buyer, CALENDAR, calendar))).toMatchObject({ setup: 'enabled', plugin: { inLibrary: true, owned: false } });
    setPlan(buyer.id, 'expired');
    expect((await plugin(buyer, CALENDAR)).action).toBe('upgrade');
    expect((await turnOn(buyer, CALENDAR)).setup).toBe('locked');
    expect(await plugin(buyer, COLORS)).toMatchObject({ action: 'open' });
});

test('contains damaged records and pauses for changed license text', { tag: '@shop-catalog' }, async ({ browser }) => {
    const buyer = await existingPerson('buyer');
    expect(buyerIdentity(buyer), 'Buyer and active workspace must survive restart').toBe(await readFile(buyerIdentityPath, 'utf8'));
    const after = await existingPerson('after');
    expect(after.workspaceId).toBe(owner.workspaceId);
    // A2: one damaged offer refuses only its own plugin.
    const offerPath = shopFile('offers', `${CALENDAR}.json`);
    const offer = await readFile(offerPath, 'utf8');
    setPlan(buyer.id, 'paid');
    await writeFile(offerPath, '{"terms":');
    expect(JSON.stringify((await runtime(buyer)).runtime[CALENDAR])).toContain('shop-unavailable');
    await expectReady(buyer, COLORS);
    await expectReady(buyer, QUICK_NOTES);
    expect((await adminOffer(CALENDAR)).problem).toBe('damaged');
    expect((await json(await buyer.api.get('/api/shop/catalog'))).items.some((item: ShopItem) => item.pluginId === CALENDAR)).toBe(false);
    await writeFile(offerPath, offer);
    await expectReady(buyer, CALENDAR);

    // A7, O9: an unreadable library is never treated as "does not own it", and is never overwritten.
    await mkdir(shopFile('users'), { recursive: true });
    await writeFile(libraryFile(after.id), 'damaged');
    expect((await plugin(after, REPORT)).action).toBe('cannot-check');
    const colors = await plugin(after, COLORS);
    expect((await json(await getPlugin(after, COLORS, colors.offerRevision), 503)).data.code).toBe('cannot_check');
    expect(await readFile(libraryFile(after.id), 'utf8')).toBe('damaged');
    expect((await json(await after.api.get('/api/shop/library'))).complete).toBe(false);
    // A8: a current plan is enough on its own.
    setPlan(after.id, 'paid');
    await expectReady(after, REPORT);
    setPlan(after.id, 'expired');
    await rm(libraryFile(after.id));

    // L6: same license name, different words. New adds wait, owners carry on.
    await adminPage.goto('/chat');
    await expect(adminPage.getByRole('button', { name: 'Dashboard', exact: true })).toBeVisible();
    await install(QUICK_NOTES, '1.1.0');
    expect((await adminOffer(QUICK_NOTES)).offer.review).toBe('license');
    await adminPage.goto('/admin/plugins?scope=shop');
    await expect(adminPage).toHaveURL(/\/admin\/shop\/plugins$/);
    await expect(adminPage.locator('html')).toHaveAttribute('data-or3-booted', '', { timeout: 90_000 });
    const changed = adminPage.locator(`[data-shop-plugin="${QUICK_NOTES}"]`);
    await expect(changed).toContainText('The license changed.');
    await changed.getByRole('button', { name: 'Review changes' }).click();
    await expect(adminPage.getByRole('region', { name: 'License text' })).toContainText('These words changed.');
    await adminPage.getByRole('button', { name: 'Cancel', exact: true }).click();
    const newcomer = await register(browser, 'newcomer');
    expect((await json(await newcomer.api.get('/api/shop/catalog'))).items.some((item: ShopItem) => item.pluginId === QUICK_NOTES)).toBe(false);
    expect((await newcomer.api.get(`/api/shop/plugins/${QUICK_NOTES}`)).status()).toBe(404);
    expect((await buyer.api.get(`/api/shop/plugins/${QUICK_NOTES}`)).status()).toBe(200);
    const { offer: paused } = await adminOffer(QUICK_NOTES);
    expect((await json(await getPlugin(newcomer, QUICK_NOTES, paused.revision), 409)).data.code).toBe('review_needed');
    await expectReady(buyer, QUICK_NOTES);
    await changeOffer(QUICK_NOTES, { action: 'list', terms: { kind: 'free' } });
    expect((await plugin(newcomer, QUICK_NOTES)).action).toBe('get-free');
});

async function publishTemplate(slug: string, setup: object) {
    const editor = await json(await owner.api.get('/api/workspace-templates/editor'));
    const page = { title: `Template ${slug}`, byline: '', headline: 'A workspace for planning', intro: '', cover: null, sections: [] };
    const published = await json(await adminPage.request.post('/api/workspace-templates/publish', { headers: { ...userHeaders(), 'x-or3-admin-intent': 'admin' }, data: {
        workspaceId: owner.workspaceId, slug, page, revision: editor.previous?.revision ?? null,
        setup: { appearance: { base: 'blank', light: {}, dark: {} }, plugins: [], tools: [], connectors: [], prompts: [], ...setup },
    } }));
    return { slug: published.slug as string };
}
async function applyTemplate(person: Person, slug: string, terms: string | undefined) {
    const result = await json(await person.api.post('/api/workspace-templates/use', { headers: userHeaders(), data: { slug, requestId: randomUUID(), account: person.id, action: 'create', ...(terms ? { terms } : {}) } }));
    await switchTo(person, result.target);
    return result as { target: string; warnings: string[] };
}

test('templates create the workspace first and leave unfinished plugins as choices', { tag: '@shop-catalog' }, async ({ browser, request }) => {
    await turnOnFor(COLORS, [owner.workspaceId]);
    await turnOnFor(QUICK_NOTES, [owner.workspaceId]);
    await turnOnFor(REPORT, [owner.workspaceId]);
    const setup = { plugins: [COLORS, REPORT, QUICK_NOTES], optionalPlugins: [QUICK_NOTES], pluginDescriptions: { [REPORT]: 'Writes your weekly report' } };
    const template = await publishTemplate('shop-planning', setup);

    // Read as a signed-out visitor.
    const needs = await json(await request.get(`/api/workspace-templates/public/${template.slug}/plugins`));
    expect(needs.items).toEqual([
        { name: 'Color Cards', description: expect.any(String), optional: false, terms: 'free', externalCostNote: null },
        { name: 'Report Builder', description: 'Writes your weekly report', optional: false, terms: 'plan', externalCostNote: null },
        { name: 'Quick Notes', description: expect.any(String), optional: true, terms: 'free', externalCostNote: null },
    ]);

    // Required plugins are ready, and the optional one is a choice.
    const visitor = await register(browser, 'visitor');
    await startPlanRecord(visitor);
    setPlan(visitor.id, 'paid');
    const full = await applyTemplate(visitor, template.slug, needs.terms);
    expect(full.warnings).toEqual([]);
    expect((await runtime(visitor)).enabledPluginIds.sort()).toEqual([COLORS, REPORT].sort());
    setPlan(visitor.id, 'expired');
    const recommended = async () => (await json(await visitor.api.get('/api/shop/recommended'))).items
        .map(({ plugin: item, optional }: { plugin: ShopItem; optional: boolean }) => [item.pluginId, item.action, optional]);
    expect(await recommended()).toEqual([[COLORS, 'open', false], [REPORT, 'upgrade', false], [QUICK_NOTES, 'get-free', true]]);
    await json(await visitor.api.post(`/api/shop/recommended/${QUICK_NOTES}/dismiss`, { headers: userHeaders(), data: { workspaceId: visitor.workspaceId } }));
    expect((await recommended()).map(([id]: [string]) => id)).toEqual([COLORS, REPORT]);

    // The terms changed after the page was read, so nothing is accepted on the person's behalf.
    const careful = await existingPerson('newcomer');
    await changeOffer(COLORS, { action: 'list', terms: { kind: 'free' } });
    await startPlanRecord(careful);
    setPlan(careful.id, 'paid');
    const changed = await applyTemplate(careful, template.slug, needs.terms);
    expect(changed.warnings.sort()).toEqual(['Color Cards', 'Report Builder']);
    expect(existsSync(libraryFile(careful.id))).toBe(false);
    expect((await json(await careful.api.get('/api/shop/recommended'))).items.map((item: { plugin: ShopItem }) => item.plugin.action)).toEqual(['get-free', 'add-to-library', 'get-free']);
});

test('template screens show what is needed, open the workspace and keep the choices', { tag: '@shop-ui' }, async ({ browser }, info) => {
    const { previous } = await json(await owner.api.get('/api/workspace-templates/editor'));
    const slug = previous.slug as string;
    const shots = async (page: Page, name: string) => {
        for (const [size, width] of [['desktop', 1280], ['phone', 360]] as const) for (const colorScheme of ['light', 'dark'] as const) {
            await page.setViewportSize({ width, height: 860 });
            await page.emulateMedia({ colorScheme });
            await page.waitForTimeout(400);
            await page.screenshot({ path: info.outputPath(`${name}-${size}-${colorScheme}.png`) });
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        }
        await page.emulateMedia({ colorScheme: 'light' });
        await page.setViewportSize({ width: 1280, height: 860 });
    };

    // The creator chooses the level and wording, and sees the visitor's list before publishing.
    const creator = await owner.context.newPage();
    await creator.goto('/chat?dashboard=workspaces&page=template-setup');
    await creator.getByRole('button', { name: /^Plugins & tools/ }).click({ timeout: 90_000 });
    const level = creator.getByRole('combobox', { name: 'Quick Notes is required or optional' });
    await expect(level).toContainText('Optional');
    await creator.getByRole('textbox', { name: 'What Color Cards adds' }).fill('Palettes for your plans');
    await shots(creator, 'editor-plugins');
    await level.click();
    await creator.getByRole('option', { name: 'Required' }).click();
    await expect(level).toContainText('Required');
    await creator.getByRole('button', { name: 'Reset', exact: true }).click();
    await expect(level).toContainText('Optional');
    await creator.getByRole('textbox', { name: 'What Color Cards adds' }).fill('Palettes for your plans');
    await creator.getByRole('button', { name: 'Done', exact: true }).click();
    await creator.getByRole('button', { name: 'Edit page', exact: true }).click();
    const preview = creator.locator('.template-preview [data-template-needs]');
    await expect(preview).toContainText('Palettes for your plans');
    await expect(preview.getByRole('listitem').filter({ hasText: 'Quick Notes' })).toContainText('Optional');
    const updated = creator.waitForResponse((response) => response.url().endsWith('/api/workspace-templates/publish'));
    await creator.locator('.template-preview').getByRole('button', { name: 'Update page' }).click();
    expect((await updated).ok()).toBe(true);
    await creator.close();

    // Someone new signs up on the page. The terms they saw travel with them.
    const context = await browser.newContext({ baseURL: origin });
    try {
        const page = await context.newPage();
        await page.goto(`/s/${slug}`);
        const needs = page.locator('[data-template-needs]');
        await expect(needs).toContainText('You can create this workspace now without paying.');
        await expect(needs).toContainText('Report Builder needs a paid plan');
        await expect(needs.getByRole('listitem').filter({ hasText: 'Color Cards' })).toContainText('Palettes for your plans');
        await needs.scrollIntoViewIfNeeded();
        await shots(page, 'template-page');
        await page.getByRole('button', { name: 'Use this workspace' }).click();
        await page.getByPlaceholder('you@example.com').fill('shop-template-signup@example.test');
        await page.getByRole('button', { name: 'Continue with email' }).click();
        const form = page.getByRole('dialog');
        await form.getByLabel('Password', { exact: true }).fill('DisposableShop!123');
        await form.getByLabel('Confirm password', { exact: true }).fill('DisposableShop!123');
        await form.getByRole('button', { name: 'Create account', exact: true }).click();
        await expect(page).toHaveURL(/\/chat$/, { timeout: 60_000 });
        await expect(page.getByText('Your workspace is ready', { exact: true })).toBeVisible({ timeout: 60_000 });
        const { session } = await json(await context.request.get('/api/auth/session'));
        const person: Person = { context, api: context.request, id: session.user.id, email: '', workspaceId: session.workspace.id, homeWorkspaceId: session.workspace.id };
        expect((await runtime(person)).enabledPluginIds).toContain(COLORS);
        expect(existsSync(libraryFile(person.id))).toBe(true);

        // The message leads to the choices that are left.
        await page.screenshot({ path: info.outputPath('workspace-ready.png') });
        await page.getByRole('button', { name: 'See recommended plugins' }).click();
        const row = (id: string) => page.locator(`[data-plugin-id="${id}"]`);
        await expect(row(COLORS).getByRole('button', { name: 'Open: Color Cards' })).toBeVisible({ timeout: 60_000 });
        setPlan(person.id, 'expired');
        // A direct link works on a fresh load too.
        await page.reload();
        await expect(row(REPORT).getByRole('link', { name: /Upgrade/ })).toBeVisible({ timeout: 60_000 });
        await expect(page.getByText('Your workspace is ready', { exact: true })).toHaveCount(0);
        await shots(page, 'recommended');
        await row(QUICK_NOTES).getByRole('button', { name: 'Get: Quick Notes' }).click();
        await expect(row(QUICK_NOTES).getByRole('button', { name: 'Open: Quick Notes' })).toBeVisible({ timeout: 60_000 });
        await page.getByRole('button', { name: 'Dismiss Report Builder' }).click();
        await expect(row(REPORT)).toHaveCount(0);
        await row(QUICK_NOTES).getByRole('button', { name: 'Open: Quick Notes' }).click();
        await expect(page.getByRole('list', { name: 'Recommended plugins' })).toHaveCount(0);

        // The page is also in the dashboard's Workspaces area.
        await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
        await page.locator('#dashboard-sidebar, #dashboard-plugin-grid').getByRole('button', { name: 'Workspaces', exact: true }).click();
        await expect(page.getByRole('button', { name: /Recommended plugins/ })).toBeVisible();

        // An existing owner keeps the action on an unlisted plugin, and can dismiss one that is gone.
        const { target } = await applyTemplate(person, slug, undefined);
        expect(target).not.toBe(person.homeWorkspaceId);
        await changeOffer(QUICK_NOTES, { action: 'unlist' });
        await changeOffer(REPORT, { action: 'unlist' });
        try {
            await page.goto('/chat?dashboard=workspaces&page=recommended-plugins');
            await expect(row(REPORT).getByTestId('shop-action-message')).toContainText('can’t be added', { timeout: 60_000 });
            await page.getByRole('button', { name: 'Dismiss Report Builder' }).click();
            await expect(row(REPORT)).toHaveCount(0);
            await row(QUICK_NOTES).getByRole('button', { name: 'Enable: Quick Notes' }).click();
            await expect(row(QUICK_NOTES).getByRole('button', { name: 'Open: Quick Notes' })).toBeVisible({ timeout: 60_000 });
        } finally {
            await changeOffer(QUICK_NOTES, { action: 'list', terms: { kind: 'free' } });
            await changeOffer(REPORT, { action: 'list', terms: { kind: 'plan' }, selectedAlternative: 'GPL-3.0-only' });
        }
    } finally {
        await context.close();
    }
});

test('a claimed free plugin stays with its owner after it moves into the plan', { tag: '@shop-ui' }, async () => {
    // Both have no plan. One got it while it was free, the other never did.
    const buyer = await existingPerson('buyer');
    const visitor = await existingPerson('visitor');
    setPlan(buyer.id, 'expired');
    expect(await plugin(buyer, QUICK_NOTES)).toMatchObject({ inLibrary: true, owned: true });
    expect((await plugin(visitor, QUICK_NOTES)).action).toBe('get-free');

    await changeOffer(QUICK_NOTES, { action: 'list', terms: { kind: 'plan' } });
    await expectReady(buyer, QUICK_NOTES);
    expect(await plugin(buyer, QUICK_NOTES)).toMatchObject({ owned: true, action: 'open' });
    expect((await plugin(visitor, QUICK_NOTES)).action).toBe('upgrade');
});

test('an open plugin pauses when the plan ends and resumes with the same text', { tag: '@shop-ui' }, async ({}, info) => {
    const visitor = await existingPerson('visitor');
    setPlan(visitor.id, 'paid');
    const page = await visitor.context.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/chat');
    await page.getByRole('button', { name: 'Plugins', exact: true }).click({ timeout: 90_000 });
    await page.getByRole('button', { name: /Report Builder/ }).first().click({ timeout: 30_000 });
    const view = page.getByTestId('portable-plugin-view');
    const text = view.getByLabel('Your text');
    const save = view.getByRole('button', { name: 'Save text' });
    const download = view.getByRole('button', { name: 'Download' });
    const paused = page.getByTestId('portable-plugin-paused');
    const shot = (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`) });
    const look = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const downloaded = async () => {
        const [file] = await Promise.all([page.waitForEvent('download'), download.click()]);
        return readFile(await file.path(), 'utf8');
    };
    await text.fill('First draft');
    await save.click();
    await expect(view).toContainText('Saved: First draft');
    await text.fill('First draft, still typing');

    // The end is shown in advance, and the pause arrives without a reload.
    setPlan(visitor.id, 'paid', Date.now() + 8_000);
    await look();
    await expect(page.getByTestId('portable-plugin-plan-ends')).toContainText('Included in your plan until');
    await shot('plan-ends-soon');
    await expect(paused).toContainText('Your plan has ended', { timeout: 30_000 });
    // P1: the text stays, and nothing new can be started.
    await expect(text).toHaveValue('First draft, still typing');
    await expect(save).toBeDisabled();
    await expect(paused.getByRole('link', { name: 'Upgrade' })).toHaveAttribute('target', '_blank');
    await shot('plan-ended');
    // P2: one last download, then no more.
    expect(await downloaded()).toBe('First draft');
    await expect(download).toBeDisabled();
    await expect(text).toHaveValue('First draft, still typing');

    // P4: renewing resumes in the same pane.
    setPlan(visitor.id, 'paid');
    await look();
    await expect(paused).toBeHidden({ timeout: 30_000 });
    await expect(text).toHaveValue('First draft, still typing');
    await save.click();
    await expect(view).toContainText('Saved: First draft, still typing');

    // P5: losing evidence of rights is a retryable pause, not an upgrade prompt.
    const file = libraryFile(visitor.id);
    const library = await readFile(file, 'utf8');
    await writeFile(file, 'damaged');
    try {
        setPlan(visitor.id, 'expired');
        await look();
        await expect(paused).toContainText('We can’t check access right now', { timeout: 30_000 });
        await expect(paused.getByRole('button', { name: 'Try again' })).toBeVisible();
        await expect(paused.getByRole('link', { name: 'Upgrade' })).toHaveCount(0);
        await expect(text).toHaveValue('First draft, still typing');
    } finally {
        await writeFile(file, library);
        setPlan(visitor.id, 'paid');
    }
    await look();
    await expect(paused).toBeHidden({ timeout: 30_000 });

    // Online, a plan that ends while the site cannot answer pauses too, then recovers by itself.
    setPlan(visitor.id, 'paid', Date.now() + 8_000);
    await look();
    await expect(page.getByTestId('portable-plugin-plan-ends')).toBeVisible();
    await page.route(/\/api\/plugins\/runtime-manifest(?:\?|$)/, route => route.fulfill({ status: 503 }));
    await text.fill('First draft, unchecked');
    await save.click();
    await expect(view).toContainText('Saved: First draft, unchecked');
    await expect(paused).toContainText('We can’t check access right now', { timeout: 30_000 });
    await expect(save).toBeDisabled();
    expect(await downloaded()).toBe('First draft, unchecked');
    await expect(download).toBeDisabled();
    await shot('access-unchecked');
    setPlan(visitor.id, 'paid');
    await page.unroute(/\/api\/plugins\/runtime-manifest(?:\?|$)/);
    await expect(paused).toBeHidden({ timeout: 60_000 });
    await expect(text).toHaveValue('First draft, unchecked');

    // P3: an open offline tool carries on until the person reconnects.
    await visitor.context.setOffline(true);
    setPlan(visitor.id, 'expired');
    await text.fill('Written offline');
    await save.click();
    await expect(view).toContainText('Saved: Written offline');
    expect(await downloaded()).toBe('Written offline');
    await expect(paused).toBeHidden();
    await visitor.context.setOffline(false);
    await expect(paused).toContainText('Your plan has ended', { timeout: 30_000 });
    await expect(text).toHaveValue('Written offline');
    await shot('reconnected-after-plan-ended');
    await page.close();
});

test('Shop supports keyboard browsing and shows outside costs on the card and detail page', { tag: '@shop-ui' }, async ({}, info) => {
    const page = await owner.context.newPage();
    async function tabTo(control: Locator, key = 'Tab') {
        for (let i = 0; i < 16; i++) {
            if (await control.evaluate(el => el === document.activeElement)) return;
            await page.keyboard.press(key);
        }
        await expect(control).toBeFocused();
    }
    const pane = page.getByTestId('shop-pane');
    const note = 'Needs a Service B account, from $5 a month.';
    // A direct Shop link used to open and close Settings before this page became ready.
    let dashboardShown = false;
    await page.exposeFunction('recordShopDashboardFlash', () => { dashboardShown = true; });
    await page.addInitScript(() => {
        const observer = new MutationObserver(() => {
            if (!document.querySelector('#dashboard-sidebar')?.getClientRects().length) return;
            observer.disconnect();
            void (window as typeof window & { recordShopDashboardFlash(): Promise<void> }).recordShopDashboardFlash();
        });
        observer.observe(document, { childList: true, subtree: true });
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    // Start offline before the featured card can warm the Marketplace media cache.
    expect((await marketplace(false)).ok()).toBe(true);
    await page.goto('/chat?dashboard=shop');
    await expect(pane.getByTestId('shop-featured')).toBeVisible({ timeout: 90_000 });
    expect(dashboardShown).toBe(false);
    await page.screenshot({ path: info.outputPath('shop-desktop-light.png') });
    await page.setViewportSize({ width: 360, height: 820 });
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    const search = pane.getByRole('searchbox', { name: 'Search plugins' });
    await search.focus();
    await search.press('End');
    await search.pressSequentially('calendar');
    await expect(pane.getByRole('heading', { name: 'Results', exact: true })).toBeVisible();
    const card = pane.getByRole('button', { name: 'Calendar Helper', exact: true });
    await expect(card).toBeVisible();
    const listing = pane.getByTestId('shop-card').filter({ has: page.getByRole('button', { name: 'Calendar Helper', exact: true }) });
    await expect(listing).toContainText('Plan your week with your Service B calendar.');
    await expect(listing).not.toContainText('Version 1.0.0');
    await expect(listing.getByText('From $5/mo extra', { exact: true })).toBeVisible();
    await expect(card).toHaveAccessibleDescription(/Needs a Service B account, from \$5 a month/);
    await expect(listing.getByText('Installed', { exact: true })).toBeVisible();
    let showMedia!: () => void;
    const mediaPending = new Promise<void>(resolve => { showMedia = resolve; });
    await page.route('**/api/shop/plugins/shop.calendar-helper?media=1', async route => {
        await mediaPending;
        await route.continue();
    }, { times: 1 });
    await tabTo(card);
    await page.keyboard.press('Enter');
    const heading = pane.getByTestId('shop-plugin-page').getByRole('heading', { name: 'Calendar Helper' });
    await expect(heading).toBeFocused();
    await expect(pane.getByText(note, { exact: true })).toBeVisible();
    await expect(pane.getByRole('heading', { name: 'Details', exact: true })).toBeVisible();
    await expect(pane.getByRole('button', { name: 'Open: Calendar Helper' })).toBeVisible();
    showMedia();
    await expect(pane.getByTestId('shop-details-unavailable')).toBeVisible();
    const detailTree = await pane.ariaSnapshot();
    expect(detailTree).toContain(note);
    expect(detailTree).toContain('Open: Calendar Helper');
    await writeFile(info.outputPath('plugin-accessibility.txt'), detailTree);
    expect((await marketplace(true)).ok()).toBe(true);
    // The app scales workspace CSS pixels. Compare the scroll area in its own coordinate system.
    expect(await pane.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    expect((await pane.boundingBox())!.width).toBeLessThanOrEqual(360);
    await page.screenshot({ path: info.outputPath('shop-plugin-narrow-dark.png') });
    await tabTo(pane.getByRole('button', { name: 'Shop', exact: true }), 'Shift+Tab');
    await page.keyboard.press('Enter');
    await expect(card).toBeFocused();
    await pane.getByTestId('shop-open-library').click();
    await expect(pane.getByRole('heading', { name: 'My plugins' })).toBeFocused();
    await expect(pane.getByTestId('shop-library')).toBeVisible();
    await writeFile(info.outputPath('library-accessibility.txt'), await pane.ariaSnapshot());
    await page.screenshot({ path: info.outputPath('shop-library-narrow-dark.png') });
    await pane.getByTestId('shop-open-home').click();
    await search.fill('');
    await expect(pane.getByTestId('shop-featured')).toBeVisible();
    for (const theme of ['blank', 'retro', 'cyberpunk']) {
        for (const mode of ['light', 'dark'] as const) {
            await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
            await page.evaluate(async ({ theme, mode }) => {
                const app = (document.querySelector('#__nuxt') as unknown as {
                    __vue_app__: { $nuxt: { $theme: { setActiveTheme(name: string): Promise<void>; set(mode: string): void } } };
                }).__vue_app__;
                await app.$nuxt.$theme.setActiveTheme(theme);
                app.$nuxt.$theme.set(mode);
            }, { theme, mode });
            await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
            await expect(page.locator('html')).toHaveClass(new RegExp(mode));
            await expect(pane.getByTestId('shop-featured')).toBeVisible();
            for (const width of [360, 1440]) {
                await page.setViewportSize({ width, height: width === 360 ? 820 : 900 });
                expect(await pane.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
                await page.screenshot({ path: info.outputPath(`shop-${theme}-${mode}-${width}.png`) });
            }
        }
    }
    await page.close();
});

test('a chat tool without a pane shows directions instead of Open on mobile', { tag: '@shop-display' }, async ({}, info) => {
    const page = await owner.context.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    // Model the enabled listing without installing a paid media tool.
    const tool = {
        kind: 'plugin', pluginId: 'fixture.clip-studio', name: 'Clip studio', publisherName: 'Fixture',
        summary: 'Turn a still into a video.', category: 'media', categoryName: 'Media', tags: [], icon: {},
        listed: true, listedAt: 1, featured: false, externalCostNote: 'Each generation can incur an OpenRouter charge.',
        terms: { kind: 'free' }, offerRevision: 1, version: '1.0.0', license: 'GPL-3.0-or-later',
        permissions: ['tools.register.client', 'chat.tool.card', 'ai.provider', 'jobs.background'],
        portableClient: false, worksOffline: false, inLibrary: true, owned: true, enabledHere: true,
        canManage: true, planEndsAt: null, action: 'open',
    };
    await page.route('**/api/shop/plugins/' + tool.pluginId + '*', route => route.fulfill({
        json: { plugin: tool, detailsAvailable: true, description: '', screenshots: [] },
    }));
    await page.goto('/chat?dashboard=shop&plugin=' + tool.pluginId);
    const listing = page.getByTestId('shop-plugin-page');
    await expect(listing.getByTestId('shop-action-message')).toContainText('Chat settings → Plugins & Connectors', { timeout: 90_000 });
    await expect(listing.getByRole('button', { name: 'Open: ' + tool.name })).toHaveCount(0);
    await expect(listing.getByRole('button', { name: 'Copy link' })).toBeVisible();
    await page.screenshot({ path: info.outputPath('shop-chat-tool-mobile.png') });
    await page.close();
});

test('catalog layout handles loading, retry, empty, automatic shelves and sixty categories', { tag: '@shop-display' }, async ({}, info) => {
    // Vary the catalog response to inspect the same screen at both design limits.
    // The other journeys exercise real offers and personal access.
    const catalog = await json(await owner.api.get('/api/shop/catalog'));
    const sample = catalog.items[0] ?? catalog.cards[0];
    const first = { ...sample, categoryName: catalog.categories.find((group: { id: string }) => group.id === sample.category)?.name };
    expect(first).not.toHaveProperty('permissions');
    const page = await owner.context.newPage();
    const pane = page.getByTestId('shop-pane');
    let count = -1;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/shop/catalog*', async route => {
        await pending;
        if (count < 0) return route.fulfill({ status: 503, json: { statusMessage: 'Temporarily unavailable' } });
        const items = Array.from({ length: count }, (_, index) => index === 0 ? first : {
            ...first, pluginId: 'layout.plugin-' + index, name: 'Tool ' + index,
            category: index % 2 ? 'design' : 'writing', categoryName: index % 2 ? 'Design' : 'Writing',
        });
        if (count === 60) items.forEach((item, index) => {
            item.category = 'group-' + index;
            item.categoryName = 'Category ' + index;
        });
        const categories = [...new Map(items.map(item => [item.category, { id: item.category, name: item.categoryName }])).values()];
        const category = new URL(route.request().url()).searchParams.get('category');
        const matches = category ? items.filter(item => item.category === category) : items;
        const categoryPreviews = category || count < 9 ? [] : categories.map((group) => {
            const entries = items.filter(item => item.category === group.id);
            return { ...group, items: entries.slice(0, 4).map(item => item.pluginId), total: entries.length };
        });
        await route.fulfill({ json: { items: categoryPreviews.length ? [] : matches.slice(0, 24), cards: categoryPreviews.length ? items : [], categories, categoryPreviews, kinds: items.length ? ['plugin'] : [], storefront: null, featured: items.slice(0, 1).map(item => item.pluginId),
            total: matches.length, page: 1, pageSize: 24 } });
    });
    try {
        // The disposable host boots a fresh workspace before the Shop can request its catalog.
        const requested = page.waitForRequest('**/api/shop/catalog*');
        await page.goto('/chat?dashboard=shop');
        await requested;
        await expect(page.locator('#dashboard-shell')).toBeHidden();
        await expect(pane.getByTestId('shop-loading')).toBeVisible();
        await expect(pane.getByRole('heading', { name: 'Shop', exact: true })).toBeVisible();
        release();
        await expect(pane.getByRole('alert')).toBeVisible();
        count = 0;
        await pane.getByRole('button', { name: 'Try again' }).click();
        await expect(pane.getByTestId('shop-empty')).toBeVisible();
        await page.getByRole('button', { name: 'Plugins', exact: true }).click();
        await page.getByRole('button', { name: 'Shop', exact: true }).click();
        await expect(pane.getByTestId('shop-empty')).toBeVisible();
        await expect(page.locator('#dashboard-shell')).toBeHidden();
        await expect(page.getByRole('tab', { name: 'Shop', exact: true })).toHaveCount(1);
        for (count of [1, 50, 60]) {
            await page.reload();
            await expect(pane.getByTestId('shop-featured')).toBeVisible();
            if (count === 1) await expect(pane.getByTestId('shop-featured').getByRole('heading', { name: first.name })).toBeVisible();
            else if (count === 50) {
                const all = pane.getByRole('region', { name: 'Writing', exact: true }).getByRole('button', { name: /See all/ });
                await all.click();
                await expect(pane.locator('[data-shop-results] h3')).toContainText('Writing');
                await pane.getByRole('button', { name: 'Back to Shop' }).click();
                await expect(all).toBeFocused();
            } else {
                const category = pane.getByRole('combobox', { name: 'Category', exact: true });
                await expect(category).toBeVisible();
                await category.click();
                await expect(page.getByRole('option', { name: 'Category 59', exact: true })).toBeAttached();
                await page.keyboard.press('Escape');
                expect(await pane.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
            }
            await page.screenshot({ path: info.outputPath('catalog-' + count + '.png') });
        }
    } finally {
        release();
        await page.close();
    }
});

test('a changed offer needs a fresh decision and saved setup enables the same claim', { tag: '@shop-display' }, async ({ browser }, info) => {
    const id = 'shop.project-labels';
    await adminPage.goto('/chat');
    await expect(adminPage.getByRole('button', { name: 'Dashboard', exact: true })).toBeVisible();
    await install(id, '1.0.0');
    await changeOffer(id, { action: 'list', terms: { kind: 'free' } });
    const shopper = await register(browser, 'labels');
    const page = await shopper.context.newPage();
    await page.goto('/chat?dashboard=shop');
    const pane = page.getByTestId('shop-pane');
    await pane.getByRole('searchbox').fill('Project Labels');
    await pane.getByRole('button', { name: 'Project Labels', exact: true }).click();
    const get = pane.getByRole('button', { name: 'Get: Project Labels' });
    await expect(get).toBeVisible();
    await changeOffer(id, { action: 'list', terms: { kind: 'free' }, featured: true });
    await get.click();
    await expect(pane.getByTestId('shop-action-message')).toContainText('The details changed');
    expect((await plugin(shopper, id)).inLibrary).toBe(false);
    let resume!: () => void;
    const held = new Promise<void>((resolve) => { resume = resolve; });
    await page.route('**/api/shop/plugins/shop.project-labels/enable', async route => {
        await held;
        await route.continue();
    }, { times: 1 });
    await get.click();
    try {
        await expect(pane.getByTestId('shop-action-message')).toContainText('Saved to My plugins. Setting up');
        expect((await plugin(shopper, id)).inLibrary).toBe(true);
        await page.screenshot({ path: info.outputPath('shop-saved-before-setup.png') });
    } finally { resume(); }
    await pane.getByRole('button', { name: 'Finish setup: Project Labels' }).click();
    const dialog = page.getByRole('dialog', { name: 'Set up Project Labels' });
    await dialog.getByLabel('Workspace label').fill('Planning');
    const saved = page.waitForResponse(r => r.url().includes('/setup-values') && r.request().method() === 'POST');
    await dialog.getByRole('button', { name: 'Save settings' }).click();
    expect((await saved).ok()).toBe(true);
    await page.screenshot({ path: info.outputPath('shop-setup-dialog.png') });
    await dialog.getByRole('button', { name: 'Enable', exact: true }).click();
    await expect(pane.getByRole('button', { name: 'Open: Project Labels' })).toBeVisible();
    const library = JSON.parse(await readFile(libraryFile(shopper.id), 'utf8'));
    expect(library.items.find((item: ShopItem) => item.pluginId === id).grants).toHaveLength(1);

    const themes = 'shop.theme-pack';
    await install(themes, '1.0.0');
    await changeOffer(themes, { action: 'list', terms: { kind: 'free' } });
    await pane.getByRole('button', { name: 'Shop', exact: true }).click();
    await pane.getByRole('searchbox').fill('Theme Pack');
    await pane.getByRole('button', { name: 'Theme Pack', exact: true }).click();
    const add = pane.getByRole('button', { name: 'Get: Theme Pack' });
    await expect(add).toBeVisible();
    expect((await marketplace(false)).ok()).toBe(true);
    try {
        await add.click();
        await expect(pane.getByRole('button', { name: 'Continue setup: Theme Pack' })).toBeVisible();
    } finally { expect((await marketplace(true)).ok()).toBe(true); }
    await pane.getByRole('button', { name: 'Continue setup: Theme Pack' }).click();
    await expect(pane.getByRole('button', { name: 'Open: Theme Pack' })).toBeVisible();
    expect(JSON.parse(await readFile(libraryFile(shopper.id), 'utf8')).items
        .find((item: ShopItem) => item.pluginId === themes).grants).toHaveLength(1);
    await page.close();
});

test('saving Shop in Admin Features changes the next request', { tag: '@shop-display' }, async () => {
    await adminPage.goto('/admin/features');
    const shop = adminPage.getByRole('switch', { name: 'Shop', exact: true });
    await expect(shop).toBeChecked();
    await shop.click();
    const saved = adminPage.waitForResponse((response) =>
        response.url().endsWith('/api/admin/system/config/write') && response.request().method() === 'POST');
    await adminPage.getByRole('button', { name: 'Save changes' }).click();
    expect((await saved).ok()).toBe(true);
    expect((await json(await owner.api.get('/api/shop/catalog'), 404)).data.code).toBe('shop_closed');
});

test('Shop closed preserves owned plugins, template capabilities and workspace setup', async ({ request }, info) => {
    const buyer = await existingPerson('buyer');
    setPlan(buyer.id, 'expired');
    await expectReady(buyer, QUICK_NOTES);
    expect((await buyer.api.get('/api/shop/catalog')).status()).toBe(404);
    await changeOffer(QUICK_NOTES, { action: 'unlist' });

    const { previous } = await json(await owner.api.get('/api/workspace-templates/editor'));
    const slug = previous.slug as string;
    const needs = await json(await request.get(`/api/workspace-templates/public/${slug}/plugins`));
    expect(needs.items).toEqual([
        expect.objectContaining({ name: 'Color Cards', optional: false, terms: null }),
        expect.objectContaining({ name: 'Report Builder', description: 'Writes your weekly report', optional: false, terms: null }),
        expect.objectContaining({ name: 'Quick Notes', optional: true, terms: null }),
    ]);
    const originalWorkspaceId = buyer.workspaceId;
    const originalLibrary = JSON.parse(await readFile(libraryFile(buyer.id), 'utf8'));
    const page = await buyer.context.newPage();
    await page.goto(`/s/${slug}`);
    await expect(page.getByText('Writes your weekly report')).toBeVisible();
    await page.getByRole('button', { name: 'Use this workspace' }).click();
    await page.route('**/api/workspace-templates/use', route =>
        route.continue({ headers: { ...route.request().headers(), 'x-test-interrupt-template': '1' } }));
    const create = page.waitForRequest((request) => request.url().endsWith('/api/workspace-templates/use') &&
        request.method() === 'POST' && request.postDataJSON()?.action === 'create');
    await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
    expect((await create).postDataJSON()).toMatchObject({ terms: needs.terms });
    await expect(page.getByText('Interrupted template setup', { exact: true })).toBeVisible();
    await page.unroute('**/api/workspace-templates/use');
    await page.goto('/chat');
    await expect(page.getByRole('button', { name: 'See recommended plugins' })).toBeVisible({ timeout: 60_000 });
    await expect(page).toHaveURL(/\/chat(?:[?#]|$)/);
    const active = await json(await buyer.api.get('/api/auth/session'));
    buyer.workspaceId = active.session.workspace.id;
    expect(buyer.workspaceId).not.toBe(originalWorkspaceId);
    expect((await runtime(buyer)).enabledPluginIds).toEqual([COLORS]);
    expect(JSON.parse(await readFile(libraryFile(buyer.id), 'utf8'))).toEqual(originalLibrary);

    const library = async () => (await json<{ items: ShopItem[] }>(await buyer.api.get('/api/shop/library'))).items;
    expect(await library()).toEqual(expect.arrayContaining([
        expect.objectContaining({ pluginId: QUICK_NOTES, owned: true, enabledHere: false, action: 'turn-on' }),
    ]));
    await page.getByRole('button', { name: 'Plugins', exact: true }).click();
    const pane = page.getByTestId('shop-pane');
    const path = libraryFile(buyer.id);
    const savedLibrary = await readFile(path);
    await writeFile(path, '{damaged');
    try {
        await page.getByRole('button', { name: 'My plugins', exact: true }).click();
        await expect(pane.getByTestId('shop-library-incomplete')).toContainText('can’t check access');
    } finally { await writeFile(path, savedLibrary); }
    await pane.getByTestId('shop-library-incomplete').getByRole('button', { name: 'Try again' }).click();
    await expect(pane.getByRole('link', { name: 'Upgrade to use Calendar Helper (opens in a new tab)' })).toBeVisible();
    const notes = pane.getByTestId('shop-library-item').filter({ hasText: 'Quick Notes' });
    await expect(notes).toBeVisible();
    await page.screenshot({ path: info.outputPath('shop-closed-library.png') });
    await notes.getByRole('button', { name: 'Enable: Quick Notes' }).click();
    await expect(notes.getByText('Active', { exact: true })).toBeVisible();
    await expectReady(buyer, QUICK_NOTES);
    await expect(notes).not.toContainText('Ready to use');
    await expect(notes).not.toContainText('Yours to keep');
    await notes.getByRole('button', { name: 'More options for Quick Notes' }).click();
    await page.getByRole('menuitem', { name: 'Hide from list' }).click();
    await expect(notes).toHaveCount(0);
    await expect(pane.getByRole('status').filter({ hasText: 'is hidden from this list' })).toBeFocused();
    expect((await library()).map((item) => item.pluginId)).not.toContain(QUICK_NOTES);
    await expectReady(buyer, QUICK_NOTES);
    await pane.getByRole('button', { name: 'Undo' }).click();
    await expect(pane.getByRole('status').filter({ hasText: 'is back in My plugins' })).toBeFocused();
    await expect(notes).toBeVisible();
    await expect(notes.getByText('Active', { exact: true })).toBeVisible();
    await notes.getByRole('button', { name: 'More options for Quick Notes' }).click();
    await page.getByRole('menuitem', { name: 'Hide from list' }).click();
    const hiddenToggle = pane.getByRole('button', { name: 'Show hidden (1)' });
    await expect(hiddenToggle).toBeVisible();
    await page.reload();
    await expect(notes).toHaveCount(0);
    await hiddenToggle.click();
    await pane.getByRole('button', { name: 'Restore Quick Notes' }).click();
    await expect(notes.getByText('Active', { exact: true })).toBeVisible();
    await expect(pane.getByRole('button', { name: /Show hidden|Collapse/ })).toHaveCount(0);
    await expectReady(buyer, QUICK_NOTES);
    await switchTo(buyer, originalWorkspaceId);
    await expectReady(buyer, QUICK_NOTES);

    const member = await existingPerson('quiet');
    await addMember(member, active.session.workspace.id, 'editor');
    await switchTo(member, active.session.workspace.id);
    const recommendations = await member.context.newPage();
    await recommendations.goto('/chat?dashboard=workspaces&page=recommended-plugins');
    const choices = recommendations.getByRole('list', { name: 'Recommended plugins' });
    await expect(choices.getByText('Only a workspace owner', { exact: false })).toBeVisible();
    await expect(choices.getByRole('button', { name: /^Dismiss / })).toHaveCount(0);
    await recommendations.close();
});

test('Shop without hosted billing accepts Free listings only', async ({ browser }, info) => {
    const offers = await admin('/api/admin/shop/offers');
    expect(offers.planAvailable).toBe(false);
    expect(offers.shopOpen).toBe(false);
    for (const entry of offers.plugins) {
        if (entry.offer?.listed && entry.offer.terms.kind === 'plan') {
            await changeOffer(entry.pluginId, { action: 'unlist' });
        }
    }
    const settings = await admin('/api/admin/system/config/enriched');
    await admin('/api/admin/system/config/write', {
        entries: [{ key: 'OR3_SHOP_ENABLED', value: 'true' }], expectedRevision: settings.siteRevision,
    });

    // Quick Notes uses MIT. Only the absence of personal billing should reject this offer.
    const planListing = { action: 'list', terms: { kind: 'plan' } };
    expect((await changeOffer(QUICK_NOTES, planListing, 400)).data.code).toBe('plan_unavailable');
    expect((await adminOffer(QUICK_NOTES)).offer?.listed).toBe(false);
    await changeOffer(QUICK_NOTES, { action: 'list', terms: { kind: 'free' } });
    const { items } = await json(await owner.api.get('/api/shop/catalog'));
    expect(items).toContainEqual(expect.objectContaining({ pluginId: QUICK_NOTES, terms: { kind: 'free' } }));
    expect(items.every((item: { terms: { kind: string } }) => item.terms.kind === 'free')).toBe(true);

    const visitor = await register(browser, 'unsupported');
    const page = await visitor.context.newPage();
    await page.addInitScript(() => Object.defineProperty(navigator, 'userAgent', { value: 'UnknownBrowser/1' }));
    await page.setViewportSize({ width: 360, height: 820 });
    await page.goto('/chat?dashboard=shop');
    const pane = page.getByTestId('shop-pane');
    await pane.getByRole('searchbox', { name: 'Search plugins' }).fill('Quick Notes');
    await pane.getByRole('button', { name: 'Quick Notes', exact: true }).click();
    await expect(pane.getByText('This browser can’t run this plugin.', { exact: false })).toBeVisible();
    await expect(pane.getByRole('button', { name: /^Get:/ })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('unsupported-browser-360.png') });
    await page.setViewportSize({ width: 1280, height: 800 });
    await addMember(visitor, owner.workspaceId, 'viewer');
    await switchTo(visitor, owner.workspaceId);
    await page.goto('/chat?dashboard=marketplace&page=discover');
    await expect(pane).toBeVisible();
    await expect(page.locator('#dashboard-shell')).toBeHidden();
    await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
    const sidebar = page.locator('#dashboard-sidebar');
    await expect(sidebar).toBeVisible();
    await expect(sidebar.getByRole('button', { name: /^(Shop|My plugins|Marketplace.*)$/i })).toHaveCount(0);
    await expect(page.locator('#dashboard-shell')).toBeVisible();
});
