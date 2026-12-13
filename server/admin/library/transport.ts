/**
 * Bounded HTTPS client for the central Library endpoints.
 *
 * The browser never talks to the central marketplace: the local server does.
 * Every response is validated before it is trusted — including the verification
 * URL, which must be the configured marketplace origin's own `/link` page —
 * redirects are refused, bodies are size-limited while streaming, and failures
 * are mapped to the small set of states the service and UI act on. No secret
 * ever appears in a URL.
 */
import { compromisedReceiptKey } from '../../utils/plugins/acquisition/receipt-trust';
import { z } from 'zod';
import type { LibraryLinkConfig } from './config';
import { canonicalJson } from '~~/shared/plugins/descriptor-key';
import type { PluginAcquisitionReceipt } from '~~/shared/plugins/acquisition/contracts';

const MAX_RESPONSE_BYTES = 64 * 1024;
const PAIRING_ID_PATTERN = /^prs_[a-f0-9]{32}$/;
const CODE_PATTERN = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const TOKEN_PATTERN = /^lkl_[A-Za-z0-9_-]{43}$/;
const SHA256_PATTERN = /^sha256-[a-f0-9]{64}$/;
const RECEIPT_KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const RECEIPT_ID_PATTERN = /^acq_[A-Za-z0-9]{4,60}$/;
const RELEASE_ID_PATTERN = /^rel_[A-Za-z0-9._:-]{1,100}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface RemoteReceiptKey {
    readonly keyId: string;
    readonly algorithm: 'ed25519';
    readonly status: 'active' | 'retired' | 'compromised';
    readonly publicKeyJwk: { readonly kty: 'OKP'; readonly crv: 'Ed25519'; readonly x: string };
}

export type LibraryTransportFailureCode =
    | 'central-unreachable'
    | 'central-rejected'
    | 'invalid-response'
    | 'link-invalid'
    | 'link-revoked'
    | 'link-expired'
    | 'account-restricted'
    | 'account-deleted'
    | 'rate-limited'
    | 'pairing-not-found'
    | 'pairing-unavailable';

export interface LibraryTransportFailure {
    readonly code: LibraryTransportFailureCode;
    readonly message: string;
    readonly retryable: boolean;
}

export type TransportResult<T> =
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly failure: LibraryTransportFailure };

export interface StartedPairingPayload {
    readonly pairingId: string;
    readonly code: string;
    readonly verificationUrl: string;
    readonly expiresAt: string;
    readonly retryAfterMs: number;
    readonly secret: string;
}

export type RemotePairingStatus =
    | 'pending'
    | 'approved'
    | 'denied'
    | 'consumed'
    | 'expired'
    | 'canceled';

export interface RemoteLinkSummary {
    readonly id: string;
    readonly label: string;
    readonly origin: string;
    readonly status: 'active' | 'revoked';
    readonly scopes: readonly string[];
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly revokedAt: string | null;
}

export interface RemoteLinkedUser {
    readonly id: string;
    readonly displayName?: string;
}

export interface PolledPairingPayload {
    readonly status: RemotePairingStatus;
    readonly expiresAt: string;
    readonly retryAfterMs: number;
    readonly token?: string;
    readonly link?: RemoteLinkSummary;
    readonly user?: RemoteLinkedUser;
}

export interface LinkedSessionPayload {
    readonly link: RemoteLinkSummary;
    readonly user: RemoteLinkedUser;
    readonly scopes: readonly string[];
}

/**
 * One acquired release as the marketplace reports it (task 10.1). Only what a
 * Library view needs: the release identity, when it was acquired and which
 * coverage allowed it.
 */
export interface RemoteAcquiredRelease {
    readonly releaseId: string;
    readonly pluginId: string;
    readonly version: string;
    readonly archiveSha256: string;
    readonly coverageKind: 'update-pass' | 'plus';
    readonly coverageUntil: string;
    readonly acquiredAt: string;
}

