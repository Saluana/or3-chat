import { createProHost } from './shop-pro-host';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PORTABLE_FILES_FEATURE, PORTABLE_FILE_GRANTS } from '@or3/plugin-sdk';
import { writeDeterministicPackageZip } from '@or3/plugin-sdk/package-archive';
import { applyPortableProfileToManifest, defineOr3PortableProfile } from '@or3/plugin-sdk/profile';
import { verifyPackageTree } from '../../../server/admin/plugins/package-tree';
import { makeKey, PORTABLE_PROFILE } from '../../../server/utils/plugins/acquisition/__tests__/fixtures';
import { loadPackageDescriptors, toEffectiveAuthority, toTrustedManifestAuthority } from '../../../server/utils/plugins/setup/load-descriptors';
import { signRegistryAdvisoryCheckpointForTest, signReleaseMetadataForTest } from '../../../server/utils/plugins/acquisition/release-verify';
import {
    encodeRegistryAdvisorySnapshot, type RegistryAdvisorySnapshot, type ReleaseMetadataDocument,
} from '../../../shared/plugins/acquisition/release-metadata';
import { computeAuthorityHash } from '../../../shared/plugins/authority/effective-authority';
import { sha256Identity } from '../../../shared/plugins/digest';

interface TestPlugin {
    id: string;
    name: string;
    summary: string;
    license: string;
    licenseText: string;
    category: string;
    icon: string;
    files?: boolean;
    externalCostNote?: string;
    version?: string;
    requires?: string;
    needsLabel?: boolean;
}
type Sha256 = `sha256-${string}`;

const permissive = 'Permission is granted to use, copy, change and sell copies of this software.\n';
export const SHOP_PLUGINS: readonly TestPlugin[] = [
    { id: 'shop.project-labels', name: 'Project Labels', summary: 'Apply your workspace label.', license: 'MIT', licenseText: permissive, category: 'utilities', icon: 'lucide:tag', needsLabel: true },
    { id: 'shop.quick-notes', name: 'Quick Notes', summary: 'Jot something down without leaving the chat.', license: 'MIT', licenseText: permissive, category: 'writing', icon: 'lucide:notebook-pen' },
    { id: 'shop.quick-notes', name: 'Quick Notes', summary: 'Jot something down without leaving the chat.', license: 'MIT', licenseText: `${permissive}These words changed.\n`, category: 'writing', icon: 'lucide:notebook-pen', version: '1.1.0' },
    { id: 'shop.report-builder', name: 'Report Builder', summary: 'Write a report and download it, even offline.', license: 'GPL-3.0-only OR LicenseRef-OR3-Free-To-Users-1.0', licenseText: 'GNU General Public License, version 3, or OR3 Free to Users License 1.0 (test copies).\n', category: 'business', icon: 'lucide:file-text', files: true },
    { id: 'shop.color-cards', name: 'Color Cards', summary: 'A free set of color helpers from its developer.', license: 'LicenseRef-OR3-Free-To-Users-1.0', licenseText: 'OR3 Free to Users License 1.0 (test copy).\n', category: 'design', icon: 'lucide:palette' },
    { id: 'shop.calendar-helper', name: 'Calendar Helper', summary: 'Plan your week with your Service B calendar.', license: 'LicenseRef-Acme-Terms', licenseText: 'Site owners may charge for access to this plugin.\n', category: 'automation', icon: 'lucide:calendar-days', externalCostNote: 'Needs a Service B account, from $5 a month.' },
    { id: 'shop.theme-pack', name: 'Theme Pack', summary: 'Extra looks under a license you choose.', license: 'MIT OR LicenseRef-OR3-Free-To-Users-1.0', licenseText: `Choose either license.\n\nMIT: ${permissive}\nOR3 Free to Users License 1.0 (test copy).\n`, category: 'design', icon: 'lucide:swatch-book' },
    { id: 'shop.report-charts', name: 'Report Charts', summary: 'Adds charts to Report Builder.', license: 'MIT', licenseText: permissive, category: 'business', icon: 'lucide:chart-column', requires: 'shop.report-builder' },
];

