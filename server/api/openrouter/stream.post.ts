import { effectiveToolRoundLimit, ToolRoundLimitSchema } from '~~/shared/chat/chat-limits';
import { toolRoutingAdmission } from '~~/shared/chat/tool-routing';
import { readWorkspaceModels, requireWorkspaceModel } from '../../utils/chat/workspace-models';
import { openChatUpstream, resolveChatCredential } from '../../utils/ai/chat-router';
import { readChatLimits } from '../../utils/chat/chat-limits';
import { publicErrorEnvelope, parseRetryAfter } from '~~/shared/errors';
/**
 * Authorized OpenRouter/OpenAI chat proxy. Apply per-minute and rolling
 * daily provider limits. Body _background requests durable admission and
 * a JSON acknowledgement. Foreground requests stream SSE until disconnect.
 * Only the selected provider credential is forwarded upstream.
 */
import { getRequestIP, setResponseHeader, type H3Event } from 'h3';
import {
    ANONYMOUS_UPLOAD_DEADLINE,
    anonymousModelBodies,
    MODEL_REQUEST_BODY_LIMIT_BYTES,
    readLimitedJsonBody,
} from '../../utils/security/limited-json-body';
import { requireAccount } from '../../secrets/openrouter';
import { OPENAI_KEY_HEADER } from '../../secrets/openai';
import { resolveSessionContext } from '../../auth/session';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { requireCan } from '../../auth/can';
import { canUseDeviceConnectors, requireCloudAccess, requireBackgroundAdmission } from '../../cloud/access';
import { requireNotPaused } from '../../admin/pauses';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import {
    admitLlmUpload,
    checkAndRecordLlmRequest,
} from '../../utils/llm/rate-limiter';
import { getRateLimitProvider } from '../../utils/rate-limit/store';
import {
    getClientIp,
    getProxyRequestProtocol,
    normalizeProxyTrustConfig,
} from '../../utils/net/request-identity';
import { normalizeHost } from '../../utils/normalize-host';
import { hasRouterConfiguration } from '~~/shared/ai/runtime';
import { isOpenAiModel } from '~~/shared/openai/models';
import {
    isBackgroundModeRequest,
    validateBackgroundParams,
    startBackgroundStream,
    isBackgroundStreamingAvailable,
} from '../../utils/background-jobs/stream-handler';
import { isAdmissionCancelledError } from '../../utils/background-jobs/types';
import {
    monitorForegroundStreamForClient,
} from '../../utils/webhooks/foreground-stream-monitor';
import { hasDeviceConnectorTools, hasReservedConnectorTools, validateServerToolRequest } from '../../utils/chat/tool-registry';
import { verifyCloudConnectorTools } from '../../connectors/service';
import { resolveServerContextPolicy, admitServerProviderBody, admitBackgroundProviderBody, contextAdmissionResponse, OpenRouterCatalogUnavailableError } from '../../utils/chat/context-admission';
import { ChatContextAdmissionError, captureContextEnvelope } from '~~/shared/chat/context-budget';
import { normalizeProviderResponseError } from '~~/shared/openrouter/errors';
import { sendWithAffordableReply } from '~~/shared/openrouter/credit-retry';
import { resolveCloudAttachments } from '../../utils/chat/cloud-attachments';
import {
    OpenRouterTimeoutError,
    readResponseTextWithIdleDeadline,
    withIdleWatchdog,
} from '~~/shared/openrouter/deadlines';

