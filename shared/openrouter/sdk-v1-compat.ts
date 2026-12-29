/**
 * Compatibility helpers for @openrouter/sdk v1 breaking changes.
 *
 * v0.3 used flat chat/oauth request shapes and returned models.list as
 * `{ data }`. v1 nests chat under `chatRequest`, oauth under `requestBody`,
 * and returns a PageIterator of `{ result: { data } }`.
 *
 * These helpers remain in use by non-workflow paths (OAuth exchange and
 * model listing). Workflow execution now flows through the provider-neutral
 * `OpenRouterModelGateway`, so the former `chat.send` monkey patch is gone.
 */

import type { Model as SDKModel } from '@openrouter/sdk/models';
import type { ExchangeAuthCodeForAPIKeyRequest } from '@openrouter/sdk/models/operations';
import type { OpenRouter } from '@openrouter/sdk';
import { getRequestOptions } from './request-options';
import { sdkModelToLocal, type OpenRouterModel } from './types';

type UnknownRecord = Record<string, unknown>;

/** Convert flat oauth exchange args to the v1 `{ requestBody }` shape. */
export function wrapLegacyOAuthExchangeArgs(
    request: UnknownRecord
): ExchangeAuthCodeForAPIKeyRequest {
    if ('requestBody' in request) {
        return request as ExchangeAuthCodeForAPIKeyRequest;
    }

    const { httpReferer, appTitle, appCategories, ...requestBody } = request;

    return {
        ...(httpReferer !== undefined ? { httpReferer } : {}),
        ...(appTitle !== undefined ? { appTitle } : {}),
        ...(appCategories !== undefined ? { appCategories } : {}),
        requestBody,
    } as ExchangeAuthCodeForAPIKeyRequest;
}

type ModelsListPage = {
    result?: {
        data?: SDKModel[];
        links?: { next: string | null };
    };
};

/**
 * Collect model rows from a v1 models.list PageIterator.
 * Omitting offset/limit still returns the full catalog on the first page,
 * but we iterate so pagination stays correct if defaults change.
 */
export async function collectModelsFromListPages(
    pages: AsyncIterable<ModelsListPage>
): Promise<SDKModel[]> {
    const models: SDKModel[] = [];
    for await (const page of pages) {
        const batch = page.result?.data;
        if (Array.isArray(batch)) models.push(...batch);
        // The SDK infers another page from a full batch even on the last page.
        if (page.result?.links?.next === null) break;
    }
    return models;
}

/**
 * The SDK default retries connection errors for an hour. Senders wait on this
 * catalog (capacity preparation) and the browser falls back to its cached copy
 * only after it fails, so an unreachable provider must fail within seconds.
 */
const CATALOG_RETRIES = {
    strategy: 'backoff',
    backoff: { initialInterval: 500, maxInterval: 4_000, exponent: 1.5, maxElapsedTime: 10_000 },
    retryConnectionErrors: true,
} as const;

/**
 * Use the existing SDK pagination and normalization in both browser and server
 * paths. `deadlineMs` bounds the whole lookup, including a connection that
 * never answers; the SDK ignores its own `timeoutMs` when a signal is passed.
 */
export async function fetchOpenRouterCatalog(client: Pick<OpenRouter, 'models'>, signal?: AbortSignal,
    { deadlineMs }: { deadlineMs?: number } = {}): Promise<OpenRouterModel[]> {
    if (signal?.aborted) throw new DOMException('Model preparation canceled.', 'AbortError');
    const deadline = deadlineMs === undefined ? undefined : AbortSignal.timeout(deadlineMs);
    const bounded = signal && deadline ? AbortSignal.any([signal, deadline]) : signal ?? deadline;
    const records = client.models.list({}, { ...getRequestOptions(bounded), retries: CATALOG_RETRIES })
        .then(collectModelsFromListPages);
    if (!bounded) return (await records).map(sdkModelToLocal);

    // The SDK observes fetch cancellation but its retry delay does not.
    // Bound the wait for the entire iterator, including time between pages.
    let onAbort!: () => void;
    const canceled = new Promise<never>((_, reject) => {
        onAbort = () => reject(bounded.reason);
        if (bounded.aborted) onAbort();
        else bounded.addEventListener('abort', onAbort, { once: true });
    });
    try {
        return (await Promise.race([records, canceled])).map(sdkModelToLocal);
    } finally {
        bounded.removeEventListener('abort', onAbort);
    }
}