export interface LibraryEntitlementsOptions {
    readonly acquiredCursor?: string;
    readonly pluginCoverageCursor?: string;
    readonly releaseId?: string;
}

export interface RemoteLibraryEntitlements {
    readonly plus: { readonly status: 'active' | 'none' | 'ended'; readonly until: string | null };
    readonly pluginCoverage: readonly {
        readonly pluginId: string;
        readonly until: string;
        readonly status: 'valid' | 'refunded' | 'withdrawn';
    }[];
    readonly acquired: readonly RemoteAcquiredRelease[];
    readonly acquiredCursor: string | null;
    readonly pluginCoverageCursor: string | null;
}

/**
 * One covered acquisition as the marketplace records it. Acquisition is
 * idempotent on the central side, so retrying never requires a repurchase; the
 * artifact path is the only place the bytes may be fetched from.
 */
export interface RemoteAcquisition {
    readonly releaseId: string;
    readonly artifactPath: string;
    /** Structured receipt already verified against the marketplace key registry. */
    readonly receipt: PluginAcquisitionReceipt;
    readonly alreadyAcquired: boolean;
}

function parseRemoteAcquisition(value: unknown): RemoteAcquisition | null {
    if (!isRecord(value)) return null;
    const acquisition = value.acquisition;
    const release = value.release;
    if (!isRecord(acquisition) || !isRecord(release)) return null;
    if (typeof release.releaseId !== 'string' || typeof release.artifactPath !== 'string') {
        return null;
    }
    const receipt = parseAcquisitionReceipt(value.receipt);
    if (!receipt || receipt.payload.release.releaseId !== release.releaseId) return null;
    return {
        releaseId: release.releaseId,
        artifactPath: release.artifactPath,
        receipt,
        alreadyAcquired: acquisition.alreadyAcquired === true,
    };
}

const nonemptyText = z.string().min(1);
const receiptTimestamp = z.string().refine(value => !Number.isNaN(Date.parse(value)));
const receiptHash = z.string().regex(SHA256_PATTERN);
const coverageKind = z.enum(['update-pass', 'plus']);

const acquisitionReceiptSchema = z.object({
    algorithm: z.literal('ed25519'),
    keyId: z.string().regex(RECEIPT_KEY_ID_PATTERN),
    signature: z.string().regex(BASE64URL_PATTERN),
    payload: z.object({
        schemaVersion: z.literal(1),
        receiptId: z.string().regex(RECEIPT_ID_PATTERN),
        marketplaceUserId: nonemptyText.max(80),
        issuedAt: receiptTimestamp,
        release: z.object({
            releaseId: z.string().regex(RELEASE_ID_PATTERN),
            pluginId: nonemptyText,
            version: nonemptyText,
            archiveSha256: receiptHash,
            packageTreeSha256: receiptHash.nullable(),
            manifestSha256: receiptHash.nullable(),
            authoritySha256: receiptHash.nullable(),
        }),
        coverage: z.object({ kind: coverageKind, grantId: nonemptyText.max(80), until: receiptTimestamp }),
    }),
});

function parseAcquisitionReceipt(value: unknown): PluginAcquisitionReceipt | null {
    // The signature covers the original payload, including fields added by a newer marketplace.
    return acquisitionReceiptSchema.safeParse(value).success ? value as PluginAcquisitionReceipt : null;
}

function parseReceiptKeys(value: unknown): readonly RemoteReceiptKey[] | null {
    if (!isRecord(value) || !Array.isArray(value.keys)) return null;
    const keys: RemoteReceiptKey[] = [];
    const seen = new Set<string>();
    for (const entry of value.keys) {
        if (!isRecord(entry)) return null;
        const jwk = entry.publicKeyJwk;
        if (
            typeof entry.keyId !== 'string' ||
            !RECEIPT_KEY_ID_PATTERN.test(entry.keyId) ||
            seen.has(entry.keyId) ||
            entry.algorithm !== 'ed25519' ||
            (entry.status !== 'active' &&
                entry.status !== 'retired' &&
                entry.status !== 'compromised') ||
            !isRecord(jwk) ||
            jwk.kty !== 'OKP' ||
            jwk.crv !== 'Ed25519' ||
            typeof jwk.x !== 'string' ||
            !/^[A-Za-z0-9_-]{43}$/.test(jwk.x)
        ) {
            return null;
        }
        seen.add(entry.keyId);
        keys.push({
            keyId: entry.keyId,
            algorithm: 'ed25519',
            status: entry.status,
            publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x },
        });
    }
    return keys;
}