function getOptionalBodyString(
    body: Record<string, unknown>,
    key: string
): string | null {
    const value = body[key];
    return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/** A key the request carries itself. Without accounts it bills the caller, not the server. */
function hasCallerKey(event: H3Event): boolean {
    return Boolean(getHeader(event, 'x-or3-openrouter-key')?.trim()
        || getHeader(event, OPENAI_KEY_HEADER)?.trim()
        || getHeader(event, 'authorization')?.match(/^Bearer (.+)$/));
}

async function streamChat(event: H3Event, bodyClaim: ReturnType<typeof anonymousModelBodies.claim> | null) {
    // Every response from this route carries the marker. Clients treat a
    // 404/405 without it as "route unavailable" (static build or older
    // server); a relayed provider 404 is an ordinary provider error.
    setHeader(event, 'X-OR3-Stream-Route', '1');

    // Everything that needs only headers and cookies runs before the body is
    // read, so a refused caller's upload is never buffered.
    const cloud = isSsrAuthEnabled(event);
    // Without accounts, only a caller's own key excuses the origin check: the
    // server's key requires it. Background mode is only known from the body.
    if (cloud || !hasCallerKey(event)) requireCloudMutation(event);
    const config = useRuntimeConfig(event);
    let cachedSession: Awaited<ReturnType<typeof resolveSessionContext>> | null = null;
    const getSession = async () => {
        if (!cloud) return null;
        return cachedSession ??= await resolveSessionContext(event);
    };
    // With accounts on, every model needs a signed-in writer's credential.
    if (cloud) requireAccount(await getSession());

    // The message limits and the upload admission below share one caller key.
    const limits = config.limits;
    const minuteConfig =
        limits.enabled !== false && limits.requestsPerMinute > 0
            ? {
                  windowMs: 60_000,
                  maxRequests: limits.requestsPerMinute,
              }
            : null;
    const dailyConfig =
        limits.enabled !== false && limits.maxMessagesPerDay > 0
            ? {
                  windowMs: 24 * 60 * 60 * 1000, // 24 hours
                  maxRequests: limits.maxMessagesPerDay,
              }
            : null;

    // Resolve user key for rate limiting (user ID or IP)
    let rateKey: string = 'anonymous';
    if (minuteConfig || dailyConfig) {
        const session = await getSession();
        if (session?.authenticated && session.user?.id) {
            rateKey = `user:${session.user.id}`;
        }
        if (rateKey === 'anonymous') {
            const proxyConfig = normalizeProxyTrustConfig(config.security.proxy);
            const ip =
                getClientIp(event, proxyConfig) ||
                getRequestIP(event) ||
                'unknown';
            rateKey = `ip:${ip}`;
        }
    }

    function minuteLimited(result: { remaining: number; retryAfterMs?: number }) {
        const retryAfterSec = Math.ceil((result.retryAfterMs ?? 1000) / 1000);
        setResponseHeader(event, 'Retry-After', retryAfterSec);
        setResponseHeader(event, 'X-RateLimit-Limit', String(minuteConfig!.maxRequests));
        setResponseHeader(event, 'X-RateLimit-Remaining', String(result.remaining));
        setResponseStatus(event, 429);
        return `Rate limit exceeded. Retry after ${retryAfterSec}s`;
    }
    // A rate-limited caller is turned away before their body is buffered. The
    // message limit itself is still charged only for a request that validates.
    if (minuteConfig) {
        const upload = admitLlmUpload(rateKey, minuteConfig);
        if (!upload.allowed) return minuteLimited(upload);
    }

    // Read the request body through the bounded reader: a chat request can
    // legitimately be large, but it must never be buffered without a ceiling,
    // and nothing below runs for a body that is not a JSON object.
    let body: Record<string, unknown>;
    try {
        const parsed: unknown = await readLimitedJsonBody(
            event,
            MODEL_REQUEST_BODY_LIMIT_BYTES,
            { allowGzip: true, ...(bodyClaim && { onBytes: bodyClaim.add, deadline: ANONYMOUS_UPLOAD_DEADLINE }) }
        );
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new TypeError('The request body must be a JSON object.');
        }
        body = parsed as Record<string, unknown>;
    } catch (error) {
        // A refused body (slow, oversized, wrong encoding, no room) is not a malformed one.
        const status = (error as { statusCode?: unknown } | null)?.statusCode;
        if (status === 408 || status === 413 || status === 415 || status === 503) throw error;
        setResponseStatus(event, 400);
        return 'Invalid request body';
    }
    // This route is bound to its host-configured OpenRouter endpoint. It must
    // never accept client-supplied router identity, endpoint or credentials.
    if (hasRouterConfiguration(body)) {
        setResponseStatus(event, 400);
        return { error: 'Router configuration is not accepted in chat requests.', code: 'unsupported_router_configuration' };
    }
    // The workspace model policy is checked against `model`. OpenRouter's
    // fallback list would route to models that policy never checked.
    if (Object.hasOwn(body, 'models') || Object.hasOwn(body, 'route')) {
        setResponseStatus(event, 400);
        return { error: 'Fallback model lists are not accepted in chat requests.', code: 'unsupported_model_routing' };
    }
    const backgroundRequested = isBackgroundModeRequest(body);
    const mediaDefaults = body._mediaDefaults;
    delete body._mediaDefaults;
    const toolRoundLimit = ToolRoundLimitSchema.safeParse(body._maxToolRounds ?? null);
    if (!toolRoundLimit.success || (!backgroundRequested && body._maxToolRounds !== undefined)) {
        setResponseStatus(event, 400);
        return { error: 'Invalid tool round limit.' };
    }
    // Store the effective policy on the job, outside of the provider request.
    delete body._maxToolRounds;
    if (body._toolRouting !== undefined && (!backgroundRequested || !toolRoutingAdmission.safeParse(body._toolRouting).success)) {
        setResponseStatus(event, 400);
        return { error: 'Invalid background tool selection.' };
    }
    if (!backgroundRequested && body._durableDelegation !== undefined) {
        setResponseStatus(event, 400);
        return { error: 'Durable delegation requires background execution.', code: 'background_delegation_unsupported' };
    }
    if ('tools' in body) {
        const toolValidation = validateServerToolRequest(
            body.tools,
            body._toolRuntime,
            backgroundRequested,
            backgroundRequested
        );
        if (!toolValidation.valid) {
            setResponseStatus(event, 400);
            return { error: toolValidation.error };
        }
    }

    // Req 1, 4: Select API key. Prefer caller-owned credentials when allowed.
    if (backgroundRequested && !cloud) requireCloudMutation(event);
    const modelSession = await getSession();
    if (hasDeviceConnectorTools(body.tools) && (backgroundRequested || !await canUseDeviceConnectors(event, modelSession))) {
        setResponseStatus(event, 403);
        return { error: 'Device connectors are not available for this chat.' };
    }
    if (isSsrAuthEnabled(event) && Array.isArray(body.tools) && hasReservedConnectorTools(body.tools))
        body.tools = await verifyCloudConnectorTools(event, modelSession, body._threadId, body.tools);
    if (backgroundRequested) await requireNotPaused(event, 'jobs');
    if (backgroundRequested && modelSession) await requireCloudAccess(event, modelSession, 'background');
    if (backgroundRequested && modelSession) await requireBackgroundAdmission(event, modelSession);
    if (modelSession?.authenticated && modelSession.workspace?.id) {
        if (typeof body.model !== 'string' || !body.model.trim()) {
            setResponseStatus(event, 400);
            return { error: 'Choose a chat model.' };
        }
        await requireWorkspaceModel(event, modelSession.workspace.id, body.model);
    }
    const selected = await resolveChatCredential(event, body.model, await getSession());
    // Credential guidance names the router that owns the selected model.
    const router = isOpenAiModel(body.model) ? 'openai' as const : undefined;
    const apiKey = selected.apiKey;
    if (!apiKey) {
        setResponseStatus(event, 400);
        return publicErrorEnvelope({ code: 'ERR_AUTH', status: 400, source: 'provider', credentialSource: selected.source, router, retryable: false });
    }

    if (backgroundRequested && !isBackgroundStreamingAvailable()) {
        // A request that asked for durable background execution must never
        // silently fall through to a client-bound foreground SSE response: the
        // client would retry admission and the foreground requests would bypass
        // background admission deduplication. Return a structured, non-retryable
        // capability error instead.

        setResponseStatus(event, 503);
        return {
            error: 'Background streaming is not enabled on this server',
            code: 'background_streaming_disabled',
        };
    }

    let background;
    if (backgroundRequested) {
        const userId = modelSession?.user?.id;
        const workspaceId = modelSession?.workspace?.id;
        if (!modelSession?.authenticated || !userId || !workspaceId) {
            setResponseStatus(event, 401);
            return { error: 'Authentication required for background streaming' };
        }
        requireCan(modelSession, 'workspace.write', { kind: 'workspace', id: workspaceId });
        const validation = validateBackgroundParams(body);
        if (!validation.valid) {
            setResponseStatus(event, 400);
            return { error: validation.error };
        }
        background = { userId, workspaceId, validation };
    }

    // Atomic check-and-record for per-minute rate limit (prevents TOCTOU race)
    let minuteResult: { allowed: boolean; remaining: number; retryAfterMs?: number } | null = null;
    if (minuteConfig) {
        minuteResult = checkAndRecordLlmRequest(rateKey, minuteConfig);
        if (!minuteResult.allowed) return minuteLimited(minuteResult);
    }

    // A client-supplied turn ID or round label is never proof of a previous charge.
    // Defer accounting until the final dispatch boundary after payload validation.
    async function chargeDaily() {
        if (!dailyConfig) return;
        const provider = getRateLimitProvider();
        const result = await provider.checkAndRecord(`daily:${rateKey}`, dailyConfig);
        setResponseHeader(event, 'X-DailyLimit-Limit', String(dailyConfig.maxRequests));
        setResponseHeader(event, 'X-DailyLimit-Remaining', String(result.remaining));
        if (result.allowed) return;
        setResponseHeader(event, 'Retry-After', Math.ceil((result.retryAfterMs ?? 1000) / 1000));
        setResponseStatus(event, 429);
        return publicErrorEnvelope({ code: 'ERR_DAILY_LIMIT', status: 429,
            retryAfterMs: result.retryAfterMs, retryable: false });
    }

    const requestId = crypto.randomUUID();
    function dispatchFailure(status: number, error: unknown) {
        // Name and code identify the cause. Its message can hold hosts or keys.
        const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
        const { name: errorName, code: errorCode } = (cause ?? {}) as { name?: unknown; code?: unknown };
        console.error({ event: 'chat.dispatch.failed', status, provider: router ?? 'openrouter', requestId,
            background: backgroundRequested, errorName, errorCode });
        setResponseHeader(event, 'X-Request-Id', requestId);
        setResponseStatus(event, status);
        return publicErrorEnvelope({ status, source: 'provider', router, retryable: true });
    }

    await resolveCloudAttachments(event, modelSession, body);

    if (background) {
        const { userId, workspaceId, validation } = background;
        const host = getHeader(event, 'host') || 'localhost';
        const proto = getProxyRequestProtocol(
            event,
            normalizeProxyTrustConfig(config.security.proxy),
        ) ?? (normalizeHost(host) === 'localhost' ? 'http' : 'https');

        try {
            // Only overlap reads after authorization and per-minute rate accounting. Report failures in admission order.
            const [admission, limitsResult, modelsResult] = await Promise.allSettled([
                (async () => {
                    const contextPolicy = await resolveServerContextPolicy(body, apiKey, config.openrouterBaseUrl);
                    const admitted: Record<string, unknown> = await admitBackgroundProviderBody(body, contextPolicy);
                    if (contextPolicy) admitted._context = captureContextEnvelope(contextPolicy);
                    return { body: admitted, contextPolicy };
                })(),
                readChatLimits(event, workspaceId),
                readWorkspaceModels(event, workspaceId),
            ]);
            if (admission.status === 'rejected') throw admission.reason;
            if (limitsResult.status === 'rejected') throw limitsResult.reason;
            if (modelsResult.status === 'rejected') throw modelsResult.reason;
            const chatLimits = limitsResult.value.effective;
            const media = mediaDefaults === undefined ? undefined :
                await (await import('../../utils/or-media/admission')).admitMedia(event, modelSession, body.tools, mediaDefaults);
            const rejection = await chargeDaily();
            if (rejection) return rejection;
            const result = await startBackgroundStream({
                ...(media && { media }),
                ...admission.value, bodyAdmitted: true,
                chatLimits: { ...chatLimits, toolIterations: effectiveToolRoundLimit(chatLimits.toolIterations, toolRoundLimit.data) },
                workspaceModels: modelsResult.value,
                apiKey,
                credentialSource: selected.source,
                userId,
                workspaceId,
                threadId: validation.threadId!,
                messageId: validation.messageId!,
                referer: `${proto}://${host}`,
            });

            return result;
        } catch (err) {
            if (err instanceof Error && err.name === 'BackgroundDelegationDefaultsError') {
                setResponseStatus(event, 400);
                return { error: err.message, code: 'background_delegation_defaults_invalid' };
            }
            if (err instanceof ChatContextAdmissionError) {
                setResponseStatus(event, 400);
                return contextAdmissionResponse(err);
            }
            if (err instanceof OpenRouterCatalogUnavailableError) {
                setResponseStatus(event, 502);
                return publicErrorEnvelope(err);
            }

            if (isAdmissionCancelledError(err)) {
                // The client cancelled before the job ID returned. This is a
                // deliberate Stop, not a server failure.
                setResponseStatus(event, 409);
                return {
                    error: 'Admission cancelled',
                    code: 'admission_cancelled',
                };
            }
            if (
                err instanceof Error &&
                (err.name === 'BackgroundHistoryUnsupportedError' ||
                    err.name === 'BackgroundDurableDelegationUnsupportedError' ||
                    err.name === 'BackgroundClientToolUnsupportedError')
            ) {
                setResponseStatus(event, 503);
                return {
                    error: err.message,
                    code: err.name === 'BackgroundClientToolUnsupportedError' ? 'background_client_tool_unsupported'
                        : err.name === 'BackgroundDurableDelegationUnsupportedError' ? 'background_delegation_unsupported'
                        : 'background_history_unsupported',
                };
            }
            if (
                err instanceof Error &&
                (err.name === 'BackgroundHistoryAdmissionError' || ('code' in err && err.code === 'CONFLICT'))
            ) {
                setResponseStatus(event, 409);
                return {
                    error: err.message,
                    code: 'background_history_conflict',
                };
            }
            if (err instanceof Error && err.name === 'BackgroundCapacityError') {
                setResponseStatus(event, 429);
                return { code: 'background_capacity_exceeded', error: err.message };
            }
            return dispatchFailure(500, err);
        }
    }
    // =============================
    // FOREGROUND STREAMING (existing behavior)
    // =============================

    // These fields are routing metadata for OR3, not OpenRouter request
    // fields. Never leak internal identifiers upstream.
    const {
        _background: _backgroundRequest,
        _threadId: _backgroundThreadId,
        _messageId: _backgroundMessageId,
        _backgroundAdmissionId: _backgroundAdmissionId,
        _backgroundMode: _backgroundMode,
        _toolRuntime: _toolRuntime,
        _streamedFieldMode: _streamedFieldMode,
        _history: _history,
        _clientDeviceId: _clientDeviceId,
        _context: _context,
        _delegationDefaults: _delegationDefaults,
        _durableDelegation: _durableDelegation,
        ...providerBody
    } = body;

    // Req 2: Setup abort controller for client disconnect
    const ac = new AbortController();

    // The client's lifetime is the outgoing response. The incoming request is
    // not it: its body was fully read above, so it has already closed and its
    // 'close' event can never report a later disconnect (before provider
    // headers or mid-stream). A response that finished normally has nothing
    // left to cancel. `once` removes the listener when the response closes.
    const res = event.node.res as Partial<typeof event.node.res> | undefined;
    const onClientClose = () => {
        // Registered below only when this captured response supplies once().
        if (res!.writableFinished) return;

        ac.abort();
    };
    if (typeof res?.once === 'function') {
        res.once('close', onClientClose);
        // The client may already be gone: it can disconnect while the request
        // is being authorised and rate limited, before this listener exists.
        if (res.destroyed) onClientClose();
    }

    try {
        let policy: Awaited<ReturnType<typeof resolveServerContextPolicy>>;
        let admittedProviderBody: Record<string, unknown>;
        try {
            policy = await resolveServerContextPolicy(body, apiKey, config.openrouterBaseUrl, ac.signal);
            ({ providerBody: admittedProviderBody } = await admitServerProviderBody(providerBody, policy, ac.signal));
        } catch (error) {
            // The client disconnected while the model catalog was being consulted.
            if (ac.signal.aborted) return;
            if (error instanceof ChatContextAdmissionError) {
                setResponseStatus(event, 400);
                return contextAdmissionResponse(error);
            }
            if (error instanceof OpenRouterCatalogUnavailableError) {
                setResponseStatus(event, 502);
                return publicErrorEnvelope(error);
            }
            throw error;
        }

        const rejection = await chargeDaily();
        if (rejection) return rejection;
        // Req 2: Proxy POST to OpenRouter with Accept: text/event-stream
        let upstream: Response;
        let upstreamErrorText: string | undefined;
        try {
            const host = getHeader(event, 'host') || 'localhost';
            const proto = getProxyRequestProtocol(
                event,
                normalizeProxyTrustConfig(config.security.proxy),
            ) ?? (normalizeHost(host) === 'localhost' ? 'http' : 'https');

            const openUpstream = (requestBody: Record<string, unknown>) => openChatUpstream(requestBody, apiKey,
                { referer: `${proto}://${host}`, signal: ac.signal });
            ({ response: upstream, errorText: upstreamErrorText } = await sendWithAffordableReply(openUpstream, admittedProviderBody,
                { defaultAllowance: !!policy && policy.requestedCompletionTokens == null
                    && !hasReservedConnectorTools(admittedProviderBody.tools), signal: ac.signal }));

        } catch (e: unknown) {
            // Handle abort or network error
            if (e instanceof Error && e.name === 'AbortError') {
                // Client disconnected

                return;
            }
            return dispatchFailure(e instanceof OpenRouterTimeoutError ? 504 : 502, e);
        }

        // Handle upstream non-OK responses
        if (!upstream.ok || !upstream.body) {
            let respText = upstreamErrorText ?? '<no-body>';
            if (upstreamErrorText === undefined) try {
                respText = await readResponseTextWithIdleDeadline(upstream, {
                    signal: ac.signal,
                });
            } catch {
                respText = '<error-reading-body>';
            }

            setResponseStatus(event, upstream.status);
            const retryAfterMs = parseRetryAfter(upstream.headers.get('retry-after'));
            if (retryAfterMs !== undefined) setHeader(event, 'Retry-After', Math.ceil(retryAfterMs / 1000));
            return publicErrorEnvelope({ ...normalizeProviderResponseError(respText, upstream.status, {
                credentialSource: selected.source, router }), retryAfterMs });
        }

        setHeader(event, 'X-OR3-Credential-Source', selected.source);
        // Req 6: Set SSE headers
        setHeader(event, 'Content-Type', 'text/event-stream');
        setHeader(event, 'Cache-Control', 'no-cache, no-transform');
        setHeader(event, 'Connection', 'keep-alive');

        // Per-minute rate limit already recorded atomically in checkAndRecordLlmRequest
        // Add rate limit headers for successful requests
        if (minuteConfig && minuteResult) {
            setResponseHeader(event, 'X-RateLimit-Limit', String(minuteConfig.maxRequests));
            setResponseHeader(
                event,
                'X-RateLimit-Remaining',
                String(minuteResult.remaining)
            );
        }

        // Just pipe the upstream SSE directly to client - no need to parse and re-encode
        // The client will parse it with the shared parser

        const session = await getSession();
        const workspaceId =
            session?.authenticated && session.workspace?.id ? session.workspace.id : null;
        const threadId = getOptionalBodyString(body, '_threadId');
        const messageId = getOptionalBodyString(body, '_messageId');
        const modelId = getOptionalBodyString(body, 'model');
        const guardedUpstream = withIdleWatchdog(upstream.body, {
            signal: ac.signal,
        });
        const clientStream = monitorForegroundStreamForClient({
            stream: guardedUpstream,
            workspaceId,
            threadId,
            messageId,
            modelId,
        });

        try {
            return await sendStream(event, clientStream);
        } catch (error) {
            // The client went away mid-stream: the upstream request was aborted
            // above and there is no one left to send an error response to.
            if (ac.signal.aborted) return;
            throw error;
        }
    } finally {
        res?.off?.('close', onClientClose);
    }
}

export default defineEventHandler(async (event) => {
    // Bytes held for a caller without an account are given back when the request
    // ends, however it ends: reply, refusal, error or disconnect.
    const bodyClaim = isSsrAuthEnabled(event) ? null : anonymousModelBodies.claim(event);
    try {
        return await streamChat(event, bodyClaim);
    } finally {
        bodyClaim?.release();
    }
});
