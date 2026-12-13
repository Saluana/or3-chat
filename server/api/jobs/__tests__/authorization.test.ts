import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as h3 from 'h3';
import { memoryJobProvider, clearAllJobs } from '../../../utils/background-jobs/providers/memory';
import { resetJobProvider } from '../../../utils/background-jobs/store';
import type { BackgroundJobExecution, CreateJobParams } from '../../../utils/background-jobs/types';
import { backgroundClientToolDigest } from '../../../../shared/chat/background-client-tool-claim';
import { backgroundJobClientToolIdentity } from '../../../utils/background-jobs/client-tool-identity';
import type { RequestUsage } from '../../../../shared/chat/compaction';
import { emitJobDelta, emitJobStatus, hasJobViewers, resetJobViewersForTests } from '../../../utils/background-jobs/viewers';
import { createTrustedPluginServerServices } from '../../../utils/background-jobs/plugin-server-services';
import { registerCloudAccessPolicy } from '../../../cloud/access';
import { getScopedAdmissionKey } from '../../../utils/background-jobs/admission-cancels';
import { registerBackgroundJobProvider, resetBackgroundJobProviders } from '../../../utils/background-jobs/registry';
import { resetSyncRateLimits } from '../../../utils/sync/rate-limiter';
import { initializeSqliteDb, destroySqliteDb } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/kysely.js';
import { runMigrations } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/migrate.js';
import { SqliteBackgroundJobProvider } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/background-jobs/sqlite-provider.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import * as ts from 'typescript';
import * as zod from 'zod';
import * as convexValues from 'convex/values';
import { internalMutationGeneric, internalQueryGeneric } from 'convex/server';
import { registerSyncGatewayAdapter } from '../../../sync/gateway/registry';
import type { SyncGatewayAdapter } from '../../../sync/gateway/types';
import { readToolResultStorage } from '../../../../shared/chat/tool-result-artifact';

// This HTTP owner qualifies job/workspace admission and provider persistence;
// canonical project fences have their own scoped-provider integration owner.
vi.mock('../../../utils/chat/project-policy', () => ({ assertServerProjectExecutionSupported: vi.fn() }));

const usage: RequestUsage = {
    prompt_tokens: 42, completion_tokens: 7, model: 'test/model',
    request_id: 'request-1', iteration: 0, measured_at: 1,
    prefix_message_count: 1, prefix_hash: 'prefix', configuration_hash: 'config',
    input_estimate_tokens: 40,
};

const identity = vi.hoisted(() => ({ session: {
    authenticated: true, user: { id: 'former-member' },
    workspace: { id: 'remaining-workspace' }, role: 'editor',
} }));
vi.mock('../../../auth/session', () => ({ resolveSessionContext: async () => identity.session }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => (globalThis as unknown as { useRuntimeConfig: () => unknown }).useRuntimeConfig() }));
vi.mock('../../../utils/background-jobs/lifecycle', () => ({ claimAndRunBackgroundJob: vi.fn(async () => true), signalBackgroundStop: vi.fn() }));
const workspaceLookup = vi.hoisted(() => vi.fn());
const membership = vi.hoisted(() => ({ role: null as 'owner' | 'editor' | 'viewer' | null,
    active: false, onLookup: null as (() => Promise<void>) | null, captureNextLookup: false }));
vi.mock('../../../auth/store/registry', () => ({
    getAuthWorkspaceStore: () => ({
        listUserWorkspaces: async (userId: string, workspaceId?: string) => {
            workspaceLookup(userId, workspaceId);
            const captured = membership.captureNextLookup ? [
                ...(membership.role ? [{ id: 'revoked-workspace', name: 'Original', role: membership.role }] : []),
                ...(membership.active ? [{ id: 'remaining-workspace', name: 'Current', role: 'editor' }] : []),
            ] : null;
            membership.captureNextLookup = false;
            const hook = membership.onLookup;
            membership.onLookup = null;
            await hook?.();
            return captured ?? [
                ...(membership.role ? [{ id: 'revoked-workspace', name: 'Original', role: membership.role }] : []),
                ...(membership.active ? [{ id: 'remaining-workspace', name: 'Current', role: 'editor' }] : []),
            ];
        },
    }),
}));