function fromBase64Url(value: string): Uint8Array | null {
    if (!BASE64URL_PATTERN.test(value)) return null;
    try {
        const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '='));
        return Uint8Array.from(binary, (character) => character.charCodeAt(0));
    } catch {
        return null;
    }
}

async function verifyAcquisitionReceipt(
    receipt: PluginAcquisitionReceipt,
    key: RemoteReceiptKey
): Promise<boolean> {
    const signature = fromBase64Url(receipt.signature);
    if (!signature) return false;
    try {
        const cryptoKey = await crypto.subtle.importKey(
            'jwk',
            key.publicKeyJwk as JsonWebKey,
            { name: 'Ed25519' },
            false,
            ['verify']
        );
        return await crypto.subtle.verify(
            { name: 'Ed25519' },
            cryptoKey,
            signature as unknown as BufferSource,
            new TextEncoder().encode(canonicalJson(receipt.payload)) as unknown as BufferSource
        );
    } catch {
        return false;
    }
}

export interface LibraryLinkTransport {
    start(input: {
        readonly label: string;
        readonly origin: string;
        readonly replace?: { readonly pairingId: string; readonly secret: string };
    }): Promise<TransportResult<StartedPairingPayload>>;
    poll(pairingId: string, secret: string): Promise<TransportResult<PolledPairingPayload>>;
    verify(token: string): Promise<TransportResult<LinkedSessionPayload>>;
    revoke(token: string): Promise<TransportResult<{ readonly revoked: true }>>;
    /** The linked account's purchases, for the local Library view (task 10.1). */
    entitlements(token: string, options?: LibraryEntitlementsOptions): Promise<TransportResult<RemoteLibraryEntitlements>>;
    /**
     * Record (idempotently) an acquisition for one exact release and return the
     * path its bytes may be fetched from. Never a download itself.
     */
    acquire(token: string, releaseId: string): Promise<TransportResult<RemoteAcquisition>>;
}

const RETRYABLE_CODES: readonly LibraryTransportFailureCode[] = [
    'central-unreachable',
    'rate-limited',
    'pairing-unavailable',
];

