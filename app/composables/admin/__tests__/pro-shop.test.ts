import { version as currentChat } from '~~/package.json';
import ProUpgrade from '~/components/admin/shop/ProUpgrade.vue';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ProConnection from '~/components/admin/shop/ProConnection.vue';
import ProVersions from '~/components/admin/shop/ProVersions.vue';
import AddPluginDialog from '~/components/admin/shop/AddPluginDialog.vue';
import { readShopReview, useAddToShop } from '../useAddToShop';

const mocks = vi.hoisted(() => ({
    status: { value: null },
    canaryStatus: { value: null as string | null },
    canCancel: { value: false },
    request: vi.fn(),
    listOperations: vi.fn(),
    start: vi.fn(),
    adopt: vi.fn(),
    reset: vi.fn(),
}));
vi.mock('../useConfirmDialog', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ({}) }));
vi.mock('ofetch', () => ({ $fetch: mocks.request }));
vi.mock('../useAdminExtensions', () => ({
    ADMIN_HEADERS: { 'x-or3-admin-intent': 'admin' },
}));
vi.mock('~/composables/marketplace/useMarketplace', () => ({
    useMarketplaceInstall: () => mocks,
}));
vi.mock('~/components/admin/WorkspaceSelector.vue', () => ({
    default: { template: '<div />' },
}));
vi.mock('~/components/marketplace/MarketplaceCatalogIcon.vue', () => ({
    default: { template: '<div />' },
}));
vi.mock('~/components/shop/ShopPermissions.vue', () => ({
    default: { template: '<div />' },
}));
vi.mock('~/components/ui/AppModal.vue', () => ({
    default: { template: '<div><slot/><slot name="footer"/></div>' },
}));

const link = {
    siteId: 'site_1',
    role: 'production' as const,
    label: 'Team',
    linkExpiresAt: '2031-03-01T00:00:00Z',
};
const includedBefore = '2030-02-01T00:00:00Z';
const page = {
    status: {
        ...link,
        purchase: { state: 'owned', support: 'ended', includedBefore } as const,
    },
    linkRevision: 'rev',
    nextCursor: null,
};
const row = {
    pluginId: 'sample',
    version: '1.0.0',
    releaseId: 'rel_1',
    reason: 'critical-fix',
    publishedAt: '2030-01-02T00:00:00Z',
    available: true,
    acquisitionId: null,
};
const body = {
    siteId: link.siteId,
    linkRevision: page.linkRevision,
    releaseId: row.releaseId,
};
const saved = { ...body, acquisitionId: 'pa_1' };
const query = { ...saved, version: row.version, kind: 'site-pro' as const };
const access = {
    ...saved,
    kind: query.kind,
    envelopeDigest: 'digest',
    reviewProof: 'proof',
};
const review = {
    hostBlockers: [],
    ...row,
    name: 'Sample',
    access,
    permissions: [],
    hosts: [],
    requires: [],
    planAvailable: true,
    license: {
        expression: 'MIT',
        text: 'License here',
        textSha256: 'text',
        rule: 'allowed',
        alternatives: [],
    },
    packageTreeSha256: 'tree',
    authoritySha256: 'authority',
    workspaceId: 'ws',
    installed: false,
    approved: false,
    policyRevision: 0,
    offer: null,
    externalCostNote: 'Provider charges apply',
};
const operation = {
    operationId: 'op',
    pluginId: row.pluginId,
    workspaceId: 'ws',
    status: 'completed',
    version: row.version,
    access,
    release: review,
    installOnly: true,
};
const choice = {
    terms: 'free' as const,
    workspaceId: 'ws',
    licenseConfirmed: false,
    keepConfirmed: false,
};
const stubs = {
    UButton: { template: '<button><slot/></button>' },
    UCheckbox: {
        props: ['label'],
        template:
            '<label><input type="checkbox" @change="$emit(\'update:modelValue\', true)" />{{ label }}</label>',
    },
    UInput: true,
    USelect: true,
    UAlert: true,
    UBadge: true,
    ULink: true,
    UIcon: true,
    URadioGroup: true,
};
beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('$fetch', mocks.request);
    mocks.listOperations.mockResolvedValue([]);
    mocks.start.mockResolvedValue(operation);
    mocks.request.mockImplementation(async (path) => {
        if (path === '/api/admin/shop/offers') return { plugins: [], kept: 0 };
        if (path === '/api/admin/pro/acquire') return saved;
        if (path === '/api/admin/shop/marketplace/sample') return review;
        if (path === '/api/admin/pro/releases') return { ...page, releases: [{ ...row }] };
        if (path === '/api/admin/pro/acquisitions')
            return {
                ...page,
                acquisitions: [
                    { ...row, ...saved },
                    { ...row, releaseId: 'rel_blocked', available: false },
                ],
            };
        return {};
    });
});
afterEach(() => vi.unstubAllGlobals());

