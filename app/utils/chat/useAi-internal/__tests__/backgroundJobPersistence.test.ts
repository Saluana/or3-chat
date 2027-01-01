import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Or3DB } from '~/db/client';
import type { BackgroundJobTracker, StoredMessage } from '../types';
import type { BackgroundJobStatus } from '~/utils/chat/openrouterStream';
import type { RequestUsage } from '~~/shared/chat/compaction';
import { projectTranscriptForOpenRouter, storedMessagesToCanonicalTranscript } from '~/utils/chat/transcript';
import { projectCanonicalBackgroundMessage, readCanonicalToolProjection, normalizeTerminalWorkflowState, persistBackgroundJobUpdate, persistBackgroundTrackingInterruption } from '../backgroundJobPersistence';

const beforePatch = vi.hoisted(() => vi.fn());
const measurement = (iteration = 1, prompt = 180000): RequestUsage => ({
    prompt_tokens: prompt, completion_tokens: 42, model: 'mock',
    request_id: `request-${iteration}`, iteration, measured_at: iteration,
    prefix_message_count: iteration + 2, prefix_hash: `prefix-${iteration}`,
    configuration_hash: 'configuration', input_estimate_tokens: prompt,
});

function trackerFor(db: Or3DB): BackgroundJobTracker {
    return {
        jobId: 'job', userId: 'user', threadId: 'thread', messageId: 'assistant',
        generationId: 'generation', originDb: db, status: 'streaming', active: true,
        lastWorkflowVersion: -1, lastAttempt: 1, lastContent: '', lastReasoning: '', lastPersistedLength: 0,
        lastPersistedReasoningLength: 0, lastPersistAt: Date.now(), polling: false, streaming: false,
        subscribers: new Set(), completion: new Promise(() => {}), resolveCompletion: () => {},
    };
}

function statusFor(usage?: unknown, status: BackgroundJobStatus['status'] = 'streaming'): BackgroundJobStatus {
    return {
        id: 'job', threadId: 'thread', messageId: 'assistant', model: 'mock',
        status, chunksReceived: 1, startedAt: 1, attempt: 1,
        ...(usage === undefined ? {} : { usage }),
    } as BackgroundJobStatus;
}
vi.mock('~/core/hooks/useHooks', () => ({
    useHooks: () => ({
        applyFilters: async (_name: string, value: unknown) => value,
        doAction: beforePatch,
    }),
}));

