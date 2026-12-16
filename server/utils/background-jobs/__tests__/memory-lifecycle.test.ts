import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAllJobs, memoryJobProvider } from '../providers/memory';
import {
    decryptBackgroundCredential,
    encryptBackgroundCredential,
} from '../crypto';
import {
    reconcileBackgroundJobs,
    resetBackgroundJobLifecycleForTests,
    runClaimedBackgroundJob,
} from '../lifecycle';
import { startBackgroundStream } from '../stream-handler';
import { backgroundJobClientToolIdentity } from '../client-tool-identity';
import { backgroundClientToolDigest } from '~~/shared/chat/background-client-tool-claim';
import { getChatJobExecution } from '../types';
import type { CreateJobParams, JobUpdate } from '../types';
import type { RequestUsage } from '~~/shared/chat/compaction';
import { createNormalizedStreamState } from '~~/shared/chat/normalized-stream-reducer';
import { normalizeError } from '~~/shared/errors';
import { registerSyncGatewayAdapter } from '~~/server/sync/gateway/registry';
import { registerAuthWorkspaceStore } from '~~/server/auth/store/registry';
import type { SyncGatewayAdapter } from '~~/server/sync/gateway/types';
import type { AuthWorkspaceStore } from '~~/server/auth/store/types';
import { getShutdownRuntime } from '../../shutdown/runtime';
import { emitJobStatus, getJobLiveState, resetJobViewersForTests } from '../viewers';


const config = vi.hoisted(() => ({
    maxConcurrentJobs: 2,
    maxConcurrentJobsPerUser: 2,
    jobTimeoutMs: 300_000,
    completedJobRetentionMs: 300_000,
}));

vi.mock('#imports', () => ({
    useRuntimeConfig: () => ({
        public: { sync: { provider: 'memory' } },
    }),
}));

vi.mock('../store', () => ({
    getJobConfig: () => config,
    getJobProvider: async () => memoryJobProvider,
    getBackgroundJobEncryptionKey: () => secret,
    isBackgroundStreamingEnabled: () => true,
}));

vi.mock('../history', () => ({
    assertBackgroundHistoryProvider: vi.fn(),
    reconcileBackgroundJobHistory: vi.fn(async (provider, job) => {
        if (job.historyPhase === 'admission_pending') {
            await provider.setHistoryPhase(job.id, 'ready', {
                from: ['admission_pending'],
            });
            return 'ready';
        }
        if (job.historyPhase === 'finalization_pending') {
            await provider.setHistoryPhase(job.id, 'committed', {
                from: ['finalization_pending'],
            });
            return 'committed';
        }
        return 'unchanged';
    }),
}));

const secret = 'background-lifecycle-test-secret-that-is-long-enough';

function createJob(overrides: Partial<CreateJobParams> = {}) {
    return memoryJobProvider.createJob({
        userId: 'user-1', threadId: 'thread-1', messageId: 'message-1', model: 'test-model',
        ...overrides,
    });
}

function execution(contentBase = '') {
    return {
        version: 1 as const,
        body: { model: 'test-model', messages: [] },
        workspaceId: 'workspace-1',
        referer: 'http://localhost:3000',
        apiKeyCiphertext: encryptBackgroundCredential('user-api-key', secret),
        contentBase,
        checkpointedToolCallIds: [],
    };
}

