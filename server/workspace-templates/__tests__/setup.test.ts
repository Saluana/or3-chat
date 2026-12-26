import type { H3Event } from 'h3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceTemplateStore } from '../../admin/stores/types';
import { assignSiteDefault, readSiteDefault, saveSiteDefault } from '../site-default';
import { claimSetup, pendingSetups, pendingTemplatePluginsForWorkspace, useKey, type SetupRecord } from '../setup';
import type { Snapshot } from '../store';
import { createService } from '../../connectors/service';
import { prepareDefaultOnActivation } from '../activate-default';

vi.mock('../../auth/session', () => ({ eventForWorkspace: (event: H3Event) => event }));
vi.mock('../../auth/can', () => ({ requireCan: vi.fn() }));
vi.mock('../inventory', () => ({ eligibleTemplatePlugins: async () => [] }));
vi.mock('../../shop/templates', () => ({ saveRecommended: vi.fn() }));
vi.mock('../../connectors/service', () => ({ createService: vi.fn() }));
vi.mock('../../connectors/access', () => ({ connectorAccess: () => ({}) }));
vi.mock('../../admin/plugins/workspace-plugin-store', () => ({ setPluginEnabled: vi.fn() }));
vi.mock('../../utils/sync/history-incarnation', () => ({}));
vi.mock('../../sync/gateway/registry', () => ({}));

vi.mock('#imports', () => ({
    useRuntimeConfig: () => ({ sync: { provider: 'test' } }),
}));
vi.mock('../../admin/stores/registry', () => ({
    getWorkspaceSettingsStore: () => ({
        async compareAndSet(workspace: string, key: string, expected: string | null, value: string) {
            expect(workspace).toBe(target);
            if ((settings.get(key) ?? null) !== expected) return false;
            settings.set(key, value);
            return true;
        },
    }),
    getAdminStoreProvider: () => ({ createWorkspaceTemplateStore: () => store }),
}));

const event = { context: {} } as H3Event;
const id = 'request';
const user = 'recipient';
const target = 'workspace';
const source = 'publisher';
const slug = 'template';
const key = useKey(user, id);
const settings = new Map<string, string>();
const entries = new Map<string, string>();
const snapshot: Snapshot = {
    creator: 'creator', official: false, services: [], workspaceId: source, slug,
    page: { title: 'Template', byline: '', headline: 'Headline', intro: '', cover: null, sections: [] },
    setup: {
        appearance: { base: 'default', light: {}, dark: {} },
        plugins: ['required', 'optional'], optionalPlugins: ['optional'],
        connectors: [], prompts: [], tools: [],
    },
};
const store: WorkspaceTemplateStore = {
    async read(keys) {
        return keys.map((key) => entries.get(key) ?? null);
    },
    async commit({ checks = {}, set = {}, increment = [] }) {
        if (Object.entries(checks).some(([key, expected]) => (entries.get(key) ?? null) !== expected)) return false;
        for (const [key, value] of Object.entries(set)) {
            if (value === null) entries.delete(key);
            else entries.set(key, value);
        }
        for (const key of increment) entries.set(key, String(Number(entries.get(key) ?? 0) + 1));
        return true;
    },
    async workspaceIsLive() { return true; },
};

beforeEach(() => {
    entries.clear();
    settings.clear();
    const record: SetupRecord = { id, user, slug, source, target, created: 1, complete: false, signup: false };
    entries.set(key, JSON.stringify(record));
    entries.set('seed:' + key, JSON.stringify(snapshot));
    entries.set('pending:' + user, JSON.stringify([{ id, slug, source }]));
});

describe('pending template plugin setup', () => {
    it('exposes only unfinished required plugins after content is applied and the lease is released', async () => {
        const claim = await claimSetup(event, user, id);
        expect(await pendingTemplatePluginsForWorkspace(event, user, target)).toEqual([]);
        await claim.save({ contentApplied: true });
        await claim.release();

        expect(await pendingTemplatePluginsForWorkspace(event, user, target)).toEqual(['required']);
        expect(await pendingTemplatePluginsForWorkspace(event, user, 'another-workspace')).toEqual([]);
        expect(await pendingTemplatePluginsForWorkspace(event, 'another-user', target)).toEqual([]);

        const resumed = await claimSetup(event, user, id);
        expect(resumed.record.contentApplied).toBe(true);
        await resumed.finish([]);
        await resumed.release();
        expect(await pendingTemplatePluginsForWorkspace(event, user, target)).toEqual([]);
    });

    it('requires content to be applied again when the original target is replaced', async () => {
        const claim = await claimSetup(event, user, id);
        await claim.save({ prepared: true, contentApplied: true });
        entries.set('slug:' + slug, source);
        entries.set('pub:' + source, JSON.stringify({ live: true, slug }));
        entries.set('setup:' + source, JSON.stringify(snapshot));

        await claim.restart();
        await claim.save({ target: 'replacement' });
        expect(claim.record.contentApplied).toBe(false);
        expect(await pendingTemplatePluginsForWorkspace(event, user, 'replacement')).toEqual([]);
        await claim.release();
    });
});