describe('Site Pro in Shop', () => {
    it.each([
        ['ended', '2099-02-01T00:00:00Z', 'are scheduled'],
        ['ended', '2000-02-01T00:00:00Z', 'ended'],
        ['current', '2099-02-01T00:00:00Z', 'end on'],
    ])('shows %s service with cutoff %s as %s', async (support, cutoff, wording) => {
        mocks.request.mockResolvedValueOnce({
            state: 'linked', link, revision: 'fresh', marketplaceUrl: 'https://example.org/pro',
            purchase: { state: 'owned', support, includedBefore: cutoff },
        });
        const panel = mount(ProConnection, {
            global: {
                stubs: { ...stubs, UFormField: true, ProVersions: true, ULink: { template: '<a><slot/></a>' } },
                directives: { theme: () => {} },
            },
        });
        await flushPromises();
        const copy = panel.text().replace(/\s+/g, ' ');
        expect(copy).toContain('Updates and priority support ' + wording);
        if (wording === 'are scheduled') {
            expect(copy).toContain('2099-02-01 00:00:00 UTC');
            expect(copy).toContain('already paid');
            expect(copy).toContain('Orders and receipts');
            expect(copy).toContain('Previously saved');
            expect(panel.get('a').attributes('to')).toBe('https://example.org/pro?site=site_1');
            expect(copy).not.toMatch(/Review renewal|US\$49|published before then|support ended/);
        } else {
            expect(copy).toContain('Review renewal');
            expect(copy).not.toContain('already paid');
        }
        panel.unmount();
    });

    it.each(['review', 'unavailable', 'unowned'] as const)(
        'recovers safe receipts on a fresh %s connection without claiming or promising coverage',
        async (state) => {
            const purchase = state === 'unowned' ? { state } : { state, reference: 'order' };
            mocks.request
                .mockResolvedValueOnce({ state: 'linked', link, purchase, revision: 'fresh' })
                .mockResolvedValueOnce({
                    ...page,
                    status: { ...link, purchase },
                    acquisitions: [
                        { ...row, ...saved },
                        { ...row, releaseId: 'blocked', acquisitionId: 'held', available: false },
                        { ...row, releaseId: 'missing' },
                    ],
                });
            const panel = mount(ProConnection, {
                global: { stubs: { ...stubs, UFormField: true }, directives: { theme: () => {} } },
            });
            await flushPromises();
            expect(panel.text()).toContain('Previously saved');
            expect(panel.text()).not.toMatch(/Included versions|Save for review|Review renewal|Latest included/);
            expect(panel.findAll('[data-pro-release] button')).toHaveLength(1);
            await panel.get('[data-pro-release="rel_1"] button').trigger('click');
            await vi.waitFor(() => expect(panel.findComponent(AddPluginDialog).exists()).toBe(true));
            await flushPromises();
            expect(mocks.request.mock.calls.map(([path]) => path)).toEqual([
                '/api/admin/pro', '/api/admin/pro/acquisitions', '/api/admin/shop/offers',
                '/api/admin/shop/marketplace/sample',
            ]);
            expect(mocks.request).toHaveBeenLastCalledWith('/api/admin/shop/marketplace/sample', {
                query, retry: 0,
            });
            expect(mocks.request.mock.calls.some(([, opts]) => opts.method === 'POST')).toBe(false);
            await panel.get('input[type="checkbox"]').setValue(true);
            await panel.findAll('button').find(button => button.text() === 'Add to Shop')!.trigger('click');
            await flushPromises();
            expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ access, installOnly: true }));
            expect(mocks.request.mock.calls.filter(([path]) => path.startsWith('/api/admin/pro/'))
                .map(([path]) => path)).toEqual(['/api/admin/pro/acquisitions']);
            mocks.request.mockResolvedValueOnce({ state: 'offline', link });
            await panel.get('button').trigger('click');
            await flushPromises();
            expect(panel.find('[data-pro-release]').exists()).toBe(false);
            expect(panel.findComponent(AddPluginDialog).exists()).toBe(false);
            expect(panel.text()).toContain('Cannot verify');
            panel.unmount();
        }
    );

    it.each([{ siteId: 'other' }, { role: 'development' }, { purchase: page.status.purchase }])(
        'rejects changed history context %o',
        async (change) => {
            const purchase = { state: 'review' as const, reference: 'order' };
            mocks.request.mockResolvedValueOnce({
                ...page, status: { ...link, purchase, ...change }, acquisitions: [{ ...row, ...saved }],
            });
            const panel = mount(ProVersions, { props: { link, purchase }, global: { stubs } });
            await flushPromises();
            expect(panel.find('[data-pro-release]').exists()).toBe(false);
            expect(panel.get('[role="alert"]').text()).toContain('Site access changed');
            panel.unmount();
        }
    );

    it('keeps failed recovery distinct from empty history', async () => {
        mocks.request.mockRejectedValueOnce(Error('offline'));
        const panel = mount(ProVersions, {
            props: { link, purchase: { state: 'unowned' } }, global: { stubs },
        });
        await flushPromises();
        expect(panel.get('[role="alert"]').text()).toContain('Could not check versions');
        expect(panel.text()).not.toContain('No versions have been saved');
        panel.unmount();
    });

    it.each([null, '2.0.0', '0.9.0'])(
        'installs a reviewed hidden release over %s without changing the offer or granting member access',
        async (installedVersion) => {
            const hidden = {
                ...review, installedVersion, planAvailable: false,
                offer: { revision: 4, listed: false, featured: true, terms: { kind: 'plan' } },
            };
            mocks.request.mockResolvedValueOnce(hidden).mockResolvedValueOnce(hidden);
            const dialog = mount(AddPluginDialog, {
                props: { open: true, pluginId: row.pluginId, saved: query, plugins: [] },
                global: { stubs },
            });
            await flushPromises();
            expect(dialog.text()).not.toContain('Member access');
            if (installedVersion) expect(dialog.text()).toContain('This replaces ' + installedVersion);
            const submit = dialog.findAll('button').find(b => b.text() === 'Install and keep hidden')!;
            expect(submit.element.disabled).toBe(true);
            await dialog.get('input[type="checkbox"]').setValue(true);
            await submit.trigger('click');
            await flushPromises();
            expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({
                installOnly: true, version: row.version, access,
            }));
            expect(mocks.request.mock.calls.filter(([, opts]) => opts.method === 'POST')
                .map(([path]) => path)).toEqual([
                '/api/admin/plugins/site-catalog', '/api/admin/plugins/packages/sample/grants',
            ]);
            expect(dialog.emitted('added')).toEqual([['Sample is installed. The Shop listing stays hidden.']]);
            dialog.unmount();
        }
    );

    it.each([
        { trusted: true },
        { installIssue: 'Storage full' },
        { requires: [{ installed: false, name: 'Dependency' }] },
        { hostBlockers: [{ message: 'Update Chat' }] },
    ])('rechecks readiness before approval or installation %o', async patch => {
        mocks.request.mockResolvedValueOnce(review).mockResolvedValueOnce({ ...review, ...patch });
        const initial = await readShopReview(row.pluginId, row.version, saved);
        expect((await useAddToShop().run(initial, choice)).status).toBe('changed');
        expect(mocks.request).toHaveBeenCalledTimes(2);
        expect(mocks.listOperations).not.toHaveBeenCalled();
        expect(mocks.start).not.toHaveBeenCalled();
    });

    it('requires re-review after unlisting or a proof change before hidden restoration', async () => {
        const offer = { listed: true, revision: 1, terms: { kind: 'free' } };
        const hidden = { ...review, offer: { ...offer, listed: false, revision: 2 } };
        mocks.request.mockResolvedValueOnce({ ...review, offer }).mockResolvedValueOnce(hidden)
            .mockResolvedValueOnce({ ...hidden, access: { ...access, reviewProof: 'new' } });
        const initial = await readShopReview(row.pluginId, row.version, saved);
        const flow = useAddToShop();
        const result = await flow.run(initial, choice);
        expect(result.status).toBe('changed');
        if (result.status !== 'changed') throw Error();
        expect((await flow.run(result.review, choice)).status).toBe('changed');
        expect(mocks.start).not.toHaveBeenCalled();
        expect(mocks.request.mock.calls.every(([, opts]) => !opts.method)).toBe(true);
    });

    it.each([false, true])(
        'browses without side effects and opens an exact receipt (saved=%s)',
        async (history) => {
            const panel = mount(ProVersions, {
                props: { link, purchase: page.status.purchase },
                attachTo: document.body,
                global: { stubs },
            });
            await flushPromises();
            expect(mocks.request.mock.calls.every(([, options]) => !options.method)).toBe(true);
            const filter = panel.findAll('button')[history ? 1 : 0]!;
            filter.element.focus();
            await filter.trigger('click');
            await flushPromises();
            expect(document.activeElement).toBe(filter.element);
            expect(panel.text()).toContain('Critical fix');
            if (history)
                expect(panel.find('[data-pro-release="rel_blocked"] button').exists()).toBe(false);
            else expect(panel.text()).toContain('Latest included');
            expect(mocks.request).toHaveBeenCalledWith('/api/admin/pro/guidance', expect.anything());
            await panel.get('[data-pro-release="rel_1"] button').trigger('click');
            await vi.waitFor(() => expect(panel.findComponent(AddPluginDialog).exists()).toBe(true));
            await flushPromises();
            const posts = mocks.request.mock.calls.filter(([, options]) => options.method === 'POST');
            expect(posts).toHaveLength(history ? 0 : 1);
            if (!history)
                expect(posts[0]).toEqual(['/api/admin/pro/acquire', expect.objectContaining({ body })]);
            expect(mocks.request).toHaveBeenLastCalledWith('/api/admin/shop/marketplace/sample', {
                query,
                retry: 0,
            });
            expect(panel.text()).toContain('License here');
            expect(panel.text()).toContain('Provider charges apply');
            const submit = panel.findAll('button').find((button) => button.text() === 'Add to Shop')!;
            expect(submit.element.disabled).toBe(true);
            await panel.get('input[type="checkbox"]').setValue(true);
            expect(submit.element.disabled).toBe(false);
            await submit.trigger('click');
            await flushPromises();
            const calls = mocks.request.mock.calls;
            expect(
                calls
                    .filter(([path]) => path.includes('marketplace/sample'))
                    .map(([, opts]) => opts.query)
            ).toEqual([query, query]);
            for (const route of ['site-catalog', '/grants']) {
                expect(calls.find(([path]) => path.endsWith(route))?.[1].body.access).toEqual(access);
            }
            expect(mocks.start).toHaveBeenCalledWith(
                expect.objectContaining({
                    access,
                    installOnly: true,
                    expectedRelease: {
                        releaseId: row.releaseId,
                        packageTreeSha256: 'tree',
                    },
                })
            );
            const listing = calls.find(([, opts]) => opts.body?.action === 'list');
            expect(listing?.[1].body).not.toHaveProperty('access');
            expect(panel.text()).toContain('Sample is in the Shop.');
            panel.unmount();
        }
    );
    it('separates newer releases, free access, personal options and safety holds from review', async () => {
        const access = { free: true, individual: true, plusIncluded: true };
        const newer = {
            ...row,
            state: 'outside-window',
            publishedAt: includedBefore,
            firstPublishedAt: includedBefore,
            access,
            releaseId: 'new',
            version: '2.0.0',
        };
        const blocked = {
            ...row,
            releaseId: 'held',
            available: false,
            acquisitionId: 'saved',
        };
        mocks.request
            .mockResolvedValueOnce({ ...page, releases: [row, blocked] })
            .mockResolvedValueOnce({ plugins: [] })
            .mockResolvedValueOnce({
                ...page,
                items: [newer, { ...blocked, state: 'blocked', blockReason: 'safety' }],
                nextCursor: 'next',
            });
        const panel = mount(ProVersions, {
            props: { link, purchase: page.status.purchase },
            global: { stubs },
        });
        await flushPromises();
        expect(panel.text()).toContain('safety hold');
        expect(panel.get('details').text()).toContain('first appeared outside');
        expect(panel.get('details').text()).toContain('Free in');
        expect(panel.get('details').text()).not.toContain('Plus access');
        expect(panel.find('[data-pro-release="new"]').exists()).toBe(false);
        mocks.request.mockResolvedValueOnce({
            ...page,
            items: [
                {
                    ...newer,
                    releaseId: 'update',
                    firstPublishedAt: row.publishedAt,
                    access: { ...access, free: false },
                },
            ],
        });
        await panel.get('details button').trigger('click');
        await flushPromises();
        expect(panel.text()).toContain('Plus access or an individual purchase');
        expect(panel.text()).toContain('This update falls outside');
        expect(panel.text()).toContain('Check Orders and receipts');
        expect(panel.text()).not.toContain('a renewal would cover');
        expect(mocks.request).toHaveBeenLastCalledWith(
            '/api/admin/pro/guidance',
            expect.objectContaining({ query: { limit: 50, cursor: 'next' } })
        );
        panel.unmount();
    });
    it('keeps included releases actionable when guidance fails', async () => {
        mocks.request
            .mockResolvedValueOnce({ ...page, releases: [row] })
            .mockResolvedValueOnce({ plugins: [] })
            .mockRejectedValueOnce(Error('offline'));
        const panel = mount(ProVersions, {
            props: { link, purchase: page.status.purchase },
            global: { stubs },
        });
        await flushPromises();
        expect(panel.get('[data-pro-release] button').text()).toBe('Save for review');
        expect(panel.find('[role="alert"]').exists()).toBe(false);
        panel.unmount();
    });
    it('clears stale results when pagination crosses a link replacement', async () => {
        mocks.request.mockResolvedValueOnce({
            ...page,
            releases: [row],
            nextCursor: 'more',
        });
        const panel = mount(ProVersions, {
            props: { link, purchase: page.status.purchase },
            global: { stubs },
        });
        await flushPromises();
        mocks.request.mockResolvedValueOnce({
            ...page,
            linkRevision: 'different',
            releases: [row],
        });
        await panel.findAll('button').at(-1)!.trigger('click');
        await flushPromises();
        expect(mocks.request).toHaveBeenLastCalledWith(
            '/api/admin/pro/releases',
            expect.objectContaining({ query: { cursor: 'more', limit: 20 } })
        );
        expect(panel.find('[data-pro-release]').exists()).toBe(false);
        expect(panel.get('[role="alert"]').text()).toContain('Refresh status');
        panel.unmount();
    });
    it('refuses a missing receipt instead of falling back to public access', async () => {
        mocks.request.mockResolvedValue({ ...review, access: undefined });
        await expect(readShopReview(row.pluginId, row.version, saved)).rejects.toThrow('access source');
        expect(mocks.request).toHaveBeenCalledOnce();
        await readShopReview(row.pluginId, row.version);
        expect(mocks.request).toHaveBeenLastCalledWith('/api/admin/shop/marketplace/sample', {
            query: { version: row.version },
        });
    });
    it('discloses the version being replaced and checks the license before allowing a plan', async () => {
        mocks.request.mockResolvedValueOnce({
            ...review,
            installedVersion: '2.0.0',
            license: { ...review.license, rule: 'must-be-free' },
        });
        const dialog = mount(AddPluginDialog, {
            props: {
                open: true,
                pluginId: row.pluginId,
                saved: query,
                plugins: [],
                siteLabel: 'Team',
            },
            global: { stubs },
        });
        await flushPromises();
        expect(dialog.text()).toContain('This replaces 2.0.0');
        expect(dialog.text()).toContain('Back up');
        expect(
            dialog.findAll('button').find((button) => button.text() === 'In plan')!.element.disabled
        ).toBe(true);
        dialog.unmount();
    });
    it.each([{ access: { ...access, reviewProof: 'changed' } }, { installedVersion: '2.0.0' }])(
        'requires another decision before mutation on change to %o',
        async (change) => {
            const initial = await readShopReview(row.pluginId, row.version, saved);
            mocks.request.mockResolvedValueOnce({
                ...review,
                ...change,
            });
            expect(await useAddToShop().run(initial, choice)).toMatchObject({
                status: 'changed',
            });
            expect(mocks.request).toHaveBeenCalledTimes(2);
        }
    );
    it.each([true, false])('resumes only an operation with matching proof (%s)', async (matches) => {
        const initial = await readShopReview(row.pluginId, row.version, saved);
        mocks.listOperations.mockResolvedValue([
            {
                ...operation,
                status: 'running',
                access: matches ? access : undefined,
            },
        ]);
        mocks.adopt.mockResolvedValue(operation);
        expect((await useAddToShop().run(initial, choice)).status).toBe(matches ? 'added' : 'failed');
        expect(mocks.adopt).toHaveBeenCalledTimes(matches ? 1 : 0);
        expect(mocks.start).not.toHaveBeenCalled();
    });
});

