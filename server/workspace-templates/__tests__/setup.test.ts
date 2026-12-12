import type { H3Event } from 'h3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceTemplateStore } from '../../admin/stores/types';
import { claimSetup, pendingTemplatePluginsForWorkspace, useKey, type SetupRecord } from '../setup';
import type { Snapshot } from '../store';

vi.mock('#imports', () => ({
    useRuntimeConfig: () => ({ sync: { provider: 'test' } }),
}));
vi.mock('../../admin/stores/registry', () => ({
    getAdminStoreProvider: () => ({ createWorkspaceTemplateStore: () => store }),
}));

const event = { context: {} } as H3Event;
const id = 'request';
const user = 'recipient';
const target = 'workspace';
const source = 'publisher';
const slug = 'template';
const key = useKey(user, id);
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
