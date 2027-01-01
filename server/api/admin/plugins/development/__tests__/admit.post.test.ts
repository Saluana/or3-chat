import { developmentEvent, eligibilityMock, resetDevelopmentHost } from './development-route.fixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { buildProvenanceSha256, hashSnapshotEntries } from '@or3/plugin-sdk/candidate';
import { encodeFileZip } from '@or3/plugin-sdk/package-archive';

/**
 * The admission boundary fails closed: an ineligible host, a malformed
 * receipt, or bytes that do not match the receipt are refused before any
 * candidate state changes. The ordinary raw-upload policy is untouched.
 */
const rateLimitMock = vi.fn(async () => true);
const recordMock = vi.fn(async () => undefined);
const prepareMock = vi.fn(async (): Promise<Record<string, unknown>> => ({
    status: 'blocked',
    pointerUnchanged: true,
    stage: 'grants',
    codes: ['grant-review-required'],
}));
const readPackageZipMock = vi.fn<() => Promise<{ digest: string; entries: number; extractedRoot: null }>>(async () => {
    throw new Error('not a package archive');
});

vi.mock('../../../../../admin/plugins/workspace-plugin-store', () => ({
    getPluginGrantReview: async () => grantReviewMock(),
    setPluginGrantReview: async () => setGrantReviewMock(),
}));

const grantReviewMock = vi.fn(async () => ({ status: 'unreviewed', requestedGrants: [] }));
const setGrantReviewMock = vi.fn(async () => ({ status: 'current', requestedGrants: [] }));

vi.mock('../../../../../admin/plugins/package-operation-support', () => ({
    pluginPackageServices: () => ({
        packages: {},
        pointers: { readPointer: async () => null },
        migration: { getStateVersion: async () => 1 },
        candidates: { prepare: () => prepareMock() },
    }),
    // The tree-derived review identity matches a genuine receipt's authority
    // digest now that SDK, host and marketplace share one derivation.
    packageGrantCandidate: async () => ({
        requestedGrants: ['settings.read'],
        releaseId: null,
        packageDigest: `sha256-${'a'.repeat(64)}`,
        authoritySha256: `sha256-${'d'.repeat(64)}`,
        authority: null,
    }),
}));

vi.mock('../../../../../admin/extensions/extension-manager', () => ({
    listInstalledExtensions: async () => [],
}));

vi.mock('../../../../../admin/plugins/package-tree', () => ({
    verifyPackageTree: async () => ({
        digest: `sha256-${'a'.repeat(64)}`,
        manifestDigest: `sha256-${'b'.repeat(64)}`,
    }),
}));

vi.mock('@or3/plugin-sdk/package-archive', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    readPackageZip: () => readPackageZipMock(),
}));

vi.mock('../../../../../admin/plugins/package-route-catalog', () => ({
    PluginPackageRouteCatalog: class {
        async listSelected() {
            return [];
        }
    },
}));

vi.mock('../../../../../admin/plugins/v2-host-capabilities', () => ({
    OR3_PLUGIN_V2_HOST_CAPABILITIES: {},
}));

vi.mock('../../../../../utils/plugins/acquisition/release-metadata', () => ({
    acquisitionProfileRequirement: () => null,
}));

vi.mock('../../../../../utils/plugins/acquisition/config', () => ({
    DEFAULT_MAX_ARTIFACT_BYTES: 128 * 1024 * 1024,
}));

vi.mock('../../../../../utils/rate-limit', () => ({
    checkRateLimit: () => rateLimitMock(),
}));

vi.mock('../../../../../admin/plugins/local-admission', () => ({
    LOCAL_ADMISSION_PROVENANCE: 'local-development',
    recordLocalAdmission: () => recordMock(),
    upgradeLocalAdmissionDigest: async () => undefined,
}));

import handler from '../admit.post';

function sha256Hex(bytes: Uint8Array): string {
    return `sha256-${createHash('sha256').update(bytes).digest('hex')}`;
}