describe('site default workspace template', () => {
    async function pendingDefault(event: H3Event, account: string, workspace: string) {
        return (await pendingSetups(event, account, workspace)).find(item => item.id !== id) ?? null;
    }
    const revision = 'a'.repeat(64);
    const next = { slug, revision };
    beforeEach(() => {
        entries.set('slug:' + slug, source);
        entries.set('pub:' + source, JSON.stringify({ live: true, ...next }));
        entries.set('setup:' + source, JSON.stringify(snapshot));
    });

    it('keeps independent first-open snapshots and leaves explicit link requests and referral counts alone', async () => {
        expect(await assignSiteDefault(event, user, 'before')).toBe(false);
        await saveSiteDefault(event, null, next);
        expect(await assignSiteDefault(event, user, 'first')).toBe(true);
        expect(await assignSiteDefault(event, user, 'second')).toBe(true);
        expect(await assignSiteDefault(event, user, 'first')).toBe(false);
        expect(await pendingSetups(event, 'other')).toEqual([]);
        const first = (await pendingDefault(event, user, 'first'))!;
        const second = (await pendingDefault(event, user, 'second'))!;
        expect(first.id).not.toBe(second.id);
        await saveSiteDefault(event, revision, null);
        entries.delete('setup:' + source);
        const claim = await claimSetup(event, user, first.id);
        expect(claim.record).toMatchObject({ prepared: true, target: 'first', siteDefault: true, signup: false });
        expect(claim.record.terms).toBeUndefined();
        expect(claim.snapshot?.setup).toEqual(snapshot.setup);
        await expect(claim.restart()).rejects.toMatchObject({ statusCode: 404 });
        await claim.save({ contentApplied: true });
        expect(await pendingTemplatePluginsForWorkspace(event, user, 'first')).toEqual(['required']);
        await claim.finish([]);
        await claim.release();
        expect(await pendingDefault(event, user, 'first')).toBeNull();
        expect(await pendingDefault(event, user, 'second')).toEqual(second);
        expect(await pendingSetups(event, user)).toEqual([{ id, source, slug }]);
        for (const key of ['created:' + source, 'signups:' + source, 'signup:' + user, 'seed:' + useKey(user, first.id)])
            expect(entries.has(key)).toBe(false);
    });

    const openAs = (account: string, role = 'owner') => prepareDefaultOnActivation(event, {
        role, workspace: { id: target }, user: { id: account },
    } as Parameters<typeof prepareDefaultOnActivation>[1]);

    it('preserves owner settings when a connector fails after model initialization', async () => {
        const models = { defaultModel: 'example/original', pinned: [] };
        entries.set('setup:' + source, JSON.stringify({
            ...snapshot, setup: { ...snapshot.setup, models },
            services: [{ name: 'Example', url: 'https://example.com', signIn: 'none' }],
        }));
        await saveSiteDefault(event, null, next);
        await assignSiteDefault(event, user, target);
        vi.mocked(createService).mockRejectedValueOnce(new Error('timeout'));
        await expect(openAs(user)).rejects.toThrow('timeout');
        expect(settings.get('chat.modelChoices')).toBe(JSON.stringify(models));
        const edited = JSON.stringify({ defaultModel: 'example/edited', pinned: [] });
        settings.set('chat.modelChoices', edited);
        await openAs(user);
        expect(settings.get('chat.modelChoices')).toBe(edited);
        expect(await pendingTemplatePluginsForWorkspace(event, user, target)).toEqual(['required']);
    });

    it('shares a single setup and lease across verified owners, excluding non-owners', async () => {
        await saveSiteDefault(event, null, next);
        await assignSiteDefault(event, user, target);
        await openAs(user, 'editor');
        expect(settings.size).toBe(0);
        const assigned = (await pendingDefault(event, 'replacement', target))!;
        expect(assigned).toEqual(await pendingDefault(event, user, target));
        const claim = await claimSetup(event, user, assigned.id);
        await expect(openAs('replacement')).rejects.toMatchObject({ statusCode: 409 });
        await claim.release();
        await openAs('replacement');
        expect(settings.get('template.appearance')).toBe(JSON.stringify(snapshot.setup.appearance));
        expect(await pendingTemplatePluginsForWorkspace(event, 'replacement', target)).toEqual(['required']);
    });

    it('rejects stale saves and requires approval of republished content', async () => {
        await saveSiteDefault(event, null, next);
        await expect(saveSiteDefault(event, null, null)).rejects.toMatchObject({ statusCode: 409 });
        const updated = { slug, revision: 'b'.repeat(64) };
        entries.set('pub:' + source, JSON.stringify({ live: true, ...updated }));
        await expect(saveSiteDefault(event, revision, next)).rejects.toMatchObject({ statusCode: 409 });
        expect(await readSiteDefault(event)).toMatchObject({ status: 'changed' });
        expect(await assignSiteDefault(event, user, 'new')).toBe(false);
        await saveSiteDefault(event, revision, updated);
        expect(await readSiteDefault(event)).toMatchObject({ status: 'active' });
        expect(await assignSiteDefault(event, user, 'new')).toBe(true);
    });

    it.each(['block', 'deleted', 'unpublish', 'reassigned'])('falls back on %s without following a reused URL', async reason => {
        await saveSiteDefault(event, null, next);
        if (reason === 'block') entries.set('block:' + source, '1');
        if (reason === 'deleted') vi.spyOn(store, 'workspaceIsLive').mockResolvedValueOnce(false).mockResolvedValueOnce(false);
        if (reason === 'unpublish') entries.set('pub:' + source, JSON.stringify({ live: false, ...next }));
        if (reason === 'reassigned') entries.set('slug:' + slug, 'other');
        expect(await readSiteDefault(event)).toMatchObject({ status: 'unavailable' });
        expect(await assignSiteDefault(event, user, 'new')).toBe(false);
        expect(await pendingDefault(event, user, 'new')).toBeNull();
        await saveSiteDefault(event, revision, null);
        expect(await readSiteDefault(event)).toBeNull();
        vi.restoreAllMocks();
    });
});