describe('background projection ownership across tabs', () => {
    let db: Or3DB;
    beforeEach(async () => {
        (globalThis as { __OR3_TEST_CLIENT?: boolean }).__OR3_TEST_CLIENT = true;
        db = new Or3DB(`background-projection-${crypto.randomUUID()}`);
        await db.open();
        beforePatch.mockReset();
        beforePatch.mockResolvedValue(undefined);
    });
    afterEach(async () => {
        (globalThis as { __OR3_TEST_CLIENT?: boolean }).__OR3_TEST_CLIENT = undefined;
        db.close();
        await db.delete();
    });

    it.each(['metadata', 'canonical-status', 'legacy-status'] as const)('consumes birth proof atomically with remote background projection (%s)', async boundary => {
        await db.messages.put({ id: 'assistant', thread_id: 'thread', role: 'assistant', index: 0,
            created_at: 1, updated_at: 1, clock: 1, pending: true, deleted: false,
            data: { content: 'local', generation_id: 'generation', background_job_id: 'job' } });
        const project = () => {
            if (boundary === 'metadata') return projectCanonicalBackgroundMessage(db, 'assistant', { data: { content: 'remote' } });
            const tracker = trackerFor(db); tracker.canonicalHistory = boundary === 'canonical-status';
            return persistBackgroundJobUpdate(tracker, statusFor(undefined, 'complete'), 'remote', true);
        };
        const quota = () => { throw new DOMException('quota', 'QuotaExceededError'); };
        db.messages.hook('updating', quota);
        await expect(project()).rejects.toMatchObject({ name: 'QuotaExceededError' });
        db.messages.hook('updating').unsubscribe(quota);
        expect(await db.sync_state.get('sync_history')).toMatchObject({ firstBindEligible: true });
        expect((await db.messages.get('assistant'))?.data).toMatchObject({ content: 'local' });
        await project();
        expect((await db.messages.get('assistant'))?.data).toMatchObject({ content: 'remote' });
        expect(await db.sync_state.get('sync_history')).toMatchObject({ firstBindEligible: false });
    });

    it.each(['metadata', 'canonical-status', 'legacy-status'] as const)('rejects a stale history projection before its old handle closes (%s)', async boundary => {
        for (const origin of [null, 'I']) {
            db.syncHistoryAtOpen = origin;
            await db.sync_state.put({ id: 'sync_history', phase: 'ready', historyIncarnation: origin === null ? 'I' : 'J',
                firstBindEligible: false, resetTarget: null, cursor: 0, deviceId: '', lastSyncAt: 0 });
            const row = { id: 'assistant', thread_id: 'thread', role: 'assistant' as const, index: 0,
                created_at: 1, updated_at: 1, clock: 1, pending: true, deleted: false,
                data: { content: 'installed history', generation_id: 'generation', background_job_id: 'job' } };
            await db.messages.put(row);
            expect(db.isOpen()).toBe(true);
            if (boundary === 'metadata') {
                expect(await projectCanonicalBackgroundMessage(db, 'assistant', { data: { content: 'late discarded output' } })).toBe(false);
            } else {
                const tracker = trackerFor(db); tracker.canonicalHistory = boundary === 'canonical-status';
                if (tracker.canonicalHistory) expect(await readCanonicalToolProjection(tracker, statusFor())).toBe('ended');
                expect(await persistBackgroundJobUpdate(tracker, statusFor(undefined, 'complete'), 'late discarded output', true))
                    .toMatchObject({ persisted: false, superseded: true });
            }
            expect(await db.messages.get('assistant')).toEqual(row);
            expect(await db.pending_ops.count()).toBe(0);
        }
    });

    it.each(['complete', 'error', 'aborted'] as const)('retains the last measured request through a %s actual-DB merge and canonical reload', async (terminal) => {
        const toolCalls = [{ id: 'tool-1', name: 'search', status: 'complete',
            result: 'Found', label: 'Search files', runtime: 'client', completedAt: 123 }];
        await db.messages.put({
            id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 7, pending: true, deleted: false,
            data: { content: 'answer', reasoning_text: 'reasoning', tool_calls: toolCalls,
                background_job_id: 'job', generation_id: 'generation',
                plugin_receipt: { version: 1 }, compaction_marker: 'keep' },
        });
        const tracker = trackerFor(db);
        tracker.canonicalHistory = true;
        tracker.lastPersistedLength = 6;
        const writes = vi.spyOn(db.messages, 'put');

        await persistBackgroundJobUpdate(tracker, statusFor(measurement()), 'answer');
        expect((await db.messages.get('assistant'))?.data).toMatchObject({ usage: measurement() });
        expect(writes).toHaveBeenCalledTimes(1);
        await persistBackgroundJobUpdate(tracker, statusFor(measurement()), 'answer');
        expect(writes).toHaveBeenCalledTimes(1);

        const row = (await db.messages.get('assistant'))! as StoredMessage;
        await db.messages.update('assistant', { data: { ...row.data, plugin_receipt: { version: 2 } } });
        await persistBackgroundJobUpdate(tracker, statusFor(measurement(2, 210000)), 'answer');
        await persistBackgroundJobUpdate(tracker, statusFor(measurement(1, 99000)), 'answer');
        await persistBackgroundJobUpdate(tracker, statusFor({ ...measurement(3), prompt_tokens: -1 }), 'answer');
        await persistBackgroundJobUpdate(tracker, statusFor(undefined, terminal), 'answer');
        db.close();
        await db.open();
        const reloaded = (await db.messages.get('assistant'))!;
        expect(reloaded).toMatchObject({ pending: false, clock: 7, data: {
            content: 'answer', reasoning_text: 'reasoning', tool_calls: toolCalls,
            generation_id: 'generation', background_job_status: terminal,
            plugin_receipt: { version: 2 }, compaction_marker: 'keep', usage: measurement(2, 210000),
        } });
        expect(projectTranscriptForOpenRouter(storedMessagesToCanonicalTranscript([reloaded]))[0]?.data?.usage)
            .toEqual(measurement(2, 210000));
    });

    it('keeps missing usage absent and accepts genuine zero counters without erasing them with incomplete usage', async () => {
        await db.messages.put({ id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 1, pending: true, deleted: false, data: { content: '' } });
        const tracker = trackerFor(db);
        await persistBackgroundJobUpdate(tracker, statusFor(), 'text');
        expect((await db.messages.get('assistant'))?.data).not.toHaveProperty('usage');
        const zero = { ...measurement(), prompt_tokens: 0, completion_tokens: 0 };
        await persistBackgroundJobUpdate(tracker, statusFor(zero), 'text');
        await persistBackgroundJobUpdate(tracker, statusFor({ prompt_tokens: 10 }, 'complete'), 'done');
        expect((await db.messages.get('assistant'))?.data).toMatchObject({ content: 'done', usage: zero });
    });

    it('does not persist live delegation labels as saved history', async () => {
        await db.messages.put({ id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 1, pending: true, deleted: false,
            data: { content: '', generation_id: 'generation', background_job_id: 'job' } });
        const tracker = trackerFor(db);
        tracker.canonicalHistory = true;
        const call = { id: 'call', name: 'delegate_chat', status: 'pending' as const,
            delegation: { version: 3 as const, callId: 'call', children: [
                { index: 0, threadId: 'child', outcome: 'saving' as const },
            ] } };
        await persistBackgroundJobUpdate(tracker, { ...statusFor(), tool_calls: [call] }, '');
        db.close(); await db.open();
        const stored = (await db.messages.get('assistant'))!.data as Record<string, unknown>;
        expect(stored.tool_calls).toMatchObject([{ id: 'call', name: 'delegate_chat', status: 'pending' }]);
        expect((stored.tool_calls as Record<string, unknown>[])[0]).not.toHaveProperty('delegation');
        const finalActivity = { version: 1 as const, callId: 'call', children: [
            { index: 0, threadId: 'child', outcome: 'complete' as const },
        ] };
        await persistBackgroundJobUpdate(tracker, { ...statusFor(), tool_calls: [
            { ...call, status: 'complete', delegation: finalActivity },
        ] }, '');
        expect((await db.messages.get('assistant'))?.data).toMatchObject({ tool_calls: [{ delegation: finalActivity }] });
    });

    it.each([
        { attempt: 2, status: 'streaming' as const },
        { attempt: 1, content_reset: true, status: 'streaming' as const },
        { attempt: 2, content_reset: true, status: 'complete' as const },
    ])('removes usage from discarded attempt output when recovery supplies no valid measurement: %j', async (reset) => {
        await db.messages.put({ id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 1, pending: true, deleted: false,
            data: { content: 'partial', background_job_id: 'job', generation_id: 'generation',
                background_job_attempt: 1, usage: measurement(), plugin_receipt: 'retained' } });
        const tracker = trackerFor(db);
        const content = reset.status === 'complete' ? 'new' : 'recovered';
        const result = await persistBackgroundJobUpdate(tracker, { ...statusFor(), ...reset }, content, true);
        expect(result.persisted).toBe(true);
        db.close();
        await db.open();
        const stored = (await db.messages.get('assistant'))!;
        expect(stored.pending).toBe(reset.status === 'streaming');
        expect(stored.data).not.toHaveProperty('usage');
        expect(stored.data).toMatchObject({ content, plugin_receipt: 'retained',
            background_job_attempt: reset.attempt, background_job_status: reset.status, generation_id: 'generation' });
        expect(projectTranscriptForOpenRouter(storedMessagesToCanonicalTranscript([stored]))[0]?.data?.usage).toBeUndefined();
    });

    it.each(['', 'new reply'])('does not revive discarded fields if saving the attempt reset failed (reply=%s)', async content => {
        await db.messages.put({ id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 7, pending: true, deleted: false,
            data: { content: 'discarded reply', reasoning_text: 'discarded reasoning',
                generation_id: 'generation', background_job_id: 'job', background_job_attempt: 1,
                tool_calls: [{ name: 'lookup', status: 'complete', result: 'discarded' }], usage: measurement() } });
        const tracker = { ...trackerFor(db), canonicalHistory: true };
        const reset = { ...statusFor(), attempt: 2, content_reset: true, reasoning_reset: true };
        const quota = () => { throw new DOMException('quota', 'QuotaExceededError'); };
        db.messages.hook('updating', quota);
        await expect(persistBackgroundJobUpdate(tracker, reset, '', true, '', true))
            .rejects.toMatchObject({ name: 'QuotaExceededError' });
        db.messages.hook('updating').unsubscribe(quota);

        // The live tracker has already accepted attempt 2. The next frame no
        // longer carries reset flags, while the durable row is still attempt 1.
        tracker.lastAttempt = 2;
        tracker.usageResetPending = true;
        const terminal = { ...statusFor(undefined, content ? 'complete' : 'error'), attempt: 2 };
        await persistBackgroundJobUpdate(tracker, terminal, content, false, '');
        db.close();
        await db.open();
        const saved = await db.messages.get('assistant');
        expect(saved).toMatchObject({ pending: false, data: { content, reasoning_text: '', background_job_attempt: 2 } });
        expect(saved?.data).not.toHaveProperty('tool_calls');
        expect(saved?.data).not.toHaveProperty('usage');
    });

    it('accepts a measured recovery checkpoint even when its iteration precedes the discarded attempt', async () => {
        await db.messages.put({ id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 1, pending: true, deleted: false,
            data: { content: 'partial', background_job_id: 'job', generation_id: 'generation',
                background_job_attempt: 1, usage: measurement(2), plugin_receipt: 'retained' } });
        await persistBackgroundJobUpdate(trackerFor(db), { ...statusFor(measurement(1)), attempt: 2 }, 'checkpoint', true);
        expect((await db.messages.get('assistant'))?.data).toMatchObject({ usage: measurement(1), plugin_receipt: 'retained' });
    });

    it.each([
        { name: 'newer restart attempt', data: { background_job_attempt: 2 } },
        { name: 'replacement job', data: { background_job_id: 'replacement-job' } },
        { name: 'replacement generation', data: { generation_id: 'replacement-generation' } },
        { name: 'superseded retry turn', data: { superseded_by: 'new-user-turn', generation_state: 'superseded' } },
        { name: 'deleted row', data: {}, deleted: true },
    ])('preserves a $name against a late update from an older tab', async ({ data, deleted = false }) => {
        const stored = {
            id: 'assistant', thread_id: 'thread', role: 'assistant' as const,
            index: 1, created_at: 1, updated_at: 1, clock: 1, pending: true, deleted,
            data: { content: 'new durable answer', reasoning_text: 'new durable reasoning',
                background_job_id: 'job', generation_id: 'generation', background_job_attempt: 1, usage: measurement(2), ...data },
        };
        await db.messages.put(stored);
        const tracker: BackgroundJobTracker = {
            jobId: 'job', userId: 'user', threadId: 'thread', messageId: 'assistant',
            generationId: 'generation', originDb: db, status: 'streaming', active: true,
            lastWorkflowVersion: -1, lastContent: '', lastReasoning: '', lastPersistedLength: 0,
            lastPersistedReasoningLength: 0, lastPersistAt: 0, polling: false, streaming: false,
            subscribers: new Set(), completion: new Promise(() => {}), resolveCompletion: () => {},
        };
        await persistBackgroundJobUpdate(tracker, {
            ...statusFor(measurement(1)), status: 'complete', chunksReceived: 1, startedAt: 1, completedAt: 2, attempt: 1,
        }, 'old answer', false, 'old reasoning');

        expect(await db.messages.get('assistant')).toEqual(stored);
    });

    it.each([true, false])('checkpoints throttled output without advancing canonical history (missing=%s)', async interrupt => {
        await db.messages.put({ id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 7, pending: true, deleted: false,
            data: { content: 'part', reasoning_text: 'why', generation_id: 'generation',
                background_job_id: 'job', background_job_status: 'streaming' } });
        const tracker = { ...trackerFor(db), canonicalHistory: true, lastContent: 'partial', lastReasoning: 'why now' };
        const tools = [{ name: 'search', status: 'complete' as const, result: 'found' }];
        await persistBackgroundTrackingInterruption(tracker, { interrupt, tools, message: 'Sign in again' });
        expect(await db.messages.get('assistant')).toMatchObject({
            clock: 7, pending: !interrupt, error: interrupt ? 'stream_interrupted' : 'Sign in again',
            data: { content: 'partial', reasoning_text: 'why now', tool_calls: tools,
                background_job_status: interrupt ? 'error' : 'streaming' },
        });
    });

    it('persists same-length tool corrections even when the status object is reused', async () => {
        await db.messages.put({ id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 1, pending: true, deleted: false,
            data: { content: '', generation_id: 'generation', background_job_id: 'job' } });
        const tracker = trackerFor(db);
        const call = { id: 'call', name: 'lookup', status: 'complete' as const, result: 'old' };
        const status = { ...statusFor(), tool_calls: [call] };
        await persistBackgroundJobUpdate(tracker, status, '');
        call.result = 'new';
        await persistBackgroundJobUpdate(tracker, status, '');
        expect((await db.messages.get('assistant'))?.data).toMatchObject({ tool_calls: [{ result: 'new' }] });
    });

    it.each([true, false])('keeps the longer checkpoint when a delayed tab saves a prefix then loses the job (canonical=%s)', async canonicalHistory => {
        await db.messages.put({ id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 7, pending: true, deleted: false,
            data: { content: '', background_job_attempt: 1, generation_id: 'generation', background_job_id: 'job' } });
        const fast = { ...trackerFor(db), canonicalHistory, lastPersistAt: 0 };
        const slow = { ...trackerFor(db), canonicalHistory, lastPersistAt: 0,
            lastContent: 'part', lastReasoning: 'why' };
        await persistBackgroundJobUpdate(fast, statusFor(), 'partial reply', false, 'why this works');
        await persistBackgroundJobUpdate(slow, statusFor(), slow.lastContent, false, slow.lastReasoning);
        await persistBackgroundTrackingInterruption(slow, { interrupt: true });
        const saved = await db.messages.get('assistant');
        expect(saved).toMatchObject({ pending: false, error: 'stream_interrupted',
            data: { content: 'partial reply', reasoning_text: 'why this works' } });
    });

    it.each([undefined, measurement(1)])('preserves a peer checkpoint when a late tab catches up via an attempt reset (%j)', async usage => {
        await db.messages.put({ id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 7, pending: true, deleted: false,
            data: { content: 'discarded', background_job_attempt: 1, generation_id: 'generation', background_job_id: 'job' } });
        const fast = { ...trackerFor(db), canonicalHistory: true };
        const slow = { ...trackerFor(db), canonicalHistory: true, lastContent: 'part', lastReasoning: 'why' };
        const reset = { ...statusFor(), attempt: 2, content_reset: true, reasoning_reset: true };
        await persistBackgroundJobUpdate(fast, { ...reset, usage: measurement(2) },
            'partial reply', true, 'why this works', true, { previousAttempt: 1 });
        slow.lastAttempt = 2;
        slow.usageResetPending = true;
        await persistBackgroundJobUpdate(slow, { ...reset, usage },
            slow.lastContent, true, slow.lastReasoning, true, { previousAttempt: 1 });
        await persistBackgroundTrackingInterruption(slow, { interrupt: true });
        expect(await db.messages.get('assistant')).toMatchObject({
            pending: false, error: 'stream_interrupted', data: { background_job_attempt: 2,
                content: 'partial reply', reasoning_text: 'why this works', usage: measurement(2) },
        });
    });

    it.each([false, true])('protects peer progress on retry of a failed catch-up unless explicitly reset again (%s)', async explicit => {
        await db.messages.put({ id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 7, pending: true, deleted: false,
            data: { content: 'old', background_job_attempt: 1, generation_id: 'generation', background_job_id: 'job' } });
        const fast = { ...trackerFor(db), canonicalHistory: true };
        const slow = { ...trackerFor(db), canonicalHistory: true, lastAttempt: 2, usageResetPending: true };
        const reset = { ...statusFor(), attempt: 2, content_reset: true, reasoning_reset: true };
        await persistBackgroundJobUpdate(fast, { ...reset, usage: measurement(2) },
            'partial reply', true, 'why this works', true, { previousAttempt: 1 });
        const quota = () => { throw new DOMException('quota', 'QuotaExceededError'); };
        db.messages.hook('updating', quota);
        await expect(persistBackgroundJobUpdate(slow, reset, 'part', true, 'why', true, { previousAttempt: 1 }))
            .rejects.toMatchObject({ name: 'QuotaExceededError' });
        db.messages.hook('updating').unsubscribe(quota);
        expect(slow.usageResetPending).toBe(true);
        slow.lastContent = 'parti'; slow.lastReasoning = 'why t';
        await persistBackgroundJobUpdate(slow, explicit ? reset : { ...statusFor(), attempt: 2 },
            slow.lastContent, explicit, slow.lastReasoning, explicit, { previousAttempt: 2 });
        expect(slow.usageResetPending).toBe(false);
        await persistBackgroundTrackingInterruption(slow, { interrupt: true });
        const row = await db.messages.get('assistant');
        expect(row).toMatchObject({ pending: false, data: { background_job_attempt: 2,
            content: explicit ? 'parti' : 'partial reply', reasoning_text: explicit ? 'why t' : 'why this works' } });
        if (explicit) expect(row?.data).not.toHaveProperty('usage');
        else expect(row?.data).toMatchObject({ usage: measurement(2) });
    });

    it('still accepts an explicit same-attempt reset to shorter prefixes', async () => {
        await db.messages.put({ id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 7, pending: true, deleted: false,
            data: { content: 'partial reply', reasoning_text: 'why this works',
                background_job_attempt: 1, generation_id: 'generation', background_job_id: 'job' } });
        await persistBackgroundJobUpdate(trackerFor(db), { ...statusFor(), content_reset: true, reasoning_reset: true },
            'part', true, 'why', true);
        expect((await db.messages.get('assistant'))?.data).toMatchObject({ content: 'part', reasoning_text: 'why' });
    });

    it.each([true, false])('saves the current attempt when tracking ends before the reset reaches storage (missing=%s)', async interrupt => {
        await db.messages.put({ id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 7, pending: true, deleted: false,
            data: { content: 'long discarded response', reasoning_text: 'discarded reasoning',
                generation_id: 'generation', background_job_id: 'job', background_job_status: 'streaming',
                background_job_attempt: 1, usage: measurement(),
                tool_calls: [{ name: 'old', status: 'complete', result: 'discarded' }] } });
        const tracker = { ...trackerFor(db), canonicalHistory: true, lastAttempt: 2,
            lastContent: 'fresh', lastReasoning: '' };
        await persistBackgroundTrackingInterruption(tracker, { interrupt, message: 'Sign in again' });
        db.close();
        await db.open();
        const saved = await db.messages.get('assistant') as StoredMessage | undefined;
        expect(saved).toMatchObject({ clock: 7, pending: !interrupt,
            data: { background_job_attempt: 2, content: 'fresh', reasoning_text: '',
                background_job_status: interrupt ? 'error' : 'streaming' } });
        expect(saved?.data?.tool_calls ?? []).toEqual([]);
        expect(saved?.data?.usage).toBeUndefined();
    });

    it.each(['progress', 'terminal', 'newer', 'deleted', 'superseded'] as const)(
        'merges a missing-job checkpoint against peer %s at the write boundary', async change => {
            const old = { id: 'assistant', thread_id: 'thread', role: 'assistant' as const, index: 1,
                created_at: 1, updated_at: 1, clock: 7, pending: true, deleted: false,
                data: { content: 'part', generation_id: 'generation', background_job_id: 'job', background_job_attempt: 1 } };
            await db.messages.put(old);
            const peer = { ...old, clock: 8, pending: change !== 'terminal', deleted: change === 'deleted',
                data: { ...old.data, content: 'partial from peer', background_job_attempt: change === 'newer' ? 3 : 1,
                    generation_id: change === 'superseded' ? 'other' : 'generation' } };
            const tracker = { ...trackerFor(db), canonicalHistory: true, lastAttempt: 2,
                lastContent: 'fresh', lastReasoning: 'new thought' };
            const transaction = db.transaction.bind(db);
            // A peer advances the row just before the interruption opens its write transaction.
            const gate = vi.spyOn(db, 'transaction').mockImplementationOnce((async (...args: unknown[]) => {
                await db.messages.put(peer);
                return Reflect.apply(transaction, db, args);
            }) as typeof db.transaction);
            try {
                await persistBackgroundTrackingInterruption(tracker, { interrupt: true });
                const saved = await db.messages.get('assistant');
                if (change === 'progress') expect(saved).toMatchObject({
                    pending: false, clock: 8, error: 'stream_interrupted',
                    data: { content: 'fresh', reasoning_text: 'new thought', background_job_attempt: 2 },
                });
                else expect(saved).toEqual(peer);
            } finally { gate.mockRestore(); }
        }
    );

    it('preserves a shorter server reset when a stale tab pauses tracking', async () => {
        await db.messages.put({ id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1,
            created_at: 1, updated_at: 1, clock: 7, pending: true, deleted: false,
            data: { content: 'new', reasoning_text: 'reset', generation_id: 'generation',
                background_job_id: 'job', background_job_status: 'streaming' } });
        const tracker = { ...trackerFor(db), canonicalHistory: true,
            lastContent: 'old response', lastReasoning: 'old reasoning' };
        await persistBackgroundTrackingInterruption(tracker, { interrupt: false, message: 'Sign in again' });
        expect(await db.messages.get('assistant')).toMatchObject({ pending: true,
            data: { content: 'new', reasoning_text: 'reset' } });
    });

    it.each([1, 3, 4])('retries a legacy interruption when peer progress wins during the preparation hook %i times', async conflicts => {
        const old = { id: 'assistant', thread_id: 'thread', role: 'assistant' as const, index: 1,
            created_at: 1, updated_at: 1, clock: 7, pending: true, deleted: false,
            data: { content: 'part', generation_id: 'generation', background_job_id: 'job', background_job_attempt: 1 } };
        await db.messages.put(old);
        for (let i = 0; i < conflicts; i++) {
            beforePatch.mockImplementationOnce(async () => {
                await db.messages.put({ ...old, data: { ...old.data, content: 'partial from peer' + '.'.repeat(i) } });
            });
        }
        await persistBackgroundTrackingInterruption({ ...trackerFor(db), lastAttempt: 2, lastContent: 'new' }, { interrupt: true });
        expect(await db.messages.get('assistant')).toMatchObject({
            pending: false, error: 'stream_interrupted', data: { content: 'new', background_job_attempt: 2 },
        });
    });

    it('does not transfer a delayed legacy interruption to a newer reattached attempt', async () => {
        const tracker = { ...trackerFor(db), lastAttempt: 2, lastContent: 'second' };
        const old = { id: 'assistant', thread_id: 'thread', role: 'assistant' as const, index: 1,
            created_at: 1, updated_at: 1, clock: 7, pending: true, deleted: false,
            data: { content: 'first', generation_id: 'generation', background_job_id: 'job', background_job_attempt: 1 } };
        await db.messages.put(old);
        const newer = { ...old, data: { ...old.data, content: 'third', background_job_attempt: 3 } };
        beforePatch.mockImplementationOnce(async () => {
            await db.messages.put(newer);
            // Reopening a pending chat can advance the reused tracker's cursor.
            tracker.lastAttempt = 3;
            tracker.lastContent = 'third';
        });
        await persistBackgroundTrackingInterruption(tracker, { interrupt: true });
        expect(await db.messages.get('assistant')).toEqual(newer);
    });

    it('does not interrupt a replacement job committed while the old lost-job patch awaits a hook', async () => {
        const stored = {
            id: 'assistant', thread_id: 'thread', role: 'assistant' as const,
            index: 1, created_at: 1, updated_at: 1, clock: 1, pending: true, deleted: false,
            data: { content: 'partial', background_job_id: 'lost-job' },
        };
        await db.messages.put(stored);
        let release!: () => void;
        beforePatch.mockImplementation((name: string) => name === 'db.messages.upsert:action:before'
            ? new Promise<void>((resolve) => { release = resolve; }) : Promise.resolve());
        const interruption = persistBackgroundTrackingInterruption({
            ...trackerFor(db), generationId: undefined, jobId: 'lost-job',
        }, { interrupt: true });
        await vi.waitFor(() => expect(beforePatch).toHaveBeenCalled());
        const replacement = { ...stored, data: { content: 'new answer', background_job_id: 'new-job' }, clock: 2 };
        await db.messages.put(replacement);
        release();
        await interruption;

        expect(await db.messages.get('assistant')).toEqual(replacement);
    });
});

