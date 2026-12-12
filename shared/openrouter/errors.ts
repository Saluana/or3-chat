import { normalizeError, presentError, type ErrorSource, type CredentialSource, type ErrorContext } from '../errors';
// shared/openrouter/errors.ts
// Centralized error handling for OpenRouter SDK
// Maps SDK errors to user-friendly normalized errors

export type { ErrorCode } from '../errors';
import type { ErrorCode } from '../errors';

export interface NormalizedError {
    code: ErrorCode;
    message: string;
    status: number;
    retryable: boolean;
    raw?: unknown;
    source?: ErrorSource;
    credentialSource?: CredentialSource;
    providerCode?: string | number;
    retryAfterMs?: number;
}

export type OpenRouterStreamFailureKind =
    | 'transport'
    | 'protocol'
    | 'provider'
    /** Refused locally (ownership/workspace scope) before any request was sent. */
    | 'admission';

/**
 * Error thrown by the raw-fetch OpenRouter streaming path.
 * Carries enough metadata for the caller to decide whether to retry.
 */
export class OpenRouterStreamError extends Error {
    code?: ErrorCode;
    source: ErrorSource;
    credentialSource?: CredentialSource;
    router?: 'openai';
    status: number;
    retryAfterMs: number | undefined;
    retryable: boolean;
    kind: OpenRouterStreamFailureKind;
    providerCode: string | number | undefined;
    finishReason: string | undefined;

    constructor(
        message: string,
        {
            code,
            status,
            source = 'provider',
            credentialSource,
            router,
            retryAfterMs,
            retryable,
            kind = 'transport',
            providerCode,
            finishReason,
        }: {
            code?: ErrorCode;
            status: number;
            source?: ErrorSource;
            credentialSource?: CredentialSource;
            router?: 'openai';
            retryAfterMs?: number;
            retryable: boolean;
            kind?: OpenRouterStreamFailureKind;
            providerCode?: string | number;
            finishReason?: string;
        }
    ) {
        super(message);
        this.name = 'OpenRouterStreamError';
        this.code = code;
        this.status = status;
        this.source = source;
        this.credentialSource = credentialSource;
        if (router) this.router = router;
        this.retryAfterMs = retryAfterMs;
        this.retryable = retryable;
        this.kind = kind;
        this.providerCode = providerCode;
        this.finishReason = finishReason;
    }
}

/** A syntactically invalid or contract-breaking upstream SSE response. */
export class OpenRouterProtocolError extends OpenRouterStreamError {
    constructor(message: string) {
        super(message, {
            status: 0,
            retryable: false,
            kind: 'protocol',
        });
        this.name = 'OpenRouterProtocolError';
    }
}

/** A valid stream event in which the upstream provider reports failure. */
export class OpenRouterProviderError extends OpenRouterStreamError {
    constructor(
        message: string,
        options: {
            status?: number;
            retryable?: boolean;
            providerCode?: string | number;
            finishReason?: string;
        } = {}
    ) {
        super(message, {
            status: options.status ?? 0,
            retryable: options.retryable ?? false,
            kind: 'provider',
            providerCode: options.providerCode,
            finishReason: options.finishReason,
        });
        this.name = 'OpenRouterProviderError';
        const metadata = normalizeError(this);
        if (metadata.code === 'ERR_CONTEXT_FULL') {
            this.code = metadata.code; this.retryable = false; this.message = presentError(metadata).message;
        }
    }
}

/**
 * OpenRouter refuses a request whose `max_tokens` would cost more than the
 * key's remaining credit ("…or fewer max_tokens… can only afford N"). Returns
 * N; only that number is read from the provider text, never shown as copy.
 */
