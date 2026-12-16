import { createHash } from 'node:crypto';
import { createOpenRouterClient, fetchOpenRouterCatalog } from '~~/shared/openrouter';
import type { OpenRouterModel } from '~~/shared/openrouter/types';
import { openRouterCatalogLookupId } from '~~/shared/openrouter/selection';
import { admitProviderRequest, ChatContextAdmissionError, type ContextRequestPolicy,
    type CountableChatMessage } from '~~/shared/chat/context-budget';
import { countTokensApprox } from '~/utils/chat/tokens';
import { estimateMeasuredChatRequest } from '~~/shared/chat/request-usage';
import { toolsWithToolRouting } from '~~/shared/chat/tool-routing';
import type { ToolDefinitionShape } from '~~/shared/chat/tool-schema';
import { encodeProviderRequest } from '~~/shared/ai/provider-body';
import { fetchOpenAiCatalog, isOpenAiModel } from '~~/shared/openai/models';
import { useRuntimeConfig } from '#imports';

/** The send waits on this lookup; a provider that never answers must not hold it open. */
const CATALOG_DEADLINE_MS = 15_000;

/**
 * Admission only needs capacity. Keep the most recent catalog's capacity
 * fields for model switches, and individual selected models for other active
 * credentials. Missing models always get a fresh lookup.
 */
const MODEL_CACHE_TTL_MS = 5 * 60_000;
const MODEL_CACHE_MAX_AGE_MS = 60 * 60_000;
const MODEL_CACHE_MAX_ENTRIES = 500;
type CatalogCapacity = Pick<OpenRouterModel, 'id' | 'canonical_slug' | 'context_length' | 'top_provider'>;
const modelCache = new Map<string, { at: number; model: CatalogCapacity }>();
type Snapshot = { scope: string; at: number; models: CatalogCapacity[] };
type Flight = { controller: AbortController; result: Promise<Snapshot>; readers: number };
const flights = new Map<string, Flight>();
let lastCatalog: Snapshot | undefined;

function catalogScope(openRouter: boolean, endpoint: unknown, apiKey: string) {
    return createHash('sha256').update(`${openRouter ? 'openrouter' : 'openai'}\0${endpoint ?? ''}\0${apiKey}`).digest('hex');
}

async function loadCatalog(scope: string, fetchModels: (signal: AbortSignal) => Promise<OpenRouterModel[]>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    let flight = flights.get(scope);
    if (!flight) {
        const controller = new AbortController();
        const result = fetchModels(controller.signal).then(catalog => {
            controller.signal.throwIfAborted();
            const snapshot = { scope, at: Date.now(), models: catalog.map(({ id, canonical_slug, context_length, top_provider }) =>
                ({ id, canonical_slug, context_length, top_provider })) };
            // A refresh supersedes even models removed from this credential's catalog.
            for (const key of modelCache.keys()) if (key.startsWith(scope + '\0')) modelCache.delete(key);
            lastCatalog = snapshot;
            return snapshot;
        }).finally(() => {
            if (flights.get(scope)?.controller === controller) flights.delete(scope);
        });
        flight = { controller, result, readers: 0 };
        flights.set(scope, flight);
    }
    // One disconnected viewer cannot cancel a lookup another send still needs.
    flight.readers++;
    let onAbort: (() => void) | undefined;
    try {
        if (!signal) return await flight.result;
        return await Promise.race([flight.result, new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
        })]);
    } finally {
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        flight.readers--;
        if (flight.readers === 0 && flights.get(scope) === flight) {
            flights.delete(scope);
            flight.controller.abort();
        }
    }
}

export async function warmOpenRouterCatalog(apiKey: string, serverURL?: string) {
    const scope = catalogScope(true, serverURL, apiKey);
    await loadCatalog(scope, signal => fetchOpenRouterCatalog(createOpenRouterClient({ apiKey, serverURL }), signal,
        { deadlineMs: CATALOG_DEADLINE_MS }));
}

