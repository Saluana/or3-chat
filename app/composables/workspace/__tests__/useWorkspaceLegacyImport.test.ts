import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectScope, ref } from 'vue';
import { Or3DB, evictWorkspaceDb, setActiveWorkspaceDb } from '~/db/client';
import type { SessionPayload } from '~/composables/auth/useSessionContext';
import { _resetHookBridge } from '~/core/sync/hook-bridge';
import { copyLegacyWorkspaceData, useWorkspaceLegacyImport } from '../useWorkspaceLegacyImport';

vi.mock('~/core/hooks/useHooks', () => ({
    useHooks: () => ({
        _engine: {
            applyFiltersSync: (_key: string, value: unknown) => value,
        },
        doAction: async () => undefined,
    }),
}));

const databases: Or3DB[] = [];

function createDb(prefix: string): Or3DB {
    const db = new Or3DB(`${prefix}-${crypto.randomUUID()}`);
    databases.push(db);
    return db;
}

afterEach(async () => {
    _resetHookBridge();
    await Promise.all(
        databases.splice(0).map(async (db) => {
            db.close();
            await db.delete();
        })
    );
});

describe('copyLegacyWorkspaceData', () => {
    it('leaves device credentials, workspace lists and sign-out policies in the source', async () => {
        const source = createDb('legacy-source');
        const target = createDb('legacy-target');
        await Promise.all([source.open(), target.open()]);
        const names = ['openai_api_key', 'openrouter_api_key', 'workspace.manager.cache',
            'workspace.logout.policy.other', 'ordinary-setting'];
        const rows = names.map(name => ({
            id: `kv:${name}`, name, value: 'original', created_at: 1, updated_at: 1, deleted: false, clock: 1,
        }));
        await source.kv.bulkPut(rows);
        await target.kv.put({ ...rows[0]!, value: 'destination' });

        await copyLegacyWorkspaceData(source, target);

        expect(await source.kv.count()).toBe(names.length);
        expect(await target.kv.count()).toBe(2);
        expect((await target.kv.get('kv:openai_api_key'))?.value).toBe('destination');
        expect((await target.kv.get('kv:ordinary-setting'))?.value).toBe('original');
        expect((await target.pending_ops.toArray()).map(op => op.pk)).toEqual(['kv:ordinary-setting']);
    });

    it('copies legacy rows and atomically queues synced entities for upload', async () => {
        const source = createDb('legacy-source');
        const target = createDb('legacy-target');
        await Promise.all([source.open(), target.open()]);

        await source.projects.put({
            id: 'project-1',
            name: 'Legacy project',
            data: {},
            created_at: 1,
            updated_at: 1,
            deleted: false,
            clock: 1,
        });
        await source.threads.put({
            id: 'thread-1',
            title: 'Legacy chat',
            created_at: 1,
            updated_at: 1,
            status: 'ready',
            deleted: false,
            pinned: false,
            forked: false,
            clock: 1,
        });
        await source.messages.put({
            id: 'message-1',
            thread_id: 'thread-1',
            role: 'user',
            index: 0,
            data: { content: 'legacy message' },
            pending: false,
            created_at: 1,
            updated_at: 1,
            deleted: false,
            clock: 1,
        });
        await source.posts.put({
            id: 'document-1',
            title: 'Legacy document',
            content: '',
            postType: 'doc',
            meta: '[]',
            created_at: 1,
            updated_at: 1,
            deleted: false,
            clock: 1,
        });

        await expect(copyLegacyWorkspaceData(source, target)).resolves.toEqual({
            threads: 1,
            messages: 1,
            projects: 1,
        });

        expect(await target.projects.get('project-1')).toBeDefined();
        expect(await target.threads.get('thread-1')).toBeDefined();
        expect(await target.messages.get('message-1')).toBeDefined();
        expect(await target.posts.get('document-1')).toMatchObject({
            postType: 'doc',
        });

        expect(await target.sync_state.get('sync_history')).toMatchObject({ firstBindEligible: false });
        const pending = await target.pending_ops.toArray();
        expect(pending.map((op) => op.tableName).sort()).toEqual([
            'messages',
            'posts',
            'projects',
            'threads',
        ]);
        expect(
            pending.every(
                (op) =>
                    op.status === 'pending' &&
                    Boolean(op.stamp.hlc) &&
                    Boolean(op.stamp.opId)
            )
        ).toBe(true);
    });
});

describe('verified import destination', () => {
    function fixture() {
        const source = createDb('legacy-source');
        const id = crypto.randomUUID();
        const session = ref<SessionPayload>({
            appAccessAllowed: true,
            session: { authenticated: true, user: { id: 'user' }, workspace: { id, name: 'Destination' }, role: 'editor' },
        });
        const scope = effectScope();
        const importer = scope.run(() => useWorkspaceLegacyImport(source, session))!;
        const cleanup = () => {
            scope.stop();
            setActiveWorkspaceDb(null);
            evictWorkspaceDb(id);
        };
        return { source, id, session, importer, cleanup };
    }

    it('requires an authenticated, writable session matching the bound DB', async () => {
        const { id, session, importer, cleanup } = fixture();
        try {
            expect(importer.destination.value).toBeNull();
            databases.push(setActiveWorkspaceDb(id));
            const target = importer.destination.value!;
            expect(target.id).toBe(id);
            session.value.session!.role = 'viewer';
            expect(importer.destination.value).toBeNull();
            session.value.session!.role = 'owner';
            session.value.appAccessAllowed = false;
            expect(importer.destination.value).toBeNull();
            session.value.appAccessAllowed = true;
            session.value.session!.workspace = undefined;
            expect(importer.destination.value).toBeNull();
            await expect(importer.importLocalData(target)).rejects.toThrow(/access changed/);
        } finally { cleanup(); }
    });

    it('rejects a switch away and back while the source is being read', async () => {
        const { source, id, importer, cleanup } = fixture();
        try {
            const db = setActiveWorkspaceDb(id);
            databases.push(db);
            await source.projects.put({ id: 'p', name: 'Project', data: {}, created_at: 1, updated_at: 1, deleted: false, clock: 1 });
            const pending = importer.importLocalData(importer.destination.value!);
            setActiveWorkspaceDb(null);
            setActiveWorkspaceDb(id);
            await expect(pending).rejects.toThrow(/access changed/);
            expect(await db.projects.count()).toBe(0);
            expect(await db.pending_ops.count()).toBe(0);
            expect(await source.projects.count()).toBe(1);
        } finally { cleanup(); }
    });

    it('rolls back the entire import and outbox when the user changes during a write', async () => {
        const { source, id, session, importer, cleanup } = fixture();
        try {
            const db = setActiveWorkspaceDb(id);
            databases.push(db);
            await source.projects.put({ id: 'p', name: 'Project', data: {}, created_at: 1, updated_at: 1, deleted: false, clock: 1 });
            const before = await db.sync_state.get('sync_history');
            db.projects.hook('creating', () => { session.value.session!.user = { id: 'someone-else' }; });
            await expect(importer.importLocalData(importer.destination.value!)).rejects.toThrow(/access changed/);
            expect(await db.projects.count()).toBe(0);
            expect(await db.pending_ops.count()).toBe(0);
            expect(await db.sync_state.get('sync_history')).toEqual(before);
            expect(await source.projects.count()).toBe(1);
        } finally { cleanup(); }
    });
});