const PACKAGE_BYTES = Buffer.from('candidate-package-bytes');
const SOURCE_BYTES = Buffer.from('candidate-source-bytes');

function receiptFor(overrides: Record<string, unknown> = {}) {
    const source = { revision: 'abc123', dirty: false };
    const build = {
        bunVersion: 'bun-1.3.6',
        sdkVersion: '2.0.0',
        sdkArtifactSha256: `sha256-${'e'.repeat(64)}` as `sha256-${string}`,
        lockfileSha256: null,
        command: 'or3-plugin candidate . --out candidate',
    };
    return {
        schemaVersion: 1,
        pluginId: 'or3.sample-utility',
        version: '0.2.0',
        profile: 'or3-portable-client-v1',
        archiveSha256: sha256Hex(PACKAGE_BYTES),
        packageTreeSha256: `sha256-${'a'.repeat(64)}`,
        manifestSha256: `sha256-${'b'.repeat(64)}`,
        sourceSha256: sha256Hex(SOURCE_BYTES),
        authoritySha256: `sha256-${'d'.repeat(64)}`,
        buildProvenanceSha256: buildProvenanceSha256(source, build),
        requiredHostFeatures: ['or3-portable-client-v1'],
        source,
        build,
        ...overrides,
    };
}

function partsFor(receipt: unknown) {
    return [
        { name: 'package', data: PACKAGE_BYTES },
        { name: 'source', data: SOURCE_BYTES },
        { name: 'receipt', data: Buffer.from(JSON.stringify(receipt)) },
        { name: 'workspaceId', data: Buffer.from('ws-1') },
    ];
}

/** Parts with a well-formed source snapshot, so the flow reaches package verification. */
function verifiableParts(receipt: unknown) {
    const entries = [{ path: 'client.mjs', bytes: Buffer.from('export default 1;\n') }];
    const receiptWithSource = {
        ...(receipt as Record<string, unknown>),
        sourceSha256: hashSnapshotEntries(entries),
    };
    return [
        { name: 'package', data: PACKAGE_BYTES },
        { name: 'source', data: Buffer.from(encodeFileZip(entries)) },
        { name: 'receipt', data: Buffer.from(JSON.stringify(receiptWithSource)) },
        { name: 'workspaceId', data: Buffer.from('ws-1') },
    ];
}

function acceptPackageZip() {
    readPackageZipMock.mockResolvedValueOnce({
        digest: `sha256-${'a'.repeat(64)}`,
        entries: 3,
        extractedRoot: null,
    });
}

function admit(parts: { name?: string; data: unknown }[] | null = null) {
    return handler(developmentEvent({ parts }));
}

beforeEach(() => {
    prepareMock.mockReset();
    grantReviewMock.mockReset();
    setGrantReviewMock.mockReset();
    resetDevelopmentHost();
    rateLimitMock.mockReset().mockResolvedValue(true);
    recordMock.mockReset().mockResolvedValue(undefined);
    readPackageZipMock.mockReset().mockRejectedValue(new Error('not a package archive'));
});

