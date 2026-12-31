import { workspaceFetch, isRemoteAccess } from '~/utils/remote-access';
import { usageMessages } from './attachment-identity';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
/** OpenRouter foreground streaming, with compatibility exports for host jobs. */
import { useRuntimeConfig } from '#imports';
import { prepareJsonBody } from '~/utils/compress-json';
import { prepareCloudAttachmentReferences } from './cloud-attachments';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import { captureUsagePrefix, attachRequestUsage } from '~~/shared/chat/request-usage';
import { captureContextEnvelope, ChatContextAdmissionError } from '~~/shared/chat/context-budget';
import { countTokensApprox } from './tokens';
import { normalizeError, presentError, parseRetryAfter } from '~~/shared/errors';
import type { ORStreamEvent } from '~~/shared/openrouter/parseOpenRouterSSE';
import { getOpenRouterChatCompletionsUrl } from '~~/shared/openrouter/url';
import { createOpenRouterStreamAdapter } from '~~/shared/openrouter/adapter';
import { decodeOpenAiResponseStream } from '~~/shared/openai/responses';
import { withIdleWatchdog } from '~~/shared/openrouter/deadlines';
import { isOpenAiModel } from '~~/shared/openai/models';
import { openAiKeyHeaders } from '~/core/auth/useOpenAiKey';
import { encodeProviderRequest } from '~~/shared/ai/provider-body';
import { createAiRuntime } from '~~/shared/ai/runtime';
import { normalizeOpenAiUsage } from '~~/shared/ai/events';
import { OpenRouterStreamError, normalizeProviderResponseError } from '~~/shared/openrouter/errors';
import { sensitiveValueMetadata } from '~~/shared/logging/sensitive-metadata';
import { abortableDelay, fetchWithResponseDeadline, OpenRouterTimeoutError,
    readResponseTextWithIdleDeadline } from '~~/shared/openrouter/deadlines';
import { sendWithAffordableReply } from '~~/shared/openrouter/credit-retry';
import { isConnectorToolName } from '~/utils/connectors/connector-result';
import { isServerRouteAvailable, isMissingServerRoute, setServerRouteAvailable, assertDispatchOwner } from './server-route';
import { prepareOpenRouterDispatch, type OpenRouterStreamParams, type OpenRouterRequestBody } from './openrouter-request';

export { buildOpenRouterRequestBody, prepareOpenRouterRequest } from './openrouter-request';
export type { OpenRouterStreamParams } from './openrouter-request';
export type { OpenRouterReasoningConfig } from '~~/shared/openrouter/reasoning';
export * from './background-job-transport';