/** Test isolation: fixtures that change the catalog between cases must not see an earlier case's model. */
export function clearOpenRouterModelCache(): void {
    for (const flight of flights.values()) flight.controller.abort();
    flights.clear();
    modelCache.clear();
    lastCatalog = undefined;
}

function findCatalogModel(catalog: readonly CatalogCapacity[], lookupId: string): CatalogCapacity | undefined {
    return catalog.find((candidate) => candidate.id === lookupId)
        ?? catalog.find((candidate) => candidate.canonical_slug === lookupId);
}

/** Normalizes as a retry-later provider failure (`ERR_PROVIDER`), never as missing model metadata. */
export class OpenRouterCatalogUnavailableError extends Error {
    readonly status = 502;
    readonly source = 'provider' as const;
    readonly retryable = false;
    constructor(cause: unknown) {
        super('The OpenRouter model catalog could not be reached.', { cause });
        this.name = 'OpenRouterCatalogUnavailableError';
    }
}

/** Use one live catalog snapshot for both model choice and context admission. */
export function contextPolicyFromCatalog(body: Record<string, unknown>, catalog: readonly CatalogCapacity[]): ContextRequestPolicy | undefined {
    if (!('_context' in body)) return undefined;
    const envelope = body._context && typeof body._context === 'object' && !Array.isArray(body._context)
        ? body._context as Record<string, unknown> : null;
    if (!envelope || envelope.version !== 1 || typeof body.model !== 'string' || !Array.isArray(body.messages)) {
        throw new ChatContextAdmissionError({ ok: false, code: 'model_metadata_unavailable' });
    }
    const selectedModel = body.model;
    const userMaximum = envelope.user_max_context_tokens === null ? null
        : typeof envelope.user_max_context_tokens === 'number' ? envelope.user_max_context_tokens : NaN;
    const requestedCompletion = envelope.requested_completion_tokens === null ? null
        : typeof envelope.requested_completion_tokens === 'number' ? envelope.requested_completion_tokens : NaN;
    const lookupId = openRouterCatalogLookupId(selectedModel);
    const model = findCatalogModel(catalog, lookupId);
    if (!model) throw new ChatContextAdmissionError({ ok: false, code: 'model_metadata_unavailable' });
    return Object.freeze({ model: Object.freeze({ context_length: model.context_length,
        top_provider: model.top_provider ? Object.freeze({ context_length: model.top_provider.context_length,
            max_completion_tokens: model.top_provider.max_completion_tokens }) : undefined }), source: 'openrouter-live', userMaxContextTokens: userMaximum,
        requestedCompletionTokens: requestedCompletion });
}

