import type { H3Event } from 'h3';
import type { ProReviewQuery } from '~~/shared/pro/releases';
import { savedForReview, siteAccessFor } from '../admin/pro/releases';
import { shopInstallIssue } from './install-readiness';
import { compatibleShopRelease, shopHostBlockers } from './host-compatibility';
import { packageGrantCandidate } from '../admin/plugins/package-operation-support';
import { verifyPackageTree } from '../admin/plugins/package-tree';
import { packageCosts } from './package-costs';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createError } from 'h3';
import { readPackageZip } from '@or3/plugin-sdk/package-archive';
import { marketplaceIcon } from '~~/shared/plugins/marketplace-display';
import { chargeRule, licenseAlternatives } from '~~/shared/shop/license';
import { Or3ExtensionManifestV2Schema } from '../admin/extensions/types';
import { PluginPackageRouteCatalog } from '../admin/plugins/package-route-catalog';
import { SitePluginPolicyStore } from '../admin/plugins/site-policy';
import { ensureSitePolicyMigrated, resolveSignedRelease } from '../admin/plugins/site-policy-service';
import { personalPlanReader } from '../cloud/access';
import { acquisitionConfig } from '../utils/plugins/acquisition/config';
import { marketplaceRegistryConfigured, readCatalogEntry } from '../utils/plugins/marketplace/service';
import { listOffers } from './offers';
import { packageLicense, withRequirements } from './release';

function refuse(code: string, statusMessage: string, statusCode = 409): never {
    throw createError({ statusCode, statusMessage, data: { code } });
}

interface CatalogEntry {
    name?: unknown;
    summary?: unknown;
    publisher?: { displayName?: unknown };
    listing?: Record<string, unknown>;
    price?: { kind?: unknown };
    releases?: { version?: unknown }[];
}
const text = (value: unknown, limit: number, fallback = '') => (typeof value === 'string' && value.trim().slice(0, limit)) || fallback;

/** The manifest and LICENSE people would get, read from the signed package itself. */
type SiteReview = { event: H3Event; query: ProReviewQuery };
async function readSignedPackage(pluginId: string, version: string, site?: SiteReview) {
    const signed = site ? await savedForReview(site.event, pluginId, site.query) : await resolveSignedRelease(pluginId, version).catch((error: Error & { code?: string; retryable?: boolean }) =>
        refuse(error.code ?? 'marketplace_unreachable', error.retryable ? 'The marketplace could not be reached. Try again.' : `This release cannot be added. ${error.message}`));
    const { document } = signed.resolved;
    const directory = await fs.mkdtemp(join(tmpdir(), 'or3-shop-review-'));
    try {
        const archive = join(directory, 'package.zip');
        const download = 'access' in signed
            ? await siteAccessFor(site!.event).download(signed.access, signed.resolved, archive)
            : await signed.client.downloadArtifact({ resolved: signed.resolved, stagingPath: archive });
        if (!download.ok) {
            if (!site && download.failure.code === 'coverage-required') refuse('paid', 'Personal purchases stay in Marketplace Library. For a site purchase, check OR3 Pro → Included versions.');
            refuse(download.failure.code, `The release could not be checked. ${download.failure.message}`);
        }
        const packagePath = join(directory, 'package');
        const { digest } = await readPackageZip(new Uint8Array(await fs.readFile(archive)), { extractDirectory: packagePath })
            .catch(() => ({ digest: null }));
        if (digest !== document.packageTreeSha256) refuse('package_mismatch', 'The package does not match its signed release, so it cannot be added.');
        const manifest = Or3ExtensionManifestV2Schema.parse(JSON.parse(await fs.readFile(join(packagePath, 'or3.manifest.json'), 'utf8')));
        const license = await packageLicense(packagePath, manifest);
        if (!license) refuse('license-missing', 'This release has no readable LICENSE file, so it cannot be added.');
        if (site) {
            const verified = await verifyPackageTree(packagePath, { expectedDigest: document.packageTreeSha256 });
            if (verified.manifestDigest !== document.manifestSha256 || manifest.id !== pluginId ||
                manifest.version !== version || license.expression !== document.license ||
                JSON.stringify([...manifest.requestedGrants].sort()) !== JSON.stringify([...document.requestedGrants].sort()))
                refuse('package_mismatch', 'The manifest or license differs from this signed release.');
            await packageGrantCandidate({ packagePath, packageDigest: document.packageTreeSha256, release: document })
                .catch(() => refuse('authority-mismatch', 'The package requests different permissions from its signed release.'));
        }
        return { document, manifest, license, bytes: (await fs.stat(archive)).size,
            costs: site ? await packageCosts(packagePath) : null,
            ...('access' in signed ? { access: signed.access } : {}) };
    } finally {
        await fs.rm(directory, { recursive: true, force: true });
    }
}