const digest = (bytes: Uint8Array): Sha256 => `sha256-${createHash('sha256').update(bytes).digest('hex')}`;

async function buildPackage(root: string, plugin: TestPlugin, version: string) {
    // The portable client profile forbids dependencies. Publish the dependent fixture
    // as a reviewed trusted host module and exercise its normal browser canary.
    if (plugin.requires) {
        const manifest = {
            manifestVersion: 2, kind: 'plugin', id: plugin.id, name: plugin.name, version,
            description: plugin.summary, license: plugin.license, iconName: plugin.icon, libraryCategory: plugin.category,
            engines: { or3: '^0.3.0', pluginApi: '^2.0.0' },
            runtime: { client: { entry: 'client.mjs', format: 'esm', isolation: 'host' },
                server: { routes: [{ method: 'GET', path: 'summary', handler: 'summary.mjs' }] } },
            requestedGrants: [], features: { required: ['or3-trusted-host-v2'], optional: [] },
            dependencies: { required: [{ id: plugin.requires, range: '^1.0.0' }], optional: [] },
            trust: 'trusted-host' as const, settings: { version: 1, schema: 'settings.schema.json' },
            stateCompatibility: { version: 1, reads: { minimum: 1, maximum: 1 }, rollback: 'safe' },
        };
        await mkdir(root, { recursive: true });
        for (const [name, contents] of Object.entries({
            'or3.manifest.json': JSON.stringify(manifest),
            'settings.schema.json': JSON.stringify({ type: 'object', properties: {}, additionalProperties: false }),
            'package.json': JSON.stringify({ name: plugin.id, version, license: plugin.license, type: 'module', private: true }),
            'client.mjs': `export default {manifest:${JSON.stringify(manifest)}, setup() {}};`,
            'summary.mjs': 'export default () => ({ title: "Report summary" });',
            LICENSE: plugin.licenseText,
        })) await writeFile(join(root, name), contents);
        return { profile: 'or3-trusted-host-v2', grants: [], authority: toTrustedManifestAuthority(manifest),
            tree: await verifyPackageTree(root), bytes: await writeDeterministicPackageZip(root) };
    }
    const grants = plugin.files ? [PORTABLE_FILE_GRANTS.local, PORTABLE_FILE_GRANTS.download] : ['tools.register.client'];
    const settings = 'settings.schema.json';
    const profile = defineOr3PortableProfile({
        profile: PORTABLE_PROFILE,
        destinations: [],
        connections: [],
        dataScopes: grants.filter((grant) => grant !== PORTABLE_FILE_GRANTS.download),
        writes: grants.filter((grant) => grant === PORTABLE_FILE_GRANTS.download),
        features: ['or3-portable-workspace-v1', ...(plugin.files ? [PORTABLE_FILES_FEATURE] : [])],
        settingsSchemaPath: settings,
        fields: plugin.needsLabel ? [{ key: 'label', label: 'Workspace label', kind: 'text', required: true, order: 1 }] : [],
        firstAction: { operationId: grants[0]!, label: 'Open tool', usesSampleContext: false },
    });
    const manifest = applyPortableProfileToManifest({
        manifestVersion: 2, kind: 'plugin', id: plugin.id, name: plugin.name, version,
        description: plugin.summary, license: plugin.license, iconName: plugin.icon, libraryCategory: plugin.category,
        ...(plugin.files ? { worksOffline: true } : {}),
        engines: { or3: '^0.3.0', pluginApi: '^2.0.0' },
        runtime: { client: { entry: 'client.mjs', format: 'esm', isolation: 'worker' } },
        requestedGrants: grants,
        features: { required: [], optional: [] },
        dependencies: { required: [], optional: [] },
        trust: 'isolated-client',
        settings: { version: 1, schema: settings },
        stateCompatibility: { version: 1, reads: { minimum: 1, maximum: 1 }, rollback: 'safe' },
    } as never, profile);
    const bundle = await Bun.build({
        entrypoints: [resolve(import.meta.dirname, 'shop-plugin-client.ts')],
        target: 'browser', format: 'esm', minify: true,
        plugins: [{
            name: 'shop-test-manifest',
            setup(build) {
                build.onResolve({ filter: /^shop-test-manifest$/ }, () => ({ path: 'manifest', namespace: 'shop-test' }));
                build.onLoad({ filter: /.*/, namespace: 'shop-test' }, () => ({ contents: JSON.stringify(manifest), loader: 'json' }));
            },
        }],
    });
    if (!bundle.success || bundle.outputs.length !== 1) throw new Error(`Test plugin bundling failed: ${bundle.logs.join('\n')}`);
    await mkdir(root, { recursive: true });
    const files: Record<string, string> = {
        'or3.manifest.json': JSON.stringify(manifest),
        ...profile.files,
        [settings]: JSON.stringify({ type: 'object', properties: plugin.needsLabel ? { label: { type: 'string' } } : {},
            ...(plugin.needsLabel ? { required: ['label'] } : {}), additionalProperties: false }),
        'package.json': JSON.stringify({ name: plugin.id, version, license: plugin.license, type: 'module', private: true }),
        'client.mjs': await bundle.outputs[0]!.text(),
        LICENSE: plugin.licenseText,
    };
    for (const [name, contents] of Object.entries(files)) await writeFile(join(root, name), contents);
    const { policy, setup } = await loadPackageDescriptors({ extensionsBaseDir: root, packagePath: root });
    const authority = toEffectiveAuthority({ manifest: manifest as never, policy: policy!, setup: setup! });
    return { profile: PORTABLE_PROFILE, grants, authority, tree: await verifyPackageTree(root), bytes: await writeDeterministicPackageZip(root) };
}

