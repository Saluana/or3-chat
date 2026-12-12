/**
 * @module server/utils/plugins/acquisition/release-verify
 *
 * Purpose:
 * Verify the detached Ed25519 signature on a release metadata document against
 * the host's configured trust root, using the exact canonical bytes the
 * marketplace signs.
 *
 * Behavior:
 * - The signature is checked over `encodeReleaseMetadata(document without
 *   signature)`, so a single changed field invalidates it.
 * - An unknown key id, missing key material or malformed base64 verifies as
 *   `false`: this function never throws for bad input, and callers treat `false`
 *   as a refusal.
 *
 * Constraints:
 * - Public material only. The host never holds a release private key.
 *
 * Non-Goals:
 * - Trust-root provisioning and rotation (operator configuration).
 */

import { createHash, createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';
import { proSelection } from '~~/shared/shop/pro';

import {
    encodeAdvisoryDocument,
    encodeRegistryAdvisoryCheckpoint,
    encodeReleaseMetadata,
    type AdvisoryDocument,
    type RegistryAdvisoryCheckpoint,
    type ReleaseMetadataDocument,
} from '~~/shared/plugins/acquisition/release-metadata';

export interface TrustedReleaseKey {
    readonly keyId: string;
    readonly publicJwk: { readonly kty: string; readonly crv: string; readonly x: string };
}

function fromBase64(value: string): Uint8Array | null {
    try {
        const binary = atob(value);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
            bytes[index] = binary.charCodeAt(index);
        }
        return bytes;
    } catch {
        return null;
    }
}

/** The signed bytes: the canonical document with the signature removed. */
export function releaseMetadataSigningPayload(document: ReleaseMetadataDocument): Uint8Array {
    const { signature: _signature, ...unsigned } = document;
    return encodeReleaseMetadata(unsigned);
}

/** The signed bytes of an advisory: the canonical document without its signature. */
export function advisorySigningPayload(document: AdvisoryDocument): Uint8Array {
    return encodeAdvisoryDocument(document);
}

type RegistryDocument = ReleaseMetadataDocument | AdvisoryDocument | RegistryAdvisoryCheckpoint;
type VerificationKeys = { readonly trustRoot: readonly TrustedReleaseKey[] };
type SigningKey = { readonly keyId: string; readonly privateKeyBase64: string };

async function verifySignature<T extends RegistryDocument>(
    document: T,
    trustRoot: readonly TrustedReleaseKey[],
    encode: (document: T) => Uint8Array
): Promise<boolean> {
    const signature = document.signature;
    if (!signature || (signature.algorithm as unknown) !== 'ed25519') return false;

    const key = trustRoot.find((candidate) => candidate.keyId === signature.keyId);
    if (!key) return false;
    if (key.publicJwk.kty !== 'OKP' || key.publicJwk.crv !== 'Ed25519') return false;

    const bytes = fromBase64(signature.value);
    if (!bytes) return false;

    try {
        const publicKey = await crypto.subtle.importKey(
            'jwk',
            key.publicJwk as JsonWebKey,
            { name: 'Ed25519' },
            true,
            ['verify']
        );
        return await crypto.subtle.verify(
            { name: 'Ed25519' },
            publicKey,
            bytes as unknown as BufferSource,
            encode(document) as unknown as BufferSource
        );
    } catch {
        return false;
    }
}

/** Fixture tooling passes the private key explicitly; the host never signs documents. */
async function signForTest<T extends RegistryDocument>(
    document: T,
    key: SigningKey,
    encode: (document: T) => Uint8Array
): Promise<T> {
    const raw = fromBase64(key.privateKeyBase64);
    if (!raw) throw new Error('Invalid private key encoding');
    const privateKey = await crypto.subtle.importKey(
        'pkcs8',
        raw as unknown as ArrayBuffer,
        { name: 'Ed25519' },
        false,
        ['sign']
    );
    const signature = await crypto.subtle.sign(
        { name: 'Ed25519' },
        privateKey,
        encode(document) as unknown as BufferSource
    );
    let binary = '';
    for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte);
    return {
        ...document,
        signature: { keyId: key.keyId, algorithm: 'ed25519', value: btoa(binary) },
    };
}

export function verifyReleaseMetadataSignature(
    input: VerificationKeys & { readonly document: ReleaseMetadataDocument }
): Promise<boolean> {
    return verifySignature(input.document, input.trustRoot, releaseMetadataSigningPayload);
}

export function signReleaseMetadataForTest(
    input: SigningKey & { readonly document: ReleaseMetadataDocument }
): Promise<ReleaseMetadataDocument> {
    return signForTest(input.document, input, releaseMetadataSigningPayload);
}

export function verifyAdvisorySignature(
    input: VerificationKeys & { readonly document: AdvisoryDocument }
): Promise<boolean> {
    return verifySignature(input.document, input.trustRoot, advisorySigningPayload);
}

export function signAdvisoryForTest(
    input: SigningKey & { readonly document: AdvisoryDocument }
): Promise<AdvisoryDocument> {
    return signForTest(input.document, input, advisorySigningPayload);
}

export function verifyRegistryAdvisoryCheckpointSignature(
    input: VerificationKeys & { readonly checkpoint: RegistryAdvisoryCheckpoint }
): Promise<boolean> {
    return verifySignature(input.checkpoint, input.trustRoot, encodeRegistryAdvisoryCheckpoint);
}

export function signRegistryAdvisoryCheckpointForTest(
    input: SigningKey & { readonly checkpoint: RegistryAdvisoryCheckpoint }
): Promise<RegistryAdvisoryCheckpoint> {
    return signForTest(input.checkpoint, input, encodeRegistryAdvisoryCheckpoint);
}