export async function reviewMarketplacePlugin(pluginId: string, requestedVersion?: string, site?: SiteReview) {
    if (!marketplaceRegistryConfigured()) refuse('marketplace_off', 'This site is not connected to a marketplace.', 404);
    const entry: CatalogEntry | null = site ? {} : (await readCatalogEntry(pluginId).catch(() => null)) as CatalogEntry | null;
    if (!entry) refuse('marketplace_unreachable', 'The marketplace could not be reached. Try again.', 503);
    if (entry.price?.kind !== undefined && entry.price.kind !== 'free') {
        refuse('paid', 'Personal purchases stay in Marketplace Library. For a site purchase, check OR3 Pro → Included versions.');
    }

    const policies = new SitePluginPolicyStore();
    await ensureSitePolicyMigrated(policies);
    const [policy, selected, { offers, damaged }] = await Promise.all([
        policies.read(pluginId, Boolean(site)), new PluginPackageRouteCatalog().readSelected(pluginId), listOffers(),
    ]);
    if (damaged.includes(pluginId)) refuse('offer-invalid', 'The saved listing is damaged. Restore it from a backup first.');
    // Public Shop review stays on the installed version. A saved Pro update names one exact release.
    const installedVersion = selected.status === 'ready' ? selected.manifest.version : null;
    const versions = site ? [site.query.version] : installedVersion ? [installedVersion]
        : (entry.releases ?? []).flatMap((release) => typeof release.version === 'string' ? release.version : []).slice(0, 50);
    // Resume the approved release. Never switch an installed, explicitly chosen
    // or purchased package. Only compatibility can trigger a fallback, never
    // failed verification, network failures or withdrawn releases.
    const resume = policy?.catalogVisible && versions.includes(policy.approvedRelease.version)
        ? policy.approvedRelease.version : undefined;
    const pinned = site?.query.version ?? requestedVersion ?? installedVersion ?? resume;
    const preferred = pinned ?? versions[0];
    if (!preferred || !versions.includes(preferred)) refuse('release-not-found', 'This plugin has no such release. Choose another one.', 404);
    const { version, checked } = await compatibleShopRelease(preferred, pinned ? [] : versions.slice(1),
        candidate => readSignedPackage(pluginId, candidate, site));
    const { document, manifest, license, access, costs } = checked;
    if (!site && selected.status === 'ready' && selected.packageDigest !== document.packageTreeSha256) {
        refuse('installed_copy', 'A different copy of this plugin is installed. Remove or update it in Plugins first.');
    }
    const approved = policy?.approvedRelease;
    const offer = offers.find((item) => item.pluginId === pluginId);
    const allPolicies = await policies.list();
    const requires = await withRequirements(manifest.dependencies.required.map(({ id }) => id));
    const icon = marketplaceIcon(entry.listing, acquisitionConfig().registryOrigin);
    return {
        pluginId,
        ...(access ? { access } : {}),
        name: text(site ? manifest.name : entry.name, 160, pluginId),
        publisherName: site ? 'OR3' : text(entry.publisher?.displayName, 160),
        summary: text(site ? manifest.description : entry.summary, 500),
        icon: { name: icon.iconName, url: icon.iconUrl, glyph: icon.iconGlyph },
        versions,
        version,
        releaseId: document.releaseId,
        packageTreeSha256: document.packageTreeSha256,
        authoritySha256: document.authoritySha256,
        hostBlockers: shopHostBlockers(manifest, requires.flatMap(item => item.available ?? [])),
        installIssue: selected.status === 'ready' && selected.packageDigest === document.packageTreeSha256
            ? null : await shopInstallIssue(checked.bytes),
        permissions: [...manifest.requestedGrants],
        /** Outside addresses the plugin may contact. */
        hosts: [...new Set((document.authority?.destinations ?? []).map(({ host }) => host))],
        /** Runs with the same access as the site itself. */
        trusted: manifest.trust === 'trusted-host',
        license: { ...license, alternatives: licenseAlternatives(license.expression), rule: chargeRule(license.expression) },
        externalCostNote: site ? costs : text(entry.listing?.externalCostNote, 500) || null,
        requires: await Promise.all(requires.map(async (item) => ({
            pluginId: item.pluginId, installed: item.installed,
            name: allPolicies.find((other) => other.pluginId === item.pluginId)?.approvedRelease.display.name ??
                (site ? item.pluginId : text(((await readCatalogEntry(item.pluginId).catch(() => null)) as CatalogEntry | null)?.name, 160, item.pluginId)),
            locked: damaged.includes(item.pluginId) ? 'damaged' as const
                : offers.some((other) => other.pluginId === item.pluginId && other.terms.kind !== 'free') ? 'plan' as const : null,
        }))),
        installed: selected.status === 'ready' && selected.packageDigest === document.packageTreeSha256,
        ...(site ? { installedVersion } : {}),
        policyRevision: policy?.revision ?? 0,
        approved: Boolean(policy?.catalogVisible && (!site || approved?.distribution === 'site-pro') && approved?.releaseId === document.releaseId &&
            approved.packageTreeSha256 === document.packageTreeSha256 && approved.authoritySha256 === document.authoritySha256),
        offer: offer ? { revision: offer.revision, listed: offer.listed, featured: offer.featured, terms: offer.terms } : null,
        planAvailable: personalPlanReader() !== null,
    };
}