describe('Owner upgrade check', () => {
    const report = {
        ...row,
        envelopeDigest: 'b'.repeat(64),
        outcome: 'passed',
        safety: 'ok',
        testedAt: '2025-01-01T00:00:00Z',
        configuration: 'Staging',
        permissionsAdded: ['notes.read'],
        permissionsRemoved: ['notes.write'],
        requiredChanges: ['Migrate settings'],
        backup: 'Copy the volume',
        rollback: 'Restore the volume',
        details: 'Covered advice',
    };
    it.each([true, false])('checks the exact envelope again in review (matches=%s)', async (matches) => {
        const fallback = mocks.request.getMockImplementation()!;
        mocks.request.mockImplementation(async (path, options) => {
            if (path !== '/api/admin/pro/compatibility') return fallback(path, options);
            expect(options.query.chatVersion).toBe(currentChat);
            return {
                ...page, chatVersion: currentChat, installed: [],
                items: [{ ...report, envelopeDigest: matches ? access.envelopeDigest : 'other' }],
            };
        });
        const panel = mount(ProVersions, { props: { link, purchase: page.status.purchase }, global: { stubs } });
        await flushPromises();
        expect(panel.get('[data-pro-release="rel_1"]').text()).toContain('Test passed');
        await panel.get('[data-pro-release="rel_1"] button').trigger('click');
        await vi.waitFor(() => expect(panel.findComponent(AddPluginDialog).exists()).toBe(true));
        await flushPromises();
        const dialog = panel.getComponent(AddPluginDialog);
        expect(dialog.text()).toContain(matches ? 'Test passed' : 'No matching report');
        expect(dialog.text()).not.toContain('Covered advice');
        panel.unmount();
    });
    it('checks exact installed builds across pages and warns for mismatched or missing evidence', async () => {
        const panel = mount(ProUpgrade, {
            props: { link, includedBefore, revision: 'rev', current: '0.1.144' },
            global: {
                stubs: {
                    ...stubs,
                    UInput: {
                        template: '<input @input="$emit(\'update:modelValue\', $event.target.value)" />',
                    },
                },
            },
        });
        expect(mocks.request).not.toHaveBeenCalled();
        await panel.get('input').setValue('0.1.145');
        const installed = [
            report,
            { ...report, pluginId: 'other', releaseId: 'rel_2' },
            { ...report, pluginId: 'third', releaseId: 'rel_3' },
        ];
        mocks.request.mockResolvedValueOnce({
            ...page,
            chatVersion: '0.1.145',
            installed,
            items: [report],
            nextCursor: 'next',
        });
        await panel.get('form').trigger('submit');
        await flushPromises();
        expect(mocks.request).toHaveBeenCalledWith(
            '/api/admin/pro/compatibility',
            expect.objectContaining({
                query: { chatVersion: '0.1.145', limit: 20, cursor: undefined },
            })
        );
        expect(panel.text()).toContain('Test passed');
        expect(panel.text()).toContain('New permissions · notes.read');
        expect(panel.text()).toContain('Removed permissions · notes.write');
        expect(panel.text()).not.toContain('Covered advice');
        mocks.request.mockResolvedValueOnce({
            ...page,
            chatVersion: '0.1.145',
            items: [
                { ...installed[1], outcome: 'failed' },
                { ...installed[2], envelopeDigest: 'c'.repeat(64) },
            ],
        });
        await panel.findAll('button').at(-1)!.trigger('click');
        await flushPromises();
        expect(panel.get('[data-pro-installed="rel_2"]').text()).toContain('Test failed');
        expect(panel.get('[data-pro-installed="rel_2"]').text()).toContain('Restore the volume');
        expect(panel.get('[data-pro-installed="rel_3"]').text()).toContain('No matching report');
        await panel.get('input').setValue('0.1.x');
        expect(panel.text()).not.toContain('Test passed');
        await panel.get('form').trigger('submit');
        expect(panel.text()).toContain('Enter an exact Chat version');
        expect(mocks.request).toHaveBeenCalledTimes(2);
        panel.unmount();
    });
    it('discards a stale site revision and never treats an untested release as passed', async () => {
        const panel = mount(ProUpgrade, {
            props: { link, includedBefore, revision: 'rev', current: '0.1.144' },
            global: { stubs },
        });
        const data = {
            ...page,
            chatVersion: '0.1.144',
            installed: [report],
            items: [{ ...report, outcome: 'untested' }],
        };
        mocks.request
            .mockResolvedValueOnce(data)
            .mockResolvedValueOnce({ ...data, linkRevision: 'old' });
        await panel.get('form').trigger('submit');
        await flushPromises();
        expect(panel.text()).toContain('Untested');
        expect(panel.text()).toContain('Pause the upgrade');
        await panel.get('form').trigger('submit');
        await flushPromises();
        expect(panel.text()).toContain('Could not confirm');
        expect(panel.text()).not.toContain('Untested');
        panel.unmount();
    });
});

