import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { ShopPluginIdSchema, type ShopOffer } from '~~/shared/shop/contracts';
import { shopFileCache } from './files';
import { EXTENSIONS_BASE_DIR } from '../admin/extensions/paths';
import type { Or3ExtensionManifestV2 } from '../admin/extensions/types';
import { PluginPackageRouteCatalog, type SelectedPackageRouteCatalog } from '../admin/plugins/package-route-catalog';
import { SitePluginPolicyStore, type ApprovedSiteRelease } from '../admin/plugins/site-policy';

const MAX_LICENSE_BYTES = 256 * 1024;

export interface InstalledRelease {
    approved: ApprovedSiteRelease;
    selected: Extract<SelectedPackageRouteCatalog, { status: 'ready' }>;
    manifest: Or3ExtensionManifestV2;
    license: { expression: string; text: string; textSha256: string };
}
export type ReleaseProblem = 'not-approved' | 'not-installed' | 'license-missing';

type BrowseRelease = ReleaseProblem | (Omit<InstalledRelease, 'license'> & {
    license: Omit<InstalledRelease['license'], 'text'>;
});
const summaries = shopFileCache<BrowseRelease>(512);

/** Display only. Pointer and policy replacements invalidate the verified immutable release.
 * Claims, approvals, installation and execution always use fresh verification. */
export function browseRelease(pluginId: string): Promise<BrowseRelease> {
    if (!ShopPluginIdSchema.safeParse(pluginId).success) return Promise.resolve('not-approved');
    return summaries(['.plugin-admin', '.active'].map(dir => join(EXTENSIONS_BASE_DIR, dir, pluginId + '.json')), async () => {
        const release = await installedRelease(pluginId);
        if (typeof release === 'string') return release;
        const { expression, textSha256 } = release.license;
        return { ...release, license: { expression, textSha256 } };
    });
}

/** The exact approved release installed on this site. Uses local records only. */
export async function installedRelease(pluginId: string): Promise<InstalledRelease | ReleaseProblem> {
    const policy = await new SitePluginPolicyStore().read(pluginId).catch(() => null);
    if (!policy?.catalogVisible) return 'not-approved';
    const selected = await new PluginPackageRouteCatalog().readSelected(pluginId);
    if (selected.status !== 'ready' || selected.packageDigest !== policy.approvedRelease.packageTreeSha256) {
        return 'not-installed';
    }
    const license = await packageLicense(selected.packagePath, selected.manifest);
    if (!license) return 'license-missing';
    const { manifest } = selected;
    const approved = policy.approvedRelease;
    if (approved.distribution === 'site-pro') {
        // Private versions may never have had a public card.
        approved.display = {
            ...approved.display,
            name: manifest.name.slice(0, 160),
            summary: manifest.description?.slice(0, 500) ?? '',
            category: manifest.libraryCategory ?? 'other',
            ...(manifest.iconName ? { iconName: manifest.iconName } : {}),
        };
    }
    return { selected, approved, manifest, license };
}

/** The license a package declares, with the text it actually carries. */
export async function packageLicense(packagePath: string, manifest: Or3ExtensionManifestV2): Promise<InstalledRelease['license'] | null> {
    const text = await readLicense(packagePath);
    return text && {
        expression: manifest.license ?? 'NOASSERTION',
        text: text.toString('utf8'),
        textSha256: `sha256-${createHash('sha256').update(text).digest('hex')}`,
    };
}

async function readLicense(packagePath: string): Promise<Buffer | null> {
    const file = await fs.open(join(packagePath, 'LICENSE'), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
    if (!file) return null;
    try {
        const stat = await file.stat();
        return stat.isFile() && stat.size <= MAX_LICENSE_BYTES ? await file.readFile() : null;
    } finally {
        await file.close();
    }
}

/** These plugins and everything they need in turn. One that is not installed has no known needs. */
export async function withRequirements(pluginIds: readonly string[]) {
    const catalog = new PluginPackageRouteCatalog();
    const installed = new Map<string, Or3ExtensionManifestV2 | null>(pluginIds.map(id => [id, null]));
    for (const id of installed.keys()) {
        const selected = await catalog.readSelected(id);
        if (selected.status !== 'ready') continue;
        installed.set(id, selected.manifest);
        for (const { id: required } of selected.manifest.dependencies.required) if (!installed.has(required)) installed.set(required, null);
    }
    return Array.from(installed, ([pluginId, manifest]) => ({
        pluginId, installed: !!manifest,
        available: manifest ? {
            id: pluginId, version: manifest.version,
            features: [...manifest.features.required, ...manifest.features.optional],
        } : null,
    }));
}

/** Why an existing review no longer covers the installed release, or null when it does. */
export function reviewProblem(offer: ShopOffer, release: InstalledRelease | Exclude<BrowseRelease, string>): 'permissions' | 'license' | null {
    if (
        offer.approval?.authoritySha256 !== release.approved.authoritySha256 ||
        release.manifest.requestedGrants.some((grant) => !offer.approval!.grants.includes(grant))
    ) return 'permissions';
    return offer.license.expression === release.license.expression && offer.license.textSha256 === release.license.textSha256
        ? null
        : 'license';
}
