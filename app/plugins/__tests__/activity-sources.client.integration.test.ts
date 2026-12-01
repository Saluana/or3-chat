import Dexie from 'dexie';
import { afterEach, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { evictWorkspaceDb, setActiveWorkspaceDb } from '~/db/client';
import { getActivityRegistry } from '~/core/activity/registry';
import activityPlugin from '../activity-sources.client';

const session = ref<{ user: { id: string }; workspace: { id: string } } | null>(null);
const track = vi.fn<(job: { jobId: string }) => void>();
vi.mock('~/composables/auth/useSessionContext', () => ({
    getCachedSessionContext: () => session.value,
    useSessionContext: () => ({ data: ref({ session: session.value }) }),
}));
vi.mock('~/utils/chat/openrouterStream', () => ({ abortBackgroundJob: vi.fn() }));
vi.mock('~/utils/chat/useAi-internal/backgroundJobs', () => ({
    backgroundJobTrackers: new Map(),
    ensureBackgroundJobTracker: (job: { jobId: string }) => track(job),
    refreshPendingClientToolsForWorkspace: vi.fn(),
}));

afterEach(() => {
    vi.unstubAllGlobals();
    track.mockClear();
});

it.each([false, true])('keeps history available and restores detached jobs only on Cloud (SSR auth %s)', async ssrAuthEnabled => {
    const workspace = crypto.randomUUID();
    const db = setActiveWorkspaceDb(workspace);
    session.value = ssrAuthEnabled ? { user: { id: 'owner' }, workspace: { id: workspace } } : null;
    // Admission can be disabled after a job starts. SSR can still read its status.
    vi.stubGlobal('useRuntimeConfig', () => ({ public: { ssrAuthEnabled, backgroundStreaming: { enabled: false } } }));
    let unmount: (() => void) | undefined;
    try {
        await db.messages.put({
            id: 'message', thread_id: 'thread', index: 1, role: 'assistant', pending: true,
            data: { background_job_id: 'detached-job', background_job_status: 'streaming' },
            created_at: 1, updated_at: 2, clock: 1, deleted: false,
        });
        const app = { vueApp: { onUnmount(fn: () => void) { unmount = fn; } } };
        activityPlugin(app as never);
        await nextTick();
        // IndexedDB schedules this write transaction after any startup read.
        await db.transaction('rw', db.messages, () => db.messages.count());
        expect(track.mock.calls.map(([job]) => job.jobId)).toEqual(ssrAuthEnabled ? ['detached-job'] : []);
        const { runs } = await getActivityRegistry().listRuns();
        expect(runs.map(run => run.id)).toEqual(['detached-job']);
    } finally {
        unmount?.();
        setActiveWorkspaceDb(null);
        evictWorkspaceDb(workspace);
        await Dexie.delete(db.name);
    }
});