export async function* openRouterStream(params: OpenRouterStreamParams): AsyncGenerator<ORStreamEvent, void, unknown> {
    const { apiKey, model, signal } = params;
    const hasApiKey = Boolean(apiKey);
    const runtimeConfig = useRuntimeConfig() as {
        public: {
            ssrAuthEnabled?: boolean;
            gzipRequests?: boolean;
            storage?: { enabled?: boolean; provider?: string };
            backgroundStreaming?: { enabled?: boolean };
            openRouter?: { baseUrl?: string };
        };
    };
    const openRouterChatUrl = getOpenRouterChatCompletionsUrl(
        runtimeConfig.public.openRouter?.baseUrl
    );
    const allowClientFallback = !isRemoteAccess() && hasApiKey === true && runtimeConfig.public.ssrAuthEnabled !== true;
    const isSsrAuthEnabled = isRemoteAccess() || runtimeConfig.public.ssrAuthEnabled === true;
    const forceServerRoute = Boolean(
        isSsrAuthEnabled
    );

    // Remote workspaces expose foreground chat only. Keep the admission count and wire request identical.
    const { hostBody: body, providerBody } = await prepareOpenRouterDispatch(
        isRemoteAccess() ? { ...params, tools: undefined, toolChoice: undefined } : params
    );
    if (params.contextPolicy) body._context = captureContextEnvelope({ ...params.contextPolicy,
        requestedCompletionTokens: params.contextPolicy.requestedCompletionTokens ?? params.maxCompletionTokens });

    if (params.threadId) {
        body._threadId = params.threadId;
    }
    if (params.messageId) {
        body._messageId = params.messageId;
    }

    // prepareOpenRouterDispatch already detached the wire input from callers.
    const requestSnapshot = body;
    const usageRequestId = createRuntimeUuid();
    let recordRequestState: ((state: 'dispatched' | 'accepted' | 'failed') => Promise<void>) | undefined;
    await assertDispatchOwner(params);
    if (params.projectContext && params.threadId && !params.messageId) {
        const { captureProjectOperation, finalizeProjectReceipt } = await import('~/utils/projects/context');
        const { resolveChatProject } = await import('~/db/project-workspace');
        const scope = captureProjectOperation(signal, params.threadId);
        if (scope.workspaceId !== params.projectContext.workspaceId || await resolveChatProject(scope.db, params.threadId) !== params.projectContext.projectId) throw new Error('Project changed while preparing the handoff.');
        scope.assertCurrent();
        params.onProjectContext?.(finalizeProjectReceipt(params.projectContext, requestSnapshot.messages), []);
    }
    if (params.projectContext && params.threadId && params.messageId) {
        const { captureProjectOperation, finalizeProjectReceipt } = await import('~/utils/projects/context');
        const { resolveChatProject } = await import('~/db/project-workspace');
        const { patchMessageInDb } = await import('~/db/messages');
        const scope = captureProjectOperation(signal, params.threadId);
        if (scope.workspaceId !== params.projectContext.workspaceId || await resolveChatProject(scope.db, params.threadId) !== params.projectContext.projectId)
            throw new Error('This chat changed workspace or project. Start a new turn.');
        let receipt = finalizeProjectReceipt(params.projectContext, requestSnapshot.messages);
        const previous = await scope.db.messages.get(params.messageId);
        const prior = (previous?.data as Record<string, unknown> | undefined)?.project_context_iterations;
        const iterations: unknown[] = Array.isArray(prior) ? prior : [];
        const previousCount = (previous?.data as Record<string, unknown> | undefined)?.project_context_iteration_count;
        const { ProjectContextIterationSchema } = await import('~~/shared/projects/workspace');
        const previousSources = new Map<string, { revision: string; state: string }>();
        const previousChats = new Map<string, string>();
        for (const iteration of iterations) {
            const parsed = ProjectContextIterationSchema.safeParse(iteration);
            if (!parsed.success) continue;
            for (const source of parsed.data.source_changes) previousSources.set(source.id, source);
            for (const chat of parsed.data.chat_changes) previousChats.set(chat.id, chat.state);
        }
        const iteration = { project_id: receipt.project_id, request_id: usageRequestId, request_state: 'prepared' as const,
            instructions: receipt.instructions_included ?? Boolean(receipt.instructions), brief: receipt.brief_included ?? Boolean(receipt.brief), memory_count: receipt.memories.length,
            source_changes: receipt.sources.filter(source => {
                const previous = previousSources.get(source.id);
                return previous ? previous.revision !== source.revision || previous.state !== source.state : source.state !== 'available';
            }).map(source => ({ id: source.id, revision: source.revision, state: source.state })),
            chat_changes: (receipt.chats ?? []).filter(chat => previousChats.get(chat.message_id) !== chat.state).map(chat => ({ id: chat.message_id, state: chat.state })) };
        const history = [...iterations.slice(-31), iteration];
        receipt = finalizeProjectReceipt(params.projectContext, requestSnapshot.messages,
            new TextEncoder().encode(JSON.stringify(history)).byteLength);
        const metadata = { project_context: receipt, project_context_iterations: history,
            project_context_iteration_count: (typeof previousCount === 'number' ? previousCount : iterations.length) + 1 };
        await patchMessageInDb(scope.db, params.messageId, { data: metadata }, undefined, message => {
            scope.assertCurrent('write'); return Boolean(message && !message.deleted && message.thread_id === params.threadId);
        });
        scope.assertCurrent();
        params.onProjectContext?.(receipt, metadata.project_context_iterations);
        recordRequestState = async request_state => {
            scope.assertCurrent('write');
            if (await resolveChatProject(scope.db, params.threadId!) !== receipt.project_id)
                throw new Error('Project changed before recording dispatch.');
            const message = await scope.db.messages.get(params.messageId!);
            const current = (message?.data as Record<string, unknown> | undefined)?.project_context_iterations;
            if (!Array.isArray(current) || current.at(-1)?.request_id !== usageRequestId)
                throw new Error('The project request was replaced.');
            const savedIterations: unknown[] = current;
            const next = [...savedIterations.slice(0, -1), { ...(savedIterations.at(-1) as Record<string, unknown>), request_state }];
            await patchMessageInDb(scope.db, params.messageId!, { data: { project_context_iterations: next } }, undefined, row => {
                scope.assertCurrent('write');
                return Boolean(row && !row.deleted && row.thread_id === params.threadId
                    && JSON.stringify((row.data as Record<string, unknown>).project_context_iterations) === JSON.stringify(current));
            });
            scope.assertCurrent();
            params.onProjectContext?.(receipt, next);
        };
    }
    const providerSnapshot = providerBody;
    const streamAdapter = isOpenAiModel(providerSnapshot.model) ? {
        id: 'openai', prepare: (request: typeof providerSnapshot) => request,
        async *decodeStream(response: Response) {
            if (!response.body) throw new Error('OpenAI response has no stream');
            yield* decodeOpenAiResponseStream(withIdleWatchdog(response.body, { signal, timeoutMs: params.idleTimeoutMs }));
        },
    } : createOpenRouterStreamAdapter<typeof providerSnapshot>({
        signal, idleTimeoutMs: params.idleTimeoutMs, streamedFieldMode: params.streamedFieldMode,
    });
    const runtime = createAiRuntime(streamAdapter, openPreparedProvider);
    const { messages: _messages, ...providerConfiguration } = providerSnapshot;
    const measurePrefix = (configuration: Omit<typeof providerSnapshot, 'messages'>) => captureUsagePrefix({
        model: providerSnapshot.model, messages: usageMessages(providerSnapshot.messages, signal), tools: configuration.tools,
        modalities: providerSnapshot.modalities, configuration, countText: countTokensApprox }).catch(() => undefined);
    // Usage arrives at the end of the stream; the prefix must describe the transmitted tools.
    let usagePrefix = measurePrefix(providerConfiguration);
    const recordFailure = async () => {
        try { await recordRequestState?.('failed'); }
        catch (error) { console.warn('[projects] Could not record failed dispatch', error); }
    };
    // Admission (ownership, workspace/project scope) refuses before any network
    // I/O. The refusal is final for this payload, so it must not be retried or
    // reported as a connection problem.
    const admitDispatch = async (assertOwnerFirst = false) => {
        try {
            if (assertOwnerFirst) await assertDispatchOwner(params);
            await recordRequestState?.('dispatched');
            await assertDispatchOwner(params);
        } catch (error) {
            if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
            throw new OpenRouterStreamError(
                error instanceof Error ? error.message : String(error),
                { status: 0, retryable: false, kind: 'admission' }
            );
        }
    };
    const transportRequest = async (url: string, init: RequestInit) => {
        try {
            const response = await fetchWithResponseDeadline(url, init, { request: workspaceFetch, signal, timeoutMs: params.responseTimeoutMs });
            try { await recordRequestState?.(response.ok && response.body ? 'accepted' : 'failed'); }
            catch (error) {
                // A refused turn must not leave the provider stream generating unseen tokens.
                await response.body?.cancel().catch(() => undefined);
                throw error;
            }
            return response;
        } catch (error) { await recordFailure(); throw error; }
    };
    let providerAccepted = false;
    // A successful upstream response is the provider's receipt; reasoning
    // models may send no event until their answer starts.
    const acceptProvider = () => {
        if (!providerAccepted && !signal?.aborted) { providerAccepted = true; params.onProviderAccepted?.(); }
    };
    const measuredEvent = async (event: ORStreamEvent): Promise<ORStreamEvent> => {
        acceptProvider();
        if (event.type !== 'usage') return event;
        const usage = normalizeOpenAiUsage(event.usage, providerSnapshot.model);
        return { ...event, usage, requestUsage: attachRequestUsage(await usagePrefix, usage,
            { requestId: usageRequestId, iteration: 1, measuredAt: Date.now() }) };
    };

    let streamCredentialSource: 'server' | 'personal' | undefined;
    // Set by the openers below; widened so narrowing cannot treat the catch block's check as always false.
    let streamOpened = false as boolean;

    async function currentProviderBody(body: OpenRouterRequestBody, direct = false): Promise<OpenRouterRequestBody> {
        // The host envelope contains functions only. Online adds provider-native
        // search to the projection, outside the connector registry.
        if (!params.filterProviderTools || !requestSnapshot.tools?.length) return body;
        const filtered = await params.filterProviderTools(requestSnapshot.tools);
        if (filtered.length === requestSnapshot.tools.length) return body;
        const tools = filtered.length ? filtered : undefined;
        const sentTools = encodeProviderRequest({ model: requestSnapshot.model, tools }).tools;
        // Not awaited: nothing may yield between the grant filter and dispatch.
        usagePrefix = measurePrefix({ ...providerConfiguration, tools: sentTools,
            tool_choice: tools ? providerConfiguration.tool_choice : undefined });
        return { ...body, tools: direct ? sentTools : tools, tool_choice: tools ? body.tool_choice : undefined };
    }

    async function openPreparedProvider(preparedBody: typeof providerSnapshot): Promise<Response> {
        // Req 3, 5, 6: Try server route first (/api/openrouter/stream) if available.
        // Only an unmarked 404/405 proves the route is absent. A transport failure
        // can use the optional fallback while online, but cannot poison discovery.
        if (forceServerRoute || isServerRouteAvailable()) {
            let serverResp: Response | undefined;
            let networkError: Error | undefined;

            const serverBody = isSsrAuthEnabled
                ? await prepareCloudAttachmentReferences(requestSnapshot, signal, runtimeConfig.public.storage) : requestSnapshot;
            const headers: Record<string, string> = {
                'Content-Type': 'application/json',
                'x-or3-cloud-intent': CLOUD_MUTATION_INTENT,
            };
            if (hasApiKey && !isSsrAuthEnabled) {
                headers['x-or3-openrouter-key'] = apiKey as string;
            }
            Object.assign(headers, await openAiKeyHeaders(preparedBody.model));
            await admitDispatch(true);
            try {
                // Connector grants must be checked immediately before sending.
                // Streaming gzip would yield after that check.
                const connectorRequest = serverBody.tools?.some(tool => isConnectorToolName(tool.function.name));
                const payload = connectorRequest
                    ? { body: JSON.stringify(await currentProviderBody(serverBody)), compressed: false }
                    : await prepareJsonBody(await currentProviderBody(serverBody), !isRemoteAccess() && runtimeConfig.public.gzipRequests === true, signal);
                if (payload.compressed) headers['Content-Encoding'] = 'gzip';
                serverResp = await transportRequest('/api/openrouter/stream', {
                    method: 'POST',
                    headers,
                    body: payload.body,
                });
            } catch (e) {
                if (
                    signal?.aborted ||
                    (e instanceof Error && e.name === 'AbortError')
                ) {
                    throw e;
                }
                if (e instanceof OpenRouterTimeoutError) throw e;
                networkError = e instanceof Error ? e : new Error(String(e));
            }

            if (serverResp) {
                if (serverResp.ok && serverResp.body) {
                    streamOpened = true;
                    acceptProvider();
                    streamCredentialSource = serverResp.headers.get('x-or3-credential-source') === 'server' ? 'server' : hasApiKey ? 'personal' : undefined;
                    return serverResp; // Success; don't fall back
                }

                if (isMissingServerRoute(serverResp)) {
                    if (forceServerRoute) {
                        throw new OpenRouterStreamError(
                            'OpenRouter server route unavailable in SSR mode (/api/openrouter/stream)',
                            { status: serverResp.status, retryable: false }
                        );
                    }
                    setServerRouteAvailable(false);
                } else {
                    const errorText = await readResponseTextWithIdleDeadline(serverResp, {
                        signal,
                        timeoutMs: params.idleTimeoutMs,
                    }).catch(() => '');
                    let payload: unknown;
                    try { payload = JSON.parse(errorText); } catch { payload = {}; }
                    const metadata = normalizeError({ data: payload, status: serverResp.status,
                        retryAfterMs: parseRetryAfter(serverResp.headers.get('retry-after')) });
                    throw new OpenRouterStreamError(presentError(metadata).message, {
                        ...metadata, status: serverResp.status,
                    });
                }
            } else if (networkError) {
                if (isRemoteAccess()) {
                    throw new OpenRouterStreamError('The Mac disconnected. Check the chat before sending again. OR3 didn’t retry.', {
                        status: 0, retryable: false,
                    });
                }
                if (forceServerRoute || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
                    throw new OpenRouterStreamError(networkError.message, {
                        status: 0,
                        retryable: true,
                    });
                }
            }
        }

        // The OpenAI key stays with the OR3 server; there is no browser-direct OpenAI path.
        if (isOpenAiModel(preparedBody.model)) {
            throw new OpenRouterStreamError('OpenAI models need the OR3 server. Reload and try again.', {
                status: 503,
                retryable: true,
            });
        }
        if (!hasApiKey) {
            throw new OpenRouterStreamError('Missing OpenRouter API key', {
                status: 400,
                retryable: false,
            });
        }

        // Fallback: direct OpenRouter (legacy path)
        const fallbackBody = preparedBody;

        let resp: Response;
        let refusedText: string | undefined;
        try {
            ({ response: resp, errorText: refusedText } = await sendWithAffordableReply(async requestBody => {
                await admitDispatch();
                const currentBody = await currentProviderBody(requestBody, true);
                return transportRequest(openRouterChatUrl, {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                        'Content-Type': 'application/json',
                        'HTTP-Referer':
                            (typeof location !== 'undefined' && location.origin) ||
                            'https://or3.chat',
                        'X-Title': 'or3.chat',
                        Accept: 'text/event-stream',
                    },
                    body: JSON.stringify(currentBody),
                });
            }, fallbackBody, {
                defaultAllowance: !!params.contextPolicy
                    && (params.contextPolicy.requestedCompletionTokens ?? params.maxCompletionTokens) == null,
                signal,
            }));
        } catch (error) {
            if (error instanceof Error && error.name === 'AbortError') throw error;
            if (error instanceof OpenRouterStreamError) throw error;
            throw new OpenRouterStreamError(
                error instanceof Error ? error.message : 'OpenRouter network request failed',
                { status: 0, retryable: true, kind: 'transport' }
            );
        }

        if (!resp.ok || !resp.body) {
            // Read response text for diagnostics
            let respText = refusedText ?? '<no-body>';
            if (refusedText === undefined) try {
                respText = await readResponseTextWithIdleDeadline(resp, {
                    signal,
                    timeoutMs: params.idleTimeoutMs,
                });
            } catch (readErr) {
                respText = `<error-reading-body:${
                    readErr instanceof Error ? readErr.message : 'err'
                }>`;
            }

            console.warn('[openrouterStream] OpenRouter request failed', {
                status: resp.status,
                statusText: resp.statusText,
                responseMetadata: sensitiveValueMetadata(respText),
                requestMetadata: sensitiveValueMetadata(JSON.stringify(fallbackBody)),
            });

            const metadata = normalizeProviderResponseError(respText, resp.status, { credentialSource: 'personal' });
            throw new OpenRouterStreamError(
                presentError(metadata).message,
                { ...metadata, status: resp.status, retryAfterMs: parseRetryAfter(resp.headers.get('retry-after')) }
            );
        }

        streamOpened = true;
        acceptProvider();
        streamCredentialSource = 'personal';
        return resp;
    }

    try {
        for await (const event of runtime.streamPrepared(providerSnapshot)) yield await measuredEvent(event);
    } catch (error) {
        if (streamOpened) {
            await recordFailure();
            if (error instanceof OpenRouterStreamError) error.credentialSource = streamCredentialSource;
        }
        throw error;
    }
}

