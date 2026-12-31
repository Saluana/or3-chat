// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, createRouter, defineEventHandler, toWebHandler } from 'h3';

type Role = 'owner' | 'editor' | 'viewer';
const HISTORY = 'history-1';
const WORKSPACE = 'team';

// The durable state both workers share. Each worker gets its own module graph,
// so session caches and invalidation revisions stay process-local as they do in
// production. Sessions, roles, guards and routes are real.
const shared = vi.hoisted(() => ({
    role: 'owner' as string | null,
    storeError: false,
    adminError: false,
    admin: false,
    adminChecks: 0,
    provision: vi.fn(),
    effects: [] as string[],
    settings: new Map<string, string>(),
    hold: null as null | { at: string; enter: () => void; released: Promise<void> },
    async reach(point: string) {
        if (shared.hold?.at !== point) return;
        const { enter, released } = shared.hold;
        shared.hold = null;
        enter();
        await released;
    },
    config: {
        auth: { enabled: true, provider: 'fixture', registrationMode: 'closed' },
        admin: { auth: { username: 'admin', password: 'fixture-password' } },
        sync: { enabled: true, provider: 'fixture-store' },
        storage: { enabled: false }, security: { proxy: {} }, limits: {},
        public: { sync: { provider: 'fixture-store' } },
    },
}));

vi.mock('#imports', () => ({ useRuntimeConfig: () => shared.config }));
vi.mock('../registry', () => ({ getAuthProvider: () => ({ getSession: async () => ({
    provider: 'fixture', user: { id: 'subject' }, expiresAt: new Date(Date.now() + 3_600_000),
}) }) }));
// A dedicated checker, like Convex's, which does not ask to be rechecked on cached sessions.
vi.mock('../deployment-admin', () => ({ getDeploymentAdminChecker: () => ({
    checkDeploymentAdmin: async () => {
        shared.adminChecks += 1;
        if (shared.adminError) throw new Error('private provider detail');
        return shared.admin;
    },
}) }));
vi.mock('../store/registry', () => ({ getAuthWorkspaceStore: () => ({
    getUser: async () => ({ userId: 'member' }),
    // Like the real stores, fall back to a remaining workspace after removal.
    getOrCreateDefaultWorkspace: async () => {
        shared.provision();
        return shared.role ? { workspaceId: 'team', workspaceName: 'Team' } : { workspaceId: 'personal', workspaceName: 'Personal' };
    },
    getWorkspaceRole: async ({ workspaceId }: { workspaceId: string }) => workspaceId === 'personal' ? 'owner' : shared.role,
    listUserWorkspaces: async () => {
        if (shared.storeError) throw new Error('private provider detail');
        return [
            { id: 'personal', name: 'Personal', role: 'owner' },
            ...(shared.role ? [{ id: 'team', name: 'Team', role: shared.role }] : []),
        ];
    },
}) }));
vi.mock('../../sync/gateway/registry', () => ({ getActiveSyncGatewayAdapter: () => ({
    capabilities: { historyIncarnation: 'v1', snapshotBootstrap: 'snapshot-v1', historyRetention: 'snapshot-v1' },
    getHistoryIncarnation: async () => { await shared.reach('history'); return 'history-1'; },
    pull: async () => {
        await shared.reach('pull');
        return { historyIncarnation: 'history-1', changes: [], nextCursor: 0, hasMore: false, oldestRetainedVersion: 0, requiresSnapshot: false };
    },
    snapshot: async () => {
        await shared.reach('snapshot');
        return { historyIncarnation: 'history-1', workspaceId: 'team', snapshotId: 's1', highWatermark: 0, items: [], nextPageToken: null };
    },
    push: async (_event: unknown, batch: { ops: Array<{ stamp: { opId: string } }> }) => {
        shared.effects.push('push');
        return { historyIncarnation: 'history-1', serverVersion: 1,
            results: batch.ops.map(op => ({ opId: op.stamp.opId, success: true, serverVersion: 1 })) };
    },
    updateCursor: async () => { shared.effects.push('cursor'); },
    gcChangeLog: async () => { shared.effects.push('gc'); return { deletedCount: 0 }; },
}) }));
vi.mock('../../admin/stores/registry', () => ({
    getWorkspaceSettingsStore: () => ({
        get: async (workspace: string, key: string) => {
            await shared.reach('settings');
            return shared.settings.get(`${workspace}:${key}`) ?? null;
        },
        set: async (workspace: string, key: string) => { shared.effects.push(`set ${workspace}:${key}`); },
        compareAndSet: async (workspace: string, key: string) => { shared.effects.push(`set ${workspace}:${key}`); return true; },
    }),
    getAdminUserStore: () => ({ revokeAdmin: async () => { shared.admin = false; } }),
    getWorkspaceAccessStore: () => ({
        removeMember: async () => { shared.role = null; },
        setMemberRole: async ({ role }: { role: string }) => { shared.role = role; },
    }),
}));
// Admin authentication has its own route-policy suites; the mutation and its invalidation are real.
vi.mock('../../admin/api', () => ({ requireAdminApiContext: async () => ({
    principal: { kind: 'workspace_admin' }, session: { workspace: { id: 'team' } },
}) }));

