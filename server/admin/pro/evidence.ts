import { chmod, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import { EXTENSIONS_BASE_DIR } from '../extensions/paths';
import { sha256FileIdentity, type ResolvedRelease } from '../../utils/plugins/acquisition/registry-client';
import type { siteAcquisition } from '../../utils/plugins/acquisition/release-verify';
import type { SiteProAccess } from '~~/shared/pro/releases';

type Receipt = z.infer<typeof siteAcquisition>['receipt'];

// Review and installation use separate siteAccessFor instances. Keep the verified
// receipt tied to the exact in-process resolution and out of serialized operations.
const receipts = new WeakMap<ResolvedRelease, { receipt: Receipt; reviewProof: string }>();

export function rememberReceipt(resolved: ResolvedRelease, receipt: Receipt, reviewProof: string) {
    receipts.set(resolved, { receipt, reviewProof });
}

/** Preserve only the signed documents and exact ZIP. This never indicates approval. */
export async function retainEvidence(access: SiteProAccess, resolved: ResolvedRelease, archive: string) {
    const saved = receipts.get(resolved);
    const receipt = saved?.receipt;
    const { signature, ...unsigned } = resolved.document;
    if (
        !receipt ||
        saved.reviewProof !== access.reviewProof ||
        !signature ||
        receipt.payload.acquisitionId !== access.acquisitionId ||
        receipt.payload.siteId !== access.siteId ||
        receipt.payload.releaseId !== access.releaseId ||
        receipt.payload.envelopeDigest !== access.envelopeDigest
    )
        throw new Error('Missing verified Pro receipt');

    // Only the unsigned document is covered by the release signature. Never
    // persist additional transport fields from the detached signature object.
    const { algorithm, keyId, value } = signature;
    const release = { ...unsigned, signature: { algorithm, keyId, value } };
    const directory = join(EXTENSIONS_BASE_DIR, '.pro-evidence', receipt.payload.acquisitionId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(directory, '.saving-'));
    try {
        const zip = join(staging, 'package.zip');
        const evidence = join(staging, 'evidence.json');
        await copyFile(archive, zip);
        await chmod(zip, 0o600);
        if ((await sha256FileIdentity(zip)) !== receipt.payload.artifactDigest)
            throw new Error('Pro archive changed during backup');
        await writeFile(evidence, JSON.stringify({ receipt, release }), {
            mode: 0o600,
        });
        // Retries for the same immutable acquisition may repair an incomplete pair.
        await rename(zip, join(directory, 'package.zip'));
        await rename(evidence, join(directory, 'evidence.json'));
    } finally {
        await rm(staging, { recursive: true, force: true });
    }
}
