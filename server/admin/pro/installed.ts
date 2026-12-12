import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { encodeReleaseMetadata } from '~~/shared/plugins/acquisition/release-metadata';
import type { InstalledProVersion } from '~~/shared/pro/compatibility';
import { proSelection } from '~~/shared/shop/pro';
import { EXTENSIONS_BASE_DIR } from '../extensions/paths';
import { PluginPackagePointerStore } from '../plugins/package-pointer-store';
import { SitePluginPolicyStore, type ApprovedSiteRelease } from '../plugins/site-policy';
import { siteAcquisition } from '../../utils/plugins/acquisition/release-verify';

// Match local identity only. This summary never authorizes installation or certifies a backup.
export async function installedProVersions(siteId: string, root = EXTENSIONS_BASE_DIR) {
    const pointers = new PluginPackagePointerStore(root);
    const local = new Map<string, InstalledProVersion>();
    const approvals = new Map<string, ApprovedSiteRelease>();
    for (const { pluginId, approvedRelease: release } of await new SitePluginPolicyStore(root).list()) {
        if (release.distribution !== 'site-pro') continue;
        const pointer = await pointers.readPointer(pluginId);
        if (pointer?.current?.packageDigest !== release.packageTreeSha256) continue;
        local.set(pluginId, {
            pluginId,
            releaseId: release.releaseId,
            version: release.version,
            envelopeDigest: null,
        });
        approvals.set(pluginId, release);
    }
    if (!local.size) return [];
    const directory = join(root, '.pro-evidence');
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
        if (!entry.isDirectory() || !proSelection.shape.acquisitionId.safeParse(entry.name).success)
            continue;
        try {
            const file = await open(
                join(directory, entry.name, 'evidence.json'),
                constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
            );
            try {
                const stat = await file.stat();
                if (!stat.isFile() || stat.size > 128 * 1024) continue;
                const { release, receipt } = siteAcquisition.parse(
                    JSON.parse(await file.readFile('utf8'))
                );
                const { signature: _signature, ...document } = release;
                const p = receipt.payload;
                const row = local.get(p.pluginId);
                const approval = approvals.get(p.pluginId);
                if (
                    row &&
                    approval &&
                    p.siteId === siteId &&
                    p.acquisitionId === entry.name &&
                    row.releaseId === p.releaseId &&
                    row.version === p.version &&
                    document.pluginId === row.pluginId &&
                    document.releaseId === row.releaseId &&
                    document.version === row.version &&
                    document.packageTreeSha256 === approval.packageTreeSha256 &&
                    document.authoritySha256 === approval.authoritySha256 &&
                    createHash('sha256').update(encodeReleaseMetadata(document)).digest('hex') ===
                        p.envelopeDigest
                )
                    row.envelopeDigest = p.envelopeDigest;
            } finally {
                await file.close();
            }
        } catch {
            // Missing or damaged evidence leaves the installed build unconfirmed.
        }
    }
    return [...local.values()];
}
