import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, expect, it, vi } from 'vitest';
import { setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { NotificationService } from '~/core/notifications/notification-service';
import type { BackgroundJobTracker } from '../types';
import type { BackgroundJobStatus } from '~/utils/chat/openrouterStream';

const session = vi.hoisted(() => ({ current: { authenticated: true, user: { id: 'owner' }, workspace: { id: 'origin' } } }));
vi.mock('~/composables/auth/useSessionContext', () => ({ getCachedSessionContext: () => session.current }));
const ids: string[] = [];
afterEach(async () => {
    setActiveWorkspaceDb(null);
    for (const id of ids.splice(0)) { evictWorkspaceDb(id); await Dexie.delete(`or3-db-${id}`); }
    vi.unstubAllGlobals();
});

it('stores detached completion in its originating workspace even with a current-workspace push listener', async () => {
    const originId = crypto.randomUUID(); const currentId = crypto.randomUUID(); ids.push(originId, currentId);
    const origin = setActiveWorkspaceDb(originId); await origin.open();
    const current = setActiveWorkspaceDb(currentId); await current.open();
    session.current.workspace.id = currentId;
    const raw = createHookEngine(); const hooks = createTypedHookEngine(raw);
    vi.stubGlobal('__OR3_TEST_CLIENT', true); vi.stubGlobal('__NUXT_HOOKS__', raw);
    const stop = new NotificationService(current, hooks, 'owner').startListening();
    const tracker = { jobId: 'job', userId: 'owner', threadId: 'private-thread', messageId: 'reply',
        originDb: origin, workspaceId: originId, subscribers: new Set() } as BackgroundJobTracker;
    try {
        const { emitBackgroundComplete } = await import('../backgroundJobNotifications');
        await emitBackgroundComplete(tracker, { status: 'complete' } as BackgroundJobStatus);
        expect(await current.notifications.count()).toBe(0);
        const stored = (await origin.notifications.toArray())[0]!;
        expect(stored.thread_id).toBe('private-thread');
        expect(stored.actions?.[0]?.data?.workspaceId).toBe(originId);
    } finally { stop(); }
});

it.each(['visible', 'server', 'account'] as const)('skips a stale alert when delivery changes during the storage filter: %s', async change => {
    vi.resetModules();
    const id = crypto.randomUUID();
    ids.push(id);
    const db = setActiveWorkspaceDb(id);
    await db.open();
    const raw = createHookEngine();
    vi.stubGlobal('__OR3_TEST_CLIENT', true);
    vi.stubGlobal('__NUXT_HOOKS__', raw);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const tracker = { jobId: 'job', userId: 'owner', threadId: 'thread', messageId: 'reply',
        originDb: db, workspaceId: id, subscribers: new Set([{}]),
        preferServerNotifications: change === 'server' } as BackgroundJobTracker;
    const filter = vi.fn((payload: unknown) => {
        if (change === 'visible') visibility.mockReturnValue('visible');
        if (change === 'server') tracker.subscribers.clear();
        if (change === 'account') session.current.user.id = 'other';
        return payload;
    });
    raw.addFilter('notify:filter:before_store', filter);
    try {
        const { emitBackgroundComplete } = await import('../backgroundJobNotifications');
        await emitBackgroundComplete(tracker, { status: 'complete' } as BackgroundJobStatus);
        expect(filter).toHaveBeenCalledOnce();
        expect(await db.notifications.count()).toBe(0);
    } finally {
        session.current.user.id = 'owner';
        visibility.mockRestore();
    }
});

it.each(['open', 'hidden', 'other-workspace', 'other-chat'] as const)(
    'rechecks a finished chat after a delayed local notification filter (%s)', async view => {
        vi.resetModules();
        const client = await import('~/db/client');
        const origin = crypto.randomUUID(); const other = crypto.randomUUID();
        ids.push(origin, other);
        const db = client.setActiveWorkspaceDb(origin); await db.open();
        session.current.workspace.id = origin;
        const raw = createHookEngine();
        vi.stubGlobal('__OR3_TEST_CLIENT', true);
        vi.stubGlobal('__NUXT_HOOKS__', raw);
        const panes = { value: [] as Array<{ mode: string; threadId: string }> };
        vi.stubGlobal('__or3MultiPaneApi', { panes });
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        const tracker = { jobId: 'job', userId: 'owner', threadId: 'thread', messageId: 'reply',
            originDb: db, workspaceId: origin, subscribers: new Set(), preferServerNotifications: false } as BackgroundJobTracker;
        const service = new NotificationService(db, createTypedHookEngine(raw), 'owner');
        let read = false;
        raw.addFilter('notify:filter:before_store', async (payload: unknown) => {
            if (view === 'other-workspace') {
                client.setActiveWorkspaceDb(other);
                session.current.workspace.id = other;
            }
            if (view === 'hidden') visibility.mockReturnValue('hidden');
            panes.value.push({ mode: 'chat', threadId: view === 'other-chat' ? 'different' : 'thread' });
            if (view === 'open') {
                await service.markThreadRead('thread');
                read = true;
            }
            return payload;
        });
        try {
            await db.messages.put({ id: 'reply', thread_id: 'thread', role: 'assistant', index: 0,
                created_at: 1, updated_at: 1, clock: 1, pending: false, deleted: false,
                data: { content: 'done', background_job_id: 'job' } });
            const { emitBackgroundComplete } = await import('../backgroundJobNotifications');
            await emitBackgroundComplete(tracker, { status: 'complete' } as BackgroundJobStatus);
            expect(read).toBe(view === 'open');
            expect(tracker.subscribers.size).toBe(0);
            expect(await db.notifications.count()).toBe(view === 'open' ? 0 : 1);
        } finally {
            visibility.mockRestore();
            client.setActiveWorkspaceDb(null);
            client.evictWorkspaceDb(origin); client.evictWorkspaceDb(other);
        }
    });