export function affordableCompletionTokens(text: string): number | undefined {
    let message = text;
    try {
        const parsed = JSON.parse(text) as { error?: { message?: unknown } } | null;
        if (typeof parsed?.error?.message === 'string') message = parsed.error.message;
    } catch { /* plain-text body */ }
    const value = Number(/fewer max_tokens[\s\S]*?can only afford (\d+)/i.exec(message)?.[1]);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Recognize explicit provider machine codes; upstream text is never UI copy. */
export function normalizeProviderResponseError(text: string, status: number, context: ErrorContext = {}) {
    let data: unknown;
    try { data = JSON.parse(text); } catch { data = undefined; }
    // OpenAI reports an exhausted account as a 429 with this code, not as a rate limit.
    const quota = context.router === 'openai' && (data as { error?: { code?: unknown } } | undefined)?.error?.code === 'insufficient_quota';
    return normalizeError({ data, status, providerCode: status }, { ...context, source: 'provider', ...(quota ? { code: 'ERR_CREDITS' as const } : {}) });
}

function sdkErrorName(error: unknown): string | undefined {
    if (!error || typeof error !== 'object') return undefined;
    const name = (error as { name?: unknown }).name;
    return typeof name === 'string' ? name : undefined;
}

function sdkErrorNestedMessage(error: unknown): string | undefined {
    if (!error || typeof error !== 'object') return undefined;
    const nested = (error as { error?: { message?: unknown } }).error;
    return typeof nested?.message === 'string' ? nested.message : undefined;
}

/**
 * Map SDK error classes to normalized error objects by class name so
 * client bundles do not pull `@openrouter/sdk` error schemas at startup.
 */
function classifySDKError(error: unknown): NormalizedError {
    const errorName = sdkErrorName(error);

    if (errorName === 'UnauthorizedResponseError') {
        return {
            code: 'ERR_AUTH',
            message: 'Invalid or expired API key. Please re-authenticate.',
            status: 401,
            retryable: false,
            raw: error,
        };
    }

    if (errorName === 'PaymentRequiredResponseError') {
        return {
            code: 'ERR_CREDITS',
            message:
                'Insufficient credits. Please add credits at openrouter.ai/credits',
            status: 402,
            retryable: false,
            raw: error,
        };
    }

    if (errorName === 'ForbiddenResponseError') {
        return {
            code: 'ERR_FORBIDDEN',
            message:
                'Access denied. Your key may not have required permissions.',
            status: 403,
            retryable: false,
            raw: error,
        };
    }

    if (errorName === 'TooManyRequestsResponseError') {
        return {
            code: 'ERR_RATE_LIMIT',
            message: 'Rate limit exceeded. Please try again in a moment.',
            status: 429,
            retryable: true,
            raw: error,
        };
    }

    if (errorName === 'BadRequestResponseError') {
        return {
            code: 'ERR_BAD_REQUEST',
            message: sdkErrorNestedMessage(error) || 'Invalid request parameters.',
            status: 400,
            retryable: false,
            raw: error,
        };
    }

    if (errorName === 'NotFoundResponseError') {
        return {
            code: 'ERR_NOT_FOUND',
            message: 'Requested resource not found.',
            status: 404,
            retryable: false,
            raw: error,
        };
    }

    if (
        errorName === 'RequestTimeoutResponseError' ||
        errorName === 'EdgeNetworkTimeoutResponseError'
    ) {
        return {
            code: 'ERR_TIMEOUT',
            message: 'Request timed out. Please try again.',
            status: errorName === 'RequestTimeoutResponseError' ? 408 : 524,
            retryable: true,
            raw: error,
        };
    }

    if (errorName === 'InternalServerResponseError') {
        return {
            code: 'ERR_SERVER',
            message: 'OpenRouter service error. Please try again later.',
            status: 500,
            retryable: true,
            raw: error,
        };
    }

    if (
        errorName === 'BadGatewayResponseError' ||
        errorName === 'ServiceUnavailableResponseError'
    ) {
        return {
            code: 'ERR_PROVIDER',
            message: 'AI provider temporarily unavailable. Please try again.',
            status: errorName === 'BadGatewayResponseError' ? 502 : 503,
            retryable: true,
            raw: error,
        };
    }

    if (errorName === 'ProviderOverloadedResponseError') {
        return {
            code: 'ERR_OVERLOADED',
            message: 'AI provider is overloaded. Please try again in a moment.',
            status: 529,
            retryable: true,
            raw: error,
        };
    }

    if (errorName === 'UnprocessableEntityResponseError') {
        return {
            code: 'ERR_BAD_REQUEST',
            message: sdkErrorNestedMessage(error) || 'Invalid request parameters.',
            status: 422,
            retryable: false,
            raw: error,
        };
    }

    // Generic error fallback
    if (error instanceof Error) {
        // Check for AbortError (user cancellation)
        if (error.name === 'AbortError') {
            return {
                code: 'ERR_ABORTED',
                message: 'Request was cancelled.',
                status: 0,
                retryable: false,
                raw: error,
            };
        }

        return {
            code: 'ERR_UNKNOWN',
            message: error.message || 'An unexpected error occurred.',
            status: 0,
            retryable: true,
            raw: error,
        };
    }

    return {
        code: 'ERR_UNKNOWN',
        message: 'An unexpected error occurred.',
        status: 0,
        retryable: true,
        raw: error,
    };
}

export function normalizeSDKError(error: unknown): NormalizedError {
    const classified = classifySDKError(error);
    const metadata = normalizeError({
        ...(error && typeof error === 'object' ? error : {}),
        name: error instanceof Error ? error.name : undefined,
        message: error instanceof Error ? error.message : undefined,
        code: classified.code, status: classified.status || (error as { status?: number } | null)?.status,
        source: 'provider', retryable: classified.code === 'ERR_UNKNOWN' ? undefined : classified.retryable,
    });
    return { ...metadata, status: metadata.status ?? 0,
        message: presentError(metadata).message, raw: error };
}
