import { developmentEvent, eligibilityMock, resetDevelopmentHost } from './development-route.fixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Verification receipts bind one local candidate to its canary evidence and
 * host. They are labeled developer-supplied and never stand in for trusted
 * validation.
 */
const admissionMock = vi.fn();
const evidencePathMock = vi.fn();

vi.mock('../../../../../admin/plugins/package-operation-support', () => ({
    pluginPackageServices: () => ({
        canary: { evidencePath: () => evidencePathMock() },
    }),
}));

vi.mock('../../../../../admin/plugins/local-admission', () => ({
    readLocalAdmission: () => admissionMock(),
}));

import handler from '../verification.post';

const DIGEST = `sha256-${'a'.repeat(64)}`;
let evidenceDir = '';

function verify(input: { scope: string; attestedInteraction?: boolean } = { scope: 'runtime-canary' }) {
    return handler(developmentEvent({
        body: { pluginId: 'or3.sample-utility', packageDigest: DIGEST, ...input },
    }));
}

function admission(schemaVersion: number) {
    return {
        schemaVersion,
        pluginId: 'or3.sample-utility',
        packageDigest: DIGEST,
        receiptSha256: 'sha256-' + 'e'.repeat(64),
        admittedAt: new Date(0).toISOString(),
    };
}

afterEach(() => {
    if (evidenceDir) rmSync(evidenceDir, { recursive: true, force: true });
    evidenceDir = '';
});

function passedEvidence() {
    return JSON.stringify({
        schemaVersion: 2,
        pluginId: 'or3.sample-utility',
        workspaceId: 'ws-1',
        packageDigest: DIGEST,
        server: { status: 'passed' },
        client: { status: 'passed' },
    });
}

beforeEach(() => {
    resetDevelopmentHost();
    admissionMock.mockReset().mockResolvedValue(admission(2));
    evidenceDir = mkdtempSync(join(tmpdir(), 'or3-verification-'));
    const evidencePath = join(evidenceDir, 'evidence.json');
    writeFileSync(evidencePath, passedEvidence());
    evidencePathMock.mockReset().mockReturnValue(evidencePath);
});

describe('development verification receipts', () => {
    it('exports a canary-bound receipt labeled developer-supplied', async () => {
        const result = (await verify()) as {
            ok: boolean;
            developerSupplied: boolean;
            trustedEvidence: boolean;
            receipt: Record<string, unknown>;
        };
        expect(result.ok).toBe(true);
        expect(result.developerSupplied).toBe(true);
        expect(result.trustedEvidence).toBe(false);
        expect(result.receipt).toMatchObject({
            schemaVersion: 1,
            candidateReceiptSha256: `sha256-${'e'.repeat(64)}`,
            scope: 'runtime-canary',
            outcome: 'passed',
        });
        expect(String(result.receipt.hostBuild)).toContain('development');
        expect(Array.isArray(result.receipt.hostFeatures)).toBe(true);
    });

    it('issues interaction receipts only with explicit attestation', async () => {
        const scope = 'recorded-interaction-check';
        await expect(verify({ scope })).rejects.toMatchObject({
            statusCode: 400,
            data: { code: 'interaction-attestation-required' },
        });
        const result = (await verify({ scope, attestedInteraction: true })) as { receipt: Record<string, unknown> };
        expect(result.receipt.scope).toBe('recorded-interaction-check');
    });

    it('refuses signed-catalog packages and missing canary evidence', async () => {
        admissionMock.mockResolvedValue(null);
        await expect(verify()).rejects.toMatchObject({
            statusCode: 404,
            data: { code: 'not-a-development-candidate' },
        });
        admissionMock.mockResolvedValue(admission(2));
        writeFileSync(join(evidenceDir, 'evidence.json'), JSON.stringify({ server: { status: 'blocked' } }));
        await expect(verify()).rejects.toMatchObject({
            statusCode: 409,
            data: { code: 'canary-evidence-required' },
        });
    });

    it('refuses export for pre-canonical (schema 1) admissions', async () => {
        admissionMock.mockResolvedValue(admission(1));
        await expect(verify()).rejects.toMatchObject({
            statusCode: 409,
            data: { code: 'receipt-hash-legacy' },
        });
    });

    it('rejects ineligible hosts', async () => {
        eligibilityMock.mockReturnValue({ eligible: false, reasons: ['production-build'], profileRoot: null });
        await expect(verify()).rejects.toMatchObject({ statusCode: 403 });
    });
});