/**
 * A signed local marketplace. The host under test reaches it over HTTPS and runs
 * its normal signature, advisory, digest and compatibility checks.
 */
export async function startShopRegistry(input: { root: string; cert: string; key: string; pro?: boolean; writingDesk?: boolean }) {
    const signer = await makeKey('shop-e2e');
    const signing = { keyId: signer.key.keyId, privateKeyBase64: signer.privateKeyBase64 };
    async function publish(plugin: TestPlugin, publisherNamespace = 'acme', publishedAt = new Date(Date.now() - 60_000).toISOString()) {
        const version = plugin.version ?? '1.0.0';
        const built = await buildPackage(join(input.root, `${plugin.id}-${version}`), plugin, version);
        const document: ReleaseMetadataDocument = {
            schemaVersion: 1, releaseId: `rel_${plugin.id}_${version}`, pluginId: plugin.id, publisherNamespace, version,
            archiveSha256: digest(built.bytes), packageTreeSha256: built.tree.digest, manifestSha256: built.tree.manifestDigest,
            authority: built.authority, authoritySha256: await computeAuthorityHash(built.authority) as Sha256, sourceSha256: `sha256-${'e'.repeat(64)}`, profile: built.profile,
            engines: { or3: '>=0.3.0', pluginApi: '>=2.0.0' }, features: [], requestedGrants: built.grants,
            ...(plugin.files ? { worksOffline: true } : {}),
            reviewId: 'rev_1', license: plugin.license, publishedAt,
        };
        return { plugin, version, bytes: built.bytes, document: await signReleaseMetadataForTest({ document, ...signing }) };
    }
    // Private versions have no public card, metadata route or anonymous download.
    const releases = await Promise.all((input.pro ? [] : SHOP_PLUGINS).map(plugin => publish(plugin)));
    const pro = input.pro ? await createProHost(async (date, year) => {
        if (input.writingDesk) {
            const { writingDeskReleases } = await import('./writing-desk-releases');
            return writingDeskReleases(input.root, signing, date(-4 * year));
        }
        const fieldNotes = (version: string, publishedAt: string) => publish({
            id: 'or3.field-notes', name: 'Field Notes', version, summary: 'Record a field observation.',
            category: 'writing', icon: 'lucide:notebook-pen', license: 'MIT', licenseText: permissive,
        }, 'or3', publishedAt);
        return Promise.all([fieldNotes('2.0.0', date(-5)), fieldNotes('1.1.0', date(-3 * year - 1440)), fieldNotes('1.0.0', date(-4 * year))]);
    }) : null;
    const snapshot: RegistryAdvisorySnapshot = {
        schemaVersion: 2, revision: 1, sequence: 1, advisories: [],
        keyStatuses: [{ keyId: signer.key.keyId, status: 'active', effectiveAt: new Date(Date.now() - 60_000).toISOString() }],
    };

    const card = ({ plugin, version, document }: (typeof releases)[number]) => ({
        pluginId: plugin.id, name: plugin.name, summary: plugin.summary,
        publisher: { namespace: 'acme', displayName: 'Acme Tools', official: false },
        listing: {
            category: plugin.category, tags: [], manifestIcon: { name: plugin.icon },
            ...(plugin.externalCostNote ? { externalCostNote: plugin.externalCostNote } : {}),
        },
        price: { kind: 'free' }, sourceAvailable: true,
        latestRelease: { version, publishedAt: document.publishedAt, profile: document.profile, features: [], requiresSetup: false },
    });
    let online = true;

    const server = Bun.serve({
        hostname: '127.0.0.1', port: 0, tls: { cert: input.cert, key: input.key },
        async fetch(request) {
            const { pathname: path, searchParams } = new URL(request.url);
            // The test drives outages from outside the host under test.
            if (path === '/test/online') {
                online = (await request.text()) === 'true';
                return Response.json({ online });
            }
            const answer = await pro?.handle(request, online);
            if (answer) return answer;
            if (!online) return new Response('offline', { status: 503 });
            if (path === '/api/v1/catalog/trust/checkpoint') {
                const checkpoint = await signRegistryAdvisoryCheckpointForTest({
                    ...signing,
                    checkpoint: {
                        schemaVersion: 2, registryOrigin: server.url.origin, revision: snapshot.revision, sequence: snapshot.sequence,
                        issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
                        snapshotSha256: await sha256Identity(encodeRegistryAdvisorySnapshot(snapshot)),
                        signature: { keyId: signer.key.keyId, algorithm: 'ed25519', value: 'unsigned' },
                    },
                });
                return Response.json({ checkpoint, snapshot });
            }
            const metadata = path.match(/^\/api\/v1\/catalog\/trust\/releases\/([^/]+)\/([^/]+)\/metadata$/);
            if (metadata) {
                const release = releases.find(({ plugin, version }) => plugin.id === metadata[1] && version === metadata[2]);
                return release ? Response.json({ releaseId: release.document.releaseId, document: release.document }) : new Response('missing', { status: 404 });
            }
            const artifact = path.match(/^\/api\/v1\/catalog\/trust\/artifacts\/([^/]+)$/);
            if (artifact) {
                const release = releases.find(({ document }) => document.archiveSha256 === decodeURIComponent(artifact[1]!));
                return release ? new Response(new Uint8Array(release.bytes)) : new Response('missing', { status: 404 });
            }
            const latest = [...new Map(releases.map((release) => [release.plugin.id, release])).values()];
            if (path === '/api/v1/catalog') {
                const search = (searchParams.get('search') ?? '').toLowerCase();
                const items = latest.filter(({ plugin }) => plugin.name.toLowerCase().includes(search)).map(card);
                return Response.json({ items, total: items.length, page: 1, pageSize: 24 });
            }
            const entry = latest.find(({ plugin }) => path === `/api/v1/catalog/${plugin.id}`);
            if (!entry) return new Response('missing', { status: 404 });
            return Response.json({
                ...card(entry), description: `${entry.plugin.summary} Made for the Shop tests.`,
                releases: releases.filter(({ plugin }) => plugin.id === entry.plugin.id).reverse().map(({ version, document }) => ({ ...document, version })),
            });
        },
    });
    return {
        origin: server.url.origin,
        releaseKeys: JSON.stringify([signer.key]),
        stop: () => server.stop(true),
    };
}