function failure(
    code: LibraryTransportFailureCode,
    message: string
): LibraryTransportFailure {
    return { code, message, retryable: RETRYABLE_CODES.includes(code) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(source: Record<string, unknown>, key: string): string | null {
    const value = source[key];
    return typeof value === 'string' && value.length > 0 ? value : null;
}

function positiveNumber(source: Record<string, unknown>, key: string): number | null {
    const value = source[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function parseLinkSummary(value: unknown): RemoteLinkSummary | null {
    if (!isRecord(value)) return null;
    const id = stringField(value, 'id');
    const label = stringField(value, 'label');
    const origin = stringField(value, 'origin');
    const status = stringField(value, 'status');
    const createdAt = stringField(value, 'createdAt');
    const expiresAt = stringField(value, 'expiresAt');
    const scopes =
        Array.isArray(value.scopes) && value.scopes.every((entry) => typeof entry === 'string')
            ? (value.scopes as string[])
            : null;
    if (!id || !label || !origin || !status || !createdAt || !expiresAt || !scopes) return null;
    if (status !== 'active' && status !== 'revoked') return null;
    const revokedAt =
        value.revokedAt === null || typeof value.revokedAt === 'string' ? value.revokedAt : null;
    return { id, label, origin, status, scopes, createdAt, expiresAt, revokedAt };
}

function parseLinkedUser(value: unknown): RemoteLinkedUser | null {
    if (!isRecord(value)) return null;
    const id = stringField(value, 'id');
    if (!id) return null;
    const displayName = stringField(value, 'displayName');
    return { id, ...(displayName ? { displayName } : {}) };
}

function parseStartedPairing(value: unknown, marketplaceOrigin: string): StartedPairingPayload | null {
    if (!isRecord(value)) return null;
    const pairing = value.pairing;
    if (!isRecord(pairing)) return null;
    const pairingId = stringField(pairing, 'id');
    const code = stringField(pairing, 'code');
    const verificationUrl = stringField(pairing, 'verificationUrl');
    const expiresAt = stringField(pairing, 'expiresAt');
    const retryAfterMs = positiveNumber(value, 'retryAfterMs');
    const secret = stringField(value, 'secret');
    if (!pairingId || !PAIRING_ID_PATTERN.test(pairingId)) return null;
    if (!code || !CODE_PATTERN.test(code)) return null;
    if (!expiresAt || retryAfterMs === null || !secret) return null;
    // The URL is presented to the user as "Open the marketplace", so it must be
    // this deployment's configured origin's own verification page — not any
    // http(s) string an upstream response happens to contain.
    if (!verificationUrl) return null;
    let parsedUrl: URL;
    try {
        parsedUrl = new URL(verificationUrl);
    } catch {
        return null;
    }
    if (parsedUrl.origin !== marketplaceOrigin) return null;
    if (parsedUrl.pathname !== '/link') return null;
    if (parsedUrl.searchParams.get('code') !== code) return null;
    return {
        pairingId,
        code,
        verificationUrl: parsedUrl.toString(),
        expiresAt,
        retryAfterMs,
        secret,
    };
}

function parsePolledPairing(value: unknown): PolledPairingPayload | null {
    if (!isRecord(value)) return null;
    const pairing = value.pairing;
    if (!isRecord(pairing)) return null;
    const status = stringField(pairing, 'status');
    const expiresAt = stringField(pairing, 'expiresAt');
    const retryAfterMs = positiveNumber(pairing, 'retryAfterMs');
    if (
        !status ||
        !['pending', 'approved', 'denied', 'consumed', 'expired', 'canceled'].includes(status) ||
        !expiresAt ||
        retryAfterMs === null
    ) {
        return null;
    }
    const token = stringField(value, 'token');
    if (token !== null && !TOKEN_PATTERN.test(token)) return null;
    const link = value.link === undefined ? undefined : parseLinkSummary(value.link);
    if (value.link !== undefined && !link) return null;
    const user = value.user === undefined ? undefined : parseLinkedUser(value.user);
    if (value.user !== undefined && !user) return null;
    if (token && (!link || !user)) return null;
    return {
        status: status as RemotePairingStatus,
        expiresAt,
        retryAfterMs,
        ...(token ? { token } : {}),
        ...(link ? { link } : {}),
        ...(user ? { user } : {}),
    };
}

function parseLinkedSession(value: unknown): LinkedSessionPayload | null {
    if (!isRecord(value)) return null;
    const link = parseLinkSummary(value.link);
    const user = parseLinkedUser(value.user);
    const scopes =
        Array.isArray(value.scopes) && value.scopes.every((entry) => typeof entry === 'string')
            ? (value.scopes as string[])
            : null;
    if (!link || !user || !scopes) return null;
    return { link, user, scopes };
}

/**
 * Nitro serializes `createError` as `{ statusCode, statusMessage, message,
 * data: { error: { code, … } } }`. Reading only one shape would silently turn
 * precise states (account deleted, link revoked) into generic rejections.
 */
function errorCodeFrom(body: unknown): string | null {
    if (!isRecord(body)) return null;
    const data = body.data;
    if (isRecord(data) && isRecord(data.error) && typeof data.error.code === 'string') {
        return data.error.code;
    }
    if (isRecord(body.error) && typeof body.error.code === 'string') return body.error.code;
    if (typeof body.statusMessage === 'string' && body.statusMessage.length > 0) return body.statusMessage;
    return null;
}

function mapHttpFailure(status: number, code: string | null): LibraryTransportFailure {
    if (status === 401) {
        if (code === 'link-revoked') return failure('link-revoked', 'The marketplace revoked this link.');
        if (code === 'link-expired') return failure('link-expired', 'The marketplace link expired.');
        return failure('link-invalid', 'The marketplace did not accept this credential.');
    }
    if (status === 403 && code === 'account-restricted') {
        return failure('account-restricted', 'The marketplace account is restricted.');
    }
    if (status === 403 && code === 'account-deleted') {
        return failure('account-deleted', 'The marketplace account was deleted.');
    }
    if (status === 404 && code === 'pairing-not-found') {
        return failure('pairing-not-found', 'The marketplace no longer knows this pairing.');
    }
    if (status === 429) {
        return failure('rate-limited', 'The marketplace asked to slow down.');
    }
    if (status === 503) {
        return failure('pairing-unavailable', 'The marketplace cannot pair right now.');
    }
    if (status >= 500) {
        return failure('central-unreachable', 'The marketplace is unavailable right now.');
    }
    return failure('central-rejected', 'The marketplace rejected the request.');
}

/**
 * Reads at most `limit` bytes from the body stream. `response.text()` would
 * buffer an arbitrarily large body before the length check, so the limit is
 * enforced while reading. Returns null when the limit is exceeded.
 */
async function readBoundedText(response: Response, limit: number): Promise<string | null> {
    const body = response.body;
    if (!body) {
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength > limit) return null;
        return new TextDecoder().decode(buffer);
    }
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let received = 0;
    let text = '';
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            received += value.byteLength;
            if (received > limit) {
                await reader.cancel().catch(() => undefined);
                return null;
            }
            text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
        return text;
    } finally {
        reader.releaseLock();
    }
}

const entitlementsSchema = z.object({
    plus: z.object({
        status: z.enum(['active', 'none', 'ended']),
        until: z.string().nullable(),
    }),
    pluginCoverage: z.array(z.object({
        pluginId: nonemptyText,
        until: nonemptyText,
        status: z.enum(['valid', 'refunded', 'withdrawn']),
    })),
    acquired: z.array(z.object({
        releaseId: nonemptyText,
        pluginId: nonemptyText,
        version: nonemptyText,
        archiveSha256: nonemptyText,
        coverageKind,
        coverageUntil: nonemptyText,
        acquiredAt: nonemptyText,
    })),
    acquiredCursor: nonemptyText.max(200).nullable().default(null),
    pluginCoverageCursor: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/).nullable().default(null),
});

/** Reject malformed listings and expose only the Library view fields. */
export function parseLibraryEntitlements(value: unknown): RemoteLibraryEntitlements | null {
    const result = entitlementsSchema.safeParse(value);
    return result.success ? result.data : null;
}

export function createHttpLibraryLinkTransport(
    config: Pick<LibraryLinkConfig, 'registryOrigin' | 'requestTimeoutMs'>
): LibraryLinkTransport {
    async function request<T>(
        path: string,
        init: { method: 'GET' | 'POST'; body?: unknown; headers?: Record<string, string> },
        parse: (value: unknown) => T | null,
        invalidMessage: string
    ): Promise<TransportResult<T>> {
        let response: Response;
        try {
            response = await fetch(`${config.registryOrigin}${path}`, {
                method: init.method,
                headers: {
                    accept: 'application/json',
                    ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
                    ...(init.headers ?? {}),
                },
                ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
                signal: AbortSignal.timeout(config.requestTimeoutMs),
                redirect: 'error',
            });
        } catch {
            return {
                ok: false,
                failure: failure('central-unreachable', 'The marketplace could not be reached.'),
            };
        }

        const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
        if (text === null) {
            return {
                ok: false,
                failure: failure('invalid-response', 'The marketplace response was too large.'),
            };
        }

        let parsed: unknown = null;
        try {
            parsed = text.length > 0 ? JSON.parse(text) : null;
        } catch {
            parsed = null;
        }

        if (!response.ok) {
            return { ok: false, failure: mapHttpFailure(response.status, errorCodeFrom(parsed)) };
        }
        if (parsed === null) {
            return {
                ok: false,
                failure: failure('invalid-response', 'The marketplace response was not valid JSON.'),
            };
        }
        const value = parse(parsed);
        return value === null
            ? { ok: false, failure: failure('invalid-response', invalidMessage) }
            : { ok: true, value };
    }

    return {
        async start(input) {
            return request('/api/v1/connect/pairings', {
                method: 'POST',
                body: {
                    label: input.label,
                    origin: input.origin,
                    ...(input.replace ? { replace: input.replace } : {}),
                },
            }, (value) => parseStartedPairing(value, config.registryOrigin),
                'The marketplace sent an unexpected pairing response.');
        },

        async poll(pairingId, secret) {
            if (!PAIRING_ID_PATTERN.test(pairingId)) {
                return {
                    ok: false,
                    failure: failure('pairing-not-found', 'This pairing is unknown or was replaced.'),
                };
            }
            return request(`/api/v1/connect/pairings/${pairingId}/poll`, {
                method: 'POST',
                headers: { 'x-or3-pairing-secret': secret },
            }, parsePolledPairing,
                'The marketplace sent an unexpected pairing state.');
        },

        async verify(token) {
            return request('/api/v1/library/session', {
                method: 'GET',
                headers: { 'x-or3-library-token': token },
            }, parseLinkedSession,
                'The marketplace sent an unexpected session response.');
        },

        async entitlements(token, options = {}) {
            const query = new URLSearchParams();
            for (const name of ['acquiredCursor', 'pluginCoverageCursor', 'releaseId'] as const) {
                if (options[name]) query.set(name, options[name]);
            }
            return request(`/api/v1/library/entitlements${query.size ? `?${query}` : ''}`, {
                method: 'GET',
                headers: { 'x-or3-library-token': token },
            }, parseLibraryEntitlements,
                'The marketplace sent an unexpected Library response.');
        },

        async acquire(token, releaseId) {
            const result = await request('/api/v1/library/acquisitions', {
                method: 'POST',
                headers: { 'x-or3-library-token': token },
                body: { releaseId },
            }, parseRemoteAcquisition,
                'The marketplace sent an unexpected acquisition response.');
            if (!result.ok) return result;
            const parsed = result.value;
            if (parsed.releaseId !== releaseId) {
                return {
                    ok: false,
                    failure: failure(
                        'invalid-response',
                        'The marketplace confirmed a different release than the one requested.'
                    ),
                };
            }
            // Key status is security-sensitive and the public endpoint has no
            // signed freshness envelope. Re-fetch it for every acquisition.
            const keys = await request(
                '/api/v1/catalog/trust/receipt-keys', { method: 'GET' }, parseReceiptKeys,
                'The marketplace sent an unexpected receipt-key response.'
            );
            if (!keys.ok) return keys;
            const key = keys.value.find((candidate) => candidate.keyId === parsed.receipt.keyId);
            if (!key || compromisedReceiptKey(key, keys.value) || !(await verifyAcquisitionReceipt(parsed.receipt, key))) {
                return {
                    ok: false,
                    failure: failure(
                        'invalid-response',
                        'The marketplace returned an untrusted acquisition receipt.'
                    ),
                };
            }
            return { ok: true, value: parsed };
        },

        async revoke(token) {
            return request('/api/v1/library/session/revoke', {
                method: 'POST',
                headers: { 'x-or3-library-token': token },
            }, value => isRecord(value) && value.revoked === true ? { revoked: true as const } : null,
                'The marketplace did not confirm the revocation.');
        },
    };
}