describe('memory background job admission and lifecycle', () => {
    beforeEach(() => {
        clearAllJobs();
        resetBackgroundJobLifecycleForTests();
        resetJobViewersForTests();
        vi.unstubAllGlobals();
        config.maxConcurrentJobs = 2;
        config.maxConcurrentJobsPerUser = 2;
        // Lifecycle cases execute an authorized, unowned canonical chat. The
        // scoped-provider suite owns project changes and permission failures.
        registerSyncGatewayAdapter({ id: 'memory', create: () => ({
            capabilities: { canonicalChatHistory: 'v1', projectOwnership: 'v1' },
            readChatHistory: async (_actor, query) => ({ status: 'ok', project_ownership: 'resolved',
                thread: query.kind === 'thread' ? { id: query.thread_id, clock: 1, project_id: null } : undefined }),
        } as SyncGatewayAdapter) });
        registerAuthWorkspaceStore({ id: 'memory', create: () => ({
            listUserWorkspaces: async () => [{ id: 'workspace-1', name: 'Fixture', role: 'owner' }],
        } as unknown as AuthWorkspaceStore) });
    });

    it('authenticates encrypted recovery credentials', () => {
        const encrypted = encryptBackgroundCredential('user-api-key', secret);
        expect(encrypted).not.toContain('user-api-key');
        expect(decryptBackgroundCredential(encrypted, secret)).toBe(
            'user-api-key'
        );
        expect(() =>
            decryptBackgroundCredential(`${encrypted}tampered`, secret)
        ).toThrow('Failed to decrypt background job credential');
    });

    it('blocks restart after cancellation until pending admission history settles', async () => {
        // A Stop can make status terminal before canonical admission completes.
        // Worker counts must not turn that outstanding history delivery into idle.
        const jobId = await createJob({ historyPhase: 'admission_pending' });
        expect(await memoryJobProvider.getShutdownBlockerCount!()).toBe(1);
        await memoryJobProvider.abortJob(jobId, 'user-1');
        expect(await memoryJobProvider.getActiveJobCount!()).toBe(0);
        expect(await memoryJobProvider.getShutdownBlockerCount!()).toBe(1);
        await memoryJobProvider.setHistoryPhase!(jobId, 'committed');
        expect(await memoryJobProvider.getShutdownBlockerCount!()).toBe(0);
    });

    it('leaves pending jobs unclaimed during restart preparation and resumes after cancellation', async () => {
        const { controller } = getShutdownRuntime();
        const requestId = crypto.randomUUID();
        expect(await controller.prepare(requestId, 100)).toEqual({ drained: true });
        const jobId = await createJob({ execution: execution() });
        const execute = vi.fn(async () => { await memoryJobProvider.completeJob(jobId, ''); });
        const dependencies = { provider: memoryJobProvider, encryptionKey: secret, execute };
        try {
            expect(await reconcileBackgroundJobs(dependencies)).toBe(0);
            expect((await memoryJobProvider.getJob(jobId, 'user-1'))?.leaseOwner).toBeUndefined();
        } finally { controller.cancel(requestId); }
        expect(await reconcileBackgroundJobs(dependencies)).toBe(1);
        await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    });

    it.each([true, false])('restores only checkpointed usage on reclaim (checkpoint=%s) and fences stale usage', async (checkpoint) => {
        const measurement = (prompt: number): RequestUsage => ({
            prompt_tokens: prompt, completion_tokens: 12, model: 'test-model', request_id: `request-${prompt}`,
            iteration: 1, measured_at: Date.now(), prefix_message_count: 1,
            prefix_hash: 'prefix', configuration_hash: 'configuration', input_estimate_tokens: 5,
        });
        const checkpointUsage = measurement(150);
        const jobId = await createJob({
            execution: { ...execution('checkpoint:'), normalizedToolState: {
                ...createNormalizedStreamState(), ...(checkpoint ? { requestUsage: checkpointUsage } : {}),
            } },
        });
        const now = Date.now();
        await memoryJobProvider.claimJob!(jobId, 'worker-1', now, now + 10);
        await memoryJobProvider.updateJob(jobId, { usage: measurement(400), leaseOwner: 'worker-1' } as JobUpdate);
        expect((await memoryJobProvider.getJob(jobId, 'user-1') as unknown as { usage: RequestUsage }).usage).toMatchObject({ prompt_tokens: 400 });
        await memoryJobProvider.claimJob!(jobId, 'worker-2', now + 11, now + 60000);
        expect((await memoryJobProvider.getJob(jobId, 'user-1') as unknown as { usage?: RequestUsage }).usage).toEqual(checkpoint ? checkpointUsage : undefined);
        await expect(memoryJobProvider.updateJob(jobId, { usage: measurement(900), leaseOwner: 'worker-1' } as JobUpdate))
            .rejects.toMatchObject({ name: 'BackgroundJobLeaseLostError' });
        expect((await memoryJobProvider.getJob(jobId, 'user-1') as unknown as { usage?: RequestUsage }).usage).toEqual(checkpoint ? checkpointUsage : undefined);
    });

    it('admits concurrent jobs atomically at the configured cap', async () => {
        const results = await Promise.allSettled(
            Array.from({ length: 8 }, (_, index) =>
                createJob({
                    userId: `user-${index}`,
                    threadId: `thread-${index}`,
                    messageId: `message-${index}`,
                    idempotencyKey: `message-${index}`,
                    execution: execution(),
                })
            )
        );

        expect(
            results.filter((result) => result.status === 'fulfilled')
        ).toHaveLength(2);
        expect(await memoryJobProvider.getActiveJobCount?.()).toBe(2);
    });

    it('returns one job for duplicate idempotency keys', async () => {
        const params = {
            userId: 'user-1',
            threadId: 'thread-1',
            messageId: 'message-1',
            model: 'test-model',
            idempotencyKey: 'message-1',
            execution: execution(),
        };
        const [first, second] = await Promise.all([
            memoryJobProvider.createJob(params),
            memoryJobProvider.createJob(params),
        ]);

        expect(second).toBe(first);
        expect(await memoryJobProvider.getActiveJobCount?.()).toBe(1);
    });

    it('claims one browser tool executor and makes the settled job runnable', async () => {
        const pendingExecution = {
            ...execution(),
            pendingToolCalls: [
                {
                    id: 'call-1',
                    type: 'function' as const,
                    function: { name: 'client_tool', arguments: '{}' },
                },
            ],
            clientToolCall: {
                callId: 'call-1',
                name: 'client_tool',
                arguments: '{}',
                argumentFingerprint: 'fingerprint',
                definition: {
                    type: 'function' as const,
                    function: {
                        name: 'client_tool',
                        description: 'Client tool',
                        parameters: {
                            type: 'object' as const,
                            properties: {},
                        },
                    },
                    runtime: 'client' as const,
                },
            },
        };
        const jobId = await createJob({
            execution: pendingExecution,
            tool_calls: [
                { id: 'call-1', name: 'client_tool', status: 'pending' },
            ],
        });

        await expect(
            memoryJobProvider.claimJob?.(jobId, 'worker', Date.now(), Date.now() + 30_000)
        ).resolves.toBeNull();
        // Parked memory records still disappear with the process even though
        // they do not consume a generation concurrency slot.
        const preparing = crypto.randomUUID();
        expect(await getShutdownRuntime().controller.prepare(preparing, 10)).toMatchObject({ drained: false });
        const claimed = await memoryJobProvider.claimClientToolCall?.(
            jobId,
            'user-1',
            'call-1',
            'token-1',
            Date.now() + 30_000
        );
        expect(claimed && getChatJobExecution(claimed)?.clientToolCall?.claimToken).toBe('token-1');
        await expect(
            memoryJobProvider.claimClientToolCall?.(
                jobId,
                'user-1',
                'call-1',
                'token-2',
                Date.now() + 30_000
            )
        ).resolves.toBeNull();

        // Fill the worker slots freed by parking. Settling a completed browser
        // effect must stay durable while its model continuation waits for room.
        const running: string[] = [];
        for (let index = 0; index < 2; index++) {
            const id = await createJob({ threadId: 'other', messageId: `other-${index}`, execution: execution() });
            await memoryJobProvider.claimJob!(id, `active-${index}`, Date.now(), Date.now() + 30_000);
            running.push(id);
        }
        const settledExecution = {
            ...pendingExecution,
            pendingToolCalls: undefined,
            clientToolCall: undefined,
        };
        await expect(
            memoryJobProvider.settleClientToolCall?.(
                jobId,
                'user-1',
                'call-1',
                'token-1',
                settledExecution,
                [{ id: 'call-1', name: 'client_tool', status: 'complete', result: 'ok' }]
            )
        ).resolves.toBe(true);
        await expect(memoryJobProvider.claimJob!(jobId, 'too-early', Date.now(), Date.now() + 30_000)).resolves.toBeNull();
        await expect(memoryJobProvider.claimNextJob!('too-early', Date.now(), Date.now() + 30_000)).resolves.toBeNull();
        expect(getChatJobExecution((await memoryJobProvider.getJob(jobId, 'user-1'))!)?.clientToolCall).toBeUndefined();
        await memoryJobProvider.completeJob(running[0]!, 'done', 'active-0');
        await expect(
            memoryJobProvider.claimJob?.(
                jobId,
                'worker',
                Date.now(),
                Date.now() + 30_000
            )
        ).resolves.toMatchObject({ execution: settledExecution });
    });

    it.each([true, false])('binds legacy approval settlement to actual reviewed arguments (diagnostic updated=%s)', async (diagnosticUpdated) => {
        // Failure modes: approval identity mismatch (a result authorizing
        // arguments the user never reviewed) and the approval replacement
        // race (the pending call changing between claim and result).
        const toolDefinition = {
            type: 'function' as const,
            function: {
                name: 'client_tool',
                description: 'Client tool',
                parameters: { type: 'object' as const, properties: {} },
            },
            runtime: 'client' as const,
        };
        const jobId = await createJob({
            execution: execution(),
            tool_calls: [
                { id: 'call-1', name: 'client_tool', status: 'pending' },
            ],
        });
        const now = Date.now();
        await memoryJobProvider.claimJob?.(jobId, 'worker', now, now + 30_000);
        await memoryJobProvider.updateJobExecution?.(
            jobId,
            {
                ...execution(),
                clientToolCall: {
                    callId: 'call-1',
                    name: 'client_tool',
                    arguments: '{"path":"a.txt"}',
                    argumentFingerprint: 'fingerprint-v1',
                    definition: toolDefinition,
                },
            },
            'worker'
        );

        const claimed = await memoryJobProvider.claimClientToolCall?.(
            jobId,
            'user-1',
            'call-1',
            'token-1',
            Date.now() + 30_000
        );
        expect(claimed).not.toBeNull();

        // Simulate a re-park that carries the claim forward but swaps the
        // arguments (the dangerous case the digest binding must catch).
        const parkedJob = await memoryJobProvider.getJob(jobId, 'user-1');
        const parked = parkedJob ? getChatJobExecution(parkedJob) : undefined;
        await memoryJobProvider.updateJobExecution?.(
            jobId,
            {
                ...parked!,
                clientToolCall: {
                    ...parked!.clientToolCall!,
                    arguments: '{"path":"b.txt"}',
                    argumentFingerprint: diagnosticUpdated ? 'fingerprint-v2' : 'fingerprint-v1',
                },
            },
            'worker'
        );

        // The stale approval must not authorize the new arguments.
        await expect(
            memoryJobProvider.settleClientToolCall?.(
                jobId,
                'user-1',
                'call-1',
                'token-1',
                { ...execution(), clientToolCall: undefined },
                [{ id: 'call-1', name: 'client_tool', status: 'complete' }]
            )
        ).resolves.toBe(false);
    });

    it('rejects a replaced approval and accepts a fresh claim on the new call', async () => {
        const toolDefinition = {
            type: 'function' as const,
            function: {
                name: 'client_tool',
                description: 'Client tool',
                parameters: { type: 'object' as const, properties: {} },
            },
            runtime: 'client' as const,
        };
        const park = (args: string, fingerprint: string) => ({
            ...execution(),
            clientToolCall: {
                callId: 'call-1',
                name: 'client_tool',
                arguments: args,
                argumentFingerprint: fingerprint,
                definition: toolDefinition,
            },
        });
        const jobId = await createJob({
            execution: execution(),
            tool_calls: [
                { id: 'call-1', name: 'client_tool', status: 'pending' },
            ],
        });
        const now = Date.now();
        await memoryJobProvider.claimJob?.(jobId, 'worker', now, now + 30_000);
        await memoryJobProvider.updateJobExecution?.(
            jobId,
            park('{"path":"a.txt"}', 'fingerprint-v1'),
            'worker'
        );
        await memoryJobProvider.claimClientToolCall?.(
            jobId,
            'user-1',
            'call-1',
            'token-1',
            Date.now() + 30_000
        );

        // The worker re-parks the same call ID with new arguments (fresh
        // object, no claim) while the first approval is still outstanding.
        await memoryJobProvider.updateJobExecution?.(
            jobId,
            park('{"path":"b.txt"}', 'fingerprint-v2'),
            'worker'
        );

        // The old approval cannot settle the new call.
        await expect(
            memoryJobProvider.settleClientToolCall?.(
                jobId,
                'user-1',
                'call-1',
                'token-1',
                { ...execution(), clientToolCall: undefined },
                [{ id: 'call-1', name: 'client_tool', status: 'complete' }]
            )
        ).resolves.toBe(false);

        // A fresh claim on the current call works normally.
        await memoryJobProvider.claimClientToolCall?.(
            jobId,
            'user-1',
            'call-1',
            'token-2',
            Date.now() + 30_000
        );
        await expect(
            memoryJobProvider.settleClientToolCall?.(
                jobId,
                'user-1',
                'call-1',
                'token-2',
                { ...execution(), clientToolCall: undefined },
                [{ id: 'call-1', name: 'client_tool', status: 'complete' }]
            )
        ).resolves.toBe(true);
    });

    it('prevents duplicate and stale approval responses from authorizing work', async () => {
        // Failure modes: replay (same response submitted twice) and stale
        // (expired or wrong claim token).
        const toolDefinition = {
            type: 'function' as const,
            function: {
                name: 'client_tool',
                description: 'Client tool',
                parameters: { type: 'object' as const, properties: {} },
            },
            runtime: 'client' as const,
        };
        const makeJob = async (callId: string) => {
            const jobId = await createJob({
                messageId: `message-${callId}`,
                execution: {
                    ...execution(),
                    clientToolCall: {
                        callId,
                        name: 'client_tool',
                        arguments: '{}',
                        argumentFingerprint: 'fingerprint',
                        definition: toolDefinition,
                    },
                },
                tool_calls: [
                    { id: callId, name: 'client_tool', status: 'pending' },
                ],
            });
            return jobId;
        };
        const settleWith = (jobId: string, callId: string, token: string) =>
            memoryJobProvider.settleClientToolCall?.(
                jobId,
                'user-1',
                callId,
                token,
                { ...execution(), clientToolCall: undefined },
                [{ id: callId, name: 'client_tool', status: 'complete' }]
            );

        // Replay: the second settlement with the same token must fail.
        const replayJob = await makeJob('call-replay');
        await memoryJobProvider.claimClientToolCall?.(
            replayJob,
            'user-1',
            'call-replay',
            'token-1',
            Date.now() + 30_000
        );
        await expect(
            settleWith(replayJob, 'call-replay', 'token-1')
        ).resolves.toBe(true);
        await expect(
            settleWith(replayJob, 'call-replay', 'token-1')
        ).resolves.toBe(false);

        // Stale: an already-expired claim cannot settle.
        const expiredJob = await makeJob('call-expired');
        await memoryJobProvider.claimClientToolCall?.(
            expiredJob,
            'user-1',
            'call-expired',
            'token-1',
            Date.now() - 1
        );
        await expect(
            settleWith(expiredJob, 'call-expired', 'token-1')
        ).resolves.toBe(false);

        // Wrong token: never authorizes.
        const wrongTokenJob = await makeJob('call-wrong');
        await memoryJobProvider.claimClientToolCall?.(
            wrongTokenJob,
            'user-1',
            'call-wrong',
            'token-1',
            Date.now() + 30_000
        );
        await expect(
            settleWith(wrongTokenJob, 'call-wrong', 'token-2')
        ).resolves.toBe(false);
    });

    it('keeps the aborted state when a late completion arrives after cancellation', async () => {
        // Failure mode: a remote run finishing after the bridge considers it
        // terminal must not resurrect or overwrite the recorded outcome. The
        // first terminal write wins; later ones are dropped and logged.
        const jobId = await createJob({ execution: execution() });
        await expect(
            memoryJobProvider.abortJob(jobId, 'user-1')
        ).resolves.toBe(true);

        await memoryJobProvider.completeJob(jobId, 'late content');
        await memoryJobProvider.failJob(jobId, 'late error');
        await expect(
            memoryJobProvider.saveTerminalSnapshot?.(jobId, {
                status: 'complete',
                content: 'late snapshot',
                reasoning: '',
                completedAt: Date.now(),
            })
        ).resolves.toBe(false);

        expect(await memoryJobProvider.getJob(jobId, 'user-1')).toMatchObject({
            status: 'aborted',
        });
    });

    it('rejects abort of non-streaming, missing, and foreign jobs', async () => {
        const jobId = await createJob({ execution: execution() });
        await memoryJobProvider.completeJob(jobId, 'done');
        await expect(
            memoryJobProvider.abortJob(jobId, 'user-1')
        ).resolves.toBe(false);
        await expect(
            memoryJobProvider.abortJob('missing-job', 'user-1')
        ).resolves.toBe(false);
        await expect(
            memoryJobProvider.abortJob(jobId, 'user-2')
        ).resolves.toBe(false);
    });

    it('isolates overlapping admissions: cancelling one leaves the other running', async () => {
        // Failure mode: concurrent runs must not cross-contaminate when
        // matched by admission/session identity.
        const toolDefinition = {
            type: 'function' as const,
            function: {
                name: 'client_tool',
                description: 'Client tool',
                parameters: { type: 'object' as const, properties: {} },
            },
            runtime: 'client' as const,
        };
        const jobA = await createJob({ messageId: 'message-a', idempotencyKey: 'admission-a', execution: execution() });
        const jobB = await createJob({
            messageId: 'message-b',
            idempotencyKey: 'admission-b',
            execution: {
                ...execution(),
                clientToolCall: {
                    callId: 'call-b',
                    name: 'client_tool',
                    arguments: '{}',
                    argumentFingerprint: 'fingerprint-b',
                    definition: toolDefinition,
                },
            },
            tool_calls: [
                { id: 'call-b', name: 'client_tool', status: 'pending' },
            ],
        });

        await expect(
            memoryJobProvider.cancelAdmission!('user-1', 'admission-a')
        ).resolves.toMatchObject({
            aborted: true,
            jobId: jobA,
            pending: false,
        });
        expect(
            (await memoryJobProvider.getJob(jobB, 'user-1'))?.status
        ).toBe('streaming');

        // The surviving run's approval flow is unaffected.
        const claimed = await memoryJobProvider.claimClientToolCall?.(
            jobB,
            'user-1',
            'call-b',
            'token-b',
            Date.now() + 30_000
        );
        expect((claimed ? getChatJobExecution(claimed) : undefined)?.clientToolCall?.claimToken).toBe('token-b');
        await expect(
            memoryJobProvider.settleClientToolCall?.(
                jobB,
                'user-1',
                'call-b',
                'token-b',
                { ...execution(), clientToolCall: undefined },
                [{ id: 'call-b', name: 'client_tool', status: 'complete' }]
            )
        ).resolves.toBe(true);
    });

    it.each(['arguments', 'name', 'definition'] as const)('atomically rejects changed %s even when diagnostic digest and token are retained', async (field) => {
        const jobId = await createJob({ execution: execution() });
        const now = Date.now();
        await memoryJobProvider.claimJob!(jobId, 'worker', now, now + 30_000);
        await memoryJobProvider.updateJobExecution!(jobId, { ...execution(), clientToolCall: {
            callId: 'call-bound', name: 'client_tool', arguments: '{"path":"a"}', argumentFingerprint: 'unchanged-diagnostic',
            definition: { type: 'function', function: { name: 'client_tool', description: 'Original', parameters: { type: 'object' } } },
        } }, 'worker');
        const before = (await memoryJobProvider.getJob(jobId, 'user-1'))!;
        const digest = backgroundClientToolDigest(backgroundJobClientToolIdentity(before)!);
        const token = `or3ct1.${digest}.00000000-0000-4000-8000-000000000000`;
        const claimed = (await memoryJobProvider.claimClientToolCall!(jobId, 'user-1', 'call-bound', token, now + 30_000))!;
        const changed = getChatJobExecution(claimed)!;
        const call = changed.clientToolCall!;
        if (field === 'arguments') call.arguments = '{"path":"b"}';
        if (field === 'name') call.name = 'other_tool';
        if (field === 'definition') call.definition.function.description = 'Replaced';
        await memoryJobProvider.updateJobExecution!(jobId, changed, 'worker');
        await expect(memoryJobProvider.settleClientToolCall!(jobId, 'user-1', 'call-bound', token,
            { ...execution(), clientToolCall: undefined }, [])).resolves.toBe(false);
    });

    it('isolates nested snapshots and advances owner-scoped control revisions on writes', async () => {
        const id = await createJob({ execution: execution(), idempotencyKey: 'snapshot',
            tool_calls: [{ name: 'test', status: 'pending' }],
            workflow_state: { version: 1 } as CreateJobParams['workflow_state'] });
        const control = () => memoryJobProvider.getJobControl!(id, 'user-1');
        expect(await memoryJobProvider.getJobControl!(id, 'other')).toBeNull();
        const initial = await control();
        expect(initial).toMatchObject({ workspaceId: 'workspace-1', attempts: 0, status: 'streaming' });
        const now = Date.now();
        const claimed = await memoryJobProvider.claimJob(id, 'owner', now, now + 60_000);
        const revision = (await control())!.revision!;
        expect(revision).toBeGreaterThan(initial!.revision!);
        for (const snapshot of [claimed, await memoryJobProvider.getJob(id, 'user-1'),
            await memoryJobProvider.findJobByIdempotencyKey!('snapshot', 'user-1')]) {
            snapshot!.execution!.workspaceId = 'changed';
            snapshot!.tool_calls![0]!.name = 'changed';
            snapshot!.workflow_state!.version = 2;
        }
        expect(await memoryJobProvider.getJob(id, 'user-1')).toMatchObject({
            execution: { workspaceId: 'workspace-1' }, tool_calls: [{ name: 'test' }], workflow_state: { version: 1 },
        });
        expect((await control())!.revision).toBe(revision);
        await expect(memoryJobProvider.renewJobLease(id, 'owner', now + 1000, now + 90_000)).resolves.toBe(true);
        expect((await control())!.revision).toBe(revision);
        await memoryJobProvider.updateJob(id, { leaseOwner: 'owner', contentChunk: 'saved' });
        const updated = (await control())!.revision!;
        expect(updated).toBeGreaterThan(revision);
        await memoryJobProvider.abortJob(id, 'user-1');
        expect((await control())!.revision).toBeGreaterThan(updated);
        await expect(memoryJobProvider.updateJob(id, { leaseOwner: 'owner', contentChunk: 'late' }))
            .rejects.toMatchObject({ name: 'AbortError' });
        await expect(memoryJobProvider.updateJob(id, { leaseOwner: 'stale', contentChunk: 'late' }))
            .rejects.toMatchObject({ name: 'BackgroundJobLeaseLostError' });
    });

    it('uses timeout as an inactivity watchdog rather than a runtime cap', async () => {
        vi.useFakeTimers();
        try {
            config.jobTimeoutMs = 1_000;
            vi.setSystemTime(new Date('2026-08-09T00:00:00.000Z'));
            const jobId = await createJob({ execution: { ...execution(), history: {
                version: 1, kind: 'new-turn', admissionId: 'timeout', generationId: 'generation',
                workspaceId: 'workspace-1', threadId: 'thread-1', messageId: 'message-1',
                thread: { id: 'thread-1', clock: 1 },
                userMessage: { id: 'u', clock: 1, thread_id: 'thread-1', role: 'user' },
                assistantMessage: { id: 'message-1', clock: 1, thread_id: 'thread-1', role: 'assistant' },
            } } });

            await memoryJobProvider.claimJob(jobId, 'worker', Date.now(), Date.now() + 60_000);
            await vi.advanceTimersByTimeAsync(999);
            await memoryJobProvider.updateJob(jobId, {
                leaseOwner: 'worker', contentChunk: 'still working',
            });
            await vi.advanceTimersByTimeAsync(999);
            expect(await memoryJobProvider.cleanupExpired()).toBe(0);
            expect(
                (await memoryJobProvider.getJob(jobId, 'user-1'))?.status
            ).toBe('streaming');

            const before = await memoryJobProvider.getJobControl!(jobId, 'user-1');
            await vi.advanceTimersByTimeAsync(2);
            expect(await memoryJobProvider.cleanupExpired()).toBe(1);
            expect((await memoryJobProvider.getJobControl!(jobId, 'user-1'))!.revision).toBeGreaterThan(before!.revision!);
            expect(getJobLiveState(jobId)).toMatchObject({
                status: 'error', error: 'Job timed out', content: 'still working', attempt: 1,
            });
            expect(
                await memoryJobProvider.getJob(jobId, 'user-1')
            ).toMatchObject({
                status: 'error',
                error: 'Job timed out', leaseOwner: undefined, leaseExpiresAt: undefined,
                historyPhase: 'committed',
            });
        } finally {
            clearAllJobs();
            vi.useRealTimers();
        }
    });

    it('aborts the upstream signal when a streaming job is stopped', async () => {
        const jobId = await createJob({ execution: execution() });
        const abortSignal =
            memoryJobProvider.getAbortController?.(jobId)?.signal;

        expect(abortSignal?.aborted).toBe(false);
        await expect(memoryJobProvider.abortJob(jobId, 'user-1')).resolves.toBe(
            true
        );
        expect(abortSignal?.aborted).toBe(true);
        await expect(memoryJobProvider.updateJob(jobId, { contentChunk: 'late' }))
            .rejects.toMatchObject({ name: 'AbortError' });
        expect(await memoryJobProvider.getJob(jobId, 'user-1')).toMatchObject({
            status: 'aborted',
        });
    });

    it('returns the terminal job for a repeated admission and accepts a new retry key', async () => {
        const params = {
            userId: 'user-1',
            threadId: 'thread-1',
            messageId: 'message-1',
            model: 'test-model',
            idempotencyKey: 'message-1',
            execution: execution(),
        };
        const first = await memoryJobProvider.createJob(params);
        await memoryJobProvider.completeJob(first, 'done');
        const replay = await memoryJobProvider.createJob(params);
        const retry = await memoryJobProvider.createJob({
            ...params,
            idempotencyKey: 'message-1:user-retry-2',
        });

        expect(replay).toBe(first);
        expect(retry).not.toBe(first);
    });

    it('captures declared parent instructions privately at background admission', async () => {
        const instruction = { role: 'system', content: 'User-selected instruction' };
        const defaults = { version: 1, instructions: [instruction] };
        const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(new ReadableStream({ start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n'));
            controller.close();
        } })));
        vi.stubGlobal('fetch', fetchMock);
        const params = {
            body: { _background: true, _threadId: 'thread-1', _messageId: 'message-1', _backgroundAdmissionId: 'defaults-admission',
                _delegationDefaults: defaults, model: 'test-model', messages: [instruction, { role: 'user', content: 'Private task' }], stream: true,
                _history: { version: 1, kind: 'new-turn', admissionId: 'defaults-admission', generationId: 'defaults-generation',
                    workspaceId: 'workspace-1', threadId: 'thread-1', messageId: 'message-1', thread: { id: 'thread-1', clock: 1, status: 'ready', deleted: false, pinned: false, created_at: 1, updated_at: 1 },
                    userMessage: { id: 'user-message-1', thread_id: 'thread-1', role: 'user', clock: 1, index: 0, order_key: '1:0:local', deleted: false, created_at: 1, updated_at: 1 },
                    assistantMessage: { id: 'message-1', thread_id: 'thread-1', role: 'assistant', clock: 1, index: 1, order_key: '1:1:local', deleted: false, created_at: 1, updated_at: 1 } } },
            apiKey: 'user-api-key', userId: 'user-1', workspaceId: 'workspace-1', threadId: 'thread-1', messageId: 'message-1',
            referer: 'http://localhost:3000',
        };
        await expect(startBackgroundStream({ ...params, body: { ...params.body,
            _delegationDefaults: { version: 1, instructions: [{ role: 'system', content: 'Different instruction' }] } } }))
            .rejects.toThrow('Delegation defaults must match');
        await expect(startBackgroundStream({ ...params, body: { ...params.body,
            _delegationDefaults: { version: 2, instructions: [instruction] } } })).rejects.toThrow('Delegation defaults must match');
        await expect(startBackgroundStream({ ...params, body: { ...params.body, _durableDelegation: 1,
            tools: [{ type: 'function', function: { name: 'delegate_chat', description: 'Delegate',
                parameters: { type: 'object', properties: {} } } }], _toolRuntime: { delegate_chat: 'client' } } }))
            .rejects.toMatchObject({ name: 'BackgroundDurableDelegationUnsupportedError' });
        expect(fetchMock).not.toHaveBeenCalled();
        const started = await startBackgroundStream(params);
        if (started.status !== 'streaming') throw new Error('Expected a live admission');
        const { jobId } = started;
        await vi.waitFor(async () => expect((await memoryJobProvider.getJob(jobId, 'user-1'))?.status).toBe('complete'));
        const job = (await memoryJobProvider.getJob(jobId, 'user-1'))!;
        expect(getChatJobExecution(job)?.delegationDefaults).toEqual(defaults);
        expect(getChatJobExecution(job)?.body).not.toHaveProperty('_delegationDefaults');
        const sent = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));
        expect(sent).not.toHaveProperty('_delegationDefaults');
        expect(sent.messages).toEqual(params.body.messages);
    });

    it('starts one model stream for duplicate background admissions', async () => {
        const encoder = new TextEncoder();
        const fetchMock = vi.fn(
            async () =>
                new Response(
                    new ReadableStream({
                        start(controller) {
                            controller.enqueue(
                                encoder.encode(
                                    'data: {"choices":[{"delta":{"content":"done"}}]}\n\n' +
                                        'data: [DONE]\n\n'
                                )
                            );
                            controller.close();
                        },
                    })
                )
        );
        vi.stubGlobal('fetch', fetchMock);
        const params = {
            body: {
                _background: true,
                _threadId: 'thread-1',
                _messageId: 'message-1',
                _backgroundAdmissionId: 'admission-1',
                _history: {
                    version: 1,
                    kind: 'new-turn',
                    admissionId: 'admission-1',
                    generationId: 'generation-1',
                    workspaceId: 'workspace-1',
                    threadId: 'thread-1',
                    messageId: 'message-1',
                    thread: { id: 'thread-1', clock: 1, status: 'ready', deleted: false, pinned: false, created_at: 1, updated_at: 1 },
                    userMessage: {
                        id: 'user-message-1',
                        thread_id: 'thread-1',
                        role: 'user',
                        clock: 1, index: 0, order_key: '1:0:local', deleted: false, created_at: 1, updated_at: 1,
                    },
                    assistantMessage: {
                        id: 'message-1',
                        thread_id: 'thread-1',
                        role: 'assistant',
                        clock: 1, index: 0, order_key: '1:0:local', deleted: false, created_at: 1, updated_at: 1,
                    },
                },
                model: 'test-model',
                messages: [],
                stream: true,
            },
            apiKey: 'user-api-key',
            userId: 'user-1',
            workspaceId: 'workspace-1',
            threadId: 'thread-1',
            messageId: 'message-1',
            referer: 'http://localhost:3000',
        };

        const createJob = vi.spyOn(memoryJobProvider, 'createJob');
        const { index: _index, ...invalidAssistant } = params.body._history.assistantMessage;
        await expect(startBackgroundStream({ ...params, body: { ...params.body,
            _history: { ...params.body._history, assistantMessage: invalidAssistant } } })).rejects.toThrow('Invalid payload');
        expect(createJob).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        createJob.mockRestore();

        const [first, second] = await Promise.all([
            startBackgroundStream(params),
            startBackgroundStream(params),
        ]);
        if (first.status !== 'streaming' || second.status !== 'streaming') throw new Error('Expected a live admission');
        expect(second.jobId).toBe(first.jobId);
        await vi.waitFor(async () => {
            expect(
                (await memoryJobProvider.getJob(first.jobId, 'user-1'))?.status
            ).toBe('complete');
        });
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('settles a cancelled dead worker from its last durable checkpoint without dispatching again', async () => {
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
        try {
            const id = await createJob({ execution: execution('older iteration:') });
            await memoryJobProvider.claimJob!(id, 'dead', now, now + 10);
            await memoryJobProvider.updateJob(id, { contentChunk: 'durable checkpoint', reasoningChunk: 'durable reason', leaseOwner: 'dead' });
            await memoryJobProvider.abortJob(id, 'user-1');
            await createJob({ kind: 'workflow', messageId: 'busy-workflow' });
            config.maxConcurrentJobs = 1;
            clock.mockReturnValue(now + 11);
            const recovered = await memoryJobProvider.claimJob!(id, 'recovery', now + 11, now + 60_000);
            expect(recovered).not.toBeNull();
            const execute = vi.fn();
            await runClaimedBackgroundJob(recovered!, { provider: memoryJobProvider, encryptionKey: secret, execute });
            expect(execute).not.toHaveBeenCalled();
            expect(await memoryJobProvider.getJob(id, 'user-1')).toMatchObject({ status: 'aborted', content: 'durable checkpoint', reasoning: 'durable reason' });
        } finally { clock.mockRestore(); }
    });

    it.each([true, false])('allows only matching interrupted tool receipts on lease recovery (match=%s)', async matches => {
        const now = Date.now();
        const { toolCallFingerprint } = await import('~~/shared/chat/tool-ledger');
        const call = { id: 'one', type: 'function' as const, function: { name: 'generate_image', arguments: '{"prompt":"one"}' } };
        const fingerprint = toolCallFingerprint(call.function.name, call.function.arguments);
        const id = await createJob({ execution: { ...execution(), modelDispatch: 'ready', pendingToolCalls: [call],
            toolReceipts: [{ id: call.id, name: call.function.name, fingerprint: matches ? fingerprint : 'changed',
                startedAt: now, state: { submitted: true } }] } });
        await memoryJobProvider.claimJob!(id, 'dead', now, now + 1000);
        await memoryJobProvider.updateJob(id, { leaseOwner: 'dead', tool_calls: [
            { id: call.id, name: call.function.name, status: 'loading', argument_fingerprint: fingerprint },
        ] });
        const recovered = await memoryJobProvider.claimJob!(id, 'replacement', now + 1001, now + 60_000);
        const execute = vi.fn();
        await runClaimedBackgroundJob(recovered!, { provider: memoryJobProvider, encryptionKey: secret, execute });
        expect(execute).toHaveBeenCalledTimes(matches ? 1 : 0);
    });

    it('retains a dispatched ordinary round for explicit Continue when its worker disappears', async () => {
        const now = Date.now();
        const id = await createJob({ execution: { ...execution(), modelDispatch: 'started' } });
        await memoryJobProvider.claimJob!(id, 'old', now, now + 1000);
        await memoryJobProvider.updateJob(id, { contentChunk: 'saved words', leaseOwner: 'old' });
        const recovered = await memoryJobProvider.claimJob!(id, 'new', now + 1001, now + 60_000);
        const execute = vi.fn();
        await runClaimedBackgroundJob(recovered!, { provider: memoryJobProvider, encryptionKey: secret, execute });
        expect(execute).not.toHaveBeenCalled();
        expect(await memoryJobProvider.getJob(id, 'user-1')).toMatchObject({ status: 'error', content: 'saved words' });
    });

    it('refuses to dispatch a recovered request with outstanding model-dispatch evidence', async () => {
        const now = Date.now();
        const id = await createJob({
            execution: { ...execution(), delegationRecoveryPolicy: 'v1',
                delegationDispatchSequence: 1, delegationDispatch: { version: 1, sequence: 1, state: 'started' } },
        });
        const job = await memoryJobProvider.claimJob!(id, 'recovery', now, now + 60_000);
        const execute = vi.fn();
        await runClaimedBackgroundJob(job!, { provider: memoryJobProvider, encryptionKey: secret, execute });
        expect(execute).not.toHaveBeenCalled();
        const stored = await memoryJobProvider.getJob(id, 'user-1');
        expect(stored?.status).toBe('error');
        expect(normalizeError(stored?.error)).toMatchObject({ code: 'ERR_MODEL_OUTCOME_UNKNOWN', retryable: false });
    });

    it('reclaims an expired lease, resets partial text, and fences the old worker', async () => {
        const jobId = await createJob({ execution: execution('checkpoint:') });
        const now = Date.now();
        await memoryJobProvider.claimJob?.(jobId, 'worker-1', now, now + 10);
        await memoryJobProvider.updateJob(jobId, {
            contentChunk: 'partial',
            leaseOwner: 'worker-1',
        });

        const reclaimed = await memoryJobProvider.claimJob?.(
            jobId,
            'worker-2',
            now + 11,
            now + 100
        );
        expect(reclaimed).toMatchObject({
            content: 'checkpoint:',
            attempts: 2,
            leaseOwner: 'worker-2',
        });

        await expect(
            memoryJobProvider.updateJob(jobId, {
                contentChunk: 'stale',
                leaseOwner: 'worker-1',
            })
        ).rejects.toMatchObject({ name: 'BackgroundJobLeaseLostError' });
        await memoryJobProvider.updateJob(jobId, {
            contentChunk: 'resumed',
            leaseOwner: 'worker-2',
        });
        expect(await memoryJobProvider.getJob(jobId, 'user-1')).toMatchObject({
            content: 'checkpoint:resumed',
        });
    });

    it('publishes checkpointed reasoning when a recovered attempt replaces live progress', async () => {
        const jobId = await createJob({ execution: { ...execution('checkpoint:'), reasoningBase: 'saved reasoning' } });
        const now = Date.now();
        await memoryJobProvider.claimJob(jobId, 'worker-1', now, now + 10);
        emitJobStatus(jobId, 'streaming', {
            content: 'partial', contentLength: 7, reasoning: 'uncheckpointed reasoning',
            chunksReceived: 1, attempt: 1,
        });
        const recovered = (await memoryJobProvider.claimJob(jobId, 'worker-2', now + 11, now + 10_000))!;
        let observed: ReturnType<typeof getJobLiveState>;
        const execute = vi.fn(async () => {
            observed = { ...getJobLiveState(jobId)! };
        });
        await runClaimedBackgroundJob(recovered, {
            provider: memoryJobProvider, encryptionKey: secret, execute, now: () => now + 12,
        });
        expect(execute).toHaveBeenCalledOnce();
        expect(observed!).toMatchObject({
            attempt: 2, content: 'checkpoint:', reasoning: 'saved reasoning',
        });
    });

    it('decrypts and completes a reclaimed job through the lifecycle runner', async () => {
        const jobId = await createJob({ execution: execution('checkpoint:') });
        const now = Date.now();
        await memoryJobProvider.claimJob?.(jobId, 'worker-1', now, now + 10);
        const reclaimed = await memoryJobProvider.claimJob?.(
            jobId,
            'worker-2',
            now + 11,
            now + 10_000
        );
        const execute = vi.fn(async (id, params, provider) => {
            expect(params.apiKey).toBe('user-api-key');
            expect(params.execution?.contentBase).toBe('checkpoint:');
            await provider.completeJob(
                id,
                'checkpoint:resumed',
                params.leaseOwner
            );
        });

        await runClaimedBackgroundJob(reclaimed!, {
            provider: memoryJobProvider,
            encryptionKey: secret,
            execute,
            workerId: 'worker-2',
            now: () => now + 12,
            leaseMs: 10_000,
        });

        expect(execute).toHaveBeenCalledOnce();
        expect(await memoryJobProvider.getJob(jobId, 'user-1')).toMatchObject({
            status: 'complete',
            content: 'checkpoint:resumed',
        });
    });

    it('discovers and resumes an expired job during the startup reconciliation scan', async () => {
        const jobId = await createJob({ execution: execution() });
        const now = Date.now();
        await memoryJobProvider.claimJob?.(jobId, 'dead-worker', now, now + 10);
        const execute = vi.fn(async (id, params, provider) => {
            await provider.completeJob(id, 'recovered', params.leaseOwner);
        });

        await expect(
            reconcileBackgroundJobs({
                provider: memoryJobProvider,
                encryptionKey: secret,
                execute,
                workerId: 'new-process',
                now: () => now + 11,
                leaseMs: 10_000,
            })
        ).resolves.toBe(1);
        await vi.waitFor(async () => {
            expect(
                (await memoryJobProvider.getJob(jobId, 'user-1'))?.status
            ).toBe('complete');
        });
        expect(execute).toHaveBeenCalledOnce();
    });

    it('cancels the running request at its last confirmed lease expiry when renewal hangs', async () => {
        vi.useFakeTimers();
        try {
            const jobId = await createJob({ execution: execution() });
            const now = Date.now();
            const claimed = await memoryJobProvider.claimJob!(jobId, 'worker', now, now + 3_000);
            let releaseRenewal!: (renewed: boolean) => void;
            const renewJobLease = vi.fn(() => new Promise<boolean>(resolve => { releaseRenewal = resolve; }));
            const closed = vi.fn();
            const running = runClaimedBackgroundJob(claimed!, {
                provider: { ...memoryJobProvider, renewJobLease },
                encryptionKey: secret, leaseMs: 3_000,
                execute: async (_id, _context, _provider, signal) => {
                    await new Promise<void>(resolve => signal!.addEventListener('abort', () => {
                        closed();
                        resolve();
                    }, { once: true }));
                },
            });
            try {
                await vi.advanceTimersByTimeAsync(2_999);
                expect(renewJobLease).toHaveBeenCalledOnce();
                expect(closed).not.toHaveBeenCalled();
                await vi.advanceTimersByTimeAsync(1);
                expect(closed).toHaveBeenCalledOnce();
                await running;
            } finally {
                releaseRenewal(false);
                await running;
            }
        } finally {
            vi.useRealTimers();
        }
    });

    it('fails safely instead of replaying an uncheckpointed tool side effect', async () => {
        const jobId = await createJob({
            execution: execution(),
            tool_calls: [
                { id: 'call-1', name: 'write_tool', status: 'loading' },
            ],
        });
        const now = Date.now();
        await memoryJobProvider.claimJob?.(jobId, 'worker-1', now, now + 10);
        const reclaimed = await memoryJobProvider.claimJob?.(
            jobId,
            'worker-2',
            now + 11,
            now + 10_000
        );
        const execute = vi.fn();

        await runClaimedBackgroundJob(reclaimed!, {
            provider: memoryJobProvider,
            encryptionKey: secret,
            execute,
            workerId: 'worker-2',
        });

        expect(execute).not.toHaveBeenCalled();
        expect(await memoryJobProvider.getJob(jobId, 'user-1')).toMatchObject({
            status: 'error',
            error: expect.stringContaining('avoid repeating a side effect'),
        });
    });

    it('cancels an admission before its job commits so no work launches', async () => {
        await expect(
            memoryJobProvider.cancelAdmission!('user-1', 'admission-x')
        ).resolves.toMatchObject({ aborted: false, pending: true });

        await expect(
            createJob({ idempotencyKey: 'admission-x' })
        ).rejects.toMatchObject({ name: 'AdmissionCancelledError' });

        await expect(memoryJobProvider.getActiveJobCount!()).resolves.toBe(0);
    });

    it('cancels a committed streaming job and keeps replay idempotent', async () => {
        const jobId = await createJob({ idempotencyKey: 'admission-y' });

        await expect(
            memoryJobProvider.cancelAdmission!('user-1', 'admission-y')
        ).resolves.toMatchObject({ aborted: true, jobId, pending: false });
        await expect(
            memoryJobProvider.getJob(jobId, 'user-1')
        ).resolves.toMatchObject({
            status: 'aborted',
            error: 'Cancelled by user',
        });

        // A duplicate admission returns the same terminal row, not new work.
        await expect(
            createJob({ idempotencyKey: 'admission-y' })
        ).resolves.toBe(jobId);
    });
});
