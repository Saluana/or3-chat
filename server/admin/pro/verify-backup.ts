import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPackageZip } from '@or3/plugin-sdk/package-archive';
import { parseReleaseMetadata } from '~~/shared/plugins/acquisition/release-metadata';
import { PluginPackagePointerStore } from '../plugins/package-pointer-store';
import { ImmutablePluginPackageStore } from '../plugins/package-store';
import { SitePluginPolicyStore } from '../plugins/site-policy';
import { verifyPackageTree } from '../plugins/package-tree';
import type { AcquisitionConfig } from '../../utils/plugins/acquisition/config';
import {
    receiptKeys,
    siteAcquisition,
    verifyReleaseMetadataSignature,
    verifySiteReceipt,
} from '../../utils/plugins/acquisition/release-verify';

async function boundedFile(path: string, limit: number) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > limit) throw new Error('Invalid backup file or size');
        return await file.readFile();
    } finally {
        await file.close();
    }
}

/** Historical identity only. Never writes a pointer, grants permissions or executes a package. */
export async function verifyProBackup(input: {
    directory: string;
    config: Pick<AcquisitionConfig, 'registryOrigin' | 'releaseKeys' | 'maxArtifactBytes'>;
    receiptKeyFile: string;
    siteId: string;
    acquisitionId: string;
    releaseId: string;
    installedRoot?: string;
}) {
    const { directory, config, installedRoot } = input;
    const evidence = siteAcquisition.parse(
        JSON.parse((await boundedFile(join(directory, 'evidence.json'), 128 * 1024)).toString('utf8'))
    );
    const keys = receiptKeys.parse(
        JSON.parse((await boundedFile(input.receiptKeyFile, 128 * 1024)).toString('utf8'))
    );
    const { document } = parseReleaseMetadata(evidence.release);
    if (
        !config.registryOrigin ||
        !document ||
        !verifySiteReceipt(evidence, keys, {
            issuer: config.registryOrigin,
            siteId: input.siteId,
            releaseId: input.releaseId,
            acquisitionId: input.acquisitionId,
        }) ||
        !(await verifyReleaseMetadataSignature({
            document,
            trustRoot: config.releaseKeys,
        }))
    )
        throw new Error('Untrusted Pro acquisition or release');

    const bytes = await boundedFile(join(directory, 'package.zip'), config.maxArtifactBytes);
    if ('sha256-' + createHash('sha256').update(bytes).digest('hex') !== document.archiveSha256)
        throw new Error('Pro archive digest mismatch');

    const { pluginId, version, packageTreeSha256, manifestSha256 } = document;
    const scratch = await mkdtemp(join(tmpdir(), 'or3-pro-check-'));
    try {
        await readPackageZip(bytes, { extractDirectory: scratch });
        const tree = await verifyPackageTree(scratch, {
            expectedDigest: packageTreeSha256,
        });
        const manifest: unknown = JSON.parse(
            await readFile(join(scratch, 'or3.manifest.json'), 'utf8')
        );
        if (
            tree.manifestVersion !== 2 ||
            tree.manifestDigest !== manifestSha256 ||
            tree.manifestId !== pluginId ||
            !manifest ||
            typeof manifest !== 'object' ||
            !('version' in manifest) ||
            manifest.version !== version
        )
            throw new Error('Pro manifest mismatch');
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }

    if (installedRoot !== undefined) {
        const store = new ImmutablePluginPackageStore(installedRoot);
        const pointer = await new PluginPackagePointerStore(installedRoot, store).readPointer(pluginId);
        const approval = (await new SitePluginPolicyStore(installedRoot).read(pluginId))?.approvedRelease;
        if (
            approval?.distribution !== 'site-pro' ||
            approval.releaseId !== document.releaseId ||
            approval.version !== version ||
            approval.authoritySha256 !== document.authoritySha256 ||
            approval.packageTreeSha256 !== packageTreeSha256 ||
            pointer?.current?.packageDigest !== packageTreeSha256 ||
            pointer.current.manifestDigest !== manifestSha256 ||
            (await store.verifyStoredPackage(pluginId, packageTreeSha256)).manifestDigest !== manifestSha256
        )
            throw new Error('Installed package differs from Pro backup');
    }
    return {
        pluginId,
        version,
        releaseId: document.releaseId,
        packageTreeSha256,
        archiveSha256: document.archiveSha256,
    };
}