describe('Shop installation recovery', () => {
    const hostBlockers = [{
        code: 'unsupported-required-feature',
        subject: 'features.required.or3-openrouter-image-v1',
        message: 'The host does not support required feature or3-openrouter-image-v1',
    }];
    it('explains requirements before approval and rechecks the exact version without writing', async () => {
        mocks.request.mockResolvedValueOnce({ ...review, hostBlockers });
        const dialog = mount(AddPluginDialog, {
            props: { open: true, pluginId: row.pluginId, saved: query, plugins: [], siteLabel: 'Team' },
            global: { stubs },
        });
        await flushPromises();
        expect(dialog.text()).toContain('or3-openrouter-image-v1');
        expect(dialog.text()).toContain('Copy diagnostics');
        expect(dialog.get('pre').text()).not.toContain('proof');
        expect(dialog.findAll('button').some(button => button.text() === 'Add to Shop')).toBe(false);
        await dialog.findAll('button').find(button => button.text() === 'Check again')!.trigger('click');
        await flushPromises();
        expect(dialog.text()).not.toContain('or3-openrouter-image-v1');
        expect(mocks.start).not.toHaveBeenCalled();
        dialog.unmount();
    });
    it.each([{ offer: { listed: false, revision: 2 } }, { policyRevision: 1 }])(
        'preserves a concurrent public Shop decision before approving a batch item (%o)', async change => {
            const publicReview = { ...review, access: undefined };
            mocks.request.mockResolvedValueOnce(publicReview).mockResolvedValueOnce({ ...publicReview, ...change });
            const initial = await readShopReview(row.pluginId, row.version);
            expect((await useAddToShop().run(initial, choice)).status).toBe('changed');
            expect(mocks.request).toHaveBeenCalledTimes(2);
            expect(mocks.listOperations).not.toHaveBeenCalled();
        },
    );
    it('blocks an incompatible release found on the final read before any mutation', async () => {
        const initial = await readShopReview(row.pluginId, row.version, saved);
        mocks.request.mockResolvedValueOnce({ ...review, hostBlockers });
        expect((await useAddToShop().run(initial, choice)).status).toBe('changed');
        expect(mocks.request).toHaveBeenCalledTimes(2);
        expect(mocks.listOperations).not.toHaveBeenCalled();
    });
    it('names the missing runtime checks without sharing raw browser errors', async () => {
        const initial = await readShopReview(row.pluginId, row.version, saved);
        mocks.start.mockResolvedValueOnce({
            ...operation, stage: 'candidate-recorded', status: 'failed', retryable: true,
            release: { ...review, archiveSha256: 'archive', manifestSha256: 'manifest' },
            failure: { code: 'client-canary-pending', message: 'private-detail' },
        });
        mocks.canaryStatus.value = 'trusted-host-ui-abi-unproven';
        try {
            const result = await useAddToShop().run(initial, choice);
            expect(result).toMatchObject({
                status: 'failed', message: expect.stringContaining('host-render-proof.mjs'),
                report: expect.stringContaining('trusted-host-ui-abi-unproven'),
            });
            expect(JSON.stringify(result)).not.toContain('private-detail');
        } finally {
            mocks.canaryStatus.value = null;
        }
    });
    it('offers sanitized diagnostics even for an old blocked installation', async () => {
        const initial = await readShopReview(row.pluginId, row.version, saved);
        mocks.start.mockResolvedValueOnce({
            ...operation, stage: 'verified', status: 'blocked', retryable: false,
            release: { ...review, archiveSha256: 'archive', manifestSha256: 'manifest' },
            failure: { code: 'package-policy-mismatch', message: 'unsupported-required-feature private-detail' },
        });
        const result = await useAddToShop().run(initial, choice);
        expect(result.status).toBe('failed');
        if (result.status !== 'failed') return;
        expect(result.message).toContain('Update OR3 Chat');
        expect(result.report).toContain('package-policy-mismatch');
        expect(result.report).not.toMatch(/proof|private-detail/);
        expect(result.recheck).toBe(true);
    });
});