const history = { historyIncarnation: HISTORY, historyIncarnationCapability: 'incarnation-v1', unavailableRecordCapability: 'unavailable-v1' };
const scope = { workspaceId: WORKSPACE };
const document = {
    id: 'pending-1', tableName: 'posts', operation: 'put', pk: 'doc', createdAt: 1, attempts: 0, status: 'pending',
    payload: { id: 'doc', title: 'Doc', content: 'Doc', post_type: 'doc', deleted: false, created_at: 1, updated_at: 1, clock: 1 },
    stamp: { deviceId: 'device', opId: 'a1b2c3d4-5678-4abc-8def-123456789001', hlc: '0000000000001:00000:device', clock: 1 },
};
const layout = { version: 1, rows: [{ id: 'row', columns: 1, cells: [{ id: 'cell', span: 1, blocks: [] }] }] };

// `needs` is the least role that keeps access. `holdAt` is the last wait before the final check.
const operations = {
    pull: { path: '/pull', body: { ...history, scope, cursor: 0, limit: 10 }, needs: 'viewer', holdAt: 'pull' },
    snapshot: { path: '/snapshot', body: { ...history, scope, pageSize: 10 }, needs: 'viewer', holdAt: 'snapshot' },
    push: { path: '/push', body: { ...history, scope, ops: [document] }, needs: 'editor', holdAt: 'history' },
    cursor: { path: '/cursor', body: { ...history, scope, deviceId: 'device', version: 0 }, needs: 'viewer', holdAt: 'history' },
    gc: { path: '/gc', body: { scope, retentionSeconds: 3600 }, needs: 'owner', holdAt: null },
    'read Home': { path: `/home?workspaceId=${WORKSPACE}`, body: null, needs: 'viewer', holdAt: 'settings' },
    'write Home': { path: '/home', body: { workspaceId: WORKSPACE, revision: 0, layout }, needs: 'owner', holdAt: 'settings' },
    'read models': { path: `/models?workspaceId=${WORKSPACE}`, body: null, needs: 'viewer', holdAt: 'settings' },
    'write models': { path: '/models', body: { workspaceId: WORKSPACE, models: { pinned: [], defaultModel: null } }, needs: 'owner', holdAt: 'body' },
} as const;
type Operation = keyof typeof operations;
const names = Object.keys(operations) as Operation[];
const rank: Record<Role, number> = { viewer: 0, editor: 1, owner: 2 };

async function startWorker() {
    vi.resetModules();
    const router = createRouter()
        .post('/pull', (await import('../../api/sync/pull.post')).default)
        .post('/snapshot', (await import('../../api/sync/snapshot.post')).default)
        .post('/push', (await import('../../api/sync/push.post')).default)
        .post('/cursor', (await import('../../api/sync/update-cursor.post')).default)
        .post('/gc', (await import('../../api/sync/gc-change-log.post')).default)
        .get('/home', (await import('../../api/workspaces/home.get')).default)
        .post('/home', (await import('../../api/workspaces/home.post')).default)
        .get('/models', (await import('../../api/workspaces/models.get')).default)
        .post('/models', (await import('../../api/workspaces/models.post')).default)
        .post('/members/remove', (await import('../../api/admin/workspace/members/remove.post')).default)
        .post('/members/set-role', (await import('../../api/admin/workspace/members/set-role.post')).default)
        .post('/admin-users/revoke', (await import('../../api/admin/admin-users/revoke.post')).default);
    const { resolveSessionContext } = await import('../session');
    const { requireAdminAccess } = await import('../admin');
    router.get('/admin', defineEventHandler(async event => {
        requireAdminAccess(await resolveSessionContext(event));
        return { ok: true };
    }));
    const handle = toWebHandler(createApp().use(router));
    const send = (path: string, body: unknown) => handle(new Request(`http://or3.test${path}`, body === null ? {} : {
        method: 'POST',
        headers: { origin: 'http://or3.test', host: 'or3.test', 'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' },
        // A stream lets a request finish uploading after its session check.
        body: new ReadableStream({
            async pull(controller) {
                await shared.reach('body');
                controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
                controller.close();
            },
        }, { highWaterMark: 0 }),
        duplex: 'half',
    } as RequestInit));
    return {
        run: (name: Operation) => send(operations[name].path, operations[name].body),
        openAdmin: () => send('/admin', null),
        async revokeAdmin() {
            expect((await send('/admin-users/revoke', { userId: 'member' })).status).toBe(200);
        },
        async changeMember(role: Role | 'removed') {
            const target = { workspaceId: WORKSPACE, userId: 'member' };
            const response = role === 'removed'
                ? await send('/members/remove', target)
                : await send('/members/set-role', { ...target, role });
            expect(response.status).toBe(200);
        },
    };
}