describe('normalizeTerminalWorkflowState', () => {
    it('turns a terminal job error into a terminal workflow card state', () => {
        const state = normalizeTerminalWorkflowState(
            {
                type: 'workflow-execution',
                workflowId: 'wf-1',
                workflowName: 'Workflow',
                prompt: 'run it',
                executionState: 'running',
                nodeStates: {
                    writer: {
                        status: 'active',
                        label: 'Writer',
                        type: 'agent',
                        output: '',
                    },
                },
                executionOrder: ['writer'],
                currentNodeId: 'writer',
                finalOutput: '',
                version: 4,
            },
            'error',
            'Provider request failed'
        );

        expect(state).toMatchObject({
            executionState: 'error',
            currentNodeId: null,
            failedNodeId: 'writer',
            nodeStates: {
                writer: {
                    status: 'active',
                    finishedAt: expect.any(Number),
                },
            },
            result: {
                success: false,
                error: 'Provider request failed',
            },
            version: 5,
        });
    });

    it.each([
        ['aborted', 'stopped', false],
        ['complete', 'completed', true]
    ] as const)('projects %s into %s immediately', (jobStatus, executionState, success) => {
        const state = normalizeTerminalWorkflowState(
            {
                type: 'workflow-execution',
                workflowId: 'wf-1',
                workflowName: 'Workflow',
                prompt: 'run it',
                executionState: 'running',
                nodeStates: {},
                executionOrder: [],
                currentNodeId: 'writer',
                finalOutput: '',
                version: 2
            },
            jobStatus,
            undefined
        );

        expect(state).toMatchObject({
            executionState,
            currentNodeId: null,
            result: { success },
            version: 3
        });
    });
});
