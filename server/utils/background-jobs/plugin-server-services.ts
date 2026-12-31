import { resolveOpenRouterCredential } from '../../secrets/openrouter';
import type { H3Event } from 'h3';
import { createError, readBody, setResponseHeader } from 'h3';
import { useRuntimeConfig } from '#imports';
import { HTTPClient } from '@openrouter/sdk';
import { resolveSessionContext } from '../../auth/session';
import { requireCan } from '../../auth/can';
import { isSsrAuthEnabled } from '../auth/is-ssr-auth-enabled';
import { checkSyncRateLimit, recordSyncRequest } from '../sync/rate-limiter';
import { enforceRateLimit } from '../rate-limit/enforce';
import { getJobProvider } from '../background-jobs/store';
import type { JobUpdate, CreateJobParams } from '../background-jobs/types';
import { requireJobWorkspaceAccess } from '../background-jobs/access';
import { emitJobDelta, emitJobStatus, hasJobViewers, initJobLiveState } from '../background-jobs/viewers';
import { logBackgroundEvent } from '../background-jobs/logging';
import { executeServerTool, listServerTools } from '../chat/tool-registry';
import { getNotificationEmitter } from '../notifications/registry';
import { emitBackgroundJobWebhookEvent } from '../webhooks/hook-emissions';
import { getActiveSyncGatewayAdapter } from '../../sync/gateway/registry';
import { createOpenRouterClient as buildOpenRouterClient, DEFAULT_HEADERS } from '~~/shared/openrouter';
import { normalizeOpenRouterBaseUrl } from '~~/shared/openrouter/url';
import { fetchBoundedProviderResponse } from '~~/shared/openrouter/deadlines';
import { canonicalHistoryContext } from '../chat/canonical-history-context';
import { assertServerProjectExecutionSupported } from '../chat/project-policy';
import { requireNotPaused } from '../../admin/pauses';
import { requireBackgroundAdmission } from '../../cloud/access';

interface WorkflowJobOrigin { jobId: string; userId: string; workspaceId: string; threadId: string; messageId: string }