describe('membership changes made by another worker', () => {
    beforeEach(() => {
        shared.role = 'owner';
        shared.storeError = false;
        shared.adminError = false;
        shared.admin = false;
        shared.adminChecks = 0;
        shared.hold = null;
        shared.effects.length = 0;
        shared.settings.clear();
        shared.provision.mockClear();
        vi.stubGlobal('useRuntimeConfig', () => shared.config);
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    const changes = names.flatMap(name => (['removed', 'viewer', 'editor'] as const).map(change => ({
        name, change, allowed: change !== 'removed' && rank[change] >= rank[operations[name].needs],
    })));

    it.each(changes)('$name on a primed worker after $change: allowed=$allowed', async ({ name, change, allowed }) => {
        const workerA = await startWorker();
        const workerB = await startWorker();
        expect((await workerA.run(name)).status).toBe(200);
        expect((await workerA.run(name)).status).toBe(200);
        expect(shared.provision).toHaveBeenCalledOnce(); // worker A is serving its cached session
        shared.effects.length = 0;

        await workerB.changeMember(change);
        const response = await workerA.run(name);
        if (allowed) expect(response.status).toBe(200);
        else {
            expect([403, 409]).toContain(response.status);
            expect(shared.effects).toEqual([]);
        }
    });

    it.each(changes.filter(({ name }) => operations[name].holdAt))(
        '$name paused after its session check, then $change: allowed=$allowed',
        async ({ name, change, allowed }) => {
            const workerA = await startWorker();
            const workerB = await startWorker();
            expect((await workerA.run(name)).status).toBe(200);
            shared.effects.length = 0;

            let release!: () => void;
            const released = new Promise<void>(resolve => { release = resolve; });
            const entered = new Promise<void>(resolve => {
                shared.hold = { at: operations[name].holdAt!, enter: resolve, released };
            });
            const pending = workerA.run(name);
            await Promise.race([entered, pending.then(() => { throw new Error('The request finished before it paused'); })]);
            await workerB.changeMember(change);
            release();

            const response = await pending;
            expect(response.status).toBe(allowed ? 200 : 403);
            if (!allowed) expect(shared.effects).toEqual([]);
        }
    );

    it('restores access without waiting for the cache to expire', async () => {
        const workerA = await startWorker();
        const workerB = await startWorker();
        expect((await workerA.run('push')).status).toBe(200);
        await workerB.changeMember('viewer');
        expect((await workerA.run('push')).status).toBe(403);
        await workerB.changeMember('editor');
        expect((await workerA.run('push')).status).toBe(200);
    });

    it('drops a deployment-admin grant revoked by another worker', async () => {
        shared.admin = true;
        const workerA = await startWorker();
        const workerB = await startWorker();
        expect((await workerA.openAdmin()).status).toBe(200);
        expect((await workerA.openAdmin()).status).toBe(200);
        expect(shared.provision).toHaveBeenCalledOnce(); // worker A is serving its cached session

        await workerB.revokeAdmin();
        expect((await workerA.openAdmin()).status).toBe(403);
    });

    it('fails closed with a retryable error while an admin grant cannot be read, then recovers', async () => {
        shared.admin = true;
        const worker = await startWorker();
        expect((await worker.openAdmin()).status).toBe(200);
        shared.adminError = true;
        const response = await worker.openAdmin();
        expect(response.status).toBe(503);
        expect(await response.text()).not.toContain('private provider detail');
        shared.adminError = false;
        expect((await worker.openAdmin()).status).toBe(200);
        expect(shared.provision).toHaveBeenCalledOnce();
    });

    it('adds no admin grant lookup to a cached session without one', async () => {
        const worker = await startWorker();
        expect((await worker.run('pull')).status).toBe(200);
        expect((await worker.run('pull')).status).toBe(200);
        expect(shared.adminChecks).toBe(1);
    });

    it('fails closed with a retryable error while membership cannot be read, then recovers', async () => {
        const worker = await startWorker();
        expect((await worker.run('pull')).status).toBe(200);
        shared.storeError = true;
        const response = await worker.run('pull');
        expect(response.status).toBe(503);
        expect(await response.text()).not.toContain('private provider detail');
        shared.storeError = false;
        expect((await worker.run('pull')).status).toBe(200);
        expect(shared.provision).toHaveBeenCalledOnce();
    });
});