describe('development admission boundary', () => {
    it('rejects an ineligible host before reading uploads', async () => {
        eligibilityMock.mockReturnValue({ eligible: false, reasons: ['production-build'], profileRoot: null });
        await expect(admit()).rejects.toMatchObject({
            statusCode: 403,
            data: { code: 'development-host-ineligible' },
        });
        expect(recordMock).not.toHaveBeenCalled();
    });

    it('rejects a malformed receipt', async () => {
        const parts = partsFor({ schemaVersion: 1, pluginId: 'nope' });
        await expect(admit(parts)).rejects.toMatchObject({
            statusCode: 400,
            data: { code: 'candidate-receipt-invalid' },
        });
    });

    it('rejects non-portable profiles', async () => {
        const parts = partsFor(receiptFor({ profile: 'or3-trusted-host-v1' }));
        await expect(admit(parts)).rejects.toMatchObject({
            statusCode: 422,
            data: { code: 'candidate-profile-unsupported' },
        });
    });

    it('rejects package bytes that do not match the receipt', async () => {
        const parts = partsFor(receiptFor({ archiveSha256: `sha256-${'f'.repeat(64)}` }));
        await expect(admit(parts)).rejects.toMatchObject({
            statusCode: 422,
            data: { code: 'candidate-archive-mismatch' },
        });
    });

    it('rejects source bytes that do not match the receipt', async () => {
        const parts = partsFor(receiptFor({ sourceSha256: `sha256-${'f'.repeat(64)}` }));
        await expect(admit(parts)).rejects.toMatchObject({
            statusCode: 422,
            data: { code: 'candidate-source-mismatch' },
        });
    });

    it('refuses a receipt whose authority understates the package bytes', async () => {
        acceptPackageZip();
        const parts = verifiableParts(receiptFor({ authoritySha256: `sha256-${'0'.repeat(64)}` }));
        await expect(admit(parts)).rejects.toMatchObject({
            statusCode: 422,
            data: { code: 'candidate-authority-mismatch' },
        });
        expect(recordMock).not.toHaveBeenCalled();
    });

    it('refuses source archive bytes that do not match a schema 2 receipt', async () => {
        const receipt = receiptFor({ schemaVersion: 2, sourceArchiveSha256: `sha256-${'0'.repeat(64)}` });
        const parts = verifiableParts(receipt);
        await expect(admit(parts)).rejects.toMatchObject({
            statusCode: 422,
            data: { code: 'candidate-source-archive-mismatch' },
        });
        expect(recordMock).not.toHaveBeenCalled();
    });

    it('refuses archives that fail canonical verification', async () => {
        // A well-formed source snapshot lets the flow reach package
        // verification, where the garbage package bytes are refused.
        const parts = verifiableParts(receiptFor());
        await expect(admit(parts)).rejects.toMatchObject({
            statusCode: 422,
            data: { code: 'candidate-verification-failed' },
        });
        expect(recordMock).not.toHaveBeenCalled();
    });

    it('requires all three files together', async () => {
        const parts = [{ name: 'package', data: PACKAGE_BYTES }];
        await expect(admit(parts)).rejects.toMatchObject({ statusCode: 400 });
    });

    it('reports denied authority without recording provenance', async () => {
        acceptPackageZip();
        const parts = verifiableParts(receiptFor());
        const result = (await admit(parts)) as { ok: boolean; stage: string; codes: readonly string[] };
        expect(result.ok).toBe(false);
        expect(result.stage).toBe('grants');
        expect(result.codes).toEqual(['grant-review-required']);
        expect(recordMock).not.toHaveBeenCalled();
    });

    it('records explicit digest-bound approval, then stages the candidate', async () => {
        acceptPackageZip();
        prepareMock.mockResolvedValueOnce({
            status: 'candidate-stored',
            pointerUnchanged: false,
            stored: {
                digest: `sha256-${'a'.repeat(64)}`,
                verification: { manifestDigest: `sha256-${'b'.repeat(64)}` },
            },
            pointer: { revision: 1 },
        });
        const receipt = receiptFor();
        const approvalParts = [
            ...verifiableParts(receipt),
            { name: 'approvedGrants', data: Buffer.from(JSON.stringify(['settings.read'])) },
            { name: 'expectedPackageDigest', data: Buffer.from(receipt.packageTreeSha256 as string) },
            // The echoed authority is the tree-derived review identity the
            // blocked response returned, which equals the genuine receipt digest.
            { name: 'expectedAuthoritySha256', data: Buffer.from(`sha256-${'d'.repeat(64)}`) },
        ];
        const result = (await admit(approvalParts)) as { ok: boolean; packageDigest: string; provenance: string };
        expect(result.ok).toBe(true);
        expect(result.provenance).toBe('local-development');
        expect(setGrantReviewMock).toHaveBeenCalledOnce();
        expect(recordMock).toHaveBeenCalledOnce();
    });
});