/** Generic host operations supplied only after the package dispatcher authorizes the route. */
export function createTrustedPluginServerServices(requestEvent: H3Event, grants: ReadonlySet<string>) {
    const allow = (grant: string) => { if (!grants.has(grant)) throw createError({ statusCode: 403, statusMessage: 'Plugin grant required' }); };
    const reservedRequests = new Set<string>();
    let credential: string | undefined;
    let credentialPrepared = false;
    const authorizeWorkflowOrigin = async (origin: WorkflowJobOrigin, signal: AbortSignal) => {
        const session = await resolveSessionContext(requestEvent);
        if (!session.authenticated || session.user?.id !== origin.userId)
            throw new Error('Workflow execution authority is missing or changed.');
        const provider = await getJobProvider();
        const job = await provider.getJob(origin.jobId, origin.userId);
        if (!job || job.kind !== 'workflow' || job.status !== 'streaming'
            || job.threadId !== origin.threadId || job.messageId !== origin.messageId
            || job.execution?.workspaceId !== origin.workspaceId)
            throw new Error('The originating workflow job is no longer available.');
        const jobSignal = provider.getAbortController?.(origin.jobId)?.signal;
        const executionSignal = jobSignal ? AbortSignal.any([signal, jobSignal]) : signal;
        const fenceSignal = AbortSignal.any([AbortSignal.timeout(10_000), executionSignal]);
        await requireJobWorkspaceAccess(requestEvent, session, origin.workspaceId, 'workspace.write');
        const history = canonicalHistoryContext({ subject: origin.userId, workspaceId: origin.workspaceId,
            threadId: origin.threadId, syncProviderId: useRuntimeConfig().public.sync.provider!, signal: fenceSignal });
        const result = await history.read({ kind: 'messages', message_ids: [origin.messageId] });
        const message = result.status === 'ok' ? result.messages?.find(row => row.id === origin.messageId) : undefined;
        if (!message || message.deleted || message.thread_id !== origin.threadId
            || (message.data as { type?: string } | undefined)?.type !== 'workflow-execution')
            throw new Error('The originating workflow message is no longer available.');
        await requireJobWorkspaceAccess(requestEvent, session, origin.workspaceId, 'workspace.write');
        await assertServerProjectExecutionSupported({ subject: origin.userId, workspaceId: origin.workspaceId,
            threadId: origin.threadId, abortSignal: fenceSignal }, 'workspace.write');
        fenceSignal.throwIfAborted();
        return executionSignal;
    };
    return {
        readBody,
        setNoStore(event: H3Event) {
            if (!isSsrAuthEnabled(event)) throw createError({ statusCode: 404, statusMessage: 'Not Found' });
            setResponseHeader(event, 'Cache-Control', 'no-store');
        },
        async authorize(event: H3Event, rateKey: string) {
            allow('jobs.background');
            const session = await resolveSessionContext(event);
            if (!session.authenticated || !session.user || !session.workspace) {
                throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
            }
            requireCan(session, 'workspace.write', { kind: 'workspace', id: session.workspace.id });
            enforceRateLimit(event, checkSyncRateLimit(session.user.id, rateKey));
            recordSyncRequest(session.user.id, rateKey);
            reservedRequests.add(JSON.stringify([session.user.id, rateKey]));
            if (rateKey === 'workflow:background' && grants.has('ai.provider')) { credential = (await resolveOpenRouterCredential(event, session)).apiKey; credentialPrepared = true; }
            return { userId: session.user.id, workspaceId: session.workspace.id };
        },
        resolveApiKey(event: H3Event) {
            allow('ai.provider');
            if (event !== requestEvent || !credentialPrepared) throw createError({ statusCode: 403, statusMessage: 'Authorize the workflow before resolving credentials.' });
            return credential;
        },
        async getJobProvider() {
            allow('jobs.background');
            const session = await resolveSessionContext(requestEvent);
            const userId = session.user?.id;
            const workspaceId = session.workspace?.id;
            if (!session.authenticated || !userId || !workspaceId) {
                throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
            }
            const provider = await getJobProvider();
            const authorized = new Set<string>();
            const checkJob = async (id: string, permission: 'workspace.read' | 'workspace.write') => {
                const job = await provider.getJob(id, userId);
                if (!job || job.kind !== 'workflow' || job.execution?.workspaceId !== workspaceId) {
                    throw createError({ statusCode: 403, statusMessage: 'Invalid plugin job scope' });
                }
                await requireJobWorkspaceAccess(requestEvent, session, workspaceId, permission);
                authorized.add(id);
                return job;
            };
            return {
                name: provider.name,
                async createJob(input: CreateJobParams) {
                    if (input.userId !== userId || input.kind !== 'workflow') {
                        throw createError({ statusCode: 403, statusMessage: 'Invalid workflow job scope' });
                    }
                    await requireJobWorkspaceAccess(requestEvent, session, workspaceId, 'workspace.write');
                    await requireNotPaused(requestEvent, 'jobs');
                    await requireBackgroundAdmission(requestEvent, session);
                    await assertServerProjectExecutionSupported({ subject: userId, workspaceId, threadId: input.threadId, abortSignal: AbortSignal.timeout(10_000) }, 'workspace.write');
                    const id = await provider.createJob({
                        ...input,
                        execution: { version: 1, kind: 'workflow', workspaceId },
                        // Workflows have no pending canonical chat write. A settled
                        // phase fences chat recovery while allowing terminal retention.
                        historyPhase: 'committed',
                    }).catch((error: unknown) => {
                        if (error instanceof Error && error.name === 'BackgroundCapacityError')
                            throw createError({ statusCode: 429, statusMessage: error.message, data: { code: 'background_capacity_exceeded' } });
                        throw error;
                    });
                    authorized.add(id);
                    return id;
                },
                async getJob(id: string, requestedUserId: string) {
                    if (requestedUserId !== userId) throw createError({ statusCode: 403, statusMessage: 'Invalid plugin job identity' });
                    return checkJob(id, 'workspace.read');
                },
                async updateJob(id: string, update: JobUpdate) { await checkJob(id, 'workspace.write'); return provider.updateJob(id, update); },
                async completeJob(id: string, content: string) { await checkJob(id, 'workspace.write'); return provider.completeJob(id, content); },
                async failJob(id: string, error: string) { await checkJob(id, 'workspace.write'); return provider.failJob(id, error); },
                getAbortController(id: string) {
                    if (!authorized.has(id)) throw createError({ statusCode: 403, statusMessage: 'Invalid plugin job scope' });
                    return provider.getAbortController?.(id);
                },
            };
        },
        getSyncGateway: getActiveSyncGatewayAdapter,
        emitJobDelta,
        emitJobStatus,
        hasJobViewers,
        initJobLiveState,
        logBackgroundEvent,
        async executeServerTool(...args: Parameters<typeof executeServerTool>) {
            allow('tools.use');
            const [name, argsJson, input, admission] = args;
            const context = input && { ...input };
            if (!context?.subject || !context.workspaceId || !context.threadId || !context.messageId || !context.requestId)
                throw new Error('Workflow execution authority is missing. Update the Workflows package.');
            const origin = { jobId: context.requestId, userId: context.subject, workspaceId: context.workspaceId,
                threadId: context.threadId, messageId: context.messageId };
            context.abortSignal = await authorizeWorkflowOrigin(origin, context.abortSignal);
            const result = await executeServerTool(name, argsJson, context, admission);
            await authorizeWorkflowOrigin(origin, context.abortSignal);
            return result;
        },
        listServerTools: () => { allow('tools.use'); return listServerTools(); },
        getNotificationEmitter,
        emitWebhook: emitBackgroundJobWebhookEvent,
        createOpenRouterClient(input: { apiKey: string; origin?: WorkflowJobOrigin }) {
            allow('ai.provider');
            const cloud = isSsrAuthEnabled(requestEvent);
            if (cloud && !credentialPrepared) throw createError({ statusCode: 403, statusMessage: 'Authorize the workflow before creating its provider.' });
            const apiKey = cloud ? credential : input.apiKey;
            if (!apiKey) throw createError({ statusCode: 401, statusMessage: 'OpenRouter credentials unavailable.' });
            const serverURL = normalizeOpenRouterBaseUrl(useRuntimeConfig().openrouterBaseUrl);
            const origin = input.origin && { ...input.origin };
            const httpClient = new HTTPClient({ fetcher: async (request, init) => {
                if (!origin) {
                    throw new Error('Workflow origin is required. Update the Workflows package before background execution.');
                }
                const requestSignal = AbortSignal.any([
                    ...(request instanceof Request ? [request.signal] : []),
                    ...(init?.signal ? [init.signal] : []),
                ]);
                const signal = await authorizeWorkflowOrigin(origin, requestSignal);
                const target = new URL(request instanceof Request ? request.url : String(request));
                const base = new URL(serverURL);
                if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname.replace(/\/$/, '') + '/')) throw new Error('Provider destination refused.');
                return fetchBoundedProviderResponse(request, { ...init, signal, redirect: 'error' });
            } });
            return {
                client: buildOpenRouterClient({ apiKey, serverURL, httpClient }),
                headers: DEFAULT_HEADERS,
                apiKey,
                serverURL,
                metadata: 'disabled' as const,
            };
        },
        recordRequest(userId: string, rateKey: string) {
            // Existing workflow packages call this after asynchronous work.
            // authorize already reserved this request's slot before that work.
            if (!reservedRequests.has(JSON.stringify([userId, rateKey]))) {
                recordSyncRequest(userId, rateKey);
            }
        },
    };
}