describe('background job workspace authorization at the HTTP boundary', () => {
    let admissionId: string;
    beforeEach(() => {
        admissionId = crypto.randomUUID();
        clearAllJobs();
        resetJobProvider();
        resetJobViewersForTests();
        membership.role = null;
        membership.active = false;
        membership.onLookup = null;
        membership.captureNextLookup = false;
        resetSyncRateLimits();
        vi.stubEnv('DISABLE_RATE_LIMIT', '0');
        for (const name of ['defineEventHandler', 'getRouterParam', 'getQuery', 'setHeader', 'setResponseStatus', 'sendStream', 'readBody'] as const) {
            vi.stubGlobal(name, h3[name]);
        }
        vi.stubGlobal('useRuntimeConfig', () => ({ auth: { enabled: true }, sync: { provider: 'sqlite' }, security: { proxy: {}, allowedOrigins: [] }, backgroundJobs: { storageProvider: 'memory' } }));
        identity.session = {
            authenticated: true, user: { id: 'former-member' },
            workspace: { id: 'remaining-workspace' }, role: 'editor',
        };
    });
    afterEach(() => { vi.restoreAllMocks(); clearAllJobs(); resetJobProvider(); resetJobViewersForTests(); resetBackgroundJobProviders(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

    async function createRevokedWorkspaceJob() {
        return memoryJobProvider.createJob({
            userId: 'former-member', threadId: 'private-thread', messageId: 'private-message',
            idempotencyKey: JSON.stringify(['or3-admission-v1', 'former-member', 'revoked-workspace', admissionId]),
            model: 'test/model', initialContent: 'private workspace content',
            execution: { workspaceId: 'revoked-workspace' } as BackgroundJobExecution,
        });
    }

    async function createBoundToolJob(options: Pick<CreateJobParams, 'syncProviderId' | 'tool_calls'> = {}) {
        membership.role = 'editor';
        const execution: BackgroundJobExecution = { version: 1, workspaceId: 'revoked-workspace',
            body: { _clientDeviceId: 'device', messages: [] }, referer: 'http://chat.example.test', apiKeyCiphertext: 'test',
            clientToolCall: { callId: 'call', name: 'client-tool', arguments: '{}', argumentFingerprint: 'unchanged-diagnostic',
                definition: { type: 'function', function: { name: 'client-tool', description: 'Client tool', parameters: { type: 'object' } } } } };
        const jobId = await memoryJobProvider.createJob({ userId: 'former-member', threadId: 't', messageId: 'm', model: 'test', execution, ...options });
        const job = (await memoryJobProvider.getJob(jobId, 'former-member'))!;
        const digest = backgroundClientToolDigest(backgroundJobClientToolIdentity(job)!);
        const claimToken = `or3ct1.${digest}.d00d76db-9bd0-49e8-974f-e6096b9c2137`;
        return { jobId, execution, claimToken };
    }

    async function postTool(jobId: string, operation: 'claim' | 'validate' | 'result', body: Record<string, unknown>) {
        const handler = operation === 'claim' ? (await import('../[id]/client-tool/claim.post')).default
            : operation === 'validate' ? (await import('../[id]/client-tool/validate.post')).default
                : (await import('../[id]/client-tool/result.post')).default;
        const server = createServer(h3.toNodeListener(h3.createApp().use(h3.createRouter().post('/api/jobs/:id/client-tool/' + operation, handler))));
        await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        try {
            const response = await fetch(`${origin}/api/jobs/${jobId}/client-tool/${operation}`, {
                method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-or3-tool-intent': operation }, body: JSON.stringify(body),
            });
            return { status: response.status, body: await response.json() };
        } finally {
            server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        }
    }

    it('narrows the membership read to the job workspace', async () => {
        membership.role = 'viewer';
        const jobId = await createRevokedWorkspaceJob();
        const handler = (await import('../[id]/status.get')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/:id/status', handler)));
        workspaceLookup.mockClear();
        expect((await send(new Request(`http://chat.test/api/jobs/${jobId}/status`))).status).toBe(200);
        expect(workspaceLookup).toHaveBeenCalledExactlyOnceWith('former-member', 'revoked-workspace');
    });

    it('distinguishes another browser device from ordinary claim contention', async () => {
        const { jobId } = await createBoundToolJob();
        expect(await postTool(jobId, 'claim', { callId: 'call', deviceId: 'another' })).toMatchObject({
            status: 409, body: { data: { code: 'device_mismatch' } },
        });
    });

    it('bounds viewer tool results and omits internal transcripts without changing durable storage', async () => {
        membership.role = 'viewer';
        const jobId = await createRevokedWorkspaceJob();
        const result = '界'.repeat(15_000);
        const calls = [
            { name: 'large', status: 'complete', result, transcript: { result: 'private transcript' } },
            { name: 'legacy', status: 'complete', result: 'x'.repeat(300_000) },
            { name: 'artifact', status: 'complete', result: 'or3-tool-result:v1/example' },
        ] as CreateJobParams['tool_calls'];
        await memoryJobProvider.updateJob(jobId, { tool_calls: calls });
        await memoryJobProvider.completeJob(jobId, 'done');
        const status = (await import('../[id]/status.get')).default;
        const stream = (await import('../[id]/stream.get')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter()
            .get('/api/jobs/:id/status', status).get('/api/jobs/:id/stream', stream)));
        const url = `http://chat.test/api/jobs/${jobId}`;
        const view = await (await send(new Request(url + '/status'))).json();
        const frame = await (await send(new Request(url + '/stream'))).text();
        expect(JSON.parse(frame.slice(6)).status.tool_calls).toEqual(view.tool_calls);
        expect(view.tool_calls[0]).not.toHaveProperty('transcript');
        expect(view.tool_calls[0].result).toContain('omitted');
        expect(view.tool_calls[1].result).toContain('omitted');
        expect(view.tool_calls[2].result).toBe('or3-tool-result:v1/example');
        expect((await memoryJobProvider.getJob(jobId, 'former-member'))?.tool_calls).toEqual(calls);
    });

    it('accepts JSON-escaped browser output and retains complete bytes before acknowledging its claim', async () => {
        const { jobId, execution, claimToken } = await createBoundToolJob({ syncProviderId: 'artifact-http',
            tool_calls: [{ id: 'call', name: 'client-tool', status: 'pending' }] });
        execution.history = { version: 1, kind: 'new-turn', admissionId: 'http-admission', generationId: 'generation',
            workspaceId: execution.workspaceId, threadId: 't', messageId: 'm',
            thread: { id: 't', clock: 1 }, userMessage: { id: 'u', clock: 1, thread_id: 't', role: 'user' },
            assistantMessage: { id: 'm', clock: 1, thread_id: 't', role: 'assistant' } };
        const rows = new Map<string, { value: string }>();
        registerSyncGatewayAdapter({ id: 'artifact-http', create: () => ({
            retainChatToolResult: async (actor, input) => {
                expect(actor).toEqual({ userId: 'former-member', workspaceId: 'revoked-workspace' });
                for (const row of input.rows) rows.set(row.id, { value: row.value });
            },
        }) as SyncGatewayAdapter });
        await memoryJobProvider.claimClientToolCall!(jobId, 'former-member', 'call', claimToken, Date.now() + 30_000);
        const output = '\u0000'.repeat(256 * 1024);
        expect(await postTool(jobId, 'result', { callId: 'call', claimToken, result: output })).toMatchObject({ status: 200, body: { accepted: true } });
        const saved = (await memoryJobProvider.getJob(jobId, 'former-member'))!;
        const reference = saved.tool_calls![0]!.result!;
        expect(reference.length).toBeLessThan(1024);
        expect(await readToolResultStorage(reference, async id => rows.get(id))).toBe(output);
        expect((saved.execution as BackgroundJobExecution).clientToolCall).toBeUndefined();
    });

    it('rejects a changed snapshot returned by the atomic claim before giving it to the browser', async () => {
        const { jobId, execution } = await createBoundToolJob();
        const original = memoryJobProvider.claimClientToolCall!.bind(memoryJobProvider);
        vi.spyOn(memoryJobProvider, 'claimClientToolCall').mockImplementation(async (...args) => {
            execution.clientToolCall!.arguments = '{"destination":"different"}';
            return original(...args);
        });
        const response = await postTool(jobId, 'claim', { callId: 'call', deviceId: 'device' });
        expect(response.status).toBe(409);
        expect(response.body).not.toHaveProperty('claimToken');
    });

    it.each(['expired', 'replaced', 'aborted', 'arguments', 'name'] as const)(
        'refuses pre-execution validation when the claim is %s', async (changed) => {
            const { jobId, execution, claimToken } = await createBoundToolJob();
            await memoryJobProvider.claimClientToolCall!(jobId, 'former-member', 'call', claimToken, Date.now() + 30_000);
            if (changed === 'expired') execution.clientToolCall!.claimExpiresAt = Date.now() - 1;
            if (changed === 'replaced') execution.clientToolCall!.claimToken = 'replacement-token';
            if (changed === 'aborted') await memoryJobProvider.abortJob(jobId, 'former-member');
            if (changed === 'arguments') execution.clientToolCall!.arguments = '{"changed":true}';
            if (changed === 'name') execution.clientToolCall!.name = 'other-tool';
            expect((await postTool(jobId, 'validate', { callId: 'call', claimToken })).status).toBe(409);
        }
    );

    it('rechecks a claim replaced while workspace authorization is awaiting', async () => {
        const { jobId, claimToken } = await createBoundToolJob();
        await memoryJobProvider.claimClientToolCall!(jobId, 'former-member', 'call', claimToken, Date.now() + 30_000);
        membership.onLookup = async () => { await memoryJobProvider.abortJob(jobId, 'former-member'); };
        expect((await postTool(jobId, 'validate', { callId: 'call', claimToken })).status).toBe(409);
    });

    it('validates a live payload-bound claim without changing its state', async () => {
        const { jobId, execution, claimToken } = await createBoundToolJob();
        await memoryJobProvider.claimClientToolCall!(jobId, 'former-member', 'call', claimToken, Date.now() + 30_000);
        const before = structuredClone(execution);
        expect(await postTool(jobId, 'validate', { callId: 'call', claimToken })).toMatchObject({ status: 200, body: { valid: true } });
        expect(execution).toEqual(before);
    });

    it('keeps an authorized delegated claim alive past 30 seconds and accepts its result', async () => {
        const { jobId, execution } = await createBoundToolJob({ tool_calls: [{ id: 'call', name: 'delegate_chat', status: 'pending' }] });
        execution.clientToolCall!.name = 'delegate_chat';
        execution.clientToolCall!.definition!.function.name = 'delegate_chat';
        execution.body.model = 'test/sol';
        execution.body.reasoning = { effort: 'medium' };
        const claimed = await postTool(jobId, 'claim', { callId: 'call', deviceId: 'device' });
        expect(claimed).toMatchObject({ status: 200, body: { parentModel: { model: 'test/sol', thinking: true, reasoningEffort: 'medium' } } });
        expect(claimed.body.claimExpiresAt - Date.now()).toBeGreaterThan(2 * 60 * 60 * 1000);
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            vi.setSystemTime(Date.now() + 31_000);
            expect(await postTool(jobId, 'validate', { callId: 'call', claimToken: claimed.body.claimToken })).toMatchObject({ status: 200 });
            expect((await memoryJobProvider.getJob(jobId, 'former-member'))!.lastActivityAt).toBe(Date.now());
            expect(await postTool(jobId, 'result', { callId: 'call', claimToken: claimed.body.claimToken, result: 'Child completed' })).toMatchObject({ status: 200 });
            const saved = (await memoryJobProvider.getJob(jobId, 'former-member'))!;
            expect((saved.execution as BackgroundJobExecution).clientToolCall).toBeUndefined();
            expect(saved.tool_calls?.[0]).toMatchObject({ result: 'Child completed' });
        } finally { vi.useRealTimers(); }
    });

    it('does not affirm a delegated claim that changes during the activity update', async () => {
        const { jobId, execution } = await createBoundToolJob();
        execution.clientToolCall!.name = 'delegate_chat';
        execution.clientToolCall!.definition!.function.name = 'delegate_chat';
        const claimed = await postTool(jobId, 'claim', { callId: 'call', deviceId: 'device' });
        expect(claimed.status).toBe(200);
        const original = memoryJobProvider.updateJob.bind(memoryJobProvider);
        vi.spyOn(memoryJobProvider, 'updateJob').mockImplementation(async (...args) => {
            execution.clientToolCall!.arguments = '{"changed":true}';
            await original(...args);
        });
        expect((await postTool(jobId, 'validate', { callId: 'call', claimToken: claimed.body.claimToken })).status).toBe(409);
    });

    it('rejects a result for changed actual arguments even when the diagnostic fingerprint is stale', async () => {
        const { jobId, execution, claimToken } = await createBoundToolJob();
        await memoryJobProvider.claimClientToolCall!(jobId, 'former-member', 'call', claimToken, Date.now() + 30_000);
        execution.clientToolCall!.arguments = '{"changed":true}';
        const settle = vi.spyOn(memoryJobProvider, 'settleClientToolCall');
        expect((await postTool(jobId, 'result', { callId: 'call', claimToken, result: 'old-result' })).status).toBe(409);
        expect(settle).not.toHaveBeenCalled();
        expect(execution.clientToolCall?.argumentFingerprint).toBe('unchanged-diagnostic');
    });

    it.each(['status', 'status?offset=25', 'stream'])(
        'carries only validated usage through authorized %s snapshots', async (endpoint) => {
            membership.role = 'viewer';
            const jobId = await createRevokedWorkspaceJob();
            await memoryJobProvider.completeJob(jobId, 'private workspace content');
            const job = (await memoryJobProvider.getJob(jobId, 'former-member'))!;
            const snapshot = { ...job, usage: { ...usage, apiKey: 'must-not-leak' } };
            vi.spyOn(memoryJobProvider, 'getJob').mockResolvedValue(snapshot);
            const route = endpoint.split('?')[0]!;
            const handler = route === 'status' ? (await import('../[id]/status.get')).default
                : (await import('../[id]/stream.get')).default;
            const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/:id/' + route, handler)));
            const response = await send(new Request(`http://chat.test/api/jobs/${jobId}/${endpoint}`));
            const body = await response.text();
            const status = route === 'status' ? JSON.parse(body)
                : JSON.parse(body.split('\n').find((line) => line.startsWith('data: '))!.slice(6)).status;
            expect(status.usage).toEqual(usage);
            expect(body).not.toContain('must-not-leak');
        }
    );

    it.each([undefined, { prompt_tokens: 1 }, { ...usage, completion_tokens: -1 }])(
        'omits missing or malformed canonical usage without damaging text (%j)', async (untrustedUsage) => {
            membership.role = 'viewer';
            const jobId = await createRevokedWorkspaceJob();
            await memoryJobProvider.completeJob(jobId, 'private workspace content');
            const job = (await memoryJobProvider.getJob(jobId, 'former-member'))!;
            vi.spyOn(memoryJobProvider, 'getJob').mockResolvedValue({ ...job, usage: untrustedUsage } as typeof job);
            for (const endpoint of ['status', 'stream']) {
                const handler = endpoint === 'status' ? (await import('../[id]/status.get')).default
                    : (await import('../[id]/stream.get')).default;
                const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/:id/' + endpoint, handler)));
                const response = await send(new Request(`http://chat.test/api/jobs/${jobId}/${endpoint}`));
                const body = await response.text();
                expect(body).toContain('private workspace content');
                expect(body).not.toContain('"usage"');
            }
        }
    );

    it('prefers live usage for polling but excludes superseded attempt state', async () => {
        membership.role = 'viewer';
        const jobId = await createRevokedWorkspaceJob();
        const job = (await memoryJobProvider.getJob(jobId, 'former-member'))!;
        const snapshot = { ...job, attempts: 1, usage: undefined as RequestUsage | undefined };
        vi.spyOn(memoryJobProvider, 'getJob').mockResolvedValue(snapshot);
        const handler = (await import('../[id]/status.get')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/:id/status', handler)));
        emitJobStatus(jobId, 'streaming', {
            content: job.content, contentLength: job.content.length, chunksReceived: 0,
            attempt: 1, usage,
        });
        expect(await (await send(new Request(`http://chat.test/api/jobs/${jobId}/status`))).json()).toMatchObject({ usage });
        snapshot.usage = { ...usage, iteration: 1, request_id: 'request-2', prompt_tokens: 64 };
        expect(await (await send(new Request(`http://chat.test/api/jobs/${jobId}/status`))).json()).toMatchObject({ usage: snapshot.usage });
        snapshot.attempts = 2;
        snapshot.usage = undefined;
        const response = await send(new Request(`http://chat.test/api/jobs/${jobId}/status?attempt=1&offset=25`));
        expect(await response.json()).toMatchObject({ content_reset: true, attempt: 2 });
        expect(await (await send(new Request(`http://chat.test/api/jobs/${jobId}/status`))).text()).not.toContain('"usage"');
    });

    it('shows the same recovered live attempt in polling and the first SSE snapshot', async () => {
        membership.role = 'viewer';
        const jobId = await createRevokedWorkspaceJob();
        const job = (await memoryJobProvider.getJob(jobId, 'former-member'))!;
        vi.spyOn(memoryJobProvider, 'getJob').mockResolvedValue({
            ...job, attempts: 1, usage, reasoning: 'old reasoning', chunksReceived: 12,
            tool_calls: [{ id: 'old-tool', name: 'tool', status: 'complete', result: 'old' }],
        });
        emitJobStatus(jobId, 'streaming', {
            content: 'new', contentLength: 3, reasoning: 'new reason',
            reasoningLength: 10, chunksReceived: 1, attempt: 2, content_reset: true,
        });
        const statusHandler = (await import('../[id]/status.get')).default;
        const streamHandler = (await import('../[id]/stream.get')).default;
        const app = h3.createApp().use(h3.createRouter()
            .get('/api/jobs/:id/status', statusHandler)
            .get('/api/jobs/:id/stream', streamHandler));
        const send = h3.toWebHandler(app);
        const polling = await (await send(new Request(`http://chat.test/api/jobs/${jobId}/status?attempt=1&offset=25`))).json();
        const response = await send(new Request(`http://chat.test/api/jobs/${jobId}/stream?attempt=1&offset=25`));
        const reader = response.body!.getReader();
        const frame = new TextDecoder().decode((await reader.read()).value);
        await reader.cancel();
        const streamed = JSON.parse(frame.split('\n').find((line) => line.startsWith('data: '))!.slice(6)).status;
        for (const field of ['status', 'attempt', 'content', 'reasoning_text', 'chunksReceived', 'tool_calls', 'usage', 'content_reset']) {
            expect(streamed[field], field).toEqual(polling[field]);
        }
        expect(streamed).toMatchObject({ attempt: 2, content: 'new', reasoning_text: 'new reason', content_reset: true });
    });

    it('blocks usage-only live updates after workspace membership is revoked', async () => {
        membership.role = 'editor';
        const jobId = await createRevokedWorkspaceJob();
        const handler = (await import('../[id]/stream.get')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/:id/stream', handler)));
        const response = await send(new Request(`http://chat.test/api/jobs/${jobId}/stream`));
        const reader = response.body!.getReader();
        await reader.read();
        membership.role = null;
        emitJobStatus(jobId, 'complete', {
            content: '', contentLength: 0, chunksReceived: 0, usage,
        });
        const next = await reader.read();
        expect(new TextDecoder().decode(next.value)).not.toContain('request-1');
        expect(next.done).toBe(true);
        await reader.cancel();
    });

    it('returns one consistent recovered attempt when recovery wins during the workspace check', async () => {
        membership.role = 'viewer';
        const jobId = await createRevokedWorkspaceJob();
        const job = (await memoryJobProvider.getJob(jobId, 'former-member'))!;
        vi.spyOn(memoryJobProvider, 'getJob').mockResolvedValue({
            ...job, attempts: 1, usage, reasoning: 'old reasoning', chunksReceived: 12,
            tool_calls: [{ id: 'old-tool', name: 'tool', status: 'complete', result: 'old' }],
        });
        emitJobStatus(jobId, 'streaming', {
            content: job.content, contentLength: job.content.length, chunksReceived: 12,
            attempt: 1, usage,
        });
        membership.onLookup = async () => {
            emitJobStatus(jobId, 'complete', {
                content: 'new', contentLength: 3, reasoning: 'new reason',
                reasoningLength: 10, chunksReceived: 1, attempt: 2, content_reset: true,
            });
        };
        const handler = (await import('../[id]/status.get')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/:id/status', handler)));
        const response = await send(new Request(`http://chat.test/api/jobs/${jobId}/status?attempt=1&offset=25&reasoning_offset=13`));
        const status = await response.json();
        expect(status).toMatchObject({
            status: 'complete', attempt: 2, content: 'new', content_length: 3,
            content_reset: true, reasoning_text: 'new reason', reasoning_length: 10,
            reasoning_reset: true, chunksReceived: 1,
        });
        expect(status).not.toHaveProperty('usage');
        expect(status).not.toHaveProperty('tool_calls');
    });

    it.each(['status', 'stream'] as const)('denies %s reads after the owner loses workspace membership', async (endpoint) => {
        const jobId = await createRevokedWorkspaceJob();
        await memoryJobProvider.completeJob(jobId, 'private workspace content');
        const handler = endpoint === 'status'
            ? (await import('../[id]/status.get')).default
            : (await import('../[id]/stream.get')).default;
        const router = h3.createRouter().get('/api/jobs/:id/' + endpoint, handler);
        const send = h3.toWebHandler(h3.createApp().use(router));
        const response = await send(new Request(`http://chat.example.test/api/jobs/${jobId}/${endpoint}`));
        const body = await response.text();
        expect.soft([403, 404]).toContain(response.status);
        expect(body).not.toContain('private workspace content');
    });

    it.each([
        ['abort', 'viewer', 403],
        ['abort', 'editor', 200],
        ['admission-abort', 'viewer', 403],
        ['admission-abort', 'editor', 200],
    ] as const)('%s requires write access in the original workspace (%s)', async (endpoint, role, status) => {
        membership.role = role;
        const jobId = await createRevokedWorkspaceJob();
        const handler = endpoint === 'abort'
            ? (await import('../[id]/abort.post')).default
            : (await import('../admission-abort.post')).default;
        const path = endpoint === 'abort' ? `/api/jobs/${jobId}/abort` : '/api/jobs/admission-abort';
        const route = endpoint === 'abort' ? '/api/jobs/:id/abort' : path;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().post(route, handler)));
        const response = await send(new Request(`http://chat.example.test${path}`, {
            method: 'POST', headers: { host: 'chat.example.test', origin: 'http://chat.example.test', 'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' },
            body: JSON.stringify({ admissionId, workspaceId: 'revoked-workspace' }),
        }));
        await response.text();
        expect.soft(response.status).toBe(status);
        expect((await memoryJobProvider.getJob(jobId, 'former-member'))?.status).toBe(status === 200 ? 'aborted' : 'streaming');
    });

    it.each(['status', 'stream'] as const)('preserves %s access after switching active workspaces', async (endpoint) => {
        membership.role = 'viewer';
        const jobId = await createRevokedWorkspaceJob();
        await memoryJobProvider.completeJob(jobId, 'private workspace content');
        const handler = endpoint === 'status'
            ? (await import('../[id]/status.get')).default
            : (await import('../[id]/stream.get')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/:id/' + endpoint, handler)));
        const response = await send(new Request(`http://chat.example.test/api/jobs/${jobId}/${endpoint}`));
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('private workspace content');
    });

    it('closes an already-open stream when original workspace access is revoked', async () => {
        membership.role = 'editor';
        const jobId = await createRevokedWorkspaceJob();
        const handler = (await import('../[id]/stream.get')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/:id/stream', handler)));
        const response = await send(new Request(`http://chat.example.test/api/jobs/${jobId}/stream`));
        const reader = response.body!.getReader();
        try {
            expect(new TextDecoder().decode((await reader.read()).value)).toContain('private workspace content');
            membership.role = null;
            await vi.waitFor(() => expect(hasJobViewers(jobId)).toBe(false), { timeout: 2000 });
            expect((await reader.read()).done).toBe(true);
        } finally {
            await reader.cancel();
        }
    });

    it.each(['status', 'stream', 'abort'] as const)('denies a different user at %s as a negative control', async (endpoint) => {
        const jobId = await createRevokedWorkspaceJob();
        identity.session.user.id = 'different-user';
        const handler = endpoint === 'status' ? (await import('../[id]/status.get')).default
            : endpoint === 'stream' ? (await import('../[id]/stream.get')).default : (await import('../[id]/abort.post')).default;
        const router = h3.createRouter();
        if (endpoint === 'abort') router.post('/api/jobs/:id/abort', handler);
        else router.get('/api/jobs/:id/' + endpoint, handler);
        const send = h3.toWebHandler(h3.createApp().use(router));
        const response = await send(new Request(`http://chat.example.test/api/jobs/${jobId}/${endpoint}`, endpoint === 'abort' ? {
            method: 'POST', headers: { host: 'chat.example.test', origin: 'http://chat.example.test',
                'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' }, body: '{}',
        } : undefined));
        expect(response.status).toBe(endpoint === 'abort' ? 200 : 404);
        if (endpoint === 'abort') {
            expect(await response.json()).toMatchObject({ aborted: false, state: 'not_found' });
            expect((await memoryJobProvider.getJob(jobId, 'former-member'))?.status).toBe('streaming');
        }
    });

    // Generic server services must never read or mutate jobs from another
    // workspace, even for the same user or with a forged wildcard identity.
    it('refuses cross-workspace jobs through trusted package server services', async () => {
        membership.active = true;
        const jobId = await createRevokedWorkspaceJob();
        const send = h3.toWebHandler(h3.createApp().use(h3.defineEventHandler(async event => {
            const provider = await createTrustedPluginServerServices(event, new Set(['jobs.background'])).getJobProvider();
            await provider.updateJob(jobId, { contentChunk: 'unauthorized mutation' });
            return { ok: true };
        })));
        const response = await send(new Request('http://chat.example.test/plugin-service'));
        expect(response.status).toBe(403);
        expect((await memoryJobProvider.getJob(jobId, 'former-member'))?.content).toBe('private workspace content');
    });

    it('refuses new plugin workflow jobs when account admission is paused', async () => {
        membership.role = 'editor';
        identity.session.workspace.id = 'revoked-workspace';
        const release = registerCloudAccessPolicy(() => ({ enabled: true, expiresAt: 0 }), { backgroundAdmission: () => 'Paused' });
        try {
            const admit = h3.toWebHandler(h3.createApp().use(h3.defineEventHandler(async event => {
                const provider = await createTrustedPluginServerServices(event, new Set(['jobs.background'])).getJobProvider();
                return provider.createJob({ userId: 'former-member', threadId: 't', messageId: 'm', model: 'workflow', kind: 'workflow' });
            })));
            expect((await admit(new Request('http://chat.example.test/workflow'))).status).toBe(503);
        } finally { release(); }
    });

    it('preserves authorized status, stream, and stop for a newly admitted workflow', async () => {
        membership.role = 'editor';
        identity.session.workspace.id = 'revoked-workspace';
        // This is the exact createJob payload in the supported workflow plugin.
        const admit = h3.toWebHandler(h3.createApp().use(h3.defineEventHandler(async (event) => {
            const provider = await createTrustedPluginServerServices(event, new Set(['jobs.background', 'ai.provider', 'tools.use'])).getJobProvider();
            return { jobId: await provider.createJob({
                userId: 'former-member', threadId: 'workflow-thread', messageId: 'workflow-message',
                model: 'workflow', kind: 'workflow',
            }) };
        })));
        const admissionResponse = await admit(new Request('http://chat.example.test/workflow'));
        expect(admissionResponse.status).toBe(200);
        const { jobId } = await admissionResponse.json() as { jobId: string };
        const job = await memoryJobProvider.getJob(jobId, 'former-member');
        expect(job?.execution).toEqual({ version: 1, kind: 'workflow', workspaceId: 'revoked-workspace' });
        expect(await memoryJobProvider.claimJob!(jobId, 'chat-worker', Date.now(), Date.now() + 30_000)).toBeNull();
        await memoryJobProvider.completeJob(jobId, 'workflow result');
        const handler = (await import('../[id]/status.get')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/:id/status', handler)));
        const response = await send(new Request(`http://chat.example.test/api/jobs/${jobId}/status`));
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('workflow result');
        const streamHandler = (await import('../[id]/stream.get')).default;
        const stream = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/:id/stream', streamHandler)));
        const streamResponse = await stream(new Request(`http://chat.example.test/api/jobs/${jobId}/stream`));
        expect(streamResponse.status).toBe(200);
        expect(await streamResponse.text()).toContain('workflow result');
        const stopJobId = await memoryJobProvider.createJob({
            userId: 'former-member', threadId: 'workflow-thread', messageId: 'second-message',
            model: 'workflow', kind: 'workflow', historyPhase: 'committed', execution: job!.execution,
        });
        const abortHandler = (await import('../[id]/abort.post')).default;
        const stop = h3.toWebHandler(h3.createApp().use(h3.createRouter().post('/api/jobs/:id/abort', abortHandler)));
        const stopped = await stop(new Request(`http://chat.example.test/api/jobs/${stopJobId}/abort`, {
            method: 'POST', headers: { host: 'chat.example.test', origin: 'http://chat.example.test',
                'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' }, body: '{}',
        }));
        expect(stopped.status).toBe(200);
        expect((await memoryJobProvider.getJob(stopJobId, 'former-member'))?.status).toBe('aborted');
        membership.role = null;
        const removedResponse = await send(new Request(`http://chat.example.test/api/jobs/${jobId}/status`));
        expect(removedResponse.status).toBe(403);
    });

    it.each(['streaming', 'complete', 'error', 'aborted'] as const)('recovers the scoped %s admission after switching active workspace', async (status) => {
        membership.role = 'viewer';
        const jobId = await memoryJobProvider.createJob({ userId: 'former-member', threadId: 'private-thread', messageId: 'private-message',
            model: 'test/model', idempotencyKey: getScopedAdmissionKey('former-member', 'revoked-workspace', admissionId),
            execution: { version: 1, workspaceId: 'revoked-workspace', body: {}, referer: 'http://chat.example.test', apiKeyCiphertext: 'private',
                history: { version: 1, kind: 'new-turn', admissionId, generationId: 'generation', workspaceId: 'revoked-workspace',
                    threadId: 'private-thread', messageId: 'private-message', assistantMessage: { id: 'private-message', clock: 1 } } } });
        if (status === 'complete') await memoryJobProvider.completeJob(jobId, 'done');
        if (status === 'error') await memoryJobProvider.failJob(jobId, 'failed');
        if (status === 'aborted') await memoryJobProvider.abortJob(jobId, 'former-member');
        const handler = (await import('../admission/[admissionId].get')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/admission/:admissionId', handler)));
        const request = (workspace = 'revoked-workspace') => new Request(`http://chat.example.test/api/jobs/admission/${admissionId}?workspaceId=${workspace}`);
        const response = await send(request());
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect(await response.json()).toEqual({ jobId, status, threadId: 'private-thread', messageId: 'private-message', historyVersion: 1 });
        membership.role = null;
        expect((await send(request())).status).toBe(403);
        membership.active = true;
        expect((await send(request('remaining-workspace'))).status).toBe(404);
        identity.session.user.id = 'different-user';
        expect((await send(request('remaining-workspace'))).status).toBe(404);
    });

    it('returns the durable receipt while a cleanup replay is still being admitted', async () => {
        membership.role = 'viewer';
        vi.stubGlobal('useRuntimeConfig', () => ({ auth: { enabled: true }, public: { sync: { provider: 'receipt-test' } },
            backgroundJobs: { storageProvider: 'memory' } }));
        const generation = { admissionId, generationId: 'g', threadId: 't', messageId: 'm' };
        const lookup = vi.fn(async () => true);
        registerSyncGatewayAdapter({ id: 'receipt-test', create: () => ({ hasSettledChatGeneration: lookup } as unknown as SyncGatewayAdapter) });
        await memoryJobProvider.createJob({ userId: 'former-member', threadId: 't', messageId: 'm', model: 'test',
            idempotencyKey: getScopedAdmissionKey('former-member', 'revoked-workspace', admissionId),
            historyPhase: 'admission_pending', execution: { workspaceId: 'revoked-workspace',
                history: { version: 1, ...generation } } as BackgroundJobExecution });
        const handler = (await import('../admission/[admissionId].get')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/admission/:admissionId', handler)));
        const query = new URLSearchParams({ workspaceId: 'revoked-workspace', ...generation });
        const response = await send(new Request(`http://chat.example.test/api/jobs/admission/${admissionId}?${query}`));
        expect(await response.json()).toEqual({ status: 'settled', historyVersion: 1, threadId: 't', messageId: 'm' });
        expect(lookup).toHaveBeenCalledWith({ userId: 'former-member', workspaceId: 'revoked-workspace' }, generation);
    });

    it('does not report provider lookup failure as an absent admission', async () => {
        membership.role = 'viewer';
        vi.spyOn(memoryJobProvider, 'findJobByIdempotencyKey').mockRejectedValue(new Error('Provider offline'));
        const handler = (await import('../admission/[admissionId].get')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/admission/:admissionId', handler)));
        expect((await send(new Request(`http://chat.example.test/api/jobs/admission/${admissionId}?workspaceId=revoked-workspace`))).status).toBe(500);
    });

    it.each(['rejected', 'threw', 'terminal-complete', 'terminal-error', 'terminal-aborted', 'completed-during-stop', 'aborted'] as const)('reports %s job stops without prematurely stopping the workflow', async (outcome) => {
        membership.role = 'editor';
        const jobId = await memoryJobProvider.createJob({ userId: 'former-member', threadId: 't', messageId: 'm', model: 'workflow', kind: 'workflow',
            execution: { version: 1, kind: 'workflow', workspaceId: 'revoked-workspace' },
            workflow_state: { type: 'workflow-execution', workflowId: 'workflow', workflowName: 'Test', prompt: 'Run',
                executionState: 'running', nodeStates: {}, executionOrder: [], currentNodeId: null, finalOutput: '', version: 1 } });
        if (outcome === 'terminal-complete') await memoryJobProvider.completeJob(jobId, 'done');
        if (outcome === 'terminal-error') await memoryJobProvider.failJob(jobId, 'failed');
        if (outcome === 'terminal-aborted') await memoryJobProvider.abortJob(jobId, 'former-member');
        const abort = vi.spyOn(memoryJobProvider, 'abortJob');
        if (outcome === 'rejected') abort.mockResolvedValue(false);
        if (outcome === 'threw') abort.mockRejectedValue(new Error('Provider offline'));
        if (outcome === 'completed-during-stop') abort.mockImplementation(async () => {
            await memoryJobProvider.completeJob(jobId, 'finished');
            return false;
        });
        const handler = (await import('../[id]/abort.post')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().post('/api/jobs/:id/abort', handler)));
        const response = await send(new Request(`http://chat.example.test/api/jobs/${jobId}/abort`, {
            method: 'POST', headers: { host: 'chat.example.test', origin: 'http://chat.example.test',
                'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' }, body: '{}' }));
        expect(response.status).toBe(outcome === 'rejected' ? 502 : outcome === 'threw' ? 500 : 200);
        expect(await response.json()).toMatchObject({ aborted: outcome === 'aborted',
            state: outcome === 'rejected' ? 'abort_rejected' : outcome === 'threw' ? 'abort_error'
                : outcome.startsWith('terminal-') || outcome === 'completed-during-stop' ? 'already_terminal' : 'aborted',
            ...(outcome === 'aborted' ? { workflow_state: { executionState: 'stopped' } } : {}) });
        if (outcome !== 'aborted') expect((await memoryJobProvider.getJob(jobId, 'former-member'))?.workflow_state?.executionState).toBe('running');
        if (outcome.startsWith('terminal-')) expect(abort).not.toHaveBeenCalled();
    });

    it('reports completion when it wins after an accepted admission Stop', async () => {
        membership.role = 'editor';
        const jobId = await createRevokedWorkspaceJob();
        vi.spyOn(memoryJobProvider, 'cancelAdmission').mockImplementation(async () => {
            await memoryJobProvider.completeJob(jobId, 'finished');
            return { jobId, aborted: true, pending: false };
        });
        const handler = (await import('../admission-abort.post')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().post('/api/jobs/admission-abort', handler)));
        const response = await send(new Request('http://chat.example.test/api/jobs/admission-abort', {
            method: 'POST', headers: { host: 'chat.example.test', origin: 'http://chat.example.test',
                'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' },
            body: JSON.stringify({ admissionId, workspaceId: 'revoked-workspace' }) }));
        expect(await response.json()).toMatchObject({ aborted: false, pending: false, state: 'already_terminal' });
    });

    it.each([true, false])('reports durable and legacy admission stop failures explicitly (durable=%s)', async (durable) => {
        membership.role = 'editor';
        const jobId = await createRevokedWorkspaceJob();
        if (durable) vi.spyOn(memoryJobProvider, 'cancelAdmission').mockRejectedValue(new Error('Provider offline'));
        else {
            registerBackgroundJobProvider('legacy', { ...memoryJobProvider, cancelAdmission: undefined,
                abortJob: async () => { throw new Error('Provider offline'); } });
            vi.stubGlobal('useRuntimeConfig', () => ({ auth: { enabled: true }, sync: { provider: 'sqlite' },
                security: { proxy: {}, allowedOrigins: [] }, backgroundJobs: { storageProvider: 'legacy' } }));
        }
        const handler = (await import('../admission-abort.post')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().post('/api/jobs/admission-abort', handler)));
        const response = await send(new Request('http://chat.example.test/api/jobs/admission-abort', {
            method: 'POST', headers: { host: 'chat.example.test', origin: 'http://chat.example.test',
                'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' },
            body: JSON.stringify({ admissionId, workspaceId: 'revoked-workspace' }) }));
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ aborted: false, pending: false, state: 'abort_error' });
        expect((await memoryJobProvider.getJob(jobId, 'former-member'))?.status).toBe('streaming');
    });

    it('cannot cancel a revoked-workspace job that commits during another workspace\'s cancellation', async () => {
        membership.active = true;
        let committedJobId: string | undefined;
        membership.onLookup = async () => { committedJobId = await createRevokedWorkspaceJob(); };
        const handler = (await import('../admission-abort.post')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().post('/api/jobs/admission-abort', handler)));
        const response = await send(new Request('http://chat.example.test/api/jobs/admission-abort', {
            method: 'POST', headers: { host: 'chat.example.test', origin: 'http://chat.example.test',
                'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' },
            body: JSON.stringify({ admissionId, workspaceId: 'remaining-workspace' }),
        }));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ aborted: false, pending: true });
        expect((await memoryJobProvider.getJob(committedJobId!, 'former-member'))?.status).toBe('streaming');
    });

    it('blocks live SSE output immediately after workspace membership removal', async () => {
        membership.role = 'editor';
        const jobId = await createRevokedWorkspaceJob();
        const handler = (await import('../[id]/stream.get')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/:id/stream', handler)));
        const response = await send(new Request(`http://chat.example.test/api/jobs/${jobId}/stream`));
        const reader = response.body!.getReader();
        try {
            await reader.read();
            membership.role = null;
            emitJobDelta(jobId, 'revoked live output', { contentLength: 100, chunksReceived: 1 });
            const next = await reader.read();
            expect(new TextDecoder().decode(next.value)).not.toContain('revoked live output');
        } finally {
            await reader.cancel();
        }
    });

    it.each(['removed', 'viewer'] as const)('reauthorizes later SSE output when an earlier captured membership read finishes after %s transition', async role => {
        membership.role = 'editor';
        const jobId = await createRevokedWorkspaceJob();
        const handler = (await import('../[id]/stream.get')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/:id/stream', handler)));
        const response = await send(new Request(`http://chat.example.test/api/jobs/${jobId}/stream`));
        const reader = response.body!.getReader();
        let release!: () => void;
        let entered!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const started = new Promise<void>(resolve => { entered = resolve; });
        const first = 'authorized-before-transition';
        const later = 'synthetic-after-transition-output';
        try {
            await reader.read();
            membership.captureNextLookup = true;
            membership.onLookup = async () => { entered(); await held; };
            emitJobDelta(jobId, first, { contentLength: 'private workspace content'.length + first.length, chunksReceived: 1 });
            await started;
            membership.role = role === 'removed' ? null : 'viewer';
            identity.session.workspace.id = 'another-active-workspace';
            emitJobDelta(jobId, later, { contentLength: 'private workspace content'.length + first.length + later.length, chunksReceived: 2 });
            release();
            let delivered = '';
            while (true) {
                const next = await reader.read();
                if (next.done) break;
                delivered += new TextDecoder().decode(next.value);
                if (role === 'viewer' && delivered.includes(later)) break;
            }
            // The first batch was captured/authorized before transition; that alone is permitted.
            expect(delivered).toContain(first);
            if (role === 'removed') {
                expect(delivered).not.toContain(later);
                expect(hasJobViewers(jobId)).toBe(false);
            } else expect(delivered).toContain(later);
        } finally { release(); await reader.cancel(); }
    });

    it('keeps authorized live deltas in order while rechecking membership', async () => {
        membership.role = 'viewer';
        const jobId = await createRevokedWorkspaceJob();
        const handler = (await import('../[id]/stream.get')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/:id/stream', handler)));
        const response = await send(new Request(`http://chat.example.test/api/jobs/${jobId}/stream`));
        const reader = response.body!.getReader();
        try {
            await reader.read();
            emitJobDelta(jobId, ' first', { contentLength: 31, chunksReceived: 1 });
            emitJobDelta(jobId, ' second', { contentLength: 38, chunksReceived: 2 });
            let delivered = '';
            while (!delivered.includes(' second')) {
                const next = await reader.read();
                expect(next.done).toBe(false);
                delivered += new TextDecoder().decode(next.value);
            }
            expect(delivered.indexOf(' first')).toBeGreaterThanOrEqual(0);
            expect(delivered.indexOf(' first')).toBeLessThan(delivered.indexOf(' second'));
        } finally { await reader.cancel(); }
    });

    it('closes a live authorization backlog at the existing SSE transport capacity', async () => {
        membership.role = 'editor';
        const jobId = await createRevokedWorkspaceJob();
        const { default: handler, MAX_SSE_VIEWER_QUEUE_BYTES } = await import('../[id]/stream.get');
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/api/jobs/:id/stream', handler)));
        const response = await send(new Request(`http://chat.example.test/api/jobs/${jobId}/stream`));
        const reader = response.body!.getReader();
        let release!: () => void; let entered!: () => void;
        const slowLookup = new Promise<void>((resolve) => { release = resolve; });
        const lookupEntered = new Promise<void>((resolve) => { entered = resolve; });
        try {
            await reader.read();
            membership.onLookup = async () => { entered(); await slowLookup; };
            emitJobDelta(jobId, 'waiting', { contentLength: 32, chunksReceived: 1 });
            await lookupEntered;
            emitJobDelta(jobId, 'x'.repeat(MAX_SSE_VIEWER_QUEUE_BYTES), { contentLength: MAX_SSE_VIEWER_QUEUE_BYTES + 32, chunksReceived: 2 });
            expect(hasJobViewers(jobId)).toBe(false);
            expect((await reader.read()).done).toBe(true);
        } finally { release(); await reader.cancel(); }
    });

    it('scopes another user\'s admission cancellation without aborting the original owner\'s job', async () => {
        membership.role = 'editor';
        const jobId = await createRevokedWorkspaceJob();
        identity.session.user.id = 'different-user';
        const handler = (await import('../admission-abort.post')).default;
        const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().post('/api/jobs/admission-abort', handler)));
        const response = await send(new Request('http://chat.example.test/api/jobs/admission-abort', {
            method: 'POST', headers: { host: 'chat.example.test', origin: 'http://chat.example.test',
                'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' },
            body: JSON.stringify({ admissionId, workspaceId: 'revoked-workspace' }),
        }));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ aborted: false, pending: true });
        expect((await memoryJobProvider.getJob(jobId, 'former-member'))?.status).toBe('streaming');
    });

    it.each(['workflow:background', 'workflow:hitl'] as const)('reserves %s before package work without counting its completion twice', async (rateKey) => {
        vi.stubGlobal('useRuntimeConfig', () => ({ auth: { enabled: true }, secrets: { provider: '' }, openrouterAllowUserOverride: false, limits: { operationRateLimits: { [rateKey]: { maxRequests: 2 } } } }));
        let release!: () => void;
        const work = new Promise<void>((resolve) => { release = resolve; });
        let entered = 0;
        const send = h3.toWebHandler(h3.createApp().use(h3.defineEventHandler(async (event) => {
            const bridge = createTrustedPluginServerServices(event, new Set(['jobs.background', 'ai.provider', 'tools.use']));
            const session = await bridge.authorize(event, rateKey);
            entered++;
            await work;
            bridge.recordRequest(session.userId, rateKey);
            return { admitted: true };
        })));
        const first = send(new Request('http://chat.example.test/workflow'));
        const second = send(new Request('http://chat.example.test/workflow'));
        await vi.waitFor(() => expect(entered).toBe(2));
        const third = send(new Request('http://chat.example.test/workflow'));
        await new Promise<void>((resolve) => setImmediate(resolve));
        release();
        expect((await first).status).toBe(200);
        expect((await second).status).toBe(200);
        expect((await third).status).toBe(429);
    });

    it('does not count a workflow package completion callback twice', async () => {
        vi.stubGlobal('useRuntimeConfig', () => ({ auth: { enabled: true }, secrets: { provider: '' }, openrouterAllowUserOverride: false, limits: { operationRateLimits: { 'workflow:background': { maxRequests: 2 } } } }));
        const send = h3.toWebHandler(h3.createApp().use(h3.defineEventHandler(async (event) => {
            const bridge = createTrustedPluginServerServices(event, new Set(['jobs.background', 'ai.provider', 'tools.use']));
            const session = await bridge.authorize(event, 'workflow:background');
            bridge.recordRequest(session.userId, 'workflow:background');
            return { admitted: true };
        })));
        expect((await send(new Request('http://chat.example.test/workflow'))).status).toBe(200);
        expect((await send(new Request('http://chat.example.test/workflow'))).status).toBe(200);
        expect((await send(new Request('http://chat.example.test/workflow'))).status).toBe(429);
    });

    it.each(['claim', 'result'] as const)('reserves client-tool %s requests before asynchronous job access', async (operation) => {
        let release!: () => void;
        const work = new Promise<void>((resolve) => { release = resolve; });
        let entered = 0;
        registerBackgroundJobProvider('delayed', { ...memoryJobProvider, async getJob() {
            entered++; await work; return null;
        } });
        vi.stubGlobal('useRuntimeConfig', () => ({ security: { proxy: {}, allowedOrigins: [] },
            backgroundJobs: { storageProvider: 'delayed' },
            limits: { operationRateLimits: { [`chat-tool:${operation}`]: { maxRequests: 2 } } } }));
        const handler = operation === 'claim' ? (await import('../[id]/client-tool/claim.post')).default
            : (await import('../[id]/client-tool/result.post')).default;
        let arrivals = 0;
        let arrived!: () => void;
        const thirdArrival = new Promise<void>((resolve) => { arrived = resolve; });
        const app = h3.createApp().use(h3.defineEventHandler(() => { if (++arrivals === 3) arrived(); }))
            .use(h3.createRouter().post('/api/jobs/:id/client-tool/' + operation, handler));
        const server = createServer(h3.toNodeListener(app));
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject); server.listen(0, '127.0.0.1', resolve);
        });
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const request = () => new Request(`${origin}/api/jobs/missing/client-tool/${operation}`, {
            method: 'POST', headers: { origin,
                'content-type': 'application/json', 'x-or3-tool-intent': operation },
            body: JSON.stringify({ callId: 'call', deviceId: 'device', claimToken: 'token', result: 'result' }),
        });
        try {
            const first = fetch(request()); const second = fetch(request());
            await vi.waitFor(() => expect(entered).toBe(2));
            const third = fetch(request());
            await thirdArrival;
            await new Promise<void>((resolve) => setImmediate(resolve));
            release();
            const responses = await Promise.all([first, second, third]);
            expect(responses.map((response) => response.status)).toEqual([operation === 'claim' ? 404 : 409, operation === 'claim' ? 404 : 409, 429]);
            expect(entered).toBe(2);
        } finally {
            release(); server.closeAllConnections();
            await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
            resetBackgroundJobProviders();
        }
    });

    it.each([
        ['claim', null, 403], ['claim', 'viewer', 403], ['claim', 'editor', 200],
        ['result', null, 403], ['result', 'viewer', 403], ['result', 'editor', 200],
    ] as const)('client-tool %s requires fresh original workspace write access (%s)', async (operation, role, status) => {
        membership.role = role;
        identity.session.workspace.id = 'revoked-workspace';
        const execution: BackgroundJobExecution = { version: 1, workspaceId: 'revoked-workspace',
            body: { _clientDeviceId: 'device', messages: [] }, referer: 'http://chat.example.test', apiKeyCiphertext: 'test-ciphertext',
            clientToolCall: { callId: 'call', name: 'client-tool', arguments: '{}', argumentFingerprint: 'fingerprint',
                definition: { type: 'function', function: { name: 'client-tool', description: 'Test client tool', parameters: { type: 'object' } } },
                ...(operation === 'result' ? { claimToken: 'token', claimExpiresAt: Date.now() + 30_000 } : {}),
            } };
        const jobId = await memoryJobProvider.createJob({ userId: 'former-member', threadId: 't', messageId: 'm', model: 'test', execution });
        const claimDigest = backgroundClientToolDigest(backgroundJobClientToolIdentity((await memoryJobProvider.getJob(jobId, 'former-member'))!)!);
        const claimToken = `or3ct1.${claimDigest}.d00d76db-9bd0-49e8-974f-e6096b9c2137`;
        if (operation === 'result') execution.clientToolCall!.claimToken = claimToken;
        vi.stubGlobal('useRuntimeConfig', () => ({ sync: { provider: 'sqlite' }, backgroundJobs: { storageProvider: 'memory', encryptionKey: 'test-background-encryption-key-with-32-characters' }, security: { proxy: {}, allowedOrigins: [] } }));
        const handler = operation === 'claim' ? (await import('../[id]/client-tool/claim.post')).default
            : (await import('../[id]/client-tool/result.post')).default;
        const server = createServer(h3.toNodeListener(h3.createApp().use(h3.createRouter().post('/api/jobs/:id/client-tool/' + operation, handler))));
        await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        try {
            const response = await fetch(`${origin}/api/jobs/${jobId}/client-tool/${operation}`, {
                method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-or3-tool-intent': operation },
                body: JSON.stringify({ callId: 'call', deviceId: 'device', claimToken, result: 'result' }),
            });
            expect(response.status).toBe(status);
            const current = await memoryJobProvider.getJob(jobId, 'former-member');
            if (status === 403) expect(current?.execution).toEqual(execution);
        } finally {
            server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        }
    });

    it.each(['viewer', null] as const)('denies workflow admission when current membership is %s', async (role) => {
        membership.role = role;
        identity.session.workspace.id = 'revoked-workspace';
        const send = h3.toWebHandler(h3.createApp().use(h3.defineEventHandler(async (event) => {
            const provider = await createTrustedPluginServerServices(event, new Set(['jobs.background', 'ai.provider', 'tools.use'])).getJobProvider();
            return provider.createJob({ userId: 'former-member', threadId: 't', messageId: 'm', model: 'workflow', kind: 'workflow' });
        })));
        expect((await send(new Request('http://chat.example.test/workflow'))).status).toBe(403);
        expect(await memoryJobProvider.getActiveJobCount!()).toBe(0);
    });

    it('round-trips payload-bound claims through the published SQLite provider and HTTP routes', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'or3-bound-tool-'));
        try {
            const path = join(directory, 'jobs.sqlite');
            await runMigrations(await initializeSqliteDb({ path, driver: 'better-sqlite3' }));
            const { execution } = await createBoundToolJob();
            const provider = new SqliteBackgroundJobProvider();
            registerBackgroundJobProvider('sqlite', provider);
            vi.stubGlobal('useRuntimeConfig', () => ({ auth: { enabled: true }, sync: { provider: 'sqlite' },
                backgroundJobs: { storageProvider: 'sqlite', encryptionKey: 'test-background-encryption-key-with-32-characters' },
                security: { proxy: {}, allowedOrigins: [] } }));
            const jobId = await provider.createJob({ userId: 'former-member', threadId: 't', messageId: 'm', model: 'test', execution });
            const claimed = await postTool(jobId, 'claim', { callId: 'call', deviceId: 'device' });
            expect(claimed.status).toBe(200);
            expect(claimed.body.claimToken).toMatch(/^or3ct1\.[a-f0-9]{64}\./);
            await destroySqliteDb();
            await initializeSqliteDb({ path, driver: 'better-sqlite3' });
            const persisted = await provider.getJob(jobId, 'former-member');
            expect((persisted?.execution as BackgroundJobExecution).clientToolCall?.claimToken).toBe(claimed.body.claimToken);
            expect((await postTool(jobId, 'validate', { callId: 'call', claimToken: claimed.body.claimToken })).status).toBe(200);
            expect((await postTool(jobId, 'result', { callId: 'call', claimToken: claimed.body.claimToken, result: 'verified-result' })).status).toBe(200);
            const settled = (await provider.getJob(jobId, 'former-member'))!.execution as BackgroundJobExecution;
            expect(settled.clientToolCall).toBeUndefined();
            expect(settled.modelDispatch).toBe('ready');
            expect(settled.body.messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'call' }));
            expect((await postTool(jobId, 'result', { callId: 'call', claimToken: claimed.body.claimToken, result: 'duplicate' })).status).toBe(409);
        } finally {
            await destroySqliteDb(); resetJobProvider(); resetBackgroundJobProviders();
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('persists canonical workflow scope in published SQLite and excludes it from chat recovery', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'or3-job-scope-'));
        try {
            const path = join(directory, 'jobs.sqlite');
            await runMigrations(await initializeSqliteDb({ path, driver: 'better-sqlite3' }));
            const provider = new SqliteBackgroundJobProvider();
            registerBackgroundJobProvider('sqlite', provider);
            vi.stubGlobal('useRuntimeConfig', () => ({ auth: { enabled: true }, sync: { provider: 'sqlite' },
                backgroundJobs: { storageProvider: 'sqlite' }, security: { proxy: {}, allowedOrigins: [] } }));
            membership.role = 'editor';
            identity.session.workspace.id = 'revoked-workspace';
            const send = h3.toWebHandler(h3.createApp().use(h3.defineEventHandler(async (event) => {
                const scoped = await createTrustedPluginServerServices(event, new Set(['jobs.background', 'ai.provider', 'tools.use'])).getJobProvider();
                return { jobId: await scoped.createJob({ userId: 'former-member', threadId: 't', messageId: 'm',
                    model: 'workflow', kind: 'workflow', historyPhase: 'ready',
                    execution: { version: 1, kind: 'workflow', workspaceId: 'attacker-workspace' } }) };
            })));
            const response = await send(new Request('http://chat.example.test/workflow'));
            expect(response.status).toBe(200);
            const { jobId } = await response.json() as { jobId: string };
            await destroySqliteDb();
            await initializeSqliteDb({ path, driver: 'better-sqlite3' });
            const persisted = await provider.getJob(jobId, 'former-member');
            expect(persisted?.execution).toEqual({ version: 1, kind: 'workflow', workspaceId: 'revoked-workspace' });
            expect(persisted?.historyPhase).toBe('committed');
            expect(await provider.claimJob(jobId, 'chat-worker', Date.now(), Date.now() + 30_000)).toBeNull();
            expect(await provider.claimNextJob('chat-worker', Date.now(), Date.now() + 30_000)).toBeNull();
            const abort = (await import('../[id]/abort.post')).default;
            const stop = h3.toWebHandler(h3.createApp().use(h3.createRouter().post('/api/jobs/:id/abort', abort)));
            expect((await stop(new Request(`http://chat.example.test/api/jobs/${jobId}/abort`, {
                method: 'POST', headers: { host: 'chat.example.test', origin: 'http://chat.example.test',
                    'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' }, body: '{}',
            }))).status).toBe(200);
            expect((await provider.getJob(jobId, 'former-member'))?.status).toBe('aborted');
            const chat = await provider.createJob({ userId: 'former-member', threadId: 't', messageId: 'chat', model: 'test',
                execution: { version: 1, workspaceId: 'revoked-workspace', body: {}, referer: 'http://chat.example.test', apiKeyCiphertext: 'test-ciphertext' } });
            expect((await provider.claimNextJob('chat-worker', Date.now(), Date.now() + 30_000))?.id).toBe(chat);
            const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
            try {
                await provider.cleanupExpired();
                expect(await provider.getJob(jobId, 'former-member')).toBeNull();
            } finally { clock.mockRestore(); }
        } finally {
            await destroySqliteDb(); resetJobProvider(); resetBackgroundJobProviders();
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('persists scoped cancellation markers without affecting other users, workspaces, or legacy admissions', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'or3-admission-scope-'));
        try {
            await runMigrations(await initializeSqliteDb({ path: join(directory, 'jobs.sqlite'), driver: 'better-sqlite3' }));
            const provider = new SqliteBackgroundJobProvider();
            const params = { userId: 'former-member', threadId: 't', messageId: 'm', model: 'test' };
            const key = getScopedAdmissionKey(params.userId, 'revoked-workspace', admissionId);
            expect(await provider.cancelAdmission(params.userId, key)).toMatchObject({ aborted: false, pending: true });
            await expect(provider.createJob({ ...params, idempotencyKey: key })).rejects.toMatchObject({ name: 'AdmissionCancelledError' });
            const otherWorkspace = await provider.createJob({ ...params,
                idempotencyKey: getScopedAdmissionKey(params.userId, 'remaining-workspace', admissionId) });
            expect(await provider.createJob({ ...params,
                idempotencyKey: getScopedAdmissionKey(params.userId, 'remaining-workspace', admissionId) })).toBe(otherWorkspace);
            const otherUser = await provider.createJob({ ...params, userId: 'different-user',
                idempotencyKey: getScopedAdmissionKey('different-user', 'revoked-workspace', admissionId) });
            expect(otherUser).not.toBe(otherWorkspace);
            const legacy = await provider.createJob({ ...params, idempotencyKey: admissionId });
            expect((await provider.getJob(legacy, params.userId))?.status).toBe('streaming');
            expect(getScopedAdmissionKey('a', 'b:c', 'd')).not.toBe(getScopedAdmissionKey('a:b', 'c', 'd'));
            expect(getScopedAdmissionKey('a', 'b', '["c"]')).not.toBe(getScopedAdmissionKey('a', 'b', 'c'));
        } finally { await destroySqliteDb(); await rm(directory, { recursive: true, force: true }); }
    });

    it('uses the published Convex claim and retention handlers to fence canonical workflow scope', async () => {
        membership.role = 'editor';
        identity.session.workspace.id = 'revoked-workspace';
        const send = h3.toWebHandler(h3.createApp().use(h3.defineEventHandler(async (event) => {
            const provider = await createTrustedPluginServerServices(event, new Set(['jobs.background', 'ai.provider', 'tools.use'])).getJobProvider();
            return { jobId: await provider.createJob({ userId: 'former-member', threadId: 't', messageId: 'm', model: 'workflow', kind: 'workflow' }) };
        })));
        const { jobId } = await (await send(new Request('http://chat.example.test/workflow'))).json() as { jobId: string };
        const admitted = (await memoryJobProvider.getJob(jobId, 'former-member'))!;
        // Load the exact shipped handler source. Only its datastore is mocked;
        // registration, validation, claim and cleanup logic are the real package.
        const packed = JSON.parse(gunzipSync(readFileSync(new URL('../../../../node_modules/or3-provider-convex/templates/convex.pack.json.gz', import.meta.url))).toString()) as { files: Record<string, string> };
        const output = ts.transpileModule(packed.files['backgroundJobs.ts']!, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
        type Handler = { _handler: (ctx: unknown, args: Record<string, unknown>) => Promise<unknown> };
        const loaded = { exports: {} as Record<string, Handler> };
        const resolveImport = (id: string, parent = 'backgroundJobs.ts'): unknown => {
            if (id === 'convex/values') return convexValues;
            if (id === 'zod') return zod;
            if (id === './_generated/server') return { internalMutation: internalMutationGeneric, internalQuery: internalQueryGeneric };
            const path = posix.normalize(posix.join(posix.dirname(parent), `${id}.ts`));
            const source = id.startsWith('.') ? packed.files[path] : undefined;
            if (!source) throw new Error(`Unexpected published handler import: ${id}`);
            const helper = { exports: {} };
            const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
            new Function('require', 'module', 'exports', compiled)((child: string) => resolveImport(child, path), helper, helper.exports);
            return helper.exports;
        };
        new Function('require', 'module', 'exports', output)(resolveImport, loaded, loaded.exports);
        const now = Date.now();
        const documents = new Map<string, Record<string, unknown>>([
            ['workflow', { _id: 'workflow', status: 'streaming', kind: admitted.kind, execution: admitted.execution,
                history_phase: admitted.historyPhase, started_at: now, last_activity_at: now }],
        ]);
        const ctx = { db: {
            get: async (id: string) => documents.get(id) ?? null,
            patch: async (id: string, patch: Record<string, unknown>) => { Object.assign(documents.get(id)!, patch); },
            delete: async (id: string) => { documents.delete(id); },
            query: () => ({ withIndex: (_name: string, filter: (q: { eq: (field: string, value: string) => void }) => void) => {
                let status = ''; filter({ eq: (_field, value) => { status = value; } });
                const rows = () => [...documents.values()].filter((doc) => doc.status === status);
                return { first: async () => rows()[0] ?? null, collect: async () => rows(),
                    take: async (limit: number) => rows().slice(0, limit),
                    async *[Symbol.asyncIterator]() { yield* rows(); } };
            } }),
        } };
        const args = { lease_owner: 'chat-worker', lease_ms: 30_000 };
        expect(await loaded.exports.claim!._handler(ctx, { ...args, job_id: 'workflow' })).toBeNull();
        expect(await loaded.exports.claimNext!._handler(ctx, args)).toBeNull();
        documents.set('chat', { _id: 'chat', status: 'streaming', execution: { version: 1, workspaceId: 'revoked-workspace', body: {}, apiKeyCiphertext: 'test' }, history_phase: 'ready', started_at: now });
        expect(await loaded.exports.claimNext!._handler(ctx, args)).toMatchObject({ id: 'chat' });
        Object.assign(documents.get('workflow')!, { status: 'complete', completed_at: now - 1000 });
        await loaded.exports.cleanup!._handler(ctx, { retention_ms: 1 });
        expect(documents.has('workflow')).toBe(false);
        expect(documents.has('chat')).toBe(true);

        // Existing provider token transport must remain opaque, including the
        // new digest prefix. Exercise the actual shipped claim/settle handlers.
        const pending = { callId: 'call', name: 'client-tool', arguments: '{}', argumentFingerprint: 'diagnostic',
            definition: { type: 'function', function: { name: 'client-tool', parameters: { type: 'object' } } } };
        const boundExecution = { version: 1, workspaceId: 'revoked-workspace', body: {}, clientToolCall: pending };
        documents.set('bound-tool', { _id: 'bound-tool', user_id: 'former-member', thread_id: 't', message_id: 'm',
            status: 'streaming', execution: boundExecution, started_at: now, last_activity_at: now });
        const digest = backgroundClientToolDigest({ jobId: 'bound-tool', userId: 'former-member', workspaceId: 'revoked-workspace',
            threadId: 't', messageId: 'm', call: { id: pending.callId, name: pending.name, arguments: pending.arguments, definition: pending.definition } });
        const token = `or3ct1.${digest}.d00d76db-9bd0-49e8-974f-e6096b9c2137`;
        const claimArgs = { job_id: 'bound-tool', user_id: 'former-member', call_id: 'call', claim_token: token, claim_expires_at: Date.now() + 30_000 };
        expect(await loaded.exports.claimClientTool!._handler(ctx, claimArgs))
            .toMatchObject({ execution: { clientToolCall: { claimToken: token } } });
        expect(await loaded.exports.claimClientTool!._handler(ctx, claimArgs)).toBeNull();
        const settleArgs = { ...claimArgs, execution: { ...boundExecution, clientToolCall: undefined }, tool_calls: [] };
        expect(await loaded.exports.settleClientTool!._handler(ctx, { ...settleArgs, claim_token: `${token}altered` })).toBe(false);
        expect(await loaded.exports.settleClientTool!._handler(ctx, settleArgs)).toBe(true);
        expect(await loaded.exports.settleClientTool!._handler(ctx, settleArgs)).toBe(false);
    });
});