const sha = z.string().regex(/^sha256-[a-f0-9]{64}$/);
const sitePayload = proSelection.pick({ siteId: true, acquisitionId: true, releaseId: true }).extend({
    schema: z.literal('or3-site-acquisition-v1'),
    issuer: z.string(),
    pluginId: z.string().min(1).max(128),
    version: z.string().min(1).max(64),
    artifactDigest: sha,
    sourceDigest: sha,
    envelopeDigest: z.string().regex(/^[a-f0-9]{64}$/),
    acquiredAt: z.string().datetime(),
}).strict();
const signed = z.object({
    algorithm: z.literal('ed25519'),
    keyId: z.string().min(1).max(64),
    signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
}).strict();
const replacement = signed.extend({
    payload: z.object({
        schema: z.literal('or3-site-replacement-v1'),
        original: sitePayload,
        originalKeyId: signed.shape.keyId,
        originalReceiptSha256: sha,
        replacementKeyId: signed.shape.keyId,
        replacedAt: z.string().datetime(),
    }).strict(),
});
export const siteAcquisition = z.object({
    receipt: signed.extend({ payload: sitePayload, replacement: replacement.optional() }),
    release: z.record(z.string(), z.unknown()),
}).strict();

export const receiptKeys = z.object({
    keys: z
        .array(
            z.object({
                keyId: z.string(),
                algorithm: z.literal('ed25519'),
                status: z.enum(['active', 'retired', 'compromised']),
                publicKeyJwk: z
                    .object({
                        kty: z.literal('OKP'),
                        crv: z.literal('Ed25519'),
                        x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
                    })
                    .strict(),
                createdAt: z.string().datetime(),
                retiredAt: z.string().datetime().nullable(),
            })
        )
        .max(256),
});

/** Independent of the personal Library schema and signing domain. */
export function verifySiteReceipt(
    { receipt, release }: z.infer<typeof siteAcquisition>,
    { keys }: z.infer<typeof receiptKeys>,
    expected: {
        issuer: string;
        siteId: string;
        releaseId: string;
        acquisitionId?: string;
    }
): boolean {
    const p = receipt.payload;
    const { signature: _signature, ...envelope } = release;
    const matches = keys.filter((k) => k.keyId === receipt.keyId);
    const key = matches[0];
    const issued = Date.parse(p.acquiredAt);
    if (
        !key ||
        matches.length !== 1 ||
        (key.status === 'compromised') !== !!receipt.replacement ||
        (key.status === 'active' && key.retiredAt !== null) ||
        (key.retiredAt !== null && issued >= Date.parse(key.retiredAt)) ||
        issued < Date.parse(key.createdAt) ||
        issued > Date.now() + 60_000 ||
        (key.status === 'retired' && (!key.retiredAt || issued >= Date.parse(key.retiredAt))) ||
        p.issuer !== expected.issuer ||
        p.siteId !== expected.siteId ||
        p.releaseId !== expected.releaseId ||
        (expected.acquisitionId !== undefined && p.acquisitionId !== expected.acquisitionId) ||
        envelope.publisherNamespace !== 'or3' ||
        envelope.releaseId !== p.releaseId ||
        envelope.pluginId !== p.pluginId ||
        envelope.version !== p.version ||
        typeof envelope.publishedAt !== 'string' ||
        !(Date.parse(envelope.publishedAt) <= issued) ||
        envelope.archiveSha256 !== p.artifactDigest ||
        envelope.sourceSha256 !== p.sourceDigest ||
        createHash('sha256').update(encodeReleaseMetadata(envelope)).digest('hex') !== p.envelopeDigest
    )
        return false;
    try {
        const { replacement: proof, ...original } = receipt;
        if (!validSignature(original, key.publicKeyJwk)) return false;
        if (!proof) return true;

        const attestation = proof.payload;
        const at = Date.parse(attestation.replacedAt);
        const signers = keys.filter((k) => k.keyId === proof.keyId);
        const signer = signers[0];
        return !!signer && signers.length === 1 &&
            signer.status !== 'compromised' &&
            !keys.some((k) => k.status === 'compromised' && k.publicKeyJwk.x === signer.publicKeyJwk.x) &&
            at >= issued && at <= Date.now() + 60_000 && at >= Date.parse(signer.createdAt) &&
            (signer.status === 'active' ? signer.retiredAt === null :
                !!signer.retiredAt && at < Date.parse(signer.retiredAt)) &&
            attestation.originalKeyId === original.keyId &&
            attestation.replacementKeyId === signer.keyId &&
            attestation.originalReceiptSha256 ===
                'sha256-' + createHash('sha256').update(encodeReleaseMetadata(original)).digest('hex') &&
            Buffer.from(encodeReleaseMetadata(attestation.original)).equals(encodeReleaseMetadata(p)) &&
            validSignature(proof, signer.publicKeyJwk);
    } catch {
        return false;
    }
}

function validSignature(
    document: { signature: string; payload: { schema: string } },
    publicKey: z.infer<typeof receiptKeys>['keys'][number]['publicKeyJwk']
) {
    const bytes = Buffer.from(document.signature, 'base64url');
    return bytes.toString('base64url') === document.signature && verify(
        null,
        Buffer.concat([Buffer.from(document.payload.schema + '\n'), encodeReleaseMetadata(document.payload)]),
        createPublicKey({ format: 'jwk', key: publicKey }),
        bytes
    );
}
