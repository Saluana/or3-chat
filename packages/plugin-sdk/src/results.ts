export type PluginErrorCode =
    | 'not-signed-in'
    | 'permission-denied'
    | 'not-found'
    | 'invalid-input'
    | 'conflict'
    | 'quota-exceeded'
    | 'network-error'
    | 'timeout'
    | 'aborted'
    | 'unsupported'
    | 'locked'
    | 'stale-context'
    | 'host-unavailable'
    | 'internal';

export interface PluginError {
    readonly code: PluginErrorCode;
    readonly message: string;
    readonly retryable: boolean;
    readonly details?: Readonly<Record<string, unknown>>;
}

export type PluginResult<T> =
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: PluginError };

export function pluginOk<T>(value: T): PluginResult<T> {
    return Object.freeze({ ok: true, value });
}

export function pluginError(
    code: PluginErrorCode,
    message: string,
    options: {
        readonly retryable?: boolean;
        readonly details?: Readonly<Record<string, unknown>>;
    } = {}
): PluginResult<never> {
    return Object.freeze({
        ok: false,
        error: Object.freeze({
            code,
            message,
            retryable: options.retryable ?? false,
            ...(options.details === undefined ? {} : { details: options.details }),
        }),
    });
}

/** Wire refusal, public SDK code and retry guidance. Never retry paid work automatically. */
const RPC_ERRORS = Object.freeze({
    'invalid-envelope': ['invalid-input', false],
    'unknown-version': ['unsupported', false],
    'malformed-id': ['invalid-input', false],
    oversized: ['invalid-input', false],
    'unknown-method': ['unsupported', false],
    'grant-denied': ['permission-denied', false],
    'policy-denied': ['permission-denied', false],
    'permission-denied': ['permission-denied', false],
    'not-signed-in': ['not-signed-in', false],
    'not-found': ['not-found', false],
    'invalid-input': ['invalid-input', false],
    conflict: ['conflict', false],
    replay: ['conflict', false],
    'budget-exceeded': ['quota-exceeded', false],
    'quota-exceeded': ['quota-exceeded', false],
    'deadline-exceeded': ['timeout', true],
    timeout: ['timeout', true],
    cancelled: ['aborted', false],
    aborted: ['aborted', false],
    'bad-credentials': ['permission-denied', false],
    'insufficient-scope': ['permission-denied', false],
    'rate-limit': ['quota-exceeded', true],
    'provider-outage': ['host-unavailable', true],
    'response-too-large': ['quota-exceeded', false],
    'network-failure': ['network-error', true],
    'network-error': ['network-error', true],
    unavailable: ['host-unavailable', true],
    'host-unavailable': ['host-unavailable', true],
    backpressure: ['host-unavailable', true],
    'runtime-crash': ['internal', false],
    internal: ['internal', false],
    unsupported: ['unsupported', false],
    locked: ['locked', false],
    'stale-context': ['stale-context', false],
} as const satisfies Record<string, readonly [PluginErrorCode, boolean]>);

export type RpcErrorCode = keyof typeof RPC_ERRORS;

export function isRpcErrorCode(value: unknown): value is RpcErrorCode {
    return typeof value === 'string' && Object.hasOwn(RPC_ERRORS, value);
}

export function pluginRpcError(failure: {
    readonly code: string;
    readonly message: string;
    readonly details?: Readonly<Record<string, unknown>>;
}): PluginError {
    const [code, retryable] = RPC_ERRORS[isRpcErrorCode(failure.code) ? failure.code : 'internal'];
    const details = failure.details;
    return { code, message: failure.message, retryable,
        ...(details && typeof details === 'object' && !Array.isArray(details) ? { details } : {}) };
}