/** New native requests carry only user choices. Legacy payloads retain their existing boundary. */
export async function resolveServerContextPolicy(body: Record<string, unknown>, apiKey: string,
    serverURL?: string, signal?: AbortSignal): Promise<ContextRequestPolicy | undefined> {
    if (!('_context' in body)) return undefined;
    // Validate the envelope before a network request, preserving the admission boundary.
    if (!body._context || typeof body._context !== 'object' || Array.isArray(body._context) ||
        (body._context as Record<string, unknown>).version !== 1 || typeof body.model !== 'string' || !Array.isArray(body.messages))
        throw new ChatContextAdmissionError({ ok: false, code: 'model_metadata_unavailable' });
    const openRouter = !isOpenAiModel(body.model);
    const endpoint = openRouter ? serverURL : useRuntimeConfig().openaiBaseUrl;
    const scope = catalogScope(openRouter, endpoint, apiKey);
    const lookupId = openRouterCatalogLookupId(body.model);
    const cacheKey = `${scope}\0${lookupId}`;
    signal?.throwIfAborted();
    const load = (reader?: AbortSignal) => loadCatalog(scope, sharedSignal => openRouter
        ? fetchOpenRouterCatalog(createOpenRouterClient({ apiKey, serverURL }), sharedSignal, { deadlineMs: CATALOG_DEADLINE_MS })
        : fetchOpenAiCatalog(apiKey, endpoint, sharedSignal), reader);
    const cached = modelCache.get(cacheKey);
    let at = cached?.at ?? lastCatalog?.at ?? 0;
    let model = cached?.model ?? (lastCatalog?.scope === scope ? findCatalogModel(lastCatalog.models, lookupId) : undefined);
    const age = Date.now() - at;
    if (!model || age >= (openRouter ? MODEL_CACHE_MAX_AGE_MS : MODEL_CACHE_TTL_MS)) {
        let snapshot: Snapshot;
        try {
            snapshot = await load(signal);
        } catch (error) {
            if (signal?.aborted) throw error;
            throw new OpenRouterCatalogUnavailableError(error);
        }
        at = snapshot.at;
        model = findCatalogModel(snapshot.models, lookupId);
    } else if (age >= MODEL_CACHE_TTL_MS && !flights.has(scope)) {
        void load().catch(() => { /* Keep the last known capacity until the hard expiry. */ });
    }
    if (!model) throw new ChatContextAdmissionError({ ok: false, code: 'model_metadata_unavailable' });
    modelCache.delete(cacheKey);
    modelCache.set(cacheKey, { at, model });
    if (modelCache.size > MODEL_CACHE_MAX_ENTRIES) modelCache.delete(modelCache.keys().next().value!);
    return contextPolicyFromCatalog(body, [model]);
}

export async function admitServerProviderBody(body: Record<string, unknown>, policy: ContextRequestPolicy | undefined,
    signal?: AbortSignal): Promise<{ hostBody: Record<string, unknown>; providerBody: Record<string, unknown> }> {
    // Keep the host envelope intact for authorization and persisted jobs, but
    // admit the exact provider-visible model and search-tool configuration.
    const providerBody = encodeProviderRequest({ ...body }) as Record<string, unknown> & { messages: CountableChatMessage[];
        tools?: unknown[]; max_tokens?: number };
    if (!policy) return { hostBody: body, providerBody };
    const admitted = await admitProviderRequest(providerBody as Record<string, unknown> & { messages: CountableChatMessage[];
        tools?: unknown[]; max_tokens?: number }, policy, countTokensApprox, signal, async (request) => {
            const { messages, ...configuration } = request;
            return estimateMeasuredChatRequest({ model: typeof request.model === 'string' ? request.model : '',
                messages, tools: request.tools, modalities: Array.isArray(request.modalities) ? request.modalities as string[] : undefined,
                configuration, usage: policy.measuredUsage, countText: countTokensApprox });
        });
    body.max_tokens = admitted.max_tokens;
    return { hostBody: body, providerBody: admitted };
}

export function contextAdmissionResponse(error: ChatContextAdmissionError) {
    return { code: error.code, error: error.message, retryable: false };
}

/** OR3 routing fields are not provider configuration or billable request input. */
export function withoutOr3RequestMetadata(body: Record<string, unknown>): Record<string, unknown> {
    const providerBody = { ...body };
    for (const key of ['_background', '_threadId', '_messageId', '_backgroundAdmissionId', '_backgroundMode',
        '_toolRuntime', '_toolRouting', '_clientDeviceId', '_streamedFieldMode', '_history', '_context', '_delegationDefaults', '_durableDelegation', '_mediaDefaults']) delete providerBody[key];
    return providerBody;
}

/** Measure the inference request while retaining the host's execution definitions. */
export async function admitBackgroundProviderBody(body: Record<string, unknown>, policy: ContextRequestPolicy | undefined) {
    const input = withoutOr3RequestMetadata(body);
    const original = input.tools;
    if (body._toolRouting && Array.isArray(original))
        input.tools = toolsWithToolRouting(original as ToolDefinitionShape[]);
    const { hostBody } = await admitServerProviderBody(input, policy);
    return { ...body, ...hostBody, ...(original === undefined ? {} : { tools: original }) };
}