/**
 * `openRouterStreamWithRetry`
 *
 * Purpose:
 * Wraps `openRouterStream` with automatic retry for transient connection
 * failures. Retries only before the first streamed event is yielded; once
 * bytes start flowing, mid-stream errors propagate so the caller can preserve
 * partial state.
 *
 * Behavior:
 * - Retries 429 (with Retry-After), 5xx, and network errors up to `maxRetries`
 * - Caps per-retry wait at `maxRetryAfterMs` (default 5s)
 * - Non-retryable errors (4xx except 429, AbortError) propagate immediately
 */
export async function* openRouterStreamWithRetry(
    params: Parameters<typeof openRouterStream>[0] & {
        maxRetries?: number;
        maxRetryAfterMs?: number;
    }
): AsyncGenerator<ORStreamEvent, void, unknown> {
    const {
        maxRetries = 2,
        maxRetryAfterMs = 5000,
        ...streamParams
    } = params;
    const baseDelayMs = 500;
    let lastError: OpenRouterStreamError | undefined;
    /**
     * Once any event has been handed to the consumer, automatic replay is
     * forbidden: a retry would duplicate output. Mid-stream recovery is owned
     * by the explicit checkpoint/attempt mechanism instead.
     */
    let yieldedAnyEvent = false;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            // for-await also closes the provider iterator on early consumer exit.
            for await (const event of openRouterStream(streamParams)) {
                yieldedAnyEvent = true;
                yield event;
            }
            return;
        } catch (e) {
            if (e instanceof Error && e.name === 'AbortError') throw e;
            // Local admission is a final decision for this exact full payload;
            // preserve its structured reason and never treat it as transport.
            if (e instanceof ChatContextAdmissionError) throw e;
            const error =
                e instanceof OpenRouterStreamError
                    ? e
                    : new OpenRouterStreamError(
                          e instanceof Error ? e.message : String(e),
                          {
                              status: 0,
                              retryable: false,
                          }
                      );
            lastError = error;
            if (
                // The Mac may have dispatched the request even if the first event was lost.
                isRemoteAccess() ||
                yieldedAnyEvent ||
                !error.retryable ||
                (error.retryAfterMs ?? 0) > maxRetryAfterMs ||
                attempt >= maxRetries
            ) {
                throw error;
            }
            const delayMs = Math.min(
                error.retryAfterMs ?? baseDelayMs * 2 ** attempt,
                maxRetryAfterMs
            );
            await abortableDelay(delayMs, streamParams.signal);
        }
    }

    throw (
        lastError ??
        new OpenRouterStreamError('OpenRouter stream failed', {
            status: 0,
            retryable: true,
        })
    );
}

// ============================================================
// BACKGROUND STREAMING (SSR mode only)
// ============================================================
